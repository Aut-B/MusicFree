/**
 * 换音源：把已导入的歌就地换成「已安装的目标插件」的条目。
 * 用户场景：从酷狗导入，酷狗失效后要能改成网易云/B站等已装插件的版本；
 * 只认已装插件（不生造平台名），按标题+作者搜索命中后再改写，搜不到保留原样。
 */
import { player } from '@/core/player';
import { playlist } from '@/core/playlist';
import { pluginManager } from '@/core/plugin';
import type { MusicItem } from '@/types/music';

export interface SourcePluginOption {
    platform: string;
    label: string;
    canSearch: boolean;
}

export interface ChangeSourceResult {
    total: number;
    changed: number;
    /** 未换成的条数及原因（搜不到 / 不匹配 / 目标插件取源失败 / 异常） */
    failed: Array<{ title: string; reason: string }>;
    /** 被改写的条目（供调用方决定是否重播） */
    items: MusicItem[];
}

/** 已装插件列表（含内置网易云），只列支持 search 的插件供选择，其余置灰 */
export function listSourcePlugins(): SourcePluginOption[] {
    return pluginManager.getOrder().map(platform => {
        const p = pluginManager.getByPlatform(platform);
        return {
            platform,
            label: (p?.description ?? '').trim() || platform,
            canSearch: p?.supportedMethods.has('search') ?? false,
        };
    });
}

function norm(s: string | undefined): string {
    return (s ?? '')
        .toLowerCase()
        .replace(/[\s\-_()（）\[\]【】:：,，.。!！?？'"`~·]/g, '')
        .trim();
}

/** 标题/作者相似度：归一化后相等/包含直接命中，否则按公共字串比例 */
function similarity(a: string | undefined, b: string | undefined): number {
    const x = norm(a);
    const y = norm(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    if (x.includes(y) || y.includes(x)) return 0.92;
    const setX = new Set([...x]);
    let hit = 0;
    for (const ch of y) if (setX.has(ch)) hit += 1;
    return hit / Math.max(x.length, y.length);
}

function pickCandidate(
    item: MusicItem,
    data: readonly MusicItem[],
): MusicItem | undefined {
    let best: MusicItem | undefined;
    let bestScore = 0;
    for (const c of data) {
        if (!c || typeof c.id !== 'string') continue;
        const titleScore = similarity(item.title, c.title);
        const artistScore = item.artist && c.artist ? similarity(item.artist, c.artist) : 0.5;
        const itemDur = Number((item as any).duration ?? 0);
        const candDur = Number((c as any).duration ?? 0);
        let durationScore = 0.5;
        if (itemDur > 0 && candDur > 0) {
            durationScore = Math.abs(itemDur - candDur) <= 2 ? 1 : 0;
        }
        const score = titleScore * 0.7 + artistScore * 0.2 + durationScore * 0.1;
        if (titleScore >= 0.6 && score > bestScore) {
            best = c;
            bestScore = score;
        }
    }
    return best;
}

async function mapWithLimit<T, R>(
    items: readonly T[],
    limit: number,
    fn: (item: T) => Promise<R>,
): Promise<R[]> {
    const out = new Array<R>(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (true) {
            const i = cursor++;
            if (i >= items.length) return;
            out[i] = await fn(items[i]!);
        }
    });
    await Promise.all(workers);
    return out;
}

/** 把换源结果写回所有含这首歌的本地歌单（同一首可在多个歌单/我喜欢里） */
async function persistChanges(changes: ReadonlyMap<string, MusicItem>): Promise<void> {
    if (!changes.size) return;
    const ids = new Set<string>();
    for (const oldId of changes.keys()) {
        // ref 用旧条目的身份：换源前它还在歌单里
        const old = JSON.parse(oldId) as { platform: string; id: string };
        try {
            (await playlist.getPlaylistIdsContaining(old)).forEach(id => ids.add(id));
        } catch {
            // 单个查询失败不影响其它条目
        }
    }
    for (const id of ids) {
        let detail;
        try {
            detail = await playlist.loadLocalPlaylist(id);
        } catch {
            continue;
        }
        if (!detail) continue;
        const next = detail.musicList.map(m => {
            const hit = changes.get(`${m.platform}\u0001${m.id}`);
            return hit ?? m;
        });
        await playlist.setLocalPlaylistMusic(id, next);
    }
}

/**
 * 对一组歌换到目标插件：搜索命中 → 用命中条目的全部字段改写 → 写回歌单 → 取源验证。
 * 并发上限 3，守车机/6S；命中不到保留原样并计入报告。
 */
export async function changeMusicSource(
    items: readonly MusicItem[],
    targetPlatform: string,
): Promise<ChangeSourceResult> {
    const plugin = pluginManager.getByPlatform(targetPlatform);
    const result: ChangeSourceResult = { total: items.length, changed: 0, failed: [], items: [] };
    if (!plugin || !plugin.supportedMethods.has('search')) {
        result.failed = items.map(i => ({ title: i.title, reason: '目标插件不支持搜索' }));
        return result;
    }
    const changes = new Map<string, MusicItem>();
    await mapWithLimit(items, 3, async item => {
        const title = item.title || '(无标题)';
        try {
            const res = await plugin.methods.search(`${item.title} ${item.artist ?? ''}`.trim(), 1, 'music');
            const hit = pickCandidate(item, res?.data ?? []);
            if (!hit) {
                result.failed.push({ title, reason: '没搜到匹配的同名歌曲' });
                return;
            }
            const next: MusicItem = { ...hit, platform: targetPlatform };
            // 目标插件取源验证一次：拿不到源就不改，保留原样
            let source = null;
            try {
                source = await plugin.methods.getMediaSource(next, 'standard');
            } catch {
                source = null;
            }
            if (!source) {
                result.failed.push({ title, reason: '目标插件取不到可播音源' });
                return;
            }
            changes.set(`${item.platform}\u0001${item.id}`, next);
            result.items.push(next);
            result.changed += 1;
        } catch (e: any) {
            result.failed.push({ title, reason: e?.message ?? '换源异常' });
        }
    });
    await persistChanges(changes);
    // 当前正在播的歌如果被换了，队列里那份旧条目也换掉，避免继续用失效源
    const current = player.getCurrentMusic();
    if (current) {
        const next = changes.get(`${current.platform}\u0001${current.id}`);
        if (next) {
            try {
                await player.removeFromQueue(current);
                await player.enqueueNext(next);
            } catch {
                // 队列调整失败不影响歌单已落库的结果
            }
        }
    }
    return result;
}
