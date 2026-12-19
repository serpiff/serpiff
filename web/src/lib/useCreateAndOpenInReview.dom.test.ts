// @vitest-environment happy-dom
//
// `useCreateAndOpenInReview` (docs/design.md §74 「移る（Review）」, §59): one creation at a time (a press while one is in
// flight sends nothing), and the move is dropped when the mode, or in Review the selected session, changed meanwhile.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { useAppStore } from '../store';
import { useCreateAndOpenInReview } from './useCreateAndOpenInReview';

const apiPost = vi.hoisted(() => vi.fn<(path: string, body?: unknown) => Promise<unknown>>());
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Run = ReturnType<typeof useCreateAndOpenInReview>;
const hook: { run: Run } = { run: () => Promise.reject(new Error('not mounted')) };
let container: HTMLDivElement;
let root: Root;
let finish: (v: unknown) => void;
let fail: (e: unknown) => void;

function Harness({ onRun }: { onRun: (run: Run) => void }) {
  onRun(useCreateAndOpenInReview());
  return null;
}

beforeEach(() => {
  apiPost.mockReset().mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  );
  useAppStore.setState({ appMode: 'review', selectedSessionId: 1, toasts: [] });
  container = document.createElement('div');
  root = createRoot(container);
  act(() => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Harness, { onRun: (r) => { hook.run = r; } }))));
});

afterEach(() => act(() => root.unmount()));

const target = { repoId: 1, number: 9 };

describe('useCreateAndOpenInReview', () => {
  it('sends one request for a second press while the creation is running', async () => {
    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = hook.run(target, 'review');
    });
    await act(async () => {
      await hook.run(target, 'review');
    });
    expect(apiPost).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ id: 5 });
      await first;
    });
    expect(useAppStore.getState().selectedSessionId).toBe(5);
  });

  it('pressed in Review, stays when another session was selected since (the created one and a 409\'s too)', async () => {
    let p: Promise<void> = Promise.resolve();
    await act(async () => {
      p = hook.run(target, 'review');
    });
    useAppStore.setState({ selectedSessionId: 2 });
    await act(async () => {
      finish({ id: 5 });
      await p;
    });
    expect(useAppStore.getState().selectedSessionId).toBe(2);
    await act(async () => {
      p = hook.run(target, 'review');
    });
    useAppStore.setState({ selectedSessionId: 3 });
    await act(async () => {
      fail(new ApiError(409, 'exists', 77, undefined, undefined, undefined, 'session_already_exists'));
      await p;
    });
    expect(useAppStore.getState().selectedSessionId).toBe(3);
  });

  it('pressed in Develop, does not look at the selection (only at the mode)', async () => {
    useAppStore.setState({ appMode: 'develop' });
    let p: Promise<void> = Promise.resolve();
    await act(async () => {
      p = hook.run(target, 'develop');
    });
    useAppStore.setState({ selectedSessionId: 2 });
    await act(async () => {
      finish({ id: 5 });
      await p;
    });
    expect(useAppStore.getState().appMode).toBe('review');
    expect(useAppStore.getState().selectedSessionId).toBe(5);
  });
});
