// @vitest-environment happy-dom
//
// `NewSessionForm`, the PR picker and the branch picker in Japanese (Issue #856, docs/design.md §44
// "web の残りの文言").

import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../../store';
import { NewSessionForm } from './NewSessionForm';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPO = {
  id: 1,
  path: '/r',
  owner: 'noi',
  name: 'serpiff',
  worktree_root: null,
  created_at: '2026-09-01T09:00:00Z',
  effective_worktree_root: '/w',
  display_path: '/r',
  default_base_ref: 'origin/main',
  default_base_ref_source: 'fallback',
};

let container: HTMLDivElement;
let root: Root;
let repos: unknown[];

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  repos = [REPO];
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos') return repos;
    if (path === '/api/repos/1/pulls') {
      return { review_requested: [], review_requested_total: 0, yours: [], yours_total: 0, assigned: [], assigned_total: 0 };
    }
    if (path === '/api/repos/1/branches') return { branches: [], total: 0 };
    if (path === '/api/repos/1/worktrees') return [];
    if (path.startsWith('/api/repos/1/branch-pull?')) return { pull_request: null };
    throw new Error(`unexpected GET ${path}`);
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  focusManager.setFocused(undefined);
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
}

async function mount() {
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(NewSessionForm, { onCreated: vi.fn(), onCancel: vi.fn() })),
    );
  });
  await settle();
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function chooseBranchTarget() {
  const target = container.querySelector('#nsf-target') as HTMLSelectElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(target, 'local_branch');
    target.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const labels = () => [...container.querySelectorAll('label')].map((l) => l.textContent);

describe('NewSessionForm in Japanese', () => {
  it('words the labels and buttons of a pull request session', async () => {
    await mount();
    expect(labels()).toEqual(['リポジトリ', '対象', 'PR番号', 'ワークツリー']);
    expect(container.querySelector('#nsf-pr-number')!.textContent).toBe('Pull Requestを選択…');
    expect([...container.querySelectorAll('#nsf-target option')].map((o) => o.textContent)).toEqual(['Pull Request', 'ローカルブランチ']);
    expect([...container.querySelectorAll('#nsf-worktree-mode option')].map((o) => o.textContent)).toEqual(['serpiffが管理', '既存のパス']);
    expect(container.querySelector('button[aria-label="新しいリポジトリ"]')).not.toBeNull();
    const buttons = [...container.querySelectorAll('button[type="button"], button[type="submit"]')].map((b) => b.textContent);
    expect(buttons.slice(-2)).toEqual(['キャンセル', '作成']);
  });

  it('explains the managed worktree', async () => {
    await mount();
    expect(container.textContent).toContain('このリポジトリのセッションでserpiffが使い回すワークツリーにチェックアウトします');
  });

  it('words the Base ref hint with the command in place', async () => {
    await mount();
    await chooseBranchTarget();
    const hint = container.querySelector('#nsf-base-ref')!.parentElement!.querySelector('span')!;
    expect(hint.textContent).toBe(
      '空のままにするとorigin/mainとの差分を表示します（origin/HEADが未設定か古くなっています。originの既定のブランチを使うなら、git remote set-head origin --autoを実行してください）',
    );
    expect(hint.querySelector('code')!.textContent).toBe('git remote set-head origin --auto');
  });

  it('words the error of a press of Create with nothing entered', async () => {
    await mount();
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain('有効なPR番号を入力してください');
  });

  it('words the PR picker', async () => {
    await mount();
    await click(container.querySelector('#nsf-pr-number')!);
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('h2')!.textContent).toBe('Pull Request');
    expect(dialog.querySelector('input')!.getAttribute('aria-label')).toBe('Pull Requestを検索、または番号を入力');
    expect(dialog.querySelector('input')!.getAttribute('placeholder')).toBe('番号または検索（例：is:open author:@me）');
    expect(dialog.textContent).toContain('開いているPull Requestがありません');
    expect(dialog.querySelector('button[aria-label="閉じる"]')).not.toBeNull();
  });

  it('words the branch picker', async () => {
    await mount();
    await chooseBranchTarget();
    await click(container.querySelector('#nsf-branch-name')!);
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('h2')!.textContent).toBe('ブランチ');
    expect(dialog.querySelector('input')!.getAttribute('placeholder')).toBe('ブランチ名');
    expect(dialog.textContent).toContain('ローカルブランチがありません');
  });
});
