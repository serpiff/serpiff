// @vitest-environment happy-dom
//
// The narrow screen's Review button tells the last review the viewer sent by its icon and colour (docs/design.md §92, decided in stage 4),
// with no separate badge; the desktop header keeps its badge and its plain button.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMMITS_BRANCHES, EMPTY_SEARCH, EMPTY_SEARCH_NAV, FILES, OTHER_REPO, REPO, SESSIONS_QUIET, SESSION_INFO, SETTINGS } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { ReviewDecision, SessionInfo } from '../../api/types';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import type { Notice } from '../../lib/headerNotices';
import { HeaderBar } from './HeaderBar';
import { NarrowHeaderBar } from './NarrowHeaderBar';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: () => new Promise(() => {}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const onRefresh = vi.fn();
const noticesProps = (info: SessionInfo, notices: Notice[]) => ({
  sessionId: info.id,
  info,
  diffPaneRef: { current: null },
  notices,
  missingLanguages: [],
  untrustedLanguages: [],
  updateLanguages: [],
  onDismissLspLanguage: vi.fn(),
  onCheckAgainLsp: async () => true,
  lspTrustAuthorValue: null,
  connectionStatus: 'open' as const,
  commentsErrorMessage: null,
  sessionErrorMessage: null,
  onRetrySession: async () => undefined,
  onOpenSetupLog: undefined,
  onRefresh,
  refreshPending: false,
});

async function mount(state: ReviewDecision | null, narrow: boolean, { viewed = 0, comments = 0, notices = [] as Notice[] } = {}) {
  const info = { ...SESSION_INFO, review_state: state } as SessionInfo;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(info.id), FILES);
  qc.setQueryData(keys.commits(info.id), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  const common = { sessionId: info.id, info, totalCount: FILES.length, viewedCount: viewed, commentCount: comments, onRefresh: vi.fn(), refreshPending: false };
  const bar = narrow
    ? createElement(NarrowHeaderBar, { ...common, noticesProps: noticesProps(info, notices) })
    : createElement(HeaderBar, { ...common, scrollElRef: { current: null }, refreshAttention: false, githubSyncAttention: false, newCommitsAttention: false, connectionAttention: false });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(SearchCurrentNavContext.Provider, { value: EMPTY_SEARCH_NAV }, createElement(DiffSourceContext.Provider, { value: { readOnly: false, commit: null, snapshot: null } }, bar)),
        ),
      ),
    );
  });
  await act(async () => {});
}

const reviewButton = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => /^Review|^レビュー/.test(b.getAttribute('aria-label') ?? ''))!;
const badges = () => container.querySelectorAll('[role="img"][aria-label^="You "]');
const has = (el: Element, name: string) => el.className.split(/\s+/).some((c) => c.includes(name));

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: SESSION_INFO.id });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('the narrow screen\'s Review button', () => {
  it('has the plain icon and no state without a review', async () => {
    await mount(null, true);
    const b = reviewButton();
    expect(b.getAttribute('aria-label')).toBe('Review');
    expect(b.dataset.reviewState).toBeUndefined();
    expect(has(b, 'reviewButtonDone')).toBe(false);
    expect(has(b, 'reviewChanges')).toBe(false);
    expect(badges()).toHaveLength(0);
  });

  it.each([
    ['approved', 'Review (Approved)'],
    ['changes_requested', 'Review (Changes requested)'],
    ['commented', 'Review (Commented)'],
  ] as const)('wears the %s state in its icon and name, with no separate badge', async (state, name) => {
    await mount(state, true);
    const b = reviewButton();
    expect(b.getAttribute('aria-label')).toBe(name);
    expect(b.title).toBe(name);
    expect(b.dataset.reviewState).toBe(state);
    expect(badges()).toHaveLength(0);
    expect(b.textContent).toContain('Review'); // the label is as it was
  });

  it('is green for Approved, red for Changes requested (also with everything viewed), and as before for Commented', async () => {
    await mount('approved', true);
    expect(has(reviewButton(), 'reviewButtonDone')).toBe(true);
    await mount('changes_requested', true, { viewed: FILES.length });
    expect(has(reviewButton(), 'reviewChanges')).toBe(true);
    expect(has(reviewButton(), 'reviewButtonDone')).toBe(false);
    await mount('commented', true);
    expect(has(reviewButton(), 'reviewButtonDone')).toBe(false);
    await mount('commented', true, { viewed: FILES.length });
    expect(has(reviewButton(), 'reviewButtonDone')).toBe(true);
  });

  it('keeps the pending count as the label and adds the state to the name', async () => {
    await mount('approved', true, { comments: 3 });
    const b = reviewButton();
    expect(b.textContent).toContain('3');
    expect(b.getAttribute('aria-label')).toContain('(Approved)');
  });
});

