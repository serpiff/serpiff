// @vitest-environment happy-dom
//
// `HeaderBar` in Japanese (Issue #854, docs/design.md §44 "差分の画面の文言"): the buttons' names and
// tooltips, the Viewed progress, the Review / Merge buttons, the Commits toggle and the `…` menu.
// The English side is in the other `HeaderBar.*.dom.test.ts`.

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
import { useAppStore } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { HeaderBar } from './HeaderBar';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = SESSION_INFO.id;
let container: HTMLDivElement;
let root: Root;

async function mount(over: { commentCount?: number } = {}) {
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
    totalCount: 5,
    viewedCount: 2,
    commentCount: over.commentCount ?? 0,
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

const byLabel = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  useAppStore.setState({ selectedSessionId: SESSION_ID, language: 'ja', sidebarPanel: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

describe('HeaderBar in Japanese', () => {
  it('names the buttons and shows the shortcut keys in the tooltips', async () => {
    await mount();
    expect(byLabel('Commits、' + COMMITS_BRANCHES.commits.length)!.title).toBe('Commits（g）');
    expect(byLabel('レビュー')!.title).toBe('レビュー（r）');
    expect(byLabel('更新')!.title).toBe('更新');
    expect(byLabel('設定')!.title).toBe('設定（,）');
    expect(byLabel('Viewedパターン…')!.title).toBe('Viewedパターン…');
    expect(byLabel('Developで開く')!.title).toBe('Developで開く');
    expect(byLabel('キーボードショートカット')).toBeNull(); // Keyboard shortcuts is a row of the … menu, not a button
    expect(byLabel('その他の操作')!.title).toBe('その他の操作');
  });

  it('words the Viewed progress, the Review button and the merge button', async () => {
    await mount();
    expect(container.textContent).toContain('2/5がViewed');
    expect(container.querySelector('[title="5ファイル中2ファイルがViewed"]')).not.toBeNull();
    expect(byLabel('レビュー')!.textContent).toBe('レビュー');
    await mount({ commentCount: 3 });
    expect(byLabel('レビュー（保留中3件）')).not.toBeNull();
    expect(container.textContent).toContain('マージ');
  });

  it('words the rows of the … menu', async () => {
    await mount();
    await act(async () => byLabel('その他の操作')!.click());
    const menu = container.querySelector('[role="menu"]')!;
    expect(menu.getAttribute('aria-label')).toBe('ヘッダーのその他の操作');
    const rows = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent ?? '');
    expect(rows.some((t) => t.includes('キーボードショートカット'))).toBe(true);
    expect(rows.some((t) => t.includes('セットアップ…'))).toBe(true);
    expect(rows.some((t) => t.includes('セットアップスクリプト…'))).toBe(true);
  });

  it('changes its words when the language changes while it is shown', async () => {
    await mount();
    expect(byLabel('設定')).not.toBeNull();
    await act(async () => useAppStore.setState({ language: 'en' }));
    expect(byLabel('設定')).toBeNull();
    expect(byLabel('Settings')!.title).toBe('Settings (,)');
    await act(async () => useAppStore.setState({ language: 'ja' }));
    expect(byLabel('設定')!.title).toBe('設定（,）');
  });
});
