import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { definePanel, showToast } from '@/components/overlay';
import { ListItem } from '@/components/ui/ListItem';
import { Text } from '@/components/ui/Text';
import {
    changeMusicSource,
    listSourcePlugins,
} from '@/core/playlist/changeSource';
import { space } from '@/design';
import { showAlertDialog } from '@/widgets/overlays/AlertDialog';

import type { OverlayProps } from '@/components/overlay';
import type { MusicItem } from '@/types';

export interface ChangeSourceInput {
    items: readonly MusicItem[];
}

/**
 * 换音源 picker：只列当前已装插件（含内置网易云），不支持搜索的置灰。
 * 选中即按标题+作者逐首搜索、命中后就地改写，结果面板报成功/失败。
 */
function ChangeSourcePanelView({
    payload,
    close,
}: OverlayProps<ChangeSourceInput, void>) {
    const { items } = payload;
    const [busy, setBusy] = useState(false);
    const plugins = listSourcePlugins();

    const run = async (platform: string, label: string) => {
        if (busy) return;
        setBusy(true);
        showToast(`正在换源：${items.length} 首 → ${label}（并发≤3）`, { type: 'info' });
        try {
            const r = await changeMusicSource(items, platform);
            close();
            const failLines = r.failed.slice(0, 20).map(f => `${f.title}：${f.reason}`).join('\n');
            showToast(
                `换源完成：成功 ${r.changed}/${r.total}` +
                  (r.failed.length ? `，失败 ${r.failed.length}` : ''),
                { type: r.changed > 0 ? 'success' : 'error' },
            );
            if (failLines) {
                await showAlertDialog({
                    title: `未换成 ${r.failed.length} 首（已保留原样）`,
                    message: failLines + (r.failed.length > 20 ? '\n…其余略' : ''),
                });
            }
        } catch (e: any) {
            setBusy(false);
            showToast(`换源失败：${e?.message ?? e}`, { type: 'error' });
        }
    };

    return (
        <View style={styles.root}>
            <View style={styles.title}>
                <Text size="md" color="textSecondary">
                    选目标音源（只用已安装的插件，换完即可播）
                </Text>
            </View>
            <ScrollView style={styles.body}>
                {plugins.length === 0 ? (
                    <ListItem title={<Text>没有已安装插件</Text>} />
                ) : null}
                {plugins.map(p => (
                    <ListItem
                        key={p.platform}
                        title={<Text>{p.label}</Text>}
                        subtitle={
                            <Text size="sm" color="textSecondary">
                                {p.canSearch
                                    ? `platform：${p.platform}`
                                    : `platform：${p.platform}（不支持搜索，不能作为换源目标）`}
                            </Text>
                        }
                        disabled={busy || !p.canSearch}
                        onPress={() => run(p.platform, p.label)}
                        accessibilityLabel={`换源到 ${p.label}`}
                    />
                ))}
            </ScrollView>
        </View>
    );
}

export const showChangeSourcePanel = definePanel(ChangeSourcePanelView);

const styles = StyleSheet.create({
    root: { flexGrow: 1, flexShrink: 1 },
    title: { paddingHorizontal: space.lg, paddingBottom: space.md },
    body: { flexGrow: 1, flexShrink: 1 },
});
