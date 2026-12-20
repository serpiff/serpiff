// @vitest-environment happy-dom
//
// `ApproveCloseDialog` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言").

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ApproveCloseDialog } from './ApproveCloseDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = SESSION_INFO.id;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useAppStore.setState({ language: 'ja', selectedSessionId: ID, approveCloseOpenFor: ID });
  apiGet.mockReset();
  apiGet.mockImplementation(async () => SESSION_INFO);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en', selectedSessionId: null, approveCloseOpenFor: null });
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(ApproveCloseDialog)));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

// The ✕ has only an aria-label; these are the text buttons.
const buttons = () => [...container.querySelectorAll('button')].filter((b) => !b.hasAttribute('aria-label')).map((b) => b.textContent);

describe('ApproveCloseDialog in Japanese', () => {
  it('words the question, the checkbox and the buttons', async () => {
    await mount();
    const text = container.querySelector('[role="alertdialog"]')!.textContent!;
    expect(text).toContain('このセッションを閉じますか？');
    expect(text).toContain('PR #412を承認しました');
    expect(text).toContain('セッションを削除する');
    expect(text).toContain('管理ワークツリーは次のセッションで使い回します。未コミットの変更は失われます');
    expect(buttons()).toEqual(['開いたままにする', 'セッションを閉じる']);
  });

  it('turns the primary button into the delete button with the checkbox', async () => {
    await mount();
    await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(buttons()).toEqual(['開いたままにする', 'セッションを削除する']);
  });
});
