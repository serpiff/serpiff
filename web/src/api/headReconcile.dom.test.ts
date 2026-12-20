// @vitest-environment happy-dom
//
// Head reconcile (Issue #139, docs/design.md §3 "head の照合"): whatever
// refetches the session info (a Refresh, an SSE push or (re)connect, coming
// back to a session) compares `(head_sha, merge_base_sha)` with the one last
// seen and drops the session's diffs when it moved, announcing it once.
// Each test uses its own session id: the last-seen heads live at module level.

import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';
import { useSessionEvents } from './events';
import { keys, resetSeenSessionInfoForTest, useHeadReconcile, useRefresh, useSession } from './queries';
import type { SessionInfo } from './types';

const apiPost = vi.fn<(path: string) => Promise<unknown>>();
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string) => apiPost(path),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static CLOSED = 2;
  readyState = 0;
  listeners = new Map<string, (e: unknown) => void>();
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, fn);
  }
  close() {}
  emit(type: string, data?: string) {
    this.listeners.get(type)?.({ data });
  }
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let refresh: ReturnType<typeof useRefresh>;
let sessionId = 0;
let observeDiff = true;
const headChanged = vi.fn<(head: string) => void>();
/** What each announcement said moved: the head or only the base. */
const moves: string[] = [];
const diffFn = vi.fn(async () => 'diff');
/** The head the server reports, per session id. */
const serverHead = new Map<number, string>();
/** The merge-base and the held head (`remote_head`) the server reports, per session id. */
const mergeBase = new Map<number, string>();
const holdRemote = new Map<number, string>();

function Harness() {
  useSessionEvents(sessionId);
  const info = useSession(sessionId);
  useHeadReconcile(info.data, (i, move) => {
    headChanged(i.head_sha);
    moves.push(move);
  });
  // The viewed file's diff, observed like `useFileDiff` does.
  useQuery({ queryKey: keys.fileDiff(sessionId, 'a.ts'), queryFn: diffFn, staleTime: Infinity, enabled: observeDiff });
  const r = useRefresh(sessionId);
  useEffect(() => {
    refresh = r;
  });
  return null;
}

const info = (id: number) =>
  ({ id, kind: { type: 'pull_request', number: 1 }, head_sha: serverHead.get(id), merge_base_sha: mergeBase.get(id) ?? 'm', remote_head: holdRemote.get(id) ?? null, last_opened_at: null }) as unknown as SessionInfo;
