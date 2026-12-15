/**
 * 从 kumone 备份（KumoneBackup.json）导入歌单到 MusicFree 本地歌单。
 * 结构：{ musicSheets: [{ title, musicList: [{ platform, name|title, artist, album, picUrl|artwork,
 *   durationMS|duration, id|bvid|aid|vid|320hash|songmid|albummid, $sortIndex }] }], plugins?: [] }
 * 只做解析 + 建歌单 + 批量加歌，不改歌单核心；分批 + 进度回调，避免卡 UI。
 */
import type { MusicItem } from '@/types/music';
import { playlist } from '@/core/playlist';

export interface KumoneImportSkipped {
    /** 跳过原因 → 条数 */
    reasons: Record<string, number>;
    total: number;
}

export interface KumoneImportResult {
    createdPlaylists: number;
    totalSongs: number;
    added: number;
    skipped: KumoneImportSkipped;
}

type AnyRec = Record<string, any>;

const NETEASE_PLATFORM = '网易云音乐'; // 内置网易云插件声明的 platform（网易系统一走它=pyncmd）

const PLATFORM_MAP: Record<string, string> = {
    网易音乐: NETEASE_PLATFORM,
    网易云音乐: NETEASE_PLATFORM,
    网易云电台: NETEASE_PLATFORM,
    元力wy: NETEASE_PLATFORM,
    元力KW: 'kw',
    元力QQ: 'qq',
    'b站-ios': 'bilibili',
    bilibili: 'bilibili',
    douyin: 'dy',
    tiktok: 'tt',
};

function inferPlatform(song: AnyRec): string | undefined {
    const p = typeof song.platform === 'string' ? song.platform : '';
    if (p && PLATFORM_MAP[p]) {
        return PLATFORM_MAP[p];
    }
    if (p) {
        return p;
    }
    if (song.bvid || song.aid) {
        return 'bilibili';
    }
    if (song.vid && (song.artwork || song.url)) {
        return 'tt';
    }
    if (song['320hash'] || song.songmid) {
        return 'kw';
    }
    if (song.albummid) {
        return 'qq';
    }
    return undefined;
}

function songId(song: AnyRec, platform: string | undefined): string | undefined {
    const raw =
        song.id ?? song.bvid ?? song.aid ?? song.vid ?? song['320hash'] ?? song.songmid ?? song.albummid;
    if (raw === undefined || raw === null || raw === '') {
        return undefined;
    }
    return String(raw);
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

export function mapKumoneSong(song: AnyRec): { item?: MusicItem; reason?: string } {
    const platform = inferPlatform(song);
    const id = songId(song, platform);
    const title = (song.name ?? song.title ?? '').toString().trim();
    if (!platform) {
        return { reason: 'unknown-platform' };
    }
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
        artist: (song.artist ?? song.artists ?? '').toString(),
        album: (song.album ?? '').toString(),
        artwork: (song.picUrl ?? song.artwork ?? '').toString(),
        duration: toSeconds(song),
    };
    return { item };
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

    const result: KumoneImportResult = {
        createdPlaylists: 0,
        totalSongs: 0,
        added: 0,
        skipped: { reasons: {}, total: 0 },
    };
    let done = 0;
    const grandTotal = sheets.reduce((sum, s) => sum + (Array.isArray(s.musicList) ? s.musicList.length : 0), 0);

    for (const sheet of sheets) {
        const title = (sheet.title ?? sheet.name ?? '未命名歌单').toString();
        const list: AnyRec[] = Array.isArray(sheet.musicList) ? sheet.musicList.slice() : [];
        // 按 $sortIndex 保序（无该字段的保持原序）
        list.sort((a, b) => {
            const sa = typeof a.$sortIndex === 'number' ? a.$sortIndex : Number.MAX_SAFE_INTEGER;
            const sb = typeof b.$sortIndex === 'number' ? b.$sortIndex : Number.MAX_SAFE_INTEGER;
            return sa - sb;
        });

        const items: MusicItem[] = [];
        for (const song of list) {
            result.totalSongs += 1;
            const { item, reason } = mapKumoneSong(song);
            if (item) {
                items.push(item);
            } else {
                const key = reason ?? 'unknown';
                result.skipped.reasons[key] = (result.skipped.reasons[key] ?? 0) + 1;
                result.skipped.total += 1;
            }
        }

        const playlistId = await playlist.createLocalPlaylist({ title });
        result.createdPlaylists += 1;

        for (const part of chunk(items, 200)) {
            const addResult = await playlist.addMusicToLocalPlaylist(playlistId, part);
            result.added += addResult.added ?? part.length;
            done += part.length;
            onProgress?.(done, grandTotal, title);
        }
    }

    return result;
}