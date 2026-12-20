// @vitest-environment happy-dom
//
// The Viewed patterns… button of `HeaderBar` (Issue #773, docs/design.md §40 「画面」): it opens the
// editor, whose `Apply…` does the marking.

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
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { HeaderBar } from './HeaderBar';
import { forceHeaderOverflow } from './headerOverflowTestKit';

const settings = vi.hoisted(() => ({ value: { viewed_patterns: '*.go', viewed_patterns_auto: false, viewed_patterns_confirm: true } }));
const apiGet = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
const apiPost = vi.hoisted(() => vi.fn<(path: string, body?: unknown) => Promise<unknown>>());
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id;
let container: HTMLDivElement;
let root: Root;

async function mount(readOnly = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(SESSION_ID), FILES);
  qc.setQueryData(keys.commits(SESSION_ID), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  const bar = createElement(HeaderBar, {
    sessionId: SESSION_ID,
    info: SESSION_INFO,
    scrollElRef: { current: null },
    totalCount: FILES.length,
    viewedCount: 0,
    commentCount: 0,
    refreshAttention: false,
    githubSyncAttention: false,
    newCommitsAttention: false,
    connectionAttention: false,
    onRefresh: vi.fn(),
    refreshPending: false,
  });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(
            SearchCurrentNavContext.Provider,
            { value: EMPTY_SEARCH_NAV },
            createElement(DiffSourceContext.Provider, { value: { readOnly, commit: null, snapshot: null } }, bar),
          ),
        ),
      ),
    );
  });
  await act(async () => {});
}

const patternsButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Viewed patterns…"]')!;

beforeEach(() => {
  // The bar's other queries (setup, sync, ...) are not under test: let them hang instead of failing.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  settings.value = { viewed_patterns: '*.go', viewed_patterns_auto: false, viewed_patterns_confirm: true };
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === `/api/repos/${SESSION_INFO.repo_id}/settings`) return settings.value;
    return new Promise(() => {});
  });
  apiPost.mockReset();
  useAppStore.setState({ selectedSessionId: SESSION_ID, viewedPatternsDialog: null, toasts: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('HeaderBar Viewed patterns button', () => {
  it('is in the header bar, with its label as the title', async () => {
    await mount();
    expect(patternsButton()).toBeTruthy();
    expect(patternsButton().title).toBe('Viewed patterns…');
  });

  it('has the row disabled while a commit is shown (read-only)', async () => {
    await mount(true);
    expect(patternsButton().disabled).toBe(true);
  });

  it('opens the editor for this session', async () => {
    await mount();
    await act(async () => patternsButton().click());
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'edit', sessionId: SESSION_ID });
  });
});

describe('HeaderBar Viewed patterns… row, once the button has moved into the "…" menu', () => {
  const row = () =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent?.trim() === 'Viewed patterns…');
  let overflow: ReturnType<typeof forceHeaderOverflow>;
  beforeEach(() => {
    overflow = forceHeaderOverflow();
  });
  afterEach(() => overflow.restore());

  async function openMenu(readOnly = false) {
    await mount(readOnly);
    await overflow.fire();
    expect(patternsButton().className).toContain('hiddenByOverflow');
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click());
  }

  it('opens the editor for this session', async () => {
    await openMenu();
    await act(async () => row()!.click());
    expect(useAppStore.getState().viewedPatternsDialog).toEqual({ kind: 'edit', sessionId: SESSION_ID });
  });

  it('is off while a commit is shown (read-only)', async () => {
    await openMenu(true);
    expect(row()!.disabled).toBe(true);
  });
});