describe('the desktop header', () => {
  it('keeps its separate badge and a plain Review button', async () => {
    await mount('approved', false);
    expect(badges()).toHaveLength(1);
    const b = reviewButton();
    expect(b.dataset.reviewState).toBeUndefined();
    expect(b.getAttribute('aria-label')).toBe('Review');
  });
});

const more = () => container.querySelector<HTMLButtonElement>('[data-narrow-header] button[aria-haspopup="menu"]')!;
const dot = () => more().querySelector<HTMLElement>('[data-notice-dot]');
const NEW_COMMITS: Notice = { key: 'newCommits', text: 'New commits', tone: 'warn' } as Notice;

describe('the narrow screen\'s notices (docs/design.md §92: no ⚠ N in the header; a dot on "⋯" and the rows in its menu)', () => {
  it('has no chip and no dot without notices', async () => {
    await mount(null, true);
    expect(container.querySelector('[data-narrow-header] [class*="_notice_"]')).toBeNull();
    expect(dot()).toBeNull();
    expect(more().getAttribute('aria-label')).toBe('More');
  });

  it('puts a warn dot on "⋯" with the count in its name, and the rows with their buttons in the menu; Refresh works', async () => {
    onRefresh.mockClear();
    await mount(null, true, { notices: [NEW_COMMITS] });
    expect(container.querySelector('[data-narrow-header] [class*="_notice_"]')).toBeNull(); // no ⚠ N chip
    expect(dot()!.dataset.noticeDot).toBe('warn');
    expect(more().getAttribute('aria-label')).toMatch(/^More \(.+\)$/);
    await act(async () => more().click());
    const rows = document.querySelector<HTMLElement>('[data-narrow-notices]')!;
    expect(rows.textContent).toContain('New commits');
    const refresh = rows.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    await act(async () => refresh.click());
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('uses the danger colour when there is an error, and no dot for an info-only list (which asks for no attention)', async () => {
    await mount(null, true, { notices: [NEW_COMMITS, { key: 'comments', text: 'Comments failed', tone: 'danger' } as Notice] });
    expect(dot()!.dataset.noticeDot).toBe('danger');
    await mount(null, true, { notices: [{ key: 'comments', text: 'FYI', tone: 'info' } as Notice] });
    expect(dot()).toBeNull();
    await act(async () => more().click());
    expect(document.querySelector('[data-narrow-notices]')!.textContent).toContain('FYI'); // still listed
  });
});

describe('the narrow header\'s "…" menu: Notifications… (docs/design.md §97)', () => {
  const moreButton = () => container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);

  it('is there on the phone\'s page, and opens the sheet', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    await mount(null, true);
    await act(async () => moreButton().click());
    expect(labels()).toContain('Notifications…');
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === 'Notifications…')!.click());
    expect(useAppStore.getState().pushSheetOpen).toBe(true);
    useAppStore.setState({ pushSheetOpen: false });
  });

  it('is not there on a local page', async () => {
    await mount(null, true);
    await act(async () => moreButton().click());
    expect(labels()).not.toContain('Notifications…');
  });
});
