/**
 * 从 kumone 备份（KumoneBackup.json）导入歌单。
 * MusicFree 靠 MusicItem.platform **精确等于**已装插件声明的 platform 才路由，
 * 所以先枚举已装插件真实 platform，按别名组把 kumone 的 platform/kind 映射过去。
 * 映射不到（插件没装）→ 用备份顶层 plugins[].srcUrl 给出"缺插件"提示，不静默丢。
 */
import type { MusicItem } from '@/types/music';
import { playlist } from '@/core/playlist';
import { pluginManager } from '@/core/plugin';

import type { ParseBackupResult } from '@/core/backup/types';
import type { LocalPlaylistTransferItem } from '@/core/playlist';
import type { DeepReadonly } from '@/types';

export interface KumoneMissingPlugin {
    /** 报告里展示的平台名（kumone 原值/kind） */
    platform: string;
    count: number;
    /** 备份 plugins[].srcUrl 里对应的插件地址（可能没有） */
    srcUrl?: string;
    /** 不挂 VPN 的可达性提示：国内直连 / gitee 镜像 / 需手动下载 js 本地导入 */
    hint?: string;
}

/** 判断插件 srcUrl 在不挂 VPN 的国内网络下能否直连，并给替代提示 */
function domesticHint(srcUrl?: string): string {
    if (!srcUrl) {
        return '备份里没有该插件地址，需自行找国内源手动导入 js';
    }
    const u = srcUrl.toLowerCase();
    if (u.includes('raw.githubusercontent.com') || u.includes('githubusercontent')) {
        if (u.includes('/maotoumao/musicfreeplugins/')) {
            return 'raw.githubusercontent 国内不可达；改用 gitee 镜像 gitee.com/maotoumao/MusicFreePlugins（同插件）';
        }
        return 'raw.githubusercontent 国内不可达；请在能上网的电脑下载该 js，拷到车机后「插件管理→导入本地文件」';
    }
    if (u.includes('gitee.com') || u.includes('cdn.teyonds.com') || u.includes('kstore.vip')) {
        return '国内可达，可直接用该地址安装/导入';
    }
    return '国内可达性未知；装不了就手动下载 js 后本地导入';
}

export interface KumoneImportSkipped {
    reasons: Record<string, number>;
    total: number;
}

export interface KumoneImportResult {
    createdPlaylists: number;
    reusedPlaylists: number;
    totalSongs: number;
    added: number;
    duplicates: number;
    invalid: number;
    /** 三段报告之一：因插件缺失未导入 */
    missingPlugins: KumoneMissingPlugin[];
    /** 平台→插件映射对照：source 原平台 → target 插件 platform → 条数 → 是否已装（全部 true，未装的在 missingPlugins） */
    mapping: Array<{ source: string; target: string; count: number; installed: boolean }>;
    skipped: KumoneImportSkipped;
}

type AnyRec = Record<string, any>;

const BUILTIN_NETEASE = '网易云音乐';

const FAMILY_ALIASES: Record<string, string[]> = {
    netease: ['netease', '网易音乐', '网易云音乐', '网易云电台', '元力wy', 'wy'],
    bilibili: ['b站-ios', 'bilibili', 'b站', 'bili', '哔哩哔哩'],
    kw: ['元力kw', 'kw', '酷我'],
    qq: ['元力qq', 'qq', 'qq音乐'],
    kg: ['元力kg', 'kg', '酷狗'],
    douyin: ['douyin', 'dy', '抖音'],
    tiktok: ['tiktok', 'tt'],
    xiaowo: ['小蜗音乐', 'xiaowo', '小蜗'],
    local: ['本地', 'local'],
};

/** 已装插件的 platform 可能带后缀（如「哔哩哔哩 (B站)」），按特征词归族 */
function familyFromInstalledName(name: string): string | undefined {
    const n = norm(name);
    if (n.includes('bilibili') || n.includes('bili') || n.includes('哔哩') || n.includes('b站')) return 'bilibili';
    if (n.includes('网易') || n.includes('netease') || n === 'wy') return 'netease';
    if (n.includes('酷我') || n.includes('kw')) return 'kw';
    if (n.includes('酷狗') || n.includes('kg')) return 'kg';
    if (n.includes('qq')) return 'qq';
    if (n.includes('抖音') || n.includes('douyin')) return 'douyin';
    if (n.includes('tiktok')) return 'tiktok';
    if (n.includes('小蜗') || n.includes('xiaowo')) return 'xiaowo';
    return undefined;
}

function norm(s: string): string {
    return s.toLowerCase().replace(/\s+/g, '');
}

function familyOf(key: string | undefined): string | undefined {
    if (!key) {
        return undefined;
    }
    const n = norm(key);
    for (const [family, aliases] of Object.entries(FAMILY_ALIASES)) {
        if (aliases.some(a => norm(a) === n)) {
            return family;
        }
    }
    return undefined;
}

/** 从备份顶层 plugins[].srcUrl 推断平台族 → 插件地址（用于"缺插件"提示） */
function buildPluginHints(plugins: AnyRec[] | undefined): Record<string, string> {
    const hints: Record<string, string> = {};
    for (const p of plugins ?? []) {
        const raw = (p?.srcUrl ?? '').toString();
        if (!raw) {
            continue;
        }
        const u = raw.toLowerCase();
        let fam: string | undefined;
        if (u.includes('xiaowo')) {
            fam = 'xiaowo';
        } else if (u.includes('/kw') || u.includes('kw.')) {
            fam = 'kw';
        } else if (u.includes('/kg') || u.includes('/kg') || u.includes('music/kg')) {
            fam = 'kg';
        } else if (u.includes('/qq') || u.includes('music/qq')) {
            fam = 'qq';
        } else if (u.includes('wy.js') || u.includes('/wy')) {
            fam = 'netease';
        } else if (u.includes('bilibili')) {
            fam = 'bilibili';
        }
        if (fam && !hints[fam]) {
            hints[fam] = raw;
        }
    }
    return hints;
}

interface Resolver {
    installedByNorm: Map<string, string>;
    familyToInstalled: Map<string, string>;
}

function buildResolver(): Resolver {
    const installed = pluginManager.getOrder();
    const installedByNorm = new Map<string, string>();
    installed.forEach(p => installedByNorm.set(norm(p), p));
    const familyToInstalled = new Map<string, string>();
    for (const [family, aliases] of Object.entries(FAMILY_ALIASES)) {
        if (family === 'netease' && installedByNorm.has(norm(BUILTIN_NETEASE))) {
            familyToInstalled.set(family, installedByNorm.get(norm(BUILTIN_NETEASE))!);
            continue;
        }
        const hit = aliases
            .map(a => installedByNorm.get(norm(a)))
            .find(p => p !== undefined);
        if (hit) {
            familyToInstalled.set(family, hit);
        }
    }
    // 别名没命中时按插件名的特征词兜底（「哔哩哔哩 (B站)」这类带后缀的名字）
    for (const p of installed) {
        const fam = familyFromInstalledName(p);
        if (fam && !familyToInstalled.has(fam)) {
            familyToInstalled.set(fam, p);
        }
    }
    return { installedByNorm, familyToInstalled };
}

interface Resolved {
    platform?: string;
    family?: string;
    originalKey?: string;
    installed: boolean;
}

function resolvePlatform(song: AnyRec, r: Resolver): Resolved {
    const rawPlatform = typeof song.platform === 'string' ? song.platform : undefined;
    const kind = typeof song.kind === 'string' ? song.kind : undefined;
    const key = rawPlatform ?? (kind === 'netease' ? 'netease' : undefined);
    if (!key) {
        return { installed: false };
    }
    const family = familyOf(key);
    const exact = r.installedByNorm.get(norm(key));
    if (exact) {
        return { platform: exact, family: family ?? familyOf(exact), originalKey: key, installed: true };
    }
    if (family) {
        const installed = r.familyToInstalled.get(family);
        if (installed) {
            return { platform: installed, family, originalKey: key, installed: true };
        }
        if (family === 'netease') {
            return { platform: BUILTIN_NETEASE, family, originalKey: key, installed: true };
        }
    }
    // 映射不到：保留原名，标记未安装
    return { platform: key, family, originalKey: key, installed: false };
}

function songId(song: AnyRec, family: string | undefined): string | undefined {
    const pick = (...keys: string[]) => {
        for (const k of keys) {
            const v = song[k];
            if (v !== undefined && v !== null && v !== '') {
                return String(v);
            }
        }
        return undefined;
    };
    switch (family) {
        case 'netease':
        case 'kw':
            return pick('id', '320hash', 'songmid');
        case 'bilibili':
            return pick('bvid', 'aid', 'id');
        case 'tiktok':
        case 'douyin':
            return pick('vid', 'id');
        case 'qq':
            return pick('songmid', 'albummid', 'id');
        case 'kg':
            return pick('320hash', 'id', 'songmid');
        default:
            return pick('id', 'bvid', 'aid', 'vid', '320hash', 'songmid');
    }
}

