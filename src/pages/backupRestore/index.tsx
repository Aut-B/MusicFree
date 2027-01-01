import { useNavigation, usePreventRemove } from '@react-navigation/native';
import { useAtomValue } from 'jotai';
import { ScrollView, StyleSheet, View } from 'react-native';

import { AppBar } from '@/components/layout/AppBar';
import { PaperPane } from '@/components/layout/PaperPane';
import { Screen } from '@/components/layout/Screen';
import { showToast } from '@/components/overlay';
import { Button } from '@/components/ui/Button';
import { ListItem } from '@/components/ui/ListItem';
import { Section } from '@/components/ui/Section';
import { Spinner } from '@/components/ui/Spinner';
import { Text } from '@/components/ui/Text';
import { useConfig } from '@/core/config';
import { layout, space } from '@/design';
import { useBackAction } from '@/hooks/useBackAction';
import { useContentColumn } from '@/hooks/useContentColumn';
import { useT, type PlainKey } from '@/i18n';
import { httpHostOf } from '@/utils/url';
import { showActionSheetPanel } from '@/widgets/overlays/ActionSheetPanel';
import { showBackupExportPanel } from '@/widgets/overlays/BackupExportPanel';
import { showRestoreConfirmPanel } from '@/widgets/overlays/RestoreConfirmPanel';
import { showWebdavConnectionPanel } from '@/widgets/overlays/WebdavConnectionPanel';

import { useExportBackup } from './hooks/useExportBackup';
import {
    useParseBackupSource,
    type RestoreSource,
} from './hooks/useParseBackupSource';
import { useRestoreBackup } from './hooks/useRestoreBackup';
import { pickTextFile } from '@/infra/documentPicker';
import { isNetworkUnavailable } from '@/infra/network';
import { importKumoneBackup, repairKumoneImportedPlatforms } from '@/core/playlist/importKumoneBackup';
import { createClient } from 'webdav';
import { backup, normalizeWebdavUrl } from '@/core/backup';
import { pluginManager } from '@/core/plugin';
import { showAlertDialog } from '@/widgets/overlays/AlertDialog';
import {
    backupCancellableAtom,
    backupOpAtom,
    cancelBackupOp,
    type BackupOp,
} from './store';

/** 进行中横幅的文案：每项耗时操作各说各的，不用一句笼统的「请稍候」 */
const BUSY_LABEL_KEYS: Record<BackupOp, PlainKey> = {
    exporting: 'backupRestore.export.exporting',
    reading: 'backupRestore.restore.reading',
    restoring: 'backupRestore.restore.restoring',
};

/** 车机无 VPN：raw.githubusercontent 的插件地址换到国内可直达的 gitee 镜像 */
function domesticPluginUrl(srcUrl: string): string {
    const u = srcUrl.trim();
    const m = u.match(
        /^https?:\/\/raw\.githubusercontent\.com\/maotoumao\/MusicFreePlugins\/(.+)$/i,
    );
    if (m) {
        return `https://gitee.com/maotoumao/MusicFreePlugins/raw/${m[1]}`;
    }
    return u;
}

/** 车机等无外网设备的离线兜底指引：WebDAV 走不通时告诉用户怎么用 JSON 搬运歌单 */
const OFFLINE_GUIDE_TITLE = '当前设备没有外网，WebDAV 连不上';
const OFFLINE_GUIDE_MESSAGE =
    'WebDAV 需要联网才能同步。没有外网请走离线 JSON：\n' +
    '1. 在有网的手机/电脑上打开 MusicFree → 备份与恢复 → 备份 → 选择「保存到下载」，得到 MusicFreeBackup_*.json；\n' +
    '2. 用 U 盘或文件把这份 JSON 拷到车机；\n' +
    '3. 车机打开 MusicFree → 备份与恢复 → 恢复备份 → 从文件恢复 → 选这份 JSON。\n' +
    '（kumone 的 KumoneBackup.json 走「从 kumone 备份导入」）';

