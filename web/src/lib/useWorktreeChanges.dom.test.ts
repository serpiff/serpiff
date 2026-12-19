// @vitest-environment happy-dom
//
// When the Develop worktree's snapshot is taken again (docs/design.md §69 「取り直し」): chat -> changes, another worktree
// or range, the end of Claude's answer (not while it answers), a moved pull request head (even while it answers), Refresh and
// `snapshot_unknown`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';
import { ApiError } from '../api/client';
import type { WorktreeChanges } from '../api/types';
import { useWorktreeChanges } from './useWorktreeChanges';
import type { UseWorktreeChangesArgs, WorktreeChangesState } from './useWorktreeChanges';

const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const handle: { state: WorktreeChangesState } = { state: undefined as unknown as WorktreeChangesState };
let n = 0;

const answer = (over: Partial<WorktreeChanges> = {}): WorktreeChanges => ({
  range: 'branch',
  base_sha: 'b'.repeat(40),
  tree_sha: String(n++).padStart(40, '0'),
  head_sha: 'h'.repeat(40),
  commits_ahead: 1,
  uncommitted_files: 2,
  files: 3,
  pr_number: null,
  pr_has_more: false,
  ...over,
});

function Harness(args: UseWorktreeChangesArgs) {
  const result = useWorktreeChanges(args);
  useEffect(() => {
    handle.state = result;
  });
  return null;
}

const base: UseWorktreeChangesArgs = { sessionId: 1, range: 'branch', enabled: true, busy: false, prHeadSha: null };

async function render(over: Partial<UseWorktreeChangesArgs>) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { ...base, ...over })));
  });
  await settle();
}

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const posts = () => apiPost.mock.calls.length;

beforeEach(() => {
  apiPost.mockReset();
  apiPost.mockImplementation(async (_path, body) => answer({ range: (body as { range: 'branch' | 'unpushed' }).range }));
  qc = new QueryClient();
  useAppStore.setState({ snapshotRetake: { requested: 0, done: 0 } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('taking the worktree snapshot', () => {
  it('takes nothing while the chat shows, and one when the changes open', async () => {
    await render({ enabled: false });
    expect(posts()).toBe(0);
    expect(handle.state.data).toBeNull();
    await render({ enabled: true });
    expect(posts()).toBe(1);
    expect(apiPost).toHaveBeenLastCalledWith('/api/sessions/1/worktree-changes', { range: 'branch' });
    expect(handle.state.data?.files).toBe(3);
  });

  it('takes it again when the changes are opened again, keeping the last answer meanwhile', async () => {
    await render({});
    const first = handle.state.data;
    await render({ enabled: false });
    await render({ enabled: true });
    expect(posts()).toBe(2);
    expect(first).not.toBeNull();
    expect(handle.state.data).not.toBeNull();
  });

  it('takes it again for another range and for another worktree, and shows no answer of the other one', async () => {
    await render({});
    await render({ range: 'unpushed' });
    expect(posts()).toBe(2);
    expect(apiPost).toHaveBeenLastCalledWith('/api/sessions/1/worktree-changes', { range: 'unpushed' });
    expect(handle.state.data?.range).toBe('unpushed');
    let resolveSecond: (v: WorktreeChanges) => void = () => undefined;
    apiPost.mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve as typeof resolveSecond)));
    await render({ sessionId: 2, range: 'unpushed' });
    expect(apiPost).toHaveBeenLastCalledWith('/api/sessions/2/worktree-changes', { range: 'unpushed' });
    expect(handle.state.data).toBeNull();
    expect(handle.state.loading).toBe(true);
    await act(async () => resolveSecond(answer({ range: 'unpushed' })));
    expect(handle.state.data).not.toBeNull();
  });

  it('does not take it again while Claude answers, and does when the answer ends', async () => {
    await render({});
    expect(posts()).toBe(1);
    await render({ busy: true });
    await render({ busy: true });
    expect(posts()).toBe(1);
    await render({ busy: false });
    expect(posts()).toBe(2);
    await render({ busy: false });
    expect(posts()).toBe(2);
  });

  it('opening the changes while Claude answers still takes the first snapshot', async () => {
    await render({ busy: true });
    expect(posts()).toBe(1);
  });

  it('does not take it when the answer ends while the chat shows', async () => {
    await render({ enabled: false, busy: true });
    await render({ enabled: false, busy: false });
    expect(posts()).toBe(0);
  });

  it('takes it again when the pull request head moves, even while Claude answers', async () => {
    await render({ busy: true, prHeadSha: 'a'.repeat(40) });
    expect(posts()).toBe(1);
    await render({ busy: true, prHeadSha: 'a'.repeat(40) });
    expect(posts()).toBe(1);
    await render({ busy: true, prHeadSha: 'c'.repeat(40) });
    expect(posts()).toBe(2);
  });

  it('refreshes on demand, busy or not', async () => {
    await render({ busy: true });
    await act(async () => handle.state.refresh());
    await settle();
    expect(posts()).toBe(2);
  });

  it('takes it again when a query was answered snapshot_unknown (at most once a second)', async () => {
    await render({});
    expect(posts()).toBe(1);
    const unknown = new ApiError(404, 'unknown snapshot', undefined, undefined, undefined, undefined, 'snapshot_unknown');
    const run = (key: string) =>
      qc.fetchQuery({ queryKey: ['snapshot', 1, 'b', 'c', key], queryFn: () => Promise.reject(unknown), retry: false }).catch(() => undefined);
    await act(async () => {
      await run('files');
      await run('diff');
    });
    await settle();
    expect(posts()).toBe(2);
  });

  it('says why a snapshot failed, until the next one is taken', async () => {
    apiPost.mockRejectedValueOnce(new ApiError(409, 'gone', undefined, undefined, undefined, undefined, 'worktree_missing'));
    await render({});
    expect(handle.state.error).toBeInstanceOf(ApiError);
    expect((handle.state.error as ApiError).code).toBe('worktree_missing');
    expect(handle.state.data).toBeNull();
    await act(async () => handle.state.refresh());
    await settle();
    expect(handle.state.error).toBeNull();
    expect(handle.state.data).not.toBeNull();
  });
});

describe('one request for the reasons of one tick', () => {
  it('a pull request target appearing (range and pull request head together) takes one snapshot', async () => {
    await render({});
    expect(posts()).toBe(1);
    await render({ range: 'unpushed', prHeadSha: 'a'.repeat(40) });
    expect(posts()).toBe(2);
    expect(apiPost).toHaveBeenLastCalledWith('/api/sessions/1/worktree-changes', { range: 'unpushed' });
  });

  it('the end of Claude\'s answer and a moved head together take one', async () => {
    await render({ busy: true, prHeadSha: 'a'.repeat(40) });
    expect(posts()).toBe(1);
    await render({ busy: false, prHeadSha: 'b'.repeat(40) });
    expect(posts()).toBe(2);
  });

  it('a failed image asks for a retake, and the answer is marked for the images', async () => {
    await render({});
    expect(posts()).toBe(1);
    await act(async () => useAppStore.getState().requestSnapshotRetake());
    await settle();
    expect(posts()).toBe(2);
    expect(useAppStore.getState().snapshotRetake).toEqual({ requested: 1, done: 1 });
  });
});

describe('the file bodies read from the worktree', () => {
  const seed = () => {
    qc.setQueryData(['session', 1, 'source', 'a.ts'], { text: 'old' });
    qc.setQueryData(['session', 1, 'tokenKind', 'a.ts', 1, 2], { kind: 'identifier' });
    qc.setQueryData(['session', 2, 'source', 'a.ts'], { text: 'other' });
  };
  const stale = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated;

  it('are read again when a snapshot comes out a new tree, and only for that worktree', async () => {
    await render({});
    seed();
    await act(async () => handle.state.refresh());
    await settle();
    expect(stale(['session', 1, 'source', 'a.ts'])).toBe(true);
    expect(stale(['session', 1, 'tokenKind', 'a.ts', 1, 2])).toBe(true);
    expect(stale(['session', 2, 'source', 'a.ts'])).toBeFalsy();
  });

  it('are kept when the tree is the same', async () => {
    const same = answer();
    apiPost.mockResolvedValue(same);
    await render({});
    seed();
    await act(async () => handle.state.refresh());
    await settle();
    expect(stale(['session', 1, 'source', 'a.ts'])).toBeFalsy();
  });

  it('are dropped by the first snapshot too, and when another worktree\'s answer was the last (it cannot be told)', async () => {
    seed();
    await render({});
    expect(stale(['session', 1, 'source', 'a.ts'])).toBe(true);
    qc.setQueryData(['session', 1, 'source', 'b.ts'], { text: 'x' });
    await render({ sessionId: 2 });
    await render({ sessionId: 1 });
    expect(stale(['session', 1, 'source', 'b.ts'])).toBe(true);
  });
});
