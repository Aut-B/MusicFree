/**
 * 启动序列：装配 container，再执行 pluginManager 和 player 的 setup
 * 同步装配与主题恢复在首次渲染前完成；异步 setup 不阻塞首屏，插件列表由 pluginsAtom 反应式更新
 */
import { showToast } from '@/components/overlay';
import { appWidget } from '@/core/appWidget';
import { audioEffect } from '@/core/audioEffect';
import { cast } from '@/core/cast';
import { download, downloadFileNameOf } from '@/core/download';
import { floatingLyric } from '@/core/floatingLyric';
import { history } from '@/core/history';
import { localMusic, migrateLegacyDownloads } from '@/core/localMusic';
import { lyric } from '@/core/lyric';
import { mediaLibrary } from '@/core/mediaLibrary';
import { mediaMeta } from '@/core/mediaMeta';
import { player } from '@/core/player';
import { playlist } from '@/core/playlist';
import { pluginManager } from '@/core/plugin';
import { sessionLyric } from '@/core/sessionLyric';
import { sleepTimer } from '@/core/sleepTimer';
import { t } from '@/i18n';
import { isLocalPlatform } from '@/utils/media';
import { exists, mkdir, readFile, writeFile } from '@dr.pogodin/react-native-fs';
import { NETEASE_PLUGIN_SOURCE } from '@/core/plugin/builtinNeteaseSource';
import { DOUYIN_PLUGIN_SOURCE } from '@/core/plugin/builtinDouyinSource';
import { basePath } from '@/infra/paths';
import {
    installedPlatformCatalog,
    repairKumoneImportedPlatforms,
    resolveKumonePlatform,
} from '@/core/playlist/importKumoneBackup';
import {
    persistChanges,
    tryAutoSourceFallback,
} from '@/core/playlist/changeSource';
import { Platform } from 'react-native';

import { assembleContainer } from '../container';

import { subscribeCastNotices } from './castNotices';
import { syncCustomNotificationButtons } from './customNotificationButtons';
import { activateDeepLinkHandling, captureDeepLinks } from './deepLinkHandler';
import { installErrorHandlers } from './errorHandlers';
import {
    subscribeFloatingLyricRequests,
    syncFloatingLyricLabels,
} from './floatingLyricHandlers';
import { restoreLocale } from './locale';
import { activateTheme } from './theme';

import type { PlayerErrorCode } from '@/core/player';
import type { PlainKey } from '@/i18n';

/** 需要向用户 toast 的播放错误码 → 文案 key；未列入的 code 不弹（内部 / 非用户可感知） */
const PLAYBACK_ERROR_TOAST: Partial<Record<PlayerErrorCode, PlainKey>> = {
    invalidItem: 'feedback.playback.invalidItem',
    cellularBlocked: 'feedback.playback.cellularBlocked',
    // 拉源失败 sourceUnavailable：在线平台暂不提示（渠道仍上报，待合适 UI 再定）；本地平台见 subscribeError
};