const sessionGets = () => apiGet.mock.calls.filter(([p]) => p.split('?')[0] === `/api/sessions/${sessionId}`).length;
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
  await settle();
}
const emitHeadUpdated = (src: FakeEventSource, id: number, head: string) =>
  act(async () => src.emit('head_updated', JSON.stringify({ type: 'head_updated', session_id: id, old_head: 'x', new_head: head })));

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  apiPost.mockReset();
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => info(Number(path.split('?')[0].split('/').pop())));
  headChanged.mockReset();
  moves.length = 0;
  resetSeenSessionInfoForTest();
  diffFn.mockClear();
  serverHead.clear();
  mergeBase.clear();
  holdRemote.clear();
  observeDiff = true;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('head reconcile', () => {
  it('does nothing on the first read', async () => {
    sessionId = 101;
    serverHead.set(101, 'h1');
    await mount();
    expect(headChanged).not.toHaveBeenCalled();
    expect(diffFn).toHaveBeenCalledTimes(1);
    expect(qc.getQueryState(keys.fileDiff(101, 'a.ts'))?.isInvalidated).toBe(false);
  });

  it('drops the chosen Comments / Questions tabs when the head moved', async () => {
    sessionId = 190;
    serverHead.set(190, 'h1');
    apiPost.mockResolvedValue({ type: 'unchanged' });
    await mount();
    useAppStore.setState({ cardTabs: {} });
    useAppStore.getState().setCardTab('k', 'question');
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(useAppStore.getState().cardTabs.k?.tab).toBe('question');
    serverHead.set(190, 'h2');
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(useAppStore.getState().cardTabs).toEqual({});
  });

  it('refetches the diff when a Refresh finds nothing new but the head moved', async () => {
    sessionId = 102;
    serverHead.set(102, 'h1');
    apiPost.mockResolvedValue({ type: 'unchanged' });
    await mount();
    serverHead.set(102, 'h2');
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(headChanged).toHaveBeenCalledTimes(1);
    expect(headChanged).toHaveBeenCalledWith('h2');
    expect(diffFn).toHaveBeenCalledTimes(2);
  });

  it('re-reads the session info after a failed Refresh (the server may have written poll_error)', async () => {
    sessionId = 120;
    serverHead.set(120, 'h1');
    apiPost.mockRejectedValue(new Error('boom'));
    await mount();
    const before = sessionGets();
    await act(async () => {
      await refresh.mutateAsync().catch(() => {});
    });
    await settle();
    expect(sessionGets()).toBe(before + 1);
  });

  it('refetches the diff and the info once each on a Refresh that updated', async () => {
    sessionId = 103;
    serverHead.set(103, 'h1');
    apiPost.mockResolvedValue({ type: 'updated' });
    await mount();
    const infoGets = sessionGets();
    serverHead.set(103, 'h2');
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(headChanged).toHaveBeenCalledTimes(1);
    expect(diffFn).toHaveBeenCalledTimes(2);
    // The reconcile does not drop the info it was just handed.
    expect(sessionGets()).toBe(infoGets + 1);
  });

  it('keeps the review threads while held when only the merge-base moved, and drops the diffs', async () => {
    sessionId = 191;
    serverHead.set(191, 'h1');
    apiPost.mockResolvedValue({ type: 'updated' });
    await mount();
    qc.setQueryData(keys.threads(191), { threads: [] });
    qc.setQueryData(keys.developThreads(191), { threads: [] });
    mergeBase.set(191, 'm2');
    holdRemote.set(191, 'h9');
    // The base-only `head_updated` push (a manual Refresh drops the threads on its own).
    await emitHeadUpdated(FakeEventSource.instances[0]!, 191, 'h1');
    await settle();
    expect(diffFn).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(keys.threads(191))?.isInvalidated).toBe(false);
    // The Develop screen's threads are not part of the diff's reconcile (§59): dropped as before.
    expect(qc.getQueryState(keys.developThreads(191))?.isInvalidated).toBe(true);
    expect(moves).toEqual(['base']);
  });

  it('drops the threads while held when the head moved too', async () => {
    sessionId = 193;
    serverHead.set(193, 'h1');
    await mount();
    qc.setQueryData(keys.threads(193), { threads: [] });
    serverHead.set(193, 'h2');
    mergeBase.set(193, 'm2');
    holdRemote.set(193, 'h9');
    await emitHeadUpdated(FakeEventSource.instances[0]!, 193, 'h2');
    await settle();
    expect(qc.getQueryState(keys.threads(193))?.isInvalidated).toBe(true);
    expect(moves).toEqual(['head']);
  });

  it('drops the threads too when the merge-base moved and the session is not held', async () => {
    sessionId = 192;
    serverHead.set(192, 'h1');
    apiPost.mockResolvedValue({ type: 'updated' });
    await mount();
    qc.setQueryData(keys.threads(192), { threads: [] });
    mergeBase.set(192, 'm2');
    await emitHeadUpdated(FakeEventSource.instances[0]!, 192, 'h1');
    await settle();
    expect(qc.getQueryState(keys.threads(192))?.isInvalidated).toBe(true);
  });

  it('does not announce or drop anything when the head did not move', async () => {
    sessionId = 104;
    serverHead.set(104, 'h1');
    apiPost.mockResolvedValue({ type: 'unchanged' });
    await mount();
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(headChanged).not.toHaveBeenCalled();
    expect(diffFn).toHaveBeenCalledTimes(1);
  });

  it('re-reads the session info on every open, and announces a head that moved while disconnected', async () => {
    sessionId = 105;
    serverHead.set(105, 'h1');
    await mount();
    const src = FakeEventSource.instances[0]!;
    let before = sessionGets();
    await act(async () => src.emit('open'));
    await settle();
    expect(sessionGets()).toBe(before + 1);
    expect(headChanged).not.toHaveBeenCalled();
    // Reconnect after a missed push.
    before = sessionGets();
    serverHead.set(105, 'h2');
    await act(async () => src.emit('open'));
    await settle();
    expect(sessionGets()).toBe(before + 1);
    expect(headChanged).toHaveBeenCalledTimes(1);
    expect(diffFn).toHaveBeenCalledTimes(2);
  });

  it('always has an info GET that starts after the open (not one sent before the subscription)', async () => {
    sessionId = 106;
    serverHead.set(106, 'h1');
    await mount();
    // A refetch sent before a missed push answers late, with the old head.
    let release: (v: unknown) => void = () => {};
    apiGet.mockImplementationOnce(() => new Promise((r) => (release = r)));
    await act(async () => {
      void qc.invalidateQueries({ queryKey: keys.session(106), exact: true });
    });
    const before = sessionGets();
    const stale = info(106);
    serverHead.set(106, 'h2');
    await act(async () => FakeEventSource.instances[0]!.emit('open'));
    await settle();
    expect(sessionGets()).toBe(before + 1);
    release(stale);
    await settle();
    expect(qc.getQueryData<SessionInfo>(keys.session(106))?.head_sha).toBe('h2');
    expect(headChanged).toHaveBeenCalledWith('h2');
  });

  it('announces a head that moved while another session was on screen (cache gone)', async () => {
    sessionId = 107;
    serverHead.set(107, 'h1');
    serverHead.set(108, 'x1');
    await mount();
    sessionId = 108;
    await mount();
    expect(headChanged).not.toHaveBeenCalled();
    // As after gc of the info: the cached info is gone, the last-seen head is not.
    qc.removeQueries({ queryKey: keys.session(107), exact: true });
    serverHead.set(107, 'h2');
    diffFn.mockClear();
    sessionId = 107;
    await mount();
    expect(headChanged).toHaveBeenCalledTimes(1);
    expect(headChanged).toHaveBeenCalledWith('h2');
    // The diff query is back at once, and refetched (not served as fresh).
    expect(diffFn).toHaveBeenCalledTimes(1);
  });

  it('announces a head that moved while another session was on screen (stale cache kept)', async () => {
    sessionId = 109;
    serverHead.set(109, 'h1');
    serverHead.set(110, 'x1');
    await mount();
    sessionId = 110;
    await mount();
    serverHead.set(109, 'h2');
    diffFn.mockClear();
    sessionId = 109;
    await mount();
    // The cached (old) info is shown first, then the refetch reveals h2.
    expect(headChanged).toHaveBeenCalledTimes(1);
    expect(headChanged).toHaveBeenCalledWith('h2');
    expect(diffFn).toHaveBeenCalledTimes(1);
  });

  it('announces a head_updated push once and refetches the diff once', async () => {
    sessionId = 111;
    serverHead.set(111, 'h1');
    await mount();
    const src = FakeEventSource.instances[0]!;
    const infoGets = sessionGets();
    serverHead.set(111, 'h2');
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await emitHeadUpdated(src, 111, 'h2');
    await settle();
    // The push itself only asks for the info (exact); the diff comes from the reconcile.
    const pushDrop = spy.mock.calls[0]![0] as { queryKey?: unknown; exact?: boolean };
    expect(pushDrop).toEqual({ queryKey: keys.session(111), exact: true });
    // A second push for the same head adds nothing.
    await emitHeadUpdated(src, 111, 'h2');
    await settle();
    expect(headChanged).toHaveBeenCalledTimes(1);
    expect(diffFn).toHaveBeenCalledTimes(2);
    expect(sessionGets()).toBe(infoGets + 2);
  });
});
