// @vitest-environment happy-dom
// The Review-only page (docs/design.md §107): the store starts in Review whatever was saved, without writing that over the shared localStorage, keeps the
// selection per tab, and has no way into Develop (an action that would go there changes nothing and says so).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** happy-dom's way to put the page at an address. */
const setUrl = (url: string) => (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);

const KEY = 'serpiff-ui-state';
const SELECTION_KEY = 'serpiff-review-only-selection';

type Store = typeof import('./store');

/** A fresh store module as a page load makes it: the address, `localStorage` and `sessionStorage` as given. */
async function load(opts: { url: string; saved?: Record<string, unknown>; tabSelection?: unknown; tabFlag?: boolean }): Promise<Store> {
  localStorage.clear();
  sessionStorage.clear();
  setUrl(opts.url);
  if (opts.saved !== undefined) localStorage.setItem(KEY, JSON.stringify({ state: opts.saved, version: 17 }));
  if (opts.tabSelection !== undefined) sessionStorage.setItem(SELECTION_KEY, JSON.stringify(opts.tabSelection));
  if (opts.tabFlag) sessionStorage.setItem('serpiff-review-only', '1');
  vi.resetModules();
  return import('./store');
}

const stored = () => (JSON.parse(localStorage.getItem(KEY) ?? 'null') as { state: Record<string, unknown> } | null)?.state;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  setUrl('http://localhost:3000/');
});

describe('starting Review-only', () => {
  it('starts in Review from a saved Develop and does not write appMode back to the shared localStorage', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/?only=review', saved: { appMode: 'develop', developSessionId: 4, selectedSessionId: 5 } });
    expect(useAppStore.getState().appMode).toBe('review');
    // Something that is saved: a write happens, but only of what differs.
    useAppStore.getState().setSidebarWidth(333);
    expect(stored()).toMatchObject({ appMode: 'develop', developSessionId: 4, sidebarWidth: 333 });
  });

  it('a normal tab still starts in the saved Develop and saves its own mode change', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/', saved: { appMode: 'develop', developSessionId: 4 } });
    expect(useAppStore.getState().appMode).toBe('develop');
    useAppStore.getState().setAppMode('review');
    expect(stored()).toMatchObject({ appMode: 'review' });
  });

  it('is still Review-only after a reload (the tab remembers; the address has no only any more)', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/', saved: { appMode: 'develop' }, tabFlag: true });
    expect(useAppStore.getState().appMode).toBe('review');
  });
});

describe('the selection of a Review-only tab', () => {
  it('is restored from the tab, not from the shared localStorage', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/?only=review', saved: { selectedSessionId: 5 }, tabSelection: { token: null, id: 9 } });
    expect(useAppStore.getState().selectedSessionId).toBe(9);
  });

  it('is none without the tab\'s own, and none for another launch', async () => {
    const none = await load({ url: 'http://127.0.0.1:3939/?only=review', saved: { selectedSessionId: 5 } });
    expect(none.useAppStore.getState().selectedSessionId).toBeNull();
    const other = await load({ url: 'http://127.0.0.1:3939/?only=review&token=new', saved: { selectedSessionId: 5 }, tabSelection: { token: 'old', id: 9 } });
    expect(other.useAppStore.getState().selectedSessionId).toBeNull();
  });

  it('is written to the tab as it changes, and to localStorage as before', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/?only=review&token=t', saved: { selectedSessionId: 5 } });
    useAppStore.getState().setSelectedSessionId(11);
    expect(JSON.parse(sessionStorage.getItem(SELECTION_KEY) ?? 'null')).toEqual({ token: 't', id: 11 });
    expect(stored()).toMatchObject({ selectedSessionId: 11 });
    useAppStore.getState().setSelectedSessionId(null);
    expect(sessionStorage.getItem(SELECTION_KEY)).toBeNull();
  });

  it('a normal tab neither reads nor writes the tab\'s selection', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/', saved: { selectedSessionId: 5 }, tabSelection: { token: null, id: 9 } });
    expect(useAppStore.getState().selectedSessionId).toBe(5);
    sessionStorage.removeItem(SELECTION_KEY);
    useAppStore.getState().setSelectedSessionId(11);
    expect(sessionStorage.getItem(SELECTION_KEY)).toBeNull();
  });
});