/** 从内置插件源码解析版本号：优先首行 `// builtin-version: x.y.z` 标记，回退 `version: 'x.y.z'` 字段 */
function parseBuiltinPluginVersion(source: string): number[] | null {
    const m =
        source.match(/builtin-version:\s*([0-9]+(?:\.[0-9]+)*)/) ??
        source.match(/\bversion:\s*['"]([0-9]+(?:\.[0-9]+)*)['"]/);
    if (!m) {
        return null;
    }
    return m[1].split('.').map(n => Number(n));
}

/** a 是否比 b 新（缺位按 0 比较） */
function isNewerVersion(a: number[], b: number[]): boolean {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const x = a[i] ?? 0;
        const y = b[i] ?? 0;
        if (x !== y) {
            return x > y;
        }
    }
    return false;
}

/** 启动首步：由 index.js 调；同步装配 + 异步启动，不 await 于渲染 */
/**
 * 内置网易云插件：首次启动把 app 资产里的插件 JS 拷进 plugins/，随后 pluginManager.setup 会像普通插件加载（车机不挂 VPN 也能用）。
 * 返回本次实际写入的固定名文件名（供 setup 后强制重建注册表快照：覆盖装首启即生效，不用手动重启）。
 */
async function seedBuiltinPlugins(): Promise<string[]> {
    if (Platform.OS !== 'android') {
        return [];
    }
    const written: string[] = [];
    const dir = `${basePath}/plugins`;
    const dest = `${dir}/netease-plugin.js`;
    try {
        if (!(await exists(dir))) {
            await mkdir(dir);
        }
        if (!(await exists(dest))) {
            // 用内联源码 writeFile 写入：不依赖 copyFileAssets（该 API 在部分 fs fork 上缺失/失败，
            // 曾导致真机插件列表里没有网易云）。写入后 pluginManager.setup 的 reconcile 会编译注册它。
            await writeFile(dest, NETEASE_PLUGIN_SOURCE, 'utf8');
            written.push('netease-plugin.js');
        }
        const douyinDest = `${dir}/douyin-plugin.js`;
        // 内置抖音插件随包升级：老用户覆盖装后旧文件仍在，只在不存在时写会永远停在旧版本
        // （400913 实测：不卸载插件就停在 0.2.2）。按版本号比较：内置更高才覆盖写；
        // 读不到 / 解析不出版本按保守覆盖处理；已相同或更高则跳过。
        let shouldWriteDouyin = true;
        if (await exists(douyinDest)) {
            try {
                const installedSource = await readFile(douyinDest, 'utf8');
                const installedVer = parseBuiltinPluginVersion(installedSource);
                const builtinVer = parseBuiltinPluginVersion(DOUYIN_PLUGIN_SOURCE);
                if (
                    installedVer &&
                    builtinVer &&
                    !isNewerVersion(builtinVer, installedVer)
                ) {
                    shouldWriteDouyin = false;
                }
            } catch {
                shouldWriteDouyin = true;
            }
        }
        if (shouldWriteDouyin) {
            await writeFile(douyinDest, DOUYIN_PLUGIN_SOURCE, 'utf8');
            written.push('douyin-plugin.js');
        }
    } catch {
        // 自装失败不阻断启动
    }
    return written;
}

export async function bootstrap(): Promise<void> {
    assembleContainer();
    // 紧跟装配：errorLog 此时才存在。更早的模块求值期异常本就不是 JS 处理器能接住的
    installErrorHandlers();
    // 首个 await 前同步恢复主题并建立订阅，避免首屏先画默认主题；文件对账由内部后台启动
    activateTheme();
    captureDeepLinks();
    // 定时关闭：只注册内存订阅（不依赖 player.setup），故紧跟装配——
    // 首个 await 后用户已可能触发定时，此时订阅必须已建立，否则等待态无人收口
    sleepTimer.setup();
    try {
        // 语言排在最前：后续步骤的 toast 与首屏文案都按用户所选语言呈现
        restoreLocale();
    } catch {
        // 存储异常不拖垮启动：保持默认语言
    }
    // 播放失败按需弹提示（并非所有错误码都提示用户）；app 生命周期常驻订阅
    // 同一首歌只归族重试一次，防止插件确实取不到源时无限重播
    const retriedAfterRepair = new Set<string>();
    player.subscribeError(error => {
        // 本地曲拉不到源：文件在上次扫描后被移动 / 删除（库里还记着旧路径），或格式不支持 / 文件损坏
        const messageKey =
            error.code === 'sourceUnavailable' &&
            isLocalPlatform(error.item.platform)
                ? 'feedback.playback.localFileUnavailable'
                : PLAYBACK_ERROR_TOAST[error.code];
        if (messageKey) {
            showToast(t(messageKey), { type: 'error' });
        }
        // 在线音源拿不到流：不静默跳过，明确告诉用户在换源/跳过（用户要求的「正在用/已切换/已跳过」提示）
        if (error.code === 'sourceUnavailable' && !isLocalPlatform(error.item.platform)) {
            const platform = error.item.platform;
            const id = error.item.id;
            // 拆成两条：之前一条 Toast 太长，第二行「已装插件列表」在通知栏被截断，
            // 用户无从判断到底有没有装 B站插件。
            showToast(`「${platform}」拿不到源 · id=${id}`, { type: 'error' });
            try {
                showToast(`已装插件platform：[${installedPlatformCatalog().join(',')}]`, {
                    type: 'info',
                });
            } catch {}
            // 播放失败当场兜底：先按名字归族，再在同族已装插件间逐个试取源；
            // 截图已证明「platform=bilibili 且插件已装」仍会失败，光改名字不够。
            const key = `${platform}\u0001${id}`;
            if (retriedAfterRepair.has(key)) return;
            retriedAfterRepair.add(key);
            void (async () => {
                const fallback = await tryAutoSourceFallback(error.item);
                // 每个候选/每条通路单独一条 Toast，长结果不再被通知栏截断
                for (const detail of fallback.details.slice(0, 6)) {
                    showToast(`同族兜底 ${detail}`, {
                        type: fallback.next && detail.startsWith('→') ? 'success' : 'info',
                    });
                }
                if (fallback.next) {
                    try {
                        await persistChanges(new Map([[key, fallback.next]]));
                    } catch {
                        // 落库失败不该挡住立刻播放兜底源
                    }
                    try {
                        await player.removeFromQueue(error.item);
                    } catch {}
                    await player.play(fallback.next);
                }
            })().catch(() => {});
        }
    });
    player.subscribePlaybackStarted(item => history.add(item));

    try {
        // 歌单启动迁移：读 legacy LocalSheet.* → 写干净 Playlist.*（setup 恒 resolve、独立于插件/播放器）
        await playlist.setup();
    } catch {
        // 隔离意外异常，不拖垮后续启动步骤
    }
    const seededBuiltinFiles = await seedBuiltinPlugins();
    try {
        await pluginManager.setup();
    } catch {
        // setup 失败不挡启动：列表为空，用户可重试；下轮启动再对账
    }
    // 内置插件首启保险：按文件内容强制重建内置抖音插件的注册表快照，不等对账的 hash 比较 /
    // 平台冲突判定（旧记录被引用或哈希名重复时常规刷新可能被挡住，实测原版线要重启一次才变 0.2.7）。
    // 抖音插件固定名文件每次都重建（37KB，6S 上开销很小）；网易云只在本次新写入时重建（源码 200KB+，不每次编译）；
    // 只碰固定名内置文件、该平台已有更高版本记录（用户自装高版本）时跳过，不降级。
    const builtinToRefresh = Array.from(
        new Set([...seededBuiltinFiles, 'douyin-plugin.js']),
    );
    try {
        await pluginManager.refreshBuiltinPlugins(builtinToRefresh);
    } catch {
        // 重建失败不挡启动：常规对账路径仍在，下轮启动会再刷
    }
    // 每次启动都检查已导入歌单里的 kumone 原名（不再依赖「首启一次」标记——
    // 覆盖安装时标记位可能已经存在，导致 400902 的自动修根本没跑）。
    try {
        const r = await repairKumoneImportedPlatforms();
        if (r.repaired > 0) {
            showToast(`已自动修复 ${r.repaired} 首的平台映射`, { type: 'info' });
        }
    } catch {
        // 修复失败不挡启动，手动入口可重试
    }
    try {
        // 插件就绪后启动 player；会话恢复的自动续播依赖插件解析音源
        await player.setup();
    } catch {
        // player setup 失败不阻塞启动；会话恢复失败时保持空播放态
    }
    // 会话恢复的队列是启动时从持久化快照读的，可能是修复前的旧 platform；
    // 同步修一遍，避免歌单已修好但队列里那条仍是「b站-ios」。
    try {
        const queue = player.getQueue();
        const current = player.getCurrentMusic();
        const fixed = queue.map(m => {
            const target = resolveKumonePlatform(m.platform);
            return target && target !== m.platform ? { ...m, platform: target } : m;
        });
        if (fixed.some((m, i) => m !== queue[i]) && current) {
            const currentTarget = resolveKumonePlatform(current.platform);
            const nextCurrent =
                currentTarget && currentTarget !== current.platform
                    ? { ...current, platform: currentTarget }
                    : current;
            await player.replaceQueueAndPlay(nextCurrent, fixed);
        }
    } catch {
        // 队列修复失败不影响启动；播放失败时还有当场归族重试兜底
    }
    activateDeepLinkHandling();
    // 音效：原生音效链挂在播放引擎上（player.setup 内建），故放其后；迁移旧均衡器配置 + 把持久选择同步给原生
    // 不 await：读回选择是同步的，包索引与引擎探测在后台完成，不拖后面的歌词等模块
    audioEffect.setup().catch(() => {
        // 原生缺失等意外：可用性置 false，入口自动隐藏
    });
    // 歌词管理器：订阅切歌 / 进度；放 player.setup 后，好让 subscribeCurrentMusic 回放到已恢复的当前歌
    lyric.setup();
    try {
        // 桌面歌词：放最后，让当前歌 / 歌词内容订阅回放到已恢复态；Android-only，内部按平台守卫
        // 文案先于 setup 推入：浮层是原生视图，自己不认识任何用户可见文案
        syncFloatingLyricLabels();
        floatingLyric.setup();
        // 订阅 core 的 UI 请求事件（设置键打开面板 / 无权限引导授权 / 回正在播放页）；随进程存活
        subscribeFloatingLyricRequests();
    } catch (e) {
        // 启动失败（如 Android 缺原生模块）：dev 下抛出暴露配置错误，生产静默不拖垮启动
        if (__DEV__) {
            throw e;
        }
    }
    // 车机与蓝牙：歌词放在歌词管理器之后（切歌时要晚于它清掉旧内容）；浏览树放在会话恢复之后，
    // 首份快照即是恢复后的队列。投放只镜像原生状态，不依赖播放器。均 Android-only，内部按平台守卫；互不牵连
    for (const start of [
        () => sessionLyric.setup(),
        () => mediaLibrary.setup(),
        () => {
            cast.setup();
            subscribeCastNotices();
        },
    ]) {
        try {
            start();
        } catch (e) {
            // 启动失败（如 Android 缺原生模块）：dev 下抛出暴露配置错误，生产静默不拖垮启动
            if (__DEV__) {
                throw e;
            }
        }
    }
    // 通知栏自定义按钮（收藏 / 桌面歌词）：放桌面歌词之后，好让歌词按钮态读到已恢复的配置
    syncCustomNotificationButtons();
    // 桌面小部件歌词卡：订阅歌词内容（放 lyric.setup 之后，订阅即回放当前句）；Android-only，内部按平台守卫
    appWidget.setup();
    // 下载：初始化引擎 + 清上次进程残留的 `.part`
    // 放最后：它要扫盘，不该拖住前面那些用户能直接感知的初始化；内部恒 resolve
    await download.setup();
    // 0.x 旧下载迁成新版下载并入库：要用到已就绪的下载目录；不 await，纯后台
    migrateLegacyDownloads({
        localMusic,
        mediaMeta,
        downloadDir: download.getDownloadDir(),
        downloadFileNameOf,
        hasPluginPlatform: platform =>
            pluginManager.getByPlatform(platform) !== undefined,
    }).catch(() => undefined);

    // 插件自动更新：开关开且距上次满一天才跑，全程静默；不 await，纯后台（内部恒 resolve）
    pluginManager.autoUpdate();
}