function toSeconds(song: AnyRec): number {
    if (typeof song.durationMS === 'number' && song.durationMS > 0) {
        return song.durationMS / 1000;
    }
    if (typeof song.duration === 'number' && song.duration > 0) {
        return song.duration > 1000 ? song.duration / 1000 : song.duration;
    }
    return 0;
}

interface Mapped {
    item?: MusicItem;
    reason?: string;
    missing?: { platform: string; family?: string };
    sourceKey?: string;
    target?: string;
}

function mapKumoneSong(song: AnyRec, r: Resolver): Mapped {
    const resolved = resolvePlatform(song, r);
    const { platform, family, originalKey, installed } = resolved;
    if (!platform) {
        return { reason: 'unknown-platform' };
    }
    // 本地：不做跨机导入
    if (family === 'local') {
        return { reason: 'local' };
    }
    const id = songId(song, family);
    const title = (song.name ?? song.title ?? '').toString().trim();
    if (!id) {
        return { reason: 'missing-id' };
    }
    if (!title) {
        return { reason: 'missing-title' };
    }
    if (!installed) {
        return {
            reason: 'plugin-missing',
            missing: { platform: originalKey ?? platform, family },
        };
    }
    // 关键：把 kumone 原歌曲字段原样带进 MusicItem（插件取源常需要 320hash/songmid/albummid/
    // album_id/album_audio_id/albumId/artistId/bvid/aid/cid 等；只留 id 会让插件"找不到源"）。
    const item: MusicItem = {
        ...(song as Record<string, unknown>),
        platform,
        id,
        title,
        artist: (song.artist ?? '').toString(),
        album: (song.album ?? '').toString(),
        artwork: (song.picUrl ?? song.artwork ?? '').toString(),
        duration: toSeconds(song),
    };
    return { item, sourceKey: originalKey ?? platform, target: platform };
}

function chunk<T>(arr: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
        out.push(arr.slice(i, i + size));
    }
    return out;
}

export async function importKumoneBackup(
    rawText: string,
    onProgress?: (done: number, total: number, playlistTitle: string) => void,
): Promise<KumoneImportResult> {
    let obj: AnyRec;
    try {
        obj = JSON.parse(rawText);
    } catch {
        throw new Error('不是合法的 JSON 文件');
    }
    const sheets: AnyRec[] = Array.isArray(obj.musicSheets) ? obj.musicSheets : [];
    if (sheets.length === 0) {
        throw new Error('该备份里没有 musicSheets（不是 kumone 备份或结构不符）');
    }

    const resolver = buildResolver();
    const pluginHints = buildPluginHints(obj.plugins);
    const missingMap = new Map<string, KumoneMissingPlugin>();
    const mappingMap = new Map<
        string,
        { source: string; target: string; count: number; installed: boolean }
    >();

    const result: KumoneImportResult = {
        createdPlaylists: 0,
        reusedPlaylists: 0,
        totalSongs: 0,
        added: 0,
        duplicates: 0,
        invalid: 0,
        missingPlugins: [],
        mapping: [],
        skipped: { reasons: {}, total: 0 },
    };

    const existing = playlist.getLocalPlaylists();
    const byTitle = new Map<string, string>();
    existing.forEach(p => byTitle.set(p.title, p.id));

    let done = 0;
    const grandTotal = sheets.reduce(
        (sum, s) => sum + (Array.isArray(s.musicList) ? s.musicList.length : 0),
        0,
    );

    for (const sheet of sheets) {
        const title = (sheet.title ?? sheet.name ?? '未命名歌单').toString();
        const list: AnyRec[] = Array.isArray(sheet.musicList) ? sheet.musicList.slice() : [];
        list.sort((a, b) => {
            const sa = typeof a.$sortIndex === 'number' ? a.$sortIndex : Number.MAX_SAFE_INTEGER;
            const sb = typeof b.$sortIndex === 'number' ? b.$sortIndex : Number.MAX_SAFE_INTEGER;
            return sa - sb;
        });

        const items: MusicItem[] = [];
        for (const song of list) {
            result.totalSongs += 1;
            const mapped = mapKumoneSong(song, resolver);
            if (mapped.item) {
                items.push(mapped.item);
                const sk = mapped.sourceKey ?? '?';
                const tk = mapped.target ?? mapped.item.platform;
                const mk = `${sk}\u0001${tk}`;
                const row = mappingMap.get(mk);
                if (row) {
                    row.count += 1;
                } else {
                    mappingMap.set(mk, { source: sk, target: tk, count: 1, installed: true });
                }
                continue;
            }
            const key = mapped.reason ?? 'unknown';
            result.skipped.reasons[key] = (result.skipped.reasons[key] ?? 0) + 1;
            result.skipped.total += 1;
            if (mapped.missing) {
                const m = missingMap.get(mapped.missing.platform) ?? {
                    platform: mapped.missing.platform,
                    count: 0,
                    srcUrl: mapped.missing.family ? pluginHints[mapped.missing.family] : undefined,
                };
                if (!m.hint) {
                    m.hint = domesticHint(m.srcUrl);
                }
                m.count += 1;
                missingMap.set(mapped.missing.platform, m);
            }
        }

        let playlistId = byTitle.get(title);
        if (playlistId) {
            result.reusedPlaylists += 1;
        } else {
            playlistId = await playlist.createLocalPlaylist({ title });
            byTitle.set(title, playlistId);
            result.createdPlaylists += 1;
        }

        for (const part of chunk(items, 200)) {
            const addResult = await playlist.addMusicToLocalPlaylist(playlistId, part);
            result.added += addResult.added ?? 0;
            result.duplicates += addResult.duplicates ?? 0;
            result.invalid += addResult.invalid ?? 0;
            done += part.length;
            onProgress?.(done, grandTotal, title);
        }
    }

    result.missingPlugins = [...missingMap.values()].sort((a, b) => b.count - a.count);
    result.mapping = [...mappingMap.values()].sort((a, b) => b.count - a.count);
    return result;
}

