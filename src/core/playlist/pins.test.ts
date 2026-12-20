import {
    getPinnedPlaylistIds,
    isPlaylistPinned,
    setPlaylistPinned,
    sortPlaylistsPinnedFirst,
    subscribePlaylistPins,
} from './pins';

jest.mock('@/infra/storage', () => {
    const data = new Map<string, string>();
    return {
        getOrCreateMMKV: () => ({
            getString: (key: string) => data.get(key),
            set: (key: string, value: string) => data.set(key, value),
        }),
    };
});

describe('playlist pins', () => {
    it('pin/unpin persists and reports', () => {
        setPlaylistPinned('a', true);
        expect(getPinnedPlaylistIds()).toEqual(['a']);
        expect(isPlaylistPinned('a')).toBe(true);
        setPlaylistPinned('a', false);
        expect(isPlaylistPinned('a')).toBe(false);
    });

    it('pinned entries sort to the front, rest keep order', () => {
        setPlaylistPinned('p2', true);
        const list = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
        expect(sortPlaylistsPinnedFirst(list).map(x => x.id)).toEqual([
            'p2',
            'p1',
            'p3',
        ]);
    });

    it('notifies subscribers on change', () => {
        const spy = jest.fn();
        const unsub = subscribePlaylistPins(spy);
        setPlaylistPinned('z', true);
        expect(spy).toHaveBeenCalled();
        unsub();
    });
});