/** 离线兜底提示：只在确认无网络时弹，给用户直接可照做的步骤 */
async function showOfflineGuide(): Promise<void> {
    await showAlertDialog({
        title: OFFLINE_GUIDE_TITLE,
        message: OFFLINE_GUIDE_MESSAGE,
    });
}

/** 在线导入 kumone 备份后：备份里给了 srcUrl 的缺插件，走在线安装（逐个别，失败只记名） */
async function syncMissingPluginsOnline(
    missing: readonly { platform: string; srcUrl?: string }[],
): Promise<{ ok: number; failed: string[] }> {
    let ok = 0;
    const failed: string[] = [];
    for (const m of missing) {
        if (!m.srcUrl) {
            failed.push(`${m.platform}（无地址）`);
            continue;
        }
        try {
            const results = await pluginManager.installFromUrl(
                domesticPluginUrl(m.srcUrl),
            );
            if (results.some(r => r.ok)) {
                ok += 1;
            } else {
                failed.push(m.platform);
            }
        } catch {
            failed.push(m.platform);
        }
    }
    return { ok, failed };
}

/** 恢复来源清单：顺序即入口排列顺序 */
const RESTORE_SOURCES: readonly {
    source: RestoreSource;
    labelKey:
        | 'backupRestore.restore.fromFile'
        | 'backupRestore.restore.fromWebdav'
        | 'backupRestore.restore.fromUrl';
}[] = [
    { source: 'file', labelKey: 'backupRestore.restore.fromFile' },
    { source: 'webdav', labelKey: 'backupRestore.restore.fromWebdav' },
    { source: 'url', labelKey: 'backupRestore.restore.fromUrl' },
];

/**
 * 备份与恢复页：低频、涉及数据安全的工具页
 * 先让用户表达「要干什么」，再问「走哪条路」，不把传输渠道摊成平行入口
 */
