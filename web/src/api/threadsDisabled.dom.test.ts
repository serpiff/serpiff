// @vitest-environment happy-dom
//
// `useThreads` hands back no data while it is not enabled, though the cache holds some: the Develop screen
// (docs/design.md §68) reads a branch session's PR threads under the same key, and the Review diff of that
// session (no pull request of its own, so not enabled) must not draw them.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ThreadsInfo } from './types';
import { keys, useThreads } from './queries';

const getThreads = vi.fn();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  getThreads: (id: number) => getThreads(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cached = { head_sha: 'a'.repeat(40), last_review_at: null, threads: [{ id: 'T1' }], poll_interval_secs: 0 } as unknown as ThreadsInfo;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

async function seen(enabled: boolean) {
  getThreads.mockReset().mockResolvedValue(cached);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.threads(7), cached);
  const record = vi.fn<(d: ThreadsInfo | undefined) => void>();
  function Probe() {
    record(useThreads(7, enabled).data);
    return null;
  }
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe)));
  });
  return record.mock.calls.at(-1)?.[0];
}

describe('useThreads', () => {
  it('returns the cached threads while enabled', async () => {
    expect((await seen(true))?.threads).toHaveLength(1);
  });

  it('returns no data and reads nothing while not enabled, whatever the cache holds (a branch session in Review)', async () => {
    expect(await seen(false)).toBeUndefined();
    expect(getThreads).not.toHaveBeenCalled();
  });
});
