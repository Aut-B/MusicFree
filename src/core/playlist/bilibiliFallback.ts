/**
 * B站直取兜底：插件 getMediaSource 在接口异常时崩溃（实锤：`Cannot read property
 * 'cid' of undefined`），本模块自己走 B站公开接口 BV→cid→playurl，拿到可用音频直链，
 * 写进 item.source[standard]，播放器在插件失败后会用内嵌音源直接播。
 * 只做最稳的路径：view 拿 cid，playurl 拿 dash 音频，带 Referer/UA，国内可达。
 */
import type { MediaSource, MusicItem } from '@/types/music';

const BV_UA =
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const BV_REFERER = 'https://www.bilibili.com/';

export interface BilibiliResolve {
    source?: MediaSource;
    reason: string;
}

function bvidOf(item: MusicItem): string | undefined {
    const candidates = [item.id, (item as any).bvid, (item as any).vid];
    for (const c of candidates) {
        if (typeof c === 'string' && /^BV[0-9A-Za-z]{8,10}$/.test(c)) {
            return c;
        }
        if (typeof c === 'string' && c.length >= 8) {
            // 只认形如 BV 的；其它不猜
            return undefined;
        }
    }
    return undefined;
}

async function getJson(
    url: string,
    timeoutMs: number,
): Promise<{ ok: true; data: any } | { ok: false; reason: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method: 'GET',
            headers: {
                'User-Agent': BV_UA,
                Referer: BV_REFERER,
                Origin: BV_REFERER,
                Accept: 'application/json, text/plain, */*',
            },
            signal: controller.signal,
        });
        if (!res.ok) {
            return { ok: false, reason: `HTTP ${res.status}` };
        }
        return { ok: true, data: await res.json() };
    } catch (e: any) {
        return { ok: false, reason: `${e?.name ?? 'error'}: ${String(e?.message ?? e).slice(0, 60)}` };
    } finally {
        clearTimeout(timer);
    }
}

/** BV → view(cid) → playurl(dash 音频)，返回可用源或真实失败原因（不猜） */
export async function resolveBilibiliSource(
    item: MusicItem,
): Promise<BilibiliResolve> {
    const bvid = bvidOf(item);
    if (!bvid) {
        return { reason: '条目里没有 BV 号，无法走 B站直取' };
    }
    const view = await getJson(
        `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,
        15000,
    );
    if (!view.ok) {
        return { reason: `B站 view 接口失败：${view.reason}` };
    }
    const v = view.data ?? {};
    if (v.code !== 0) {
        return {
            reason: `B站 view 返回 code=${v.code} msg=${v.message ?? '无'}（该视频可能已删除/需登录/风控）`,
        };
    }
    const data = v.data;
    if (!data || typeof data.cid !== 'number') {
        return { reason: `B站 view 未返回 cid（data=${JSON.stringify(v).slice(0, 60)}）` };
    }
    const cid = data.cid;
    const play = await getJson(
        `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=16&platform=html5`,
        20000,
    );
    if (!play.ok) {
        return { reason: `B站 playurl 失败：${play.reason}` };
    }
    const p = play.data ?? {};
    if (p.code !== 0) {
        return { reason: `B站 playurl 返回 code=${p.code} msg=${p.message ?? '无'}` };
    }
    const dash = p.data?.dash;
    let url: string | undefined;
    let via = 'dash';
    if (dash && Array.isArray(dash.audio) && dash.audio.length) {
        // 选带宽最大的音频
        const audio = dash.audio.slice().sort((a, b) => Number(b.bandwidth ?? 0) - Number(a.bandwidth ?? 0))[0];
        url = audio?.baseUrl || audio?.base_url;
    } else if (Array.isArray(p.data?.durl) && p.data.durl.length) {
        // 2026-12 实测：fnval=16&platform=html5 不再返回 dash.audio，改回 durl（mp4，含音轨）
        url = p.data.durl[0]?.url;
        via = 'durl';
    }
    if (!url) {
        return { reason: 'B站 playurl 没有可用音频地址（无 dash.audio 也无 durl）' };
    }
    return {
        reason: `B站直取成功（BV=${bvid} cid=${cid} ${via}）`,
        source: {
            url,
            headers: {
                'User-Agent': BV_UA,
                Referer: BV_REFERER,
                Origin: BV_REFERER,
            },
            userAgent: BV_UA,
            quality: 'standard',
            maxAge: 300,
        },
    };
}