export default function BackupRestoreScreen() {
    const t = useT();
    const back = useBackAction();
    const exportTo = useExportBackup();
    const parseFrom = useParseBackupSource();
    const restore = useRestoreBackup();
    const navigation = useNavigation();
    const op = useAtomValue(backupOpAtom);
    const cancellable = useAtomValue(backupCancellableAtom);
    // 只拿主机名：地址可能内嵌凭据或查询令牌，不能原样常驻在列表里
    const webdavHost = httpHostOf(useConfig('webdav.url') ?? '');
  // 与 core/backup 的 #webdavCredentials 同口径：旧配置只填域名时也要补 /dav（坚果云否则 410）
  const webdavUrlFull = normalizeWebdavUrl(useConfig('webdav.url') ?? '');
  const webdavUser = useConfig('webdav.username') ?? '';
  const webdavPass = useConfig('webdav.password') ?? '';

    // 正在写入时不放人走：结果页由本页 push，人走了结果就无处可报
    usePreventRemove(op === 'restoring', () => {
        showToast(t('backupRestore.opInProgress'), { type: 'info' });
    });

    /** 面板收集去处与内容；选 WebDAV 但没连过服务器就先配置，配好接着导出 */
    const startExport = async () => {
        const decision = await showBackupExportPanel();
        if (!decision) {
            return;
        }
        if (
            decision.destination === 'webdav' &&
            webdavHost === undefined &&
            !(await showWebdavConnectionPanel())
        ) {
            return;
        }
        exportTo(decision);
    };

    /** 读出来先不写入，交面板复核；用户取消或读不成则原地不动 */
    const restoreFrom = async (source: RestoreSource) => {
        if (source === 'webdav') {
            if (await isNetworkUnavailable()) {
                await showOfflineGuide();
                return;
            }
        }
        if (source === 'webdav' && webdavHost === undefined) {
            if (!(await showWebdavConnectionPanel())) {
                return;
            }
        }
        const parsed = await parseFrom(source);
        if (!parsed) {
            return;
        }
        // 读取期间用户可能已经走了，别把面板弹到别人的页面上；
        // 但也不能一声不吭地把读到的结果丢掉——那正是「点了没反应」的样子
        if (!navigation.isFocused()) {
            showToast(t('backupRestore.restore.leftPage'), { type: 'info' });
            return;
        }
        // 面板只收集决定；开写前它已关闭，执行与结果都归本页
        const decision = await showRestoreConfirmPanel({ parsed });
        if (decision) {
            await restore(parsed, decision);
        }
    };

    /** 从 kumone 备份（KumoneBackup.json）导入歌单：独立入口，不走 MusicFree 备份格式 */
  const importKumone = async () => {
    const picked = await pickTextFile({
      types: ['application/json'],
      maxBytes: 30 * 1024 * 1024,
    });
    if (!picked) {
      return;
    }
    if (!picked.name.toLowerCase().endsWith('.json')) {
      showToast('请选择 kumone 导出的 KumoneBackup.json', { type: 'error' });
      return;
    }
    try {
      let lastShown = 0;
      const result = await importKumoneBackup(picked.text, (done, total, title) => {
        if (done - lastShown >= 400 || done === total) {
          lastShown = done;
          showToast(`导入中：${title} ${done}/${total}`, { type: 'info' });
        }
      });
      const skipParts = Object.entries(result.skipped.reasons)
        .map(([reason, n]) => `${reason}:${n}`)
        .join('，');
      const missing = result.missingPlugins
        .map(m => `${m.platform}:${m.count}${m.srcUrl ? `(${m.srcUrl})` : ''}`)
        .join('，');
      showToast(
        `导入完成：歌单 新建${result.createdPlaylists}/复用${result.reusedPlaylists}，歌 +${result.added}` +
          `（重复${result.duplicates}，无效${result.invalid}）` +
          (result.skipped.total > 0 ? `；跳过${result.skipped.total}（${skipParts}）` : '') +
          (missing ? `；缺插件未导入：${missing}` : ''),
        { type: 'success' },
      );
      // 平台→插件 映射对照（可核对：每首歌最终路由到哪个插件、条数）
      const mappingLines = result.mapping
        .map(m => `${m.source} → ${m.target}：${m.count}${m.installed ? '' : '（未装）'}`)
        .join('\n');
      if (mappingLines) {
        await showAlertDialog({
          title: '平台→插件 映射对照',
          message: mappingLines,
        });
      }
      if (result.missingPlugins.length) {
        await showAlertDialog({
          title: '缺插件（车机不挂 VPN 提示）',
          message: result.missingPlugins
            .map(
              m =>
                `${m.platform}：${m.count} 首\n地址：${m.srcUrl ?? '备份里没有'}\n${m.hint ?? ''}`,
            )
            .join('\n\n'),
        });
      }
    } catch (e: any) {
      showToast(`导入失败：${e?.message ?? e}`, { type: 'error' });
    }
  };

    /** 已导入过的旧条目就地改 platform（重导入会被去重跳过，必须单独修） */
    const fixImportedPlatforms = async () => {
        try {
            const r = await repairKumoneImportedPlatforms();
            showToast(
                `平台修复：检查 ${r.checked} 首，改写 ${r.repaired} 首（${r.playlists} 个歌单）` +
                  (r.unresolved > 0 ? `，未匹配插件 ${r.unresolved} 首` : ''),
                { type: r.unresolved > 0 ? 'info' : 'success' },
            );
            if (r.mapping.length) {
                await showAlertDialog({
                    title: '平台映射自证（原名 → 已装插件）',
                    message: r.mapping
                        .map(m => `${m.from} → ${m.to}：${m.count} 首`)
                        .join('\n'),
                });
            }
        } catch (e: any) {
            showToast(`平台修复失败：${e?.message ?? e}`, { type: 'error' });
        }
    };

/** WebDAV 在线推送：直接把本地歌单/备份写到 WebDAV，不落本地文件 */
  const syncPush = async () => {
    if (await isNetworkUnavailable()) {
      await showOfflineGuide();
      return;
    }
    try {
      await backup.exportBackupToWebdav();
      showToast('已推送到 WebDAV（在线，无需下载）', { type: 'success' });
    } catch (e: any) {
      showToast(`推送失败：${e?.message ?? e}`, { type: 'error' });
    }
  };

/** 在线导入：连 WebDAV → 列远端目录 → 选 JSON → 在线读取 → 导入（不落本地文件） */
  const onlineImport = async () => {
    if (await isNetworkUnavailable()) {
      await showOfflineGuide();
      return;
    }
    if (!webdavUrlFull) {
      showToast('先在 WebDAV 连接里配置地址', { type: 'error' });
      return;
    }
    const client = createClient(webdavUrlFull, {
      username: webdavUser,
      password: webdavPass,
    });
    // 在线导入也要有超时：webdav 库默认不设超时，服务器不回包会永久悬着
    const listAbort = new AbortController();
    const listTimer = setTimeout(() => listAbort.abort(), 30_000);
    let items: any[] = [];
    try {
      items = (await client.getDirectoryContents('/MusicFree', { signal: listAbort.signal })) as any[];
    } catch {
      try {
        items = (await client.getDirectoryContents('/', { signal: listAbort.signal })) as any[];
      } catch (e: any) {
        showToast(`列目录失败：${e?.message ?? e}`, { type: 'error' });
        return;
      }
    } finally {
      clearTimeout(listTimer);
    }
    const files = items.filter(
      i => i?.type === 'file' && /\.json$/i.test(i.basename ?? i.filename ?? ''),
    );
    if (!files.length) {
      showToast('远端没有 .json 备份文件', { type: 'error' });
      return;
    }
    showActionSheetPanel({
      title: '选择远端文件导入',
      items: files.map(f => ({
        label: f.basename ?? f.filename,
        onPress: () => {
          (async () => {
            try {
              const fileAbort = new AbortController();
              const fileTimer = setTimeout(() => fileAbort.abort(), 30_000);
              let text: any;
              try {
                text = await client.getFileContents(f.filename, {
                  format: 'text',
                  signal: fileAbort.signal,
                });
              } finally {
                clearTimeout(fileTimer);
              }
              const textStr = typeof text === 'string' ? text : String(text);
              // MusicFree 备份（含插件/订阅段）：走标准恢复流程，插件也会一起同步
              const musicfree = backup.parseBackup(textStr);
              if (musicfree.ok) {
                const decision = await showRestoreConfirmPanel({ parsed: musicfree });
                if (decision) await restore(musicfree, decision);
                return;
              }
              const result = await importKumoneBackup(textStr);
              const skipParts = Object.entries(result.skipped.reasons)
                .map(([r, n]) => `${r}:${n}`)
                .join('，');
              showToast(
                `在线导入完成：歌单 新建${result.createdPlaylists}/复用${result.reusedPlaylists}，歌 +${result.added}` +
                  (result.skipped.total > 0 ? `；跳过${result.skipped.total}（${skipParts}）` : ''),
                { type: 'success' },
              );
              if (result.missingPlugins.length) {
                const installable = result.missingPlugins.filter(m => m.srcUrl);
                if (installable.length) {
                  showToast(`发现 ${installable.length} 个缺插件，开始在线同步…`, {
                    type: 'info',
                  });
                  const sync = await syncMissingPluginsOnline(installable);
                  showToast(
                    `插件同步：成功 ${sync.ok}/${installable.length}` +
                      (sync.failed.length ? `，失败 ${sync.failed.join('、')}` : ''),
                    { type: sync.ok > 0 ? 'success' : 'error' },
                  );
                }
              }
            } catch (e: any) {
              showToast(`在线导入失败：${e?.message ?? e}`, { type: 'error' });
            }
          })().catch(() => {});
        },
      })),
    });
  };

const pickSource = () => {
        showActionSheetPanel({
            title: t('backupRestore.restore.source'),
            items: RESTORE_SOURCES.map(({ source, labelKey }) => ({
                label: t(labelKey),
                onPress: () => {
                    restoreFrom(source).catch(() => {});
                },
            })),
        });
    };

    // 同一时刻只会有一项在跑，用一条横幅说明当前在干什么
    // 平板：表单列限阅读宽（手机 undefined，contentContainerStyle 原样）
    const column = useContentColumn('reading');
    const busyLabel = op === null ? undefined : t(BUSY_LABEL_KEYS[op]);

    return (
        <Screen edges={['bottom']}>
            <AppBar
                title={t('backupRestore.title')}
                leading={back}
                contentWidth="reading"
            />
            {busyLabel ? (
                <View style={styles.busyBanner}>
                    <View
                        accessible
                        accessibilityRole="progressbar"
                        accessibilityLiveRegion="polite"
                        accessibilityLabel={busyLabel}
                        style={styles.busyText}
                    >
                        <Spinner size="sm" color="textSecondary" />
                        <Text size="sm" color="textSecondary">
                            {busyLabel}
                        </Text>
                    </View>
                    {/*
                     * 网络往返可能要几十分钟（预算按备份大小折算），没有出口的话
                     * 「等着」和「卡死了」在用户那儿是同一回事；恢复不给取消——它在往本机写
                     */}
                    {cancellable ? (
                        <Button
                            variant="ghost"
                            tone="neutral"
                            size="sm"
                            onPress={cancelBackupOp}
                        >
                            {t('common.cancel')}
                        </Button>
                    ) : null}
                </View>
            ) : null}
            <PaperPane width="reading">
                <ScrollView
                    contentContainerStyle={
                        column ? [styles.content, column] : styles.content
                    }
                >
                    <Section title="离线迁移（车机无网络用）">
                        <ListItem
                            title={<Text>导出歌单 JSON 到下载</Text>}
                            subtitle={
                                <Text size="sm" color="textSecondary">
                                    在有网设备上点这里，把歌单/插件导出成 JSON 存到系统下载目录
                                </Text>
                            }
                            onPress={() => {
                                exportTo({
                                    destination: 'downloads',
                                    selection: [
                                        'musicSheets',
                                        'starredPlaylists',
                                        'plugins',
                                        'mediaMeta',
                                        'settings',
                                    ],
                                });
                            }}
                            busy={op === 'exporting'}
                            accessibilityLabel="导出歌单 JSON 到下载"
                        />
                        <ListItem
                            title={<Text>从文件导入 JSON</Text>}
                            subtitle={
                                <Text size="sm" color="textSecondary">
                                    车机无网时：把有网设备导出的 MusicFreeBackup_*.json 拷到车机，点这里选文件恢复
                                </Text>
                            }
                            onPress={() => {
                                restoreFrom('file').catch(() => {});
                            }}
                            busy={op === 'reading' || op === 'restoring'}
                            accessibilityLabel="从文件导入 JSON"
                        />
                    </Section>
                    <Section title={t('backupRestore.export.title')}>
                        <ListItem
                            title={
                                <Text>{t('backupRestore.export.backup')}</Text>
                            }
                            subtitle={
                                <Text size="sm" color="textSecondary">
                                    {t('backupRestore.export.destinations')}
                                </Text>
                            }
                            onPress={() => {
                                startExport().catch(() => {});
                            }}
                            busy={op === 'exporting'}
                            accessibilityLabel={t(
                                'backupRestore.export.backup',
                            )}
                            accessibilityHint={t(
                                'backupRestore.a11y.exportHint',
                            )}
                        />
                    </Section>
                    <Section title={t('backupRestore.restore.title')}>
                        <ListItem
                            title={
                                <Text>{t('backupRestore.restore.backup')}</Text>
                            }
                            subtitle={
                                <Text size="sm" color="textSecondary">
                                    {t('backupRestore.restore.sources')}
                                </Text>
                            }
                            onPress={pickSource}
                            busy={op === 'reading' || op === 'restoring'}
                            accessibilityLabel={t(
                                'backupRestore.restore.backup',
                            )}
                            accessibilityHint={t(
                                'backupRestore.a11y.restoreHint',
                            )}
                        />
                    </Section>
                    <Section title={t('backupRestore.webdav.title')}>
                        <ListItem
                            title={
                                <Text>
                                    {t('backupRestore.webdav.connection')}
                                </Text>
                            }
                            subtitle={
                                <Text size="sm" color="textSecondary">
                                    {webdavHost ??
                                        t('backupRestore.webdav.notConfigured')}
                                </Text>
                            }
                            onPress={() => {
                                showWebdavConnectionPanel().catch(() => {});
                            }}
                            accessibilityLabel={t(
                                'backupRestore.webdav.connection',
                            )}
                        />
                    </Section>
                <Section title="从 kumone 备份导入">
          <ListItem
            title={<Text>导入 kumone 歌单</Text>}
            subtitle={
              <Text size="sm" color="textSecondary">
                选择 kumone 导出的 KumoneBackup.json，映射成 MusicFree 歌单（分批，可看进度）
              </Text>
            }
            onPress={() => {
              importKumone().catch(() => {});
            }}
            accessibilityLabel="导入 kumone 歌单"
          />
          <ListItem
            title={<Text>修复已导入歌曲的平台映射</Text>}
            subtitle={
              <Text size="sm" color="textSecondary">
                旧备份导入的「b站-ios / 网易音乐」原名就地改成已装插件的真实 platform，不动歌曲其它字段
              </Text>
            }
            onPress={() => {
              fixImportedPlatforms().catch(() => {});
            }}
            accessibilityLabel="修复已导入歌曲的平台映射"
          />
        </Section>
      <Section title="WebDAV 在线同步（不下载文件）">
          <ListItem
            title={<Text>推送本地到 WebDAV</Text>}
            subtitle={
              <Text size="sm" color="textSecondary">
                把本地歌单/备份直接在线写回 WebDAV（新增的歌也一起推上去）
              </Text>
            }
            onPress={() => {
              syncPush().catch(() => {});
            }}
            accessibilityLabel="推送本地到 WebDAV"
          />
          <ListItem
            title={<Text>从 WebDAV 拉取并合并</Text>}
            subtitle={
              <Text size="sm" color="textSecondary">
                在线读取远端最新备份并合并到本地（车机拉新加的歌，按条目去重）
              </Text>
            }
            onPress={() => {
              restoreFrom('webdav').catch(() => {});
            }}
            accessibilityLabel="从 WebDAV 拉取并合并"
          />
        </Section>
      <Section title="在线导入（从 WebDAV 选择文件）">
          <ListItem
            title={<Text>在线选择备份文件导入</Text>}
            subtitle={
              <Text size="sm" color="textSecondary">
                连 WebDAV 后列出远端目录里的 .json，直接在线读取导入，不用先下载（MusicFree 备份的插件/订阅一起同步）
              </Text>
            }
            onPress={() => {
              onlineImport().catch(() => {});
            }}
            accessibilityLabel="在线选择备份文件导入"
          />
        </Section>
      </ScrollView>
            </PaperPane>
        </Screen>
    );
}

const styles = StyleSheet.create({
    // 忙碌提示：横贯页顶，比改副标题显眼；不做伪进度（导出无进度可报）
    busyBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: space.md,
        paddingHorizontal: space.lg,
        paddingVertical: space.md,
    },
    // 文案与转圈合成一个无障碍节点，取消键留在它外面自成一个可点目标
    busyText: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: space.md,
        flexShrink: 1,
    },
    content: {
        paddingBottom: space.xl,
        // 手机横屏沿用旧的 640 限宽居中；平板由 useContentColumn 覆盖为 reading 列
        width: '100%',
        maxWidth: layout.listContentMaxWidth,
        alignSelf: 'center',
    },
});