/** 供播放失败兜底：判定某 platform 属哪个音源族 */
export function platformFamily(platform: string): string | undefined {
    return familyOf(platform) ?? familyFromInstalledName(platform);
}

/** 已装插件清单（按当前顺序），供取证 Toast / 手动修复入口展示 */
export function installedPlatformCatalog(): string[] {
    return pluginManager.getOrder();
}

/** 判断 JSON 对象是否为 Kumone 备份：无 version/format，顶层 musicSheets 的歌单只有 title/name、没有 id */
function looksLikeKumoneBackupObject(obj: AnyRec): boolean {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return false;
    }
    if (obj.version !== undefined || obj.format !== undefined) {
        return false;
    }
    if (!Array.isArray(obj.musicSheets)) {
        return false;
    }
    const sheets = obj.musicSheets.filter(
        (s: unknown) => s && typeof s === 'object' && !Array.isArray(s),
    );
    if (sheets.length === 0) {
        return false;
    }
    return sheets.every((s: AnyRec) => typeof s.id !== 'string' || s.id === '');
}

/**
 * 把 Kumone 备份（KumoneBackup.json）映射成 MusicFree 备份段（canonical 形状，可直接走恢复链路）。
 * 非 Kumone 备份返回 null，交回常规 parseBackupText。
 * 复用本模块的平台族别名映射（platform/kind → 已装插件 platform；douyin/tiktok 取 vid；bilibili 取 bvid…）。
 */
export function parseKumoneBackupText(rawText: string): ParseBackupResult | null {
    let obj: AnyRec;
    try {
        obj = JSON.parse(rawText);
    } catch {
        return null;
    }
    if (!looksLikeKumoneBackupObject(obj)) {
        return null;
    }
    const resolver = buildResolver();
    const musicSheets: { id: string; title: string; musicList: MusicItem[] }[] = [];
    let invalidMusic = 0;
    let idx = 0;
    for (const sheet of obj.musicSheets) {
        if (!sheet || typeof sheet !== 'object' || Array.isArray(sheet)) {
            continue;
        }
        idx += 1;
        const title =
            (sheet.title ?? sheet.name ?? '未命名歌单').toString().trim() ||
            '未命名歌单';
        const list: AnyRec[] = Array.isArray(sheet.musicList)
            ? sheet.musicList
            : [];
        const musicList: MusicItem[] = [];
        for (const song of list) {
            const mapped = mapKumoneSong(song, resolver);
            if (mapped.item) {
                musicList.push(mapped.item);
                continue;
            }
            // 只有结构缺失（缺 id / 缺标题）算无效条目；缺插件 / 本地曲属预期跳过，
            // 不计入 invalidEntries（否则 overwrite 模式会因「无效条目」整段拒绝恢复）
            const reason = mapped.reason ?? 'unknown';
            if (reason === 'missing-id' || reason === 'missing-title') {
                invalidMusic += 1;
            }
        }
        musicSheets.push({ id: 'kumone-' + idx, title, musicList });
    }
    // plugins: [{ srcUrl, version }] → PluginsTransfer.installed（与 legacy 手机备份同形）
    const rawPlugins: AnyRec[] = Array.isArray(obj.plugins) ? obj.plugins : [];
    const installed = rawPlugins
        .filter(
            p =>
                p &&
                typeof p.srcUrl === 'string' &&
                /^https?:\/\//i.test(p.srcUrl),
        )
        .map(p => ({
            srcUrl: p.srcUrl as string,
            ...(typeof p.version === 'string' && p.version
                ? { version: p.version }
                : {}),
            enabled: true,
        }));
    return {
        ok: true,
        formatVariant: 'kumone',
        sections: {
            musicSheets: musicSheets as unknown as readonly DeepReadonly<
                LocalPlaylistTransferItem
            >[],
            ...(installed.length > 0
                ? {
                      plugins: {
                          installed,
                          subscriptions: [],
                          alternatives: [],
                      },
                  }
                : {}),
        },
        invalidEntries: {
            playlists: 0,
            music: invalidMusic,
            starredPlaylists: 0,
            starredMusic: 0,
        },
    };
}

