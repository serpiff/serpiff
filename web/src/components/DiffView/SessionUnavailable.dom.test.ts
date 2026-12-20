// @vitest-environment happy-dom
//
// `SessionUnavailable` (Issue #191, docs/design.md §7「セッション情報の取得の失敗」): the small header
// (SessionSwitcher) with a loading line or the error and its Retry / Close session.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_SEARCH, EMPTY_SEARCH_NAV, OTHER_REPO, REPO, SESSIONS_QUIET, SESSION_INFO, SETTINGS } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { SessionUnavailable } from './SessionUnavailable';

const apiPost = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiPost: (path: string, body: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function mount(error: string | null, onRetry = vi.fn(), onClose = vi.fn(), cloneMissing: { displayPath?: string } | null = null, sessionId: number = SESSION_INFO.id) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.settings(), SETTINGS);
  qc.setQueryData(keys.features(), { keep_awake: true });
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(SearchCurrentNavContext.Provider, { value: EMPTY_SEARCH_NAV }, createElement(SessionUnavailable, { error, sessionId, cloneMissing, onRetry, onClose })),
        ),
      ),
    ),
  );
  return { onRetry, onClose };
}

const buttonByText = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text);

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: SESSION_INFO.id, sidebarPanel: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('SessionUnavailable', () => {
  it('shows the small header and "Loading session…" while loading, with no Retry / Close', () => {
    mount(null);
    expect(container.textContent).toContain('Loading session…');
    expect(container.textContent).not.toContain('Failed to load session');
    expect(buttonByText('Retry')).toBeUndefined();
    expect(buttonByText('Close session')).toBeUndefined();
  });

  it('draws the footer with the ✦ chip (grey at 0) and no ⚠ chip (docs/design.md §38)', () => {
    mount(null);
    const footer = container.querySelector('[role="contentinfo"]')!;
    expect(footer).not.toBeNull();
    expect(footer.querySelector('button[aria-label="No Suggestions runs in other sessions"]')).not.toBeNull();
    expect(footer.querySelector('button[aria-label="No notices"]')).toBeNull();
  });

  it('draws the keep-awake button first in the footer\'s right area (Issue #1486, §86), and not on the narrow screen or from outside (§94)', () => {
    const width = useAppStore.getState().windowWidth;
    const fetchSpy = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchSpy);
    const labels = () => [...container.querySelector('[role="contentinfo"]')!.lastElementChild!.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    const askedKeepAwake = () => fetchSpy.mock.calls.some((c) => String((c as unknown[])[0]).includes('/api/keep-awake'));
    try {
      useAppStore.setState({ windowWidth: 1920 });
      mount(null);
      expect(labels()).toEqual(['Keep awake', 'No Suggestions runs in other sessions']);
      act(() => root.unmount());
      root = createRoot(container);
      useAppStore.setState({ windowWidth: 400 });
      mount(null);
      expect(labels()).not.toContain('Keep awake');
      act(() => root.unmount());
      root = createRoot(container);
      useAppStore.setState({ windowWidth: 1920 });
      fetchSpy.mockClear();
      vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
      mount(null);
      expect(labels()).not.toContain('Keep awake');
      expect(askedKeepAwake()).toBe(false);
    } finally {
      useAppStore.setState({ windowWidth: width });
    }
  });

  it('shows the error with Retry and Close session, which call back', () => {
    const { onRetry, onClose } = mount('500 Internal Server Error');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('Failed to load session: 500 Internal Server Error');
    act(() => buttonByText('Retry')!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    act(() => buttonByText('Close session')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says the local clone is missing, with the repo name and path, for a clone_missing error', () => {
    const { onRetry, onClose } = mount('local clone not found: /Users/me/dev/serpiff', vi.fn(), vi.fn(), { displayPath: '~/dev/serpiff' });
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('The local clone of noi/serpiff is missing:');
    expect(alert.textContent).toContain('~/dev/serpiff');
    expect(alert.textContent).toContain('Move it back or locate it to open this session, or delete the session from the list.');
    expect(buttonByText('Locate clone…')).toBeDefined();
    expect(container.textContent).not.toContain('Failed to load session');
    act(() => buttonByText('Retry')!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    act(() => buttonByText('Close session')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('offers "Locate clone…" for a clone_missing error, which opens the locate dialog', () => {
    mount('local clone not found: /x', vi.fn(), vi.fn(), { displayPath: '~/x' });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    act(() => buttonByText('Locate clone…')!.click());
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Locate the clone of noi/serpiff');
    expect(dialog.textContent).toContain(`It was at ${REPO.display_path}`);
    act(() => [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it('has no "Locate clone…" for other errors or an unknown repo', () => {
    mount('boom');
    expect(buttonByText('Locate clone…')).toBeUndefined();
    act(() => root.unmount());
    root = createRoot(container);
    mount('local clone not found: /x', vi.fn(), vi.fn(), {}, 999999);
    expect(buttonByText('Locate clone…')).toBeUndefined();
  });

  it('refetches the session info after a successful locate', async () => {
    apiPost.mockReset();
    apiPost.mockResolvedValue({ ...REPO, clone_missing: false });
    // The mutation waits for the repo list to be read again.
    vi.stubGlobal(
      'fetch',
      async (url: string) =>
        new Response(JSON.stringify(String(url).includes('/api/repos') ? [REPO, OTHER_REPO] : SESSIONS_QUIET), { headers: { 'content-type': 'application/json' } }),
    );
    mount('local clone not found: /x', vi.fn(), vi.fn(), { displayPath: '~/x' });
    qc.setQueryData(keys.session(SESSION_INFO.id), SESSION_INFO);
    expect(qc.getQueryState(keys.session(SESSION_INFO.id))?.isInvalidated).toBe(false);
    act(() => buttonByText('Locate clone…')!.click());
    const dialog = document.body.querySelector('[role="dialog"]')!;
    const input = dialog.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '/new/clone');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Locate')!.click();
    });
    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
    expect(apiPost).toHaveBeenCalledWith(`/api/repos/${REPO.id}/relocate`, { path: '/new/clone' });
    expect(qc.getQueryState(keys.session(SESSION_INFO.id))?.isInvalidated).toBe(true);
  });

  it('falls back to "this repository" and omits the path line when they are unknown', () => {
    mount('local clone not found: /x', vi.fn(), vi.fn(), {}, 999999);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('The local clone of this repository is missing:');
    expect(alert.textContent).not.toContain('/x');
  });
});

describe('SessionUnavailable in Japanese', () => {
  beforeEach(() => useAppStore.setState({ language: 'ja' }));
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('words the loading line and the footer chip', () => {
    mount(null);
    expect(container.textContent).toContain('セッションを読み込んでいます…');
    expect(container.querySelector('[role="contentinfo"] button[aria-label="ほかのセッションでSuggestionsは実行されていません"]')).not.toBeNull();
  });

  it('words the error, the missing clone and the buttons', () => {
    mount('500 Internal Server Error');
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('セッションを読み込めませんでした（500 Internal Server Error）');
    expect(buttonByText('再試行')).toBeDefined();
    expect(buttonByText('セッションを閉じる')).toBeDefined();
    act(() => root.render(null));
    mount('clone missing', vi.fn(), vi.fn(), { displayPath: '/work/repo' });
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('のローカルのクローンが見つかりません：');
    expect(buttonByText('クローンの場所を指定…')).toBeDefined();
  });

  it('points to the computer without the delete hint where Locate clone is hidden', () => {
    const width = useAppStore.getState().windowWidth;
    useAppStore.setState({ windowWidth: 500 });
    try {
      mount('clone missing', vi.fn(), vi.fn(), { displayPath: '/work/repo' });
      const text = container.querySelector('[role="alert"]')!.textContent;
      expect(text).toContain('コンピューターで元の場所に戻すか場所を指定すると、このセッションを開けます');
      expect(text).not.toContain('削除することもできます');
      expect(buttonByText('クローンの場所を指定…')).toBeUndefined();
    } finally {
      useAppStore.setState({ windowWidth: width });
    }
  });
});

describe('SessionUnavailable over a remote connection (docs/design.md §94)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('has no "Locate clone…" on a .ts.net host', () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    mount('local clone not found: /x', vi.fn(), vi.fn(), { displayPath: '~/x' });
    expect(buttonByText('Locate clone…')).toBeUndefined();
    const text = container.querySelector('[role="alert"]')!.textContent;
    expect(text).toContain('Move it back or locate it on the computer to open this session.');
    expect(text).not.toContain('delete the session');
  });
});

describe('SessionUnavailable on the narrow screen (docs/design.md §92, §94)', () => {
  const width = useAppStore.getState().windowWidth;
  beforeEach(() => useAppStore.setState({ windowWidth: 500 }));
  afterEach(() => useAppStore.setState({ windowWidth: width }));

  it('has no "Locate clone…" and points to the computer without the delete hint', () => {
    mount('local clone not found: /x', vi.fn(), vi.fn(), { displayPath: '~/x' });
    expect(buttonByText('Locate clone…')).toBeUndefined();
    expect(buttonByText('Retry')).toBeDefined();
    const text = container.querySelector('[role="alert"]')!.textContent;
    expect(text).toContain('Move it back or locate it on the computer to open this session.');
    expect(text).not.toContain('delete the session');
  });
});
