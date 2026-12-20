// @vitest-environment happy-dom
//
// `DiffFooter` taking `CallsTree`'s `Turn on…` (Issue #293, docs/design.md §8 「Calls の空状態」
// 「開き方」): the store's one-shot `lspTrustOpenRequest` opens the "⚠ N" list and the trust row's
// popover with focus on the row's `Turn on…`, clears Keep off first, and opens nothing (but is
// still consumed) for another session or when there is no trust row. Same raw `createRoot`
// setup as the header bar's tests; the requests go through the real
// `requestLspTrustPopover` action.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COMMITS_BRANCHES,
  EMPTY_SEARCH,
  EMPTY_SEARCH_NAV,
  FILES,
  OTHER_REPO,
  REPO,
  SESSIONS_QUIET,
  SESSION_INFO,
  SETTINGS,
} from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { Notice } from '../../lib/headerNotices';
import type { LspTrustNoticeLanguage } from '../../lib/lspTrustNotice';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffFooter } from './DiffFooter';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id;
const RUST: LspTrustNoticeLanguage = { id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' };
const TRUST: Notice = { key: 'lspTrust', text: 'Rust features are off', tone: 'warn' };
const OTHER: Notice = { key: 'newCommits', text: 'New commits', tone: 'warn' };

let container: HTMLDivElement;
let root: Root;

/** `trust`: the session has a trust row (hidden while it is kept off, as in `DiffView`);
 * `other`: some other notice only; `none`: no notices at all. */
type Mode = 'trust' | 'other' | 'none';

function Harness({ mode, sessionId = SESSION_ID }: { mode: Mode; sessionId?: number }) {
  const keptOff = useAppStore((s) => s.lspTrustKeptOff.has(sessionId));
  const showTrust = mode === 'trust' && !keptOff;
  const notices: Notice[] = showTrust ? [TRUST] : mode === 'other' ? [OTHER] : [];
  return createElement(DiffFooter, {
    sessionId,
    info: SESSION_INFO,
    sha: SESSION_INFO.head_sha,
    filePaths: [],
    diffPaneRef: { current: null },
    notices,
    missingLanguages: [],
    untrustedLanguages: showTrust ? [RUST] : [],
    updateLanguages: [],
    onDismissLspLanguage: vi.fn(),
    onCheckAgainLsp: vi.fn(async () => true),
    lspTrustAuthorValue: 'mika-dev',
    connectionStatus: 'open',
    commentsErrorMessage: null,
    sessionErrorMessage: null,
    onRetrySession: () => Promise.resolve(),
  });
}

let qc: QueryClient;

function tree(mode: Mode, sessionId = SESSION_ID) {
  return createElement(
    QueryClientProvider,
    { client: qc },
    createElement(
      SearchResultsContext.Provider,
      { value: EMPTY_SEARCH },
      createElement(SearchCurrentNavContext.Provider, { value: EMPTY_SEARCH_NAV }, createElement(Harness, { mode, sessionId })),
    ),
  );
}

async function mount(mode: Mode = 'trust') {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(SESSION_ID), FILES);
  qc.setQueryData(keys.files(SESSION_ID + 1), FILES);
  qc.setQueryData(keys.commits(SESSION_ID), COMMITS_BRANCHES);
  qc.setQueryData(keys.commits(SESSION_ID + 1), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  qc.setQueryData(keys.features(), { keep_awake: true });
  await act(async () => {
    root.render(tree(mode));
  });
  await act(async () => {});
}

const request = (sessionId: number) => act(() => useAppStore.getState().requestLspTrustPopover(sessionId));
const noticeChip = () => container.querySelector('button[aria-haspopup="dialog"][aria-label$="warnings"]');
const emptyNoticeChip = () => container.querySelector('button[aria-disabled="true"][aria-label="No notices"]');
const dialogs = () => [...container.querySelectorAll('[role="dialog"]')];
const trustDialog = () => dialogs().find((d) => d.getAttribute('aria-label') === 'Rust trust') ?? null;
const rowTurnOn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Turn on…"]');
const bodyText = () => container.textContent ?? '';

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({
    selectedSessionId: SESSION_ID,
    lspTrustKeptOff: new Set(),
    lspTrustOpenRequest: null,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('DiffFooter Turn on… request (Issue #293)', () => {
  it('opens the list and the trust popover, focuses the row button, and consumes the request', async () => {
    await mount();
    expect(dialogs()).toHaveLength(0);

    request(SESSION_ID);

    expect(trustDialog()).not.toBeNull();
    expect(bodyText()).toContain('Keep off');
    expect(bodyText()).toContain('Trust this PR');
    expect(document.activeElement).toBe(rowTurnOn());
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();
  });

  it('closes the trust popover on Escape, then the list on a second Escape', async () => {
    await mount();
    request(SESSION_ID);

    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(trustDialog()).toBeNull();
    expect(dialogs()).toHaveLength(1);
    expect(document.activeElement).toBe(rowTurnOn());

    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(dialogs()).toHaveLength(0);
  });

  it('closes both on an outside click', async () => {
    await mount();
    request(SESSION_ID);
    expect(trustDialog()).not.toBeNull();

    act(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(dialogs()).toHaveLength(0);
  });

  it('opens the trust popover when the list is already open and the popover is closed', async () => {
    await mount();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"][aria-label="1 warnings"]')?.click());
    expect(dialogs()).toHaveLength(1);
    expect(trustDialog()).toBeNull();

    request(SESSION_ID);

    expect(trustDialog()).not.toBeNull();
    expect(document.activeElement).toBe(rowTurnOn());
  });

  it('clears Keep off and opens the popover for a kept-off session (only the grey ⚠ 0 before)', async () => {
    useAppStore.setState({ lspTrustKeptOff: new Set([SESSION_ID]) });
    await mount();
    expect(noticeChip()).toBeNull();
    expect(emptyNoticeChip()).not.toBeNull();
    expect(dialogs()).toHaveLength(0);

    request(SESSION_ID);

    expect(useAppStore.getState().lspTrustKeptOff.has(SESSION_ID)).toBe(false);
    expect(noticeChip()).not.toBeNull();
    expect(emptyNoticeChip()).toBeNull();
    expect(dialogs()).toHaveLength(2);
    expect(trustDialog()).not.toBeNull();
    expect(document.activeElement).toBe(rowTurnOn());
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();
  });

  it('is not closed by the pointerdown and click of the button that raised the request', async () => {
    await mount();
    // Stands in for `CallsTree`'s `Turn on…`, which lives outside the header.
    const external = document.createElement('button');
    external.addEventListener('click', () => useAppStore.getState().requestLspTrustPopover(SESSION_ID));
    document.body.appendChild(external);
    try {
      act(() => external.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
      act(() => external.click());
      expect(trustDialog()).not.toBeNull();
      await act(async () => {});
      expect(trustDialog()).not.toBeNull();
    } finally {
      external.remove();
    }
  });

  it('opens nothing for another session, and still consumes the request', async () => {
    await mount();
    request(SESSION_ID + 1);
    expect(dialogs()).toHaveLength(0);
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();
  });

  it('opens nothing without a trust row, and does not open when one appears later', async () => {
    await mount('other');
    request(SESSION_ID);
    expect(dialogs()).toHaveLength(0);
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();

    await act(async () => {
      root.render(tree('trust'));
    });
    expect(rowTurnOn()).toBeNull();
    expect(dialogs()).toHaveLength(0);
  });

  it('opens for the new session when a session switch and its request arrive together', async () => {
    await mount();
    act(() => {
      useAppStore.getState().requestLspTrustPopover(SESSION_ID + 1);
      root.render(tree('trust', SESSION_ID + 1));
    });
    expect(trustDialog()).not.toBeNull();
    expect(document.activeElement).toBe(rowTurnOn());
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();
  });

  it('opens nothing, and drops the request, when it is for the session just switched away from', async () => {
    await mount();
    act(() => {
      useAppStore.getState().requestLspTrustPopover(SESSION_ID);
      root.render(tree('trust', SESSION_ID + 1));
    });
    expect(dialogs()).toHaveLength(0);
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();
  });

  it('keeps the popover open and moves focus back to the row button on a second request', async () => {
    await mount();
    request(SESSION_ID);
    const dialog = trustDialog();
    expect(dialog).not.toBeNull();
    (dialog!.querySelector('button[aria-label="Close"]') as HTMLButtonElement).focus();
    expect(document.activeElement).not.toBe(rowTurnOn());

    request(SESSION_ID);

    expect(trustDialog()).toBe(dialog);
    expect(document.activeElement).toBe(rowTurnOn());
    expect(useAppStore.getState().lspTrustOpenRequest).toBeNull();
  });
});

describe('DiffFooter layout (docs/design.md §38)', () => {
  it('has nothing on the left and ☕, the terminal toggle, ✦ and ⚠ on the right', async () => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
    qc.setQueryData(keys.features(), { keep_awake: true });
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(Harness, { mode: 'other' })),
      );
    });
    const bar = container.querySelector('[role="contentinfo"]')!;
    const [left, right] = [...bar.children];
    expect(left.textContent).toContain('Not synced');
    expect(left.textContent).not.toContain('Free');
    const labels = [...right.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual(['Keep awake', 'Terminal', 'No Suggestions runs in other sessions', '1 warnings']);
  });
});
