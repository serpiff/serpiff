// @vitest-environment happy-dom
//
// The stack query (Issue #1336, docs/design.md §74 「取り直し」): read when enabled (and again on coming back), polled
// by `poll_interval_secs` (0: never; a 401 / 403 stops it, a rate limit goes on), a failed re-read keeps the last
// answer, read again when the popover opens, by a manual Refresh and after the PR state writes, when the PR's state in the
// session list moves (a merge that finishes outside: `session_updated` → session info → list → stack), and through the
// `keys.session(id)` prefix (the head reconcile, Develop's signature refresh).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { apiErrorWithCode } from './apiErrorWithCode';
import { onSessionUpdated } from './events';
import { keys, useClosePullRequest, useDeleteBranch, useRefresh, useSession, useSessions, useStack } from './queries';
import type { MergeInfo, SessionRecord, StackInfo } from './types';

const apiPost = vi.fn<(path: string) => Promise<unknown>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getStack = vi.fn<(id: number) => Promise<StackInfo>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string) => apiPost(path),
  apiGet: (path: string) => apiGet(path),
  getStack: (id: number) => getStack(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (poll: number, position = 2): StackInfo => ({
  stack: { number: 9, url: 'https://github.com/o/r/stack/9', position, size: 3, base_ref: 'main', total: 3, entries: [] },
  poll_interval_secs: poll,
});
const merge = (state: 'open' | 'closed' | 'merged', is_draft = false) =>
  ({ state, is_draft, can_update: true, can_close: true, can_reopen: false, merge_commit_sha: null }) as unknown as MergeInfo;
const row = (id: number, pr_state: 'open' | 'merged', branch = false, draft = false, branchNumber = 5) =>
  ({ id, github_sync: { state: 'follow' }, worktree_status: 'ok', head_sha: 'h', kind: branch ? { type: 'local_branch', name: 'b' } : { type: 'pull_request', number: 5 }, pr_state: branch ? null : pr_state, pr_draft: branch ? null : draft, branch_pr: branch ? { number: branchNumber, state: pr_state } : null }) as unknown as SessionRecord;
/** What the server answers for the list and the session info; a test changes it to "the PR was merged outside". */
let sessionRow = row(7, 'open');
/** The other session of the list (id 8). */
let otherRow = row(8, 'open');
/** What the list's GET waits for, when a test holds it back. */
let listGate: Promise<void> | null = null;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let refresh: ReturnType<typeof useRefresh>;
let close: ReturnType<typeof useClosePullRequest>;
let current: { isError: boolean; data: StackInfo | undefined };
let deleteBranch: ReturnType<typeof useDeleteBranch>;

function Harness({ id, enabled, popoverOpen, watching }: { id: number; enabled: boolean; popoverOpen: boolean; watching: boolean }) {
  const q = useStack(id, enabled, popoverOpen);
  const seen = { isError: q.isError, data: q.data }; // read in render: what the observer tracks
  const a = useRefresh(id);
  const b = useClosePullRequest();
  const c = useDeleteBranch();
  // Review has both mounted; the list is also what the Develop screen reads.
  useSession(watching ? id : undefined);
  useSessions();
  useEffect(() => {
    refresh = a;
    close = b;
    deleteBranch = c;
    current = seen;
  });
  return null;
}
async function render(props: Partial<{ id: number; enabled: boolean; popoverOpen: boolean; watching: boolean }> = {}) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness, { id: 7, enabled: true, popoverOpen: false, watching: true, ...props })));
  });
  await settle();
}
async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
function interval(): number | false | undefined {
  const query = qc.getQueryCache().find({ queryKey: keys.stack(7) })!;
  const fn = query.observers[0].options.refetchInterval as (q: Query) => number | false | undefined;
  return fn(query);
}
const refetchStack = () => act(async () => void (await qc.refetchQueries({ queryKey: keys.stack(7) })));

