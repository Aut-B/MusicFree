/**
 * 从 kumone 备份（KumoneBackup.json）导入歌单。
 * 关键：MusicFree 靠 MusicItem.platform **精确等于**已装插件声明的 platform 才路由；
 * kumone 的平台名和我们插件名不一致，所以这里**先枚举已装插件的真实 platform**，
 * 再按别名组把 kumone 的 platform/kind 映射到那个真实字符串。映射不到就保留原名并计入报告。
 *
 * kumone 结构：{ plugins:[{srcUrl}], musicSheets:[{ title, musicList:[...] }] }
 * 歌曲两种：kind="netease"（无 platform，仅网易 id/name/picUrl/durationMS/artistId/albumId）
 *          kind="plugin"（带 platform，按平台取 id）
 */
import type { MusicItem } from '@/types/music';
import { playlist } from '@/core/playlist';
import { pluginManager } from '@/core/plugin';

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
    skipped: KumoneImportSkipped;
    /** 未匹配到已装插件的平台名 → 条数（提示用户装该 srcUrl 插件） */
    unmatchedPlatforms: Record<string, number>;
}

type AnyRec = Record<string, any>;

const BUILTIN_NETEASE = '网易云音乐'; // 内置网易云(pyncmd)插件声明的 platform

/** 别名组：kumone 名/kind/常见别名 → 归一化族 */
const FAMILY_ALIASES: Record<string, string[]> = {
    netease: ['netease', '网易音乐', '网易云音乐', '网易云电台', '元力wy', 'wy'],
    bilibili: ['b站-ios', 'bilibili', 'b站', 'bili', '哔哩哔哩'],
    kw: ['元力kw', 'kw', '酷我'],
    qq: ['元力qq', 'qq', 'qq音乐'],
    kg: ['元力kg', 'kg', '酷狗'],
    douyin: ['douyin', 'dy', '抖音'],
    tiktok: ['tiktok', 'tt'],
    xiaowo: ['小蜗音乐', 'xiaowo'],
    local: ['本地', 'local'],
};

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

/** 归一化的"平台 → kumone 原始键"记录，用于报告未匹配 */
interface Resolver {
    installed: string[];
    /** 已装 platform 归一化 → 原始字符串 */
    installedByNorm: Map<string, string>;
    familyToInstalled: Map<string, string>;
}

function buildResolver(): Resolver {
    const installed = pluginManager.getOrder();
    const installedByNorm = new Map<string, string>();
    installed.forEach(p => installedByNorm.set(norm(p), p));
    const familyToInstalled = new Map<string, string>();
    for (const [family, aliases] of Object.entries(FAMILY_ALIASES)) {
        // 优先内置网易云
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
    return { installed, installedByNorm, familyToInstalled };
}

interface Resolved {
    platform?: string;
    family?: string;
    originalKey?: string;
}

function resolvePlatform(song: AnyRec, r: Resolver): Resolved {
    const rawPlatform = typeof song.platform === 'string' ? song.platform : undefined;
    const kind = typeof song.kind === 'string' ? song.kind : undefined;
    const key = rawPlatform ?? (kind === 'netease' ? 'netease' : undefined);
    if (!key) {
        return {};
    }
    const family = familyOf(key);
    // 1) 已装插件里有 platform 精确/归一化等于原名的，直接用原名
    const exact = r.installedByNorm.get(norm(key));
    if (exact) {
        return { platform: exact, family: family ?? familyOf(exact), originalKey: key };
    }
    // 2) 按族映射到已装插件真实 platform
    if (family) {
        const installed = r.familyToInstalled.get(family);
        if (installed) {
            return { platform: installed, family, originalKey: key };
        }
        if (family === 'netease') {
            // 内置网易云理论上必在；兜底用它
            return { platform: BUILTIN_NETEASE, family, originalKey: key };
        }
    }
    // 3) 映射不到：保留原名（便于报告）
    return { platform: key, family, originalKey: key };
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

export function mapKumoneSong(song: AnyRec, r: Resolver): { item?: MusicItem; reason?: string; unmatched?: string } {
    const resolved = resolvePlatform(song, r);
    const { platform, family, originalKey } = resolved;
    if (!platform) {
        return { reason: 'unknown-platform' };
    }
    const id = songId(song, family);
    const title = (song.name ?? song.title ?? '').toString().trim();
    if (!id) {
        return { reason: 'missing-id' };
    }
    if (!title) {
        return { reason: 'missing-title' };
    }
    const item: MusicItem = {
        platform,
        id,
        title,
        artist: (song.artist ?? '').toString(),
        album: (song.album ?? '').toString(),
        artwork: (song.picUrl ?? song.artwork ?? '').toString(),
        duration: toSeconds(song),
    };
    const unmatched = family && !resolveMatchedInstalled(resolved) ? originalKey : undefined;
    return { item, unmatched };
}

function resolveMatchedInstalled(resolved: Resolved): boolean {
    if (!resolved.platform) {
        return false;
    }
    if (resolved.family === 'netease' && resolved.platform === BUILTIN_NETEASE) {
        // 内置算已匹配（兜底）
        return true;
    }
    return norm(resolved.platform) === norm(resolved.originalKey ?? '') ||
        (resolved.family !== undefined && resolved.platform !== resolved.originalKey);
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
    const result: KumoneImportResult = {
        createdPlaylists: 0,
        reusedPlaylists: 0,
        totalSongs: 0,
        added: 0,
        duplicates: 0,
        invalid: 0,
        skipped: { reasons: {}, total: 0 },
        unmatchedPlatforms: {},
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
            const { item, reason, unmatched } = mapKumoneSong(song, resolver);
            if (item) {
                items.push(item);
                if (unmatched) {
                    result.unmatchedPlatforms[unmatched] =
                        (result.unmatchedPlatforms[unmatched] ?? 0) + 1;
                }
            } else {
                const key = reason ?? 'unknown';
                result.skipped.reasons[key] = (result.skipped.reasons[key] ?? 0) + 1;
                result.skipped.total += 1;
            }
        }

        // 幂等：同名歌单已存在则复用，不重复建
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

    return result;
}