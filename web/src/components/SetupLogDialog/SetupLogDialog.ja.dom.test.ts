// @vitest-environment happy-dom
//
// `SetupLogDialog` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言").

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import type { SetupScriptRun } from '../../api/types';
import { useAppStore } from '../../store';
import { SetupLogDialog } from './SetupLogDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body: unknown, headers?: Record<string, string>) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body: unknown, headers?: Record<string, string>) => apiPost(path, body, headers),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FAILED: SetupScriptRun = { status: 'failed', exit_code: 3, reason: null, finished_at: '2026-10-14T00:00:00Z' };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  apiGet.mockReset();
  apiPost.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

async function mount(setup: SetupScriptRun, log: string, truncated = false) {
  apiGet.mockResolvedValue({ setup, log, truncated });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
        createElement(SetupLogDialog, { sessionId: 7, setup, repo: { ...REPO, setup_script: 'npm ci' }, onClose: vi.fn() }),
      ),
    );
  });
  await vi.waitFor(() => expect(container.querySelector('pre')!.textContent).not.toBe(''));
}

const button = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement | undefined;

describe('SetupLogDialog in Japanese', () => {
  it('words the title, the state, the field and the buttons', async () => {
    await mount(FAILED, 'boom\n', true);
    expect(container.querySelector('h2')!.textContent).toBe('セットアップスクリプト');
    expect(container.querySelector('[role="status"]')!.textContent).toBe('失敗（終了コード3）');
    expect(container.querySelector('[role="status"]')!.getAttribute('title')).toBe(`${new Date(FAILED.finished_at!).toLocaleString('ja')}に終了`);
    expect(container.querySelector('pre')!.getAttribute('aria-label')).toBe('セットアップスクリプトのログ');
    expect(container.textContent).toContain('ログの先頭は切り詰められています');
    expect(container.textContent).toContain(`${REPO.owner}/${REPO.name}のすべてのセッションで共有されます`);
    expect(button('再実行する')).toBeDefined();
    expect(button('閉じる')).toBeDefined();
  });

  it('words the empty log and the refusal of a run', async () => {
    await mount(FAILED, '');
    expect(container.querySelector('pre')!.textContent).toBe('まだ出力がありません');
    apiPost.mockRejectedValue(new ApiError(409, 'preparing', undefined, undefined, undefined, undefined, 'worktree_preparing'));
    await act(async () => button('再実行する')!.click());
    expect(container.querySelector('[role="alert"]')!.textContent).toBe('ワークツリーをまだ準備しています。しばらくしてからもう一度実行してください');
  });
});
