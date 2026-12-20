/**
 * 换音源：把已导入的歌就地换成「已安装的目标插件」的条目。
 * 用户场景：从酷狗导入，酷狗失效后要能改成网易云/B站等已装插件的版本；
 * 只认已装插件（不生造平台名），按标题+作者搜索命中后再改写，搜不到保留原样。
 */
import { player } from '@/core/player';
import { playlist } from '@/core/playlist';
import { pluginManager } from '@/core/plugin';
import { platformFamily } from '@/core/playlist/importKumoneBackup';
import { resolveBilibiliSource } from '@/core/playlist/bilibiliFallback';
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

/**
 * changes 的 key 是 `${platform}\u0001${id}`（changeMusicSource 与 bootstrap 兜底都这么写）；
 * 老代码误用 JSON.parse 解析它 → 恒抛 SyntaxError → 整个 persistChanges reject，
 * 调用方（播放失败兜底）的 await 被吞掉后 player.play 永远不执行。这里两种格式都兼容。
 */
function parseChangeKey(key: string): { platform: string; id: string } | null {
    if (key.startsWith('{')) {
        try {
            const o = JSON.parse(key) as { platform?: unknown; id?: unknown };
            if (o && typeof o.platform === 'string' && typeof o.id === 'string') {
                return { platform: o.platform, id: o.id };
            }
        } catch {
            // fall through
        }
    }
    const i = key.indexOf('\u0001');
    if (i > 0) return { platform: key.slice(0, i), id: key.slice(i + 1) };
    return null;
}

/** 把换源结果写回所有含这首歌的本地歌单（同一首可在多个歌单/我喜欢里） */
export async function persistChanges(changes: ReadonlyMap<string, MusicItem>): Promise<void> {
    if (!changes.size) return;
    const ids = new Set<string>();
    for (const oldId of changes.keys()) {
        // ref 用旧条目的身份：换源前它还在歌单里
        const old = parseChangeKey(oldId);
        if (!old) continue;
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

export interface AutoFallbackResult {
    /** 找到可用目标的改写条目（换插件平台，或给 B站条目内嵌直取音源） */
    next?: MusicItem;
    /** 每个候选/每条通路的实测结果；调用方逐条弹 Toast，避免一条长文被截断 */
    details: string[];
}

/**
 * 播放取不到源时的当场兜底：同一音源族内逐个试已装插件（先直接取源，再按标题作者搜），
 * B站族再走直取通路（BV→cid→playurl）。找到可用目标就返回改写条目，由调用方写回歌单并重播。
 */
export async function tryAutoSourceFallback(item: MusicItem): Promise<AutoFallbackResult> {
    const family = platformFamily(item.platform);
    if (!family) {
        return { details: [`「${item.platform}」不属于已识别的音源族`] };
    }
    const details: string[] = [];
    const candidates = pluginManager
        .getOrder()
        .filter(p => p !== item.platform && platformFamily(p) === family);
    if (!candidates.length) {
        details.push(`同族插件只有「${item.platform}」，没有其它同族可换目标；该条已由它直接取源失败（id=${item.id}）`);
    }
    for (const platform of candidates) {
        const p = pluginManager.getByPlatform(platform);
        if (!p) continue;
        try {
            const src = await p.methods.getMediaSource(item, 'standard');
            if (src) {
                details.push(`→ ${platform} 直接取源成功`);
                return { next: { ...item, platform }, details };
            }
            details.push(`${platform}:取源为空`);
        } catch (e: any) {
            details.push(`${platform}:${String(e?.message ?? '取源异常').slice(0, 80)}`);
        }
    }
    // 直接取源都不行：按标题+作者搜同族插件的目标条目再取源
    for (const platform of candidates) {
        const p = pluginManager.getByPlatform(platform);
        if (!p?.supportedMethods.has('search')) continue;
        try {
            const res = await p.methods.search(`${item.title} ${item.artist ?? ''}`.trim(), 1, 'music');
            const hit = pickCandidate(item, res?.data ?? []);
            if (!hit) {
                details.push(`${platform}:搜不到同名`);
                continue;
            }
            const src = await p.methods.getMediaSource(hit, 'standard');
            if (src) {
                details.push(`→ ${platform} 搜索命中并取源成功`);
                return { next: { ...hit, platform }, details };
            }
            details.push(`${platform}:搜到但取源为空`);
        } catch (e: any) {
            details.push(`${platform}:${String(e?.message ?? '搜索异常').slice(0, 80)}`);
        }
    }
    // 网易云族：内置 B站直取（插件自己的 getBiliMediaSource）之外，再试已装的 B站系插件——
    // 用户实测「B站 iOS」「哔哩哔哩」两个插件搜同一首歌能对齐能听，用它们的 search 结果来选。
    if (family === 'netease') {
        const biliPlugins = pluginManager
            .getOrder()
            .filter(pl => pl !== item.platform && platformFamily(pl) === 'bilibili');
        for (const platform of biliPlugins) {
            const p = pluginManager.getByPlatform(platform);
            if (!p?.supportedMethods.has('search')) continue;
            try {
                const res = await p.methods.search(`${item.title} ${item.artist ?? ''}`.trim(), 1, 'music');
                const hit = pickCandidate(item, res?.data ?? []);
                if (!hit) {
                    details.push(`${platform}:搜不到同名`);
                    continue;
                }
                const src = await p.methods.getMediaSource(hit, 'standard');
                if (src) {
                    details.push(`→ ${platform} 搜索命中并取源成功`);
                    return { next: { ...hit, platform }, details };
                }
                details.push(`${platform}:搜到但取源为空`);
            } catch (e: any) {
                details.push(`${platform}:${String(e?.message ?? '搜索异常').slice(0, 80)}`);
            }
        }
    }
    // B站族最后兜底：插件崩溃（实锤 Cannot read property 'cid' of undefined）时自己走
    // B站公开接口拿音频直链，写进 item.source，播放器插件失败后会用内嵌音源直接播。
    if (family === 'bilibili') {
        const r = await resolveBilibiliSource(item);
        details.push(r.reason);
        if (r.source) {
            return {
                next: {
                    ...item,
                    source: { ...item.source, standard: r.source },
                },
                details,
            };
        }
    }
    if (details.length === 0) {
        details.push('同族插件全部失败');
    }
    return { details };
}
