// @vitest-environment happy-dom
//
// The footer's terminal toggle (Issue #959, docs/design.md §27 "画面", §38): in the footer's right
// area, before `✦ N` / `⚠ N`, `aria-pressed` while the panel is open, the hover text names the
// action and `Ctrl+\``, and pressing it opens / closes the panel. Same raw `createRoot` setup as
// `DiffFooter.trustRequest.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_SEARCH, EMPTY_SEARCH_NAV, FILES, REPO, SESSIONS_QUIET, SESSION_INFO, SETTINGS } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffFooter } from './DiffFooter';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id;

let container: HTMLDivElement;
let root: Root;

async function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(SESSION_ID), FILES);
  qc.setQueryData(keys.settings(), SETTINGS);
  qc.setQueryData(keys.features(), { keep_awake: true });
  const footer = createElement(DiffFooter, {
    sessionId: SESSION_ID,
    info: SESSION_INFO,
    sha: SESSION_INFO.head_sha,
    filePaths: [],
    diffPaneRef: { current: null },
    notices: [],
    missingLanguages: [],
    untrustedLanguages: [],
    updateLanguages: [],
    onDismissLspLanguage: vi.fn(),
    onCheckAgainLsp: vi.fn(async () => true),
    lspTrustAuthorValue: null,
    connectionStatus: 'open',
    commentsErrorMessage: null,
    sessionErrorMessage: null,
    onRetrySession: () => Promise.resolve(),
  });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(SearchCurrentNavContext.Provider, { value: EMPTY_SEARCH_NAV }, footer),
        ),
      ),
    );
  });
  await act(async () => {});
}

const keepAwake = () => container.querySelector<HTMLButtonElement>('button[aria-label="Keep awake"]');
const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="Terminal"]')!;

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: SESSION_ID, terminalOpen: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ terminalOpen: false });
});

describe('the footer terminal toggle (Issue #959)', () => {
  it('is right after the keep-awake button (Issue #1486) and before the chips', async () => {
    await mount();
    const right = container.querySelector('[role="contentinfo"]')!.lastElementChild!;
    expect(right.firstElementChild).toBe(keepAwake());
    expect(right.children[1]).toBe(toggle());
    expect(right.children.length).toBeGreaterThan(2);
  });

  it('names the action and the key, and follows the panel state with aria-pressed', async () => {
    await mount();
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(toggle().title).toBe('Open terminal (Ctrl+`)');
    act(() => useAppStore.getState().setTerminalOpen(true));
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(toggle().title).toBe('Close terminal (Ctrl+`)');
  });

  it('has its Japanese name and hover text', async () => {
    useAppStore.setState({ language: 'ja' });
    try {
      await mount();
      const button = container.querySelector<HTMLButtonElement>('button[aria-label="ターミナル"]')!;
      expect(button.title).toBe('ターミナルを開く（Ctrl+`）');
    } finally {
      useAppStore.setState({ language: 'en' });
    }
  });

  it('opens and closes the panel when pressed', async () => {
    await mount();
    act(() => toggle().click());
    expect(useAppStore.getState().terminalOpen).toBe(true);
    act(() => toggle().click());
    expect(useAppStore.getState().terminalOpen).toBe(false);
  });
});

describe('the footer over a remote connection (docs/design.md §94)', () => {
  it('has no terminal toggle or keep-awake button on a wide .ts.net page (and does not ask for keep-awake), and both on a local one', async () => {
    const width = useAppStore.getState().windowWidth;
    const fetchSpy = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      useAppStore.setState({ windowWidth: 1920 });
      await mount();
      expect(toggle()).not.toBeNull();
      expect(keepAwake()).not.toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
      fetchSpy.mockClear();
      vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
      await mount();
      expect(container.querySelector('button[aria-label="Terminal"]')).toBeNull();
      expect(keepAwake()).toBeNull();
      expect(fetchSpy.mock.calls.some((c) => String((c as unknown[])[0]).includes('/api/keep-awake'))).toBe(false);
    } finally {
      useAppStore.setState({ windowWidth: width });
    }
  });

  it('has no keep-awake button on the narrow screen (§94)', async () => {
    const width = useAppStore.getState().windowWidth;
    try {
      useAppStore.setState({ windowWidth: 400 });
      await mount();
      expect(keepAwake()).toBeNull();
    } finally {
      useAppStore.setState({ windowWidth: width });
    }
  });
});
