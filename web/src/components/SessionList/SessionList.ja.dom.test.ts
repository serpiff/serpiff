// @vitest-environment happy-dom
//
// `SessionPanelInline` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言").

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SessionPanelInline } from './SessionList';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
// `confirmAction` asks in the page's own dialog (docs/design.md §48), which these tests do not mount: it is
// answered by the `window.confirm` stub each test sets.
vi.mock('../../lib/tauri', async (importOriginal) =>
  (await import('../../testing/confirmViaWindow')).confirmViaWindow(await importOriginal<typeof import('../../lib/tauri')>()),
);
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiDelete: (path: string) => apiDelete(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let repos: unknown[];
let sessions: unknown[];

beforeEach(() => {
  useAppStore.setState({ language: 'ja', collapsedRepos: new Set(), selectedSessionId: null });
  repos = [{ ...REPO, clone_missing: true }];
  sessions = [];
  apiGet.mockReset();
  apiDelete.mockReset();
  vi.unstubAllGlobals();
  apiGet.mockImplementation(async (path) => (path === '/api/repos' ? repos : sessions));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(SessionPanelInline, {})));
  });
  await vi.waitFor(() => expect(container.querySelector('[role="group"]')).not.toBeNull());
}

describe('SessionPanelInline in Japanese', () => {
  it('words the rows and the repository header buttons', async () => {
    await mount();
    expect(container.querySelector('[role="listbox"]')!.getAttribute('aria-label')).toBe('セッション');
    expect(container.textContent).toContain('新しいセッション');
    expect(container.textContent).toContain('セッションがありません');
    expect(container.textContent).toContain('クローンが見つかりません');
    const labels = [...container.querySelectorAll('[role="group"] button[aria-label]')].map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual([
      `${REPO.owner}/${REPO.name}に新しいセッション`,
      'リポジトリの設定',
      `リポジトリ${REPO.owner}/${REPO.name}を削除`,
    ]);
  });

  it('words the pull request row and its buttons', async () => {
    sessions = [{ ...SESSION_INFO, repo_id: REPO.id }];
    await mount();
    await vi.waitFor(() => expect(container.querySelector('[role="option"][title]')).not.toBeNull());
    expect(container.querySelector('a[title="GitHubで開く"]')!.getAttribute('aria-label')).toBe('Pull RequestをGitHubで開く');
    expect(container.querySelector('button[aria-label="セッションを削除する"]')).not.toBeNull();
  });

  it('words the deleting state of a repository', async () => {
    repos = [REPO];
    sessions = [{ ...SESSION_INFO, repo_id: REPO.id }];
    apiDelete.mockReturnValue(new Promise(() => {}));
    vi.stubGlobal('confirm', vi.fn(() => true));
    await mount();
    await vi.waitFor(() => expect(container.querySelector('[role="option"][title]')).not.toBeNull());
    await act(async () => {
      container.querySelector(`button[aria-label="リポジトリ${REPO.owner}/${REPO.name}を削除"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await vi.waitFor(() => expect(container.querySelector('[role="group"]')!.getAttribute('aria-busy')).toBe('true'));
    expect(container.querySelector('[role="group"]')!.textContent).toContain('削除しています…');
    expect(container.querySelector('button[aria-label="リポジトリの設定"]')).toBeNull();
    expect((container.querySelector('button[aria-label="セッションを削除する"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('words the empty state', async () => {
    repos = [];
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(SessionPanelInline, {})));
    });
    await vi.waitFor(() => expect(container.textContent).toContain('リポジトリがまだありません'));
  });
});
