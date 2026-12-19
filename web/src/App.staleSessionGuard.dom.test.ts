// @vitest-environment happy-dom
//
// `StaleSessionGuard` drops a Review selection that is a Develop worktree's branch session (Issue #1168,
// docs/design.md §59「Develop と Review のセッションを分ける」), whether or not the session list is on screen.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StaleSessionGuard } from './App';
import { keys } from './api/queries';
import { resetReviewOnlyForTest } from './lib/reviewOnly';
import { useAppStore } from './store';

let list: unknown[] = [];
vi.mock('./api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api/client')>()),
  apiGet: (path: string) => {
    if (path === '/api/sessions') return Promise.resolve(list);
    return new Promise(() => {});
  },
  apiPost: () => Promise.resolve(undefined),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const rec = (id: number, develop: boolean, kind: unknown) => ({ id, develop, kind });

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(StaleSessionGuard)));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  resetReviewOnlyForTest();
  act(() => root.unmount());
  container.remove();
});

describe('StaleSessionGuard and Develop branch sessions', () => {
  it('drops a selected Develop branch session', async () => {
    list = [rec(5, true, { type: 'local_branch', name: 'feat' })];
    useAppStore.setState({ selectedSessionId: 5 });
    await mount();
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBeNull());
  });

  it('keeps a Review session and a Develop PR session', async () => {
    list = [rec(5, false, { type: 'local_branch', name: 'feat' }), rec(6, true, { type: 'pull_request', number: 3 })];
    useAppStore.setState({ selectedSessionId: 5 });
    await mount();
    // The list is in the cache, and the guard has had its turn.
    await vi.waitFor(() => expect(qc.getQueryData(keys.sessions())).toBeDefined());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useAppStore.getState().selectedSessionId).toBe(5);
    await act(async () => useAppStore.setState({ selectedSessionId: 6 }));
    expect(useAppStore.getState().selectedSessionId).toBe(6);
  });
});

describe('StaleSessionGuard on the Review-only page (docs/design.md §107)', () => {
  it('drops a selected Develop branch session and says why, once', async () => {
    resetReviewOnlyForTest(true);
    list = [rec(5, true, { type: 'local_branch', name: 'feat' })];
    useAppStore.setState({ selectedSessionId: 5, toasts: [] });
    await mount();
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBeNull());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useAppStore.getState().toasts).toHaveLength(1);
    expect(useAppStore.getState()).toMatchObject({ appMode: 'review', developSessionId: null });
  });

  it('says nothing for a Review session', async () => {
    resetReviewOnlyForTest(true);
    list = [rec(5, false, { type: 'pull_request', number: 3 })];
    useAppStore.setState({ selectedSessionId: 5, toasts: [] });
    await mount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useAppStore.getState().selectedSessionId).toBe(5);
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('a normal page drops it without a notice', async () => {
    resetReviewOnlyForTest(false);
    list = [rec(5, true, { type: 'local_branch', name: 'feat' })];
    useAppStore.setState({ selectedSessionId: 5, toasts: [] });
    await mount();
    await vi.waitFor(() => expect(useAppStore.getState().selectedSessionId).toBeNull());
    expect(useAppStore.getState().toasts).toEqual([]);
  });
});
