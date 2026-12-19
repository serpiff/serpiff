// @vitest-environment happy-dom
//
// The Review header (Issue #1167, docs/design.md §68): Merge / Merged / Closed only. Close, Reopen and the draft
// switch are rows of the Details panel, so the header has none of them, in any state or width.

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
import type { PrState } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { HeaderBar } from './HeaderBar';
import { forceHeaderOverflow } from './headerOverflowTestKit';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id;
let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn((_url: string) => new Promise<Response>(() => {}));

async function mount(prState: PrState | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.repos(), [REPO, OTHER_REPO]);
  qc.setQueryData(keys.sessions(), SESSIONS_QUIET);
  qc.setQueryData(keys.files(SESSION_ID), FILES);
  qc.setQueryData(keys.commits(SESSION_ID), COMMITS_BRANCHES);
  qc.setQueryData(keys.settings(), SETTINGS);
  const bar = createElement(HeaderBar, {
    sessionId: SESSION_ID,
    info: { ...SESSION_INFO, pr_state: prState },
    scrollElRef: { current: null },
    totalCount: 5,
    viewedCount: 2,
    commentCount: 0,
    refreshAttention: false,
    githubSyncAttention: false,
    newCommitsAttention: false,
    connectionAttention: false,
    onRefresh: vi.fn(),
    refreshPending: false,
    onOpenSetupLog: vi.fn(),
  });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(SearchCurrentNavContext.Provider, { value: EMPTY_SEARCH_NAV }, bar),
        ),
      ),
    );
  });
  await act(async () => {});
}

const mergeButton = () =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => ['Merge', 'Merged', 'Closed'].includes(b.getAttribute('aria-label') ?? ''));
const labels = () => [...container.querySelectorAll('button')].map((b) => b.textContent ?? '');

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  useAppStore.setState({ selectedSessionId: SESSION_ID, language: 'en', sidebarPanel: null, prActionRequest: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('HeaderBar and the pull request actions', () => {
  it('has the Merge / Merged / Closed button and no Close, Reopen or draft button, and reads no merge box', async () => {
    for (const [state, label] of [
      ['open', 'Merge'],
      [null, 'Merge'],
      ['closed', 'Closed'],
      ['merged', 'Merged'],
    ] as const) {
      await mount(state);
      expect(mergeButton()!.getAttribute('aria-label')).toBe(label);
      expect(container.querySelector('[data-pr-action]')).toBeNull();
      for (const text of ['Close', 'Reopen', 'Convert to draft', 'Ready for review']) expect(labels()).not.toContain(text);
      act(() => root.unmount());
      root = createRoot(container);
    }
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/merge'))).toBe(false);
  });

  it('the Merge button is green while the pull request is open', async () => {
    await mount('open');
    expect(mergeButton()!.className).toMatch(/mergeButtonOpen/);
    await mount('merged');
    expect(mergeButton()!.className).not.toMatch(/mergeButtonOpen/);
  });

  it('the squeezed bar\'s … menu has no such rows either', async () => {
    const overflow = forceHeaderOverflow();
    try {
      await mount('open');
      await overflow.fire();
      await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!.click());
      const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((r) => r.textContent ?? '');
      expect(rows.some((l) => /Close|draft|Reopen/.test(l))).toBe(false);
    } finally {
      overflow.restore();
    }
  });
});