describe('the ways into Develop', () => {
  async function review() {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/?only=review', saved: {} });
    useAppStore.setState({ selectedSessionId: 3, developSessionId: 8, developOpenNonce: 2, developPrRequest: null, toasts: [] });
    return useAppStore;
  }
  const same = (s: ReturnType<Awaited<ReturnType<typeof review>>['getState']>) => ({
    appMode: s.appMode,
    selectedSessionId: s.selectedSessionId,
    developSessionId: s.developSessionId,
    developChatId: s.developChatId,
    developBotId: s.developBotId,
    developStandaloneId: s.developStandaloneId,
    developOpenNonce: s.developOpenNonce,
    developPrRequest: s.developPrRequest,
  });

  it('setAppMode(develop) and the bot / standalone opens change nothing and say nothing', async () => {
    const store = await review();
    const before = same(store.getState());
    store.getState().setAppMode('develop');
    store.getState().openBotInDevelop(2);
    store.getState().openStandaloneInDevelop(3);
    expect(same(store.getState())).toEqual(before);
    expect(store.getState().toasts).toEqual([]);
  });

  it('opening a session, a chat or a pull request in Develop changes nothing and says where to look, once', async () => {
    const store = await review();
    const before = same(store.getState());
    store.getState().openSessionInDevelop(9);
    store.getState().openChatInDevelop(9, 1);
    store.getState().requestDevelopFromPr(1, 7);
    expect(same(store.getState())).toEqual(before);
    const { toasts } = store.getState();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.text).toContain('Develop');
  });

  it('a normal tab still goes to Develop', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/', saved: {} });
    useAppStore.getState().openSessionInDevelop(9);
    expect(useAppStore.getState()).toMatchObject({ appMode: 'develop', developSessionId: 9 });
    expect(useAppStore.getState().toasts).toEqual([]);
  });
});

describe('the notice and the language', () => {
  it('is drawn in the language of the time of drawing, and is not repeated after the language changes', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/?only=review', saved: {} });
    useAppStore.setState({ toasts: [], language: 'en' });
    useAppStore.getState().openSessionInDevelop(9);
    const toast = useAppStore.getState().toasts[0]!;
    expect(toast.textKey).toBe('reviewOnly.developUnavailable');
    const { translator } = await import('./i18n/translate');
    // `GET /api/language` answers later: the drawing translates the key with the language then.
    useAppStore.setState({ language: 'ja' });
    expect(translator(useAppStore.getState().language)(toast.textKey!)).toContain('Pull Request前の差分');
    useAppStore.getState().openSessionInDevelop(9);
    expect(useAppStore.getState().toasts).toHaveLength(1);
  });
});

describe('a whole write (a migration)', () => {
  it('keeps the stored appMode and selectedSessionId on the Review-only page', async () => {
    const { useAppStore } = await load({ url: 'http://127.0.0.1:3939/?only=review', saved: { appMode: 'develop', selectedSessionId: 5, lastRepoId: 3 } });
    // An old version: `migrate` makes the next write a whole one.
    const raw = JSON.parse(localStorage.getItem(KEY)!) as { state: unknown };
    localStorage.setItem(KEY, JSON.stringify({ state: raw.state, version: 3 }));
    await useAppStore.persist.rehydrate();
    // The migrated state is written whole: the page's own values (Review, its tab's selection) are not put over the shared ones.
    expect(useAppStore.getState().appMode).toBe('review');
    expect(stored()).toMatchObject({ appMode: 'develop', selectedSessionId: 5, lastRepoId: 3 });
    expect((JSON.parse(localStorage.getItem(KEY)!) as { version: number }).version).toBe(17);
  });
});