/** 把 kumone 原名解析成当前已装插件的 platform；已是已装原名则原样返回；没装对应插件返回 undefined */
export function resolveKumonePlatform(raw: string | undefined): string | undefined {
    if (typeof raw !== 'string' || !raw) return undefined;
    const r = buildResolver();
    if (r.installedByNorm.has(norm(raw))) return raw;
    const family = familyOf(raw);
    if (!family || family === 'local') return undefined;
    return r.familyToInstalled.get(family) ?? (family === 'netease' ? BUILTIN_NETEASE : undefined);
}

export interface KumoneRepairResult {
    /** 实际改写的歌单数 */
    playlists: number;
    /** 检查过的条目数 */
    checked: number;
    /** 改写的条目数 */
    repaired: number;
    /** 仍是 kumone 原名但找不到对应已装插件的条目数 */
    unresolved: number;
    /** 原名 → 已装插件 platform → 条数（自证用） */
    mapping: Array<{ from: string; to: string; count: number }>;
}

/**
 * 修复「以前已经导入过」的歌曲：kumone 原名（b站-ios / 网易音乐 …）留在
 * MusicItem.platform 里，路由只认已装插件声明的 platform，所以仍然拿不到源。
 * 重新导入会因 platform+id 去重直接跳过旧条目——必须就地改掉旧条目的 platform。
 * 除 platform 外所有字段（bvid / 320hash / songmid / albumId …）一律原样保留。
 */
export async function repairKumoneImportedPlatforms(): Promise<KumoneRepairResult> {
    const resolver = buildResolver();
    const result: KumoneRepairResult = {
        playlists: 0,
        checked: 0,
        repaired: 0,
        unresolved: 0,
        mapping: [],
    };
    const mappingMap = new Map<string, { from: string; to: string; count: number }>();
    for (const summary of playlist.getLocalPlaylists()) {
        let detail;
        try {
            detail = await playlist.loadLocalPlaylist(summary.id);
        } catch {
            continue;
        }
        if (!detail) {
            continue;
        }
        let changed = false;
        const fixed: MusicItem[] = detail.musicList.map(item => {
            result.checked += 1;
            const raw = item?.platform;
            if (typeof raw !== 'string') {
                return item;
            }
            // 已经是已装插件原名：不动
            if (resolver.installedByNorm.has(norm(raw))) {
                return item;
            }
            const family = familyOf(raw);
            if (!family || family === 'local') {
                return item;
            }
            const target =
                resolver.familyToInstalled.get(family) ??
                (family === 'netease' ? BUILTIN_NETEASE : undefined);
            if (!target) {
                result.unresolved += 1;
                return item;
            }
            changed = true;
            result.repaired += 1;
            const key = `${raw}\u0001${target}`;
            const row = mappingMap.get(key);
            if (row) {
                row.count += 1;
            } else {
                mappingMap.set(key, { from: raw, to: target, count: 1 });
            }
            return { ...item, platform: target } as MusicItem;
        });
        if (changed) {
            await playlist.setLocalPlaylistMusic(summary.id, fixed);
            result.playlists += 1;
        }
    }
    result.mapping = [...mappingMap.values()].sort((a, b) => b.count - a.count);
    return result;
}