beforeEach(() => {
  apiPost.mockReset().mockResolvedValue({});
  sessionRow = row(7, 'open');
  otherRow = row(8, 'open');
  listGate = null;
  apiGet.mockReset().mockImplementation(async (path) => {
    if (path === '/api/sessions') {
      await listGate;
      return [sessionRow, otherRow];
    }
    return path === '/api/sessions/7' ? sessionRow : merge('open');
  });
  getStack.mockReset().mockResolvedValue(info(45));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useStack reads', () => {
  it('reads nothing while not enabled, and once when selected', async () => {
    await render({ enabled: false });
    expect(getStack).not.toHaveBeenCalled();
    await render({ enabled: true });
    expect(getStack).toHaveBeenCalledTimes(1);
  });

  it('reads again on coming back to a session whose cache is there', async () => {
    await render();
    await render({ id: 8 });
    expect(getStack).toHaveBeenCalledTimes(2);
    await render({ id: 7 });
    expect(getStack).toHaveBeenCalledTimes(3);
    expect(getStack).toHaveBeenLastCalledWith(7);
  });

  it('reads again when the popover opens, once', async () => {
    await render();
    await render({ popoverOpen: true });
    expect(getStack).toHaveBeenCalledTimes(2);
    await render({ popoverOpen: true });
    expect(getStack).toHaveBeenCalledTimes(2);
  });

  it('a manual Refresh and the head reconcile’s prefix read it again', async () => {
    await render();
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(2);
    await act(async () => {
      await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] === 'session' && q.queryKey[1] === 7 && q.queryKey[2] !== 'merge' });
    });
    expect(getStack).toHaveBeenCalledTimes(3);
  });

  it('is read again after closing the pull request (a PR state write)', async () => {
    apiPost.mockResolvedValue(merge('closed'));
    await render();
    await act(async () => {
      await close.mutateAsync({ sessionId: 7 });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(2);
  });

  it('is not read again after deleting the branch (the stack did not move)', async () => {
    apiPost.mockResolvedValue(merge('merged'));
    await render();
    await act(async () => {
      await deleteBranch.mutateAsync({ sessionId: 7 });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(1);
  });

  it('is read again when the PR is merged outside (session_updated → session info → list → stack)', async () => {
    await render();
    expect(getStack).toHaveBeenCalledTimes(1);
    sessionRow = row(7, 'merged');
    await act(async () => {
      onSessionUpdated(qc, 7);
    });
    await settle();
    expect(qc.getQueryData<SessionRecord[]>(keys.sessions())![0].pr_state).toBe('merged');
    expect(getStack).toHaveBeenCalledTimes(2);
  });

  it('is read again when the list alone says a branch session’s PR moved (the Develop screen)', async () => {
    sessionRow = row(7, 'open', true);
    await render({ watching: false });
    sessionRow = row(7, 'merged', true);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(2);
  });

  it('does not read again for a first sight of the state or an unchanged list', async () => {
    await render();
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(1);
  });

  it('reads nothing of another session, and nothing with no observer', async () => {
    await render();
    await render({ id: 8 });
    expect(getStack.mock.calls).toEqual([[7], [8]]);
    // Session 7 is no longer observed: its invalidation reads nothing, and a change of its row alone moves nothing of 8.
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7] });
    });
    sessionRow = row(7, 'merged');
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(getStack.mock.calls).toEqual([[7], [8]]);
    // And a session that never had an observer has no cache.
    expect(qc.getQueryData(keys.stack(9))).toBeUndefined();
  });

  it('does not read again for switching the id, though the two rows differ', async () => {
    otherRow = row(8, 'merged');
    await render();
    await render({ id: 8 });
    expect(getStack.mock.calls).toEqual([[7], [8]]);
  });

  it('reads again for a draft switch of an open PR, once, but not for a draft flag under a merged one', async () => {
    await render();
    sessionRow = row(7, 'open', false, true);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(2);
    sessionRow = row(7, 'merged', false, true);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(3);
    sessionRow = row(7, 'merged', false, false);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(3);
  });

  it('reads again when another PR takes the branch session’s place, not for the list arriving', async () => {
    let open: () => void = () => {};
    listGate = new Promise<void>((r) => (open = r));
    sessionRow = row(7, 'open', true, false, 5);
    await render({ watching: false });
    expect(getStack).toHaveBeenCalledTimes(1);
    await act(async () => {
      open();
    });
    await settle();
    expect(qc.getQueryData<SessionRecord[]>(keys.sessions())).toBeDefined();
    expect(getStack).toHaveBeenCalledTimes(1);
    sessionRow = row(7, 'open', true, false, 6);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sessions() });
    });
    await settle();
    expect(getStack).toHaveBeenCalledTimes(2);
  });
});

describe('useStack polling', () => {
  beforeEach(() => render());

  it('re-reads every poll_interval_secs of the response', () => {
    expect(interval()).toBe(45_000);
  });

  it('does not poll when the interval is 0', async () => {
    getStack.mockResolvedValue(info(0));
    await refetchStack();
    expect(interval()).toBe(false);
  });

  it('stops after a 401 or a permission 403', async () => {
    for (const status of [401, 403]) {
      getStack.mockRejectedValue(new ApiError(status, 'Resource not accessible'));
      await refetchStack();
      expect(interval()).toBe(false);
    }
  });

  it('goes on after a rate-limit 403 or a 502', async () => {
    getStack.mockRejectedValue(apiErrorWithCode(403, 'API rate limit exceeded', 'rate_limited'));
    await refetchStack();
    expect(interval()).toBe(45_000);
    getStack.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await refetchStack();
    expect(interval()).toBe(45_000);
  });

  it('keeps the last answer when a re-read fails', async () => {
    getStack.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await refetchStack();
    await settle();
    expect(qc.getQueryState(keys.stack(7))?.status).toBe('error');
    expect(current.isError).toBe(true);
    expect(current.data?.stack?.position).toBe(2);
  });
});

describe('useStack with a failing first read', () => {
  it('has no data, shows the error and starts no poll', async () => {
    getStack.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await render();
    expect(current.isError).toBe(true);
    expect(current.data).toBeUndefined();
    expect(interval()).toBe(false);
  });
});
