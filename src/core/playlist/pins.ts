/**
 * 歌单置顶：pinned 歌单 id 存本地 MMKV（不走 config 迁移），
 * 列表按 pinned 优先排序；千条级只做一次 Set 判断，守 6S。
 */
import { useSyncExternalStore } from 'react';

import { getOrCreateMMKV } from '@/infra/storage';

const store = getOrCreateMMKV('playlist.pins');
const KEY = 'pinnedIds';

const listeners = new Set<() => void>();

function readAll(): string[] {
    const raw = store.getString(KEY);
    if (!raw) {
        return [];
    }
    try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
    } catch {
        return [];
    }
}

function writeAll(ids: string[]) {
    store.set(KEY, JSON.stringify(ids));
    listeners.forEach(listener => listener());
}

/** 订阅置顶变化（供 usePinnedPlaylistIds 用；showActionSheet 改完后列表立刻重排） */
export function subscribePlaylistPins(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** useSyncExternalStore 快照：原始 JSON 串（稳定同值即不重渲） */
export function getPlaylistPinsSnapshot(): string {
    return store.getString(KEY) ?? '';
}

/** 当前置顶 id 列表（订阅式；置顶/取消后引用变、列表自动重排） */
export function usePinnedPlaylistIds(): string[] {
    const raw = useSyncExternalStore(
        subscribePlaylistPins,
        getPlaylistPinsSnapshot,
        getPlaylistPinsSnapshot,
    );
    if (!raw) {
        return [];
    }
    try {
        const arr = JSON.parse(raw);
        return Array.isArray(arr)
            ? arr.filter((x): x is string => typeof x === 'string')
            : [];
    } catch {
        return [];
    }
}

export function getPinnedPlaylistIds(): string[] {
    return readAll();
}

export function isPlaylistPinned(id: string): boolean {
    return readAll().includes(id);
}

export function setPlaylistPinned(id: string, pinned: boolean) {
    const cur = readAll();
    const has = cur.includes(id);
    if (pinned === has) {
        return;
    }
    writeAll(pinned ? [...cur, id] : cur.filter(x => x !== id));
}

/** 置顶优先排序（保持其余原有相对顺序） */
export function sortPlaylistsPinnedFirst<T extends { id: string }>(list: readonly T[]): T[] {
    const pinned = new Set(readAll());
    const front: T[] = [];
    const rest: T[] = [];
    for (const p of list) {
        (pinned.has(p.id) ? front : rest).push(p);
    }
    return [...front, ...rest];
}