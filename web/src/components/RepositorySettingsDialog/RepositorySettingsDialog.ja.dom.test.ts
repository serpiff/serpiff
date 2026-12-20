// @vitest-environment happy-dom
//
// `RepositorySettingsDialog` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言").

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { RepositorySettingsDialog } from './RepositorySettingsDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  apiGet.mockReset();
  apiGet.mockResolvedValue({ viewed_patterns: '', viewed_patterns_auto: false, viewed_patterns_confirm: true, max_managed_worktrees: null, auto_review_sessions: false, auto_review_sessions_since: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

describe('RepositorySettingsDialog in Japanese', () => {
  it('words the title, the fields and the buttons', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(RepositorySettingsDialog, { repo: REPO, onClose: vi.fn() })));
    });
    expect(container.querySelector('h2')!.textContent).toBe('リポジトリの設定 — noi/serpiff');
    expect([...container.querySelectorAll('label')].map((l) => l.textContent)).toEqual(['セットアップスクリプト', '管理ワークツリー', '自分にレビューが依頼されたらセッションを作る']);
    expect(container.textContent).toContain('レビュー依頼');
    expect(container.textContent).toContain('セッションを開かなくても、空いている管理ワークツリーを用意してセットアップスクリプトを走らせます。forkからのPRはセッションだけ作ります');
    expect(container.textContent).toContain('管理ワークツリーをセッションに割り当てるたびに/bin/shで実行します');
    expect(container.querySelector('input')!.getAttribute('placeholder')).toBe('既定');
    expect([...container.querySelectorAll('button')].map((b) => b.textContent).slice(-2)).toEqual(['キャンセル', '保存する']);
  });

  it('words the error for a number out of range', async () => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(RepositorySettingsDialog, { repo: REPO, onClose: vi.fn() })));
    });
    const input = container.querySelector('#repo-settings-max-worktrees') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '100');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('1から99までの整数を入力してください。既定にするには空のままにします');
  });
});
