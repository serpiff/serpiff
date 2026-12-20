// @vitest-environment happy-dom
//
// The open policy (docs/design.md §42 「割り当て」): `GET /api/sessions/{id}?open=1` opens (stamps
// `last_opened_at`, starts a worktree assignment); only opening a session does that, once. Every
// other read of the session info (SSE and focus refetches, invalidations, error retries) is
// plain GETs, or windows left open would take each other's worktree slots in a loop.

import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { StrictMode, act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';
import { useSessionEvents } from './events';
import { keys, retrySession, useOpenSession, usePrepareWorktree, useSession } from './queries';
import type { SessionInfo } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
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
let prepare: ReturnType<typeof usePrepareWorktree>;
/** `worktree_status` the server answers with, by whether the read touched. */
let answer: (touch: boolean) => Partial<SessionInfo> | Error;
/** While set, a touching GET waits here instead of answering (released by calling the entries). */
let holdTouch = false;
let held: (() => void)[] = [];
let strict = false;

function Harness() {
  const id = useAppStore((s) => s.selectedSessionId);
  useOpenSession(id);
  useSessionEvents(id);
  useSession(id ?? undefined);
  const p = usePrepareWorktree(id ?? 0);
  useEffect(() => {
    prepare = p;
  });
  return null;
}

const sessionGets = () => apiGet.mock.calls.map(([p]) => p).filter((p) => p.startsWith('/api/sessions/') && !p.slice(14).includes('/'));
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const select = (id: number | null) =>
  act(async () => {
    useAppStore.setState({ selectedSessionId: id });
  });

beforeEach(async () => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  apiGet.mockReset();
  answer = (touch) => ({ worktree_status: touch ? 'preparing' : 'unassigned' });
  apiGet.mockImplementation(async (path) => {
    if (path.startsWith('/api/sessions/') && !path.slice(14).includes('/')) {
      const touch = path.endsWith('?open=1');
      if (touch && holdTouch) await new Promise<void>((r) => held.push(r));
      const a = answer(touch);
      if (a instanceof Error) throw a;
      return { id: Number(path.slice(14).split('?')[0]), kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', last_opened_at: '2026-10-18T00:00:00Z', github_sync: { enabled: false, state: 'clean', error: null }, ...a } as SessionInfo;
    }
    throw new Error(`unexpected GET ${path}`);
  });
  holdTouch = false;
  held = [];
  strict = false;
  useAppStore.setState({ selectedSessionId: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await mountHarness();
});

async function mountHarness() {
  const tree = createElement(QueryClientProvider, { client: qc }, createElement(Harness));
  await act(async () => {
    root.render(strict ? createElement(StrictMode, null, tree) : tree);
  });
}

afterEach(async () => {
  await select(null);
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('opening a session touches once', () => {
  it('makes one open GET (?open=1) for an opening, and its answer is in the cache', async () => {
    await select(7);
    await settle();
    expect(sessionGets()).toEqual(['/api/sessions/7?open=1']);
    expect(qc.getQueryData<SessionInfo>(keys.session(7))?.worktree_status).toBe('preparing');
  });

  it('reads with a plain GET (no query string) for an invalidation, an SSE push and an error retry', async () => {
    await select(8);
    await settle();
    apiGet.mockClear();
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.session(8), exact: true });
    });
    await act(async () => FakeEventSource.instances[0]?.emit('session_updated', JSON.stringify({ type: 'session_updated', session_id: 8 })));
    await settle();
    answer = () => new Error('boom');
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.session(8), exact: true });
    });
    answer = () => ({ worktree_status: 'ok' });
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.session(8), exact: true });
    });
    const gets = sessionGets();
    expect(gets.length).toBeGreaterThanOrEqual(3);
    expect(gets.every((p) => p === '/api/sessions/8')).toBe(true);
  });

  it('touches again for the next opening, and only once for it', async () => {
    await select(9);
    await settle();
    await select(null);
    apiGet.mockClear();
    await select(9);
    await settle();
    expect(sessionGets()).toEqual(['/api/sessions/9?open=1']);
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.session(9), exact: true });
    });
    expect(sessionGets()).toEqual(['/api/sessions/9?open=1', '/api/sessions/9']);
  });
});

describe('Prepare worktree', () => {
  it('is an ?open=1 GET whose answer replaces the cached info', async () => {
    await select(12);
    await settle();
    qc.setQueryData(keys.session(12), { id: 12, worktree_status: 'unassigned', worktree_path: '' });
    apiGet.mockClear();
    await act(async () => {
      await prepare.mutateAsync();
    });
    expect(sessionGets()).toEqual(['/api/sessions/12?open=1']);
    expect(qc.getQueryData<SessionInfo>(keys.session(12))?.worktree_status).toBe('preparing');
  });
});

describe('the opening is recorded however the touch was made', () => {
  const invalidate = (id: number) =>
    act(async () => {
      await qc.invalidateQueries({ queryKey: keys.session(id), exact: true });
    });

  it('StrictMode (effect, cleanup, effect): the next automatic refetch is plain', async () => {
    strict = true;
    await act(async () => root.render(null));
    await mountHarness();
    holdTouch = true;
    await select(20);
    await settle();
    await act(async () => held.splice(0).forEach((r) => r()));
    await settle();
    expect(sessionGets().filter((p) => p.endsWith('?open=1'))).toHaveLength(1);
    holdTouch = false;
    apiGet.mockClear();
    await invalidate(20);
    expect(sessionGets()).toEqual(['/api/sessions/20']);
  });

  it('A, B, A before the first touch answers: the refetch after it is plain', async () => {
    holdTouch = true;
    await select(21);
    await select(22);
    await select(21);
    await act(async () => held.splice(0).forEach((r) => r()));
    await settle();
    holdTouch = false;
    apiGet.mockClear();
    await invalidate(21);
    expect(sessionGets()).toEqual(['/api/sessions/21']);
  });

  it('an invalidation while the touch is held reads on its own and is not swallowed by it', async () => {
    // Data in the cache: an invalidation then cancels the fetch in flight (without data it joins it).
    qc.setQueryData(keys.session(23), { id: 23, worktree_status: 'unassigned', github_sync: { enabled: false, state: 'clean', error: null } });
    holdTouch = true;
    await select(23);
    apiGet.mockClear();
    answer = (touch) => ({ worktree_status: touch ? 'preparing' : 'ok' });
    await invalidate(23);
    expect(sessionGets()).toEqual(['/api/sessions/23']);
    expect(qc.getQueryData<SessionInfo>(keys.session(23))?.worktree_status).toBe('ok');
    // The older touch answer does not overwrite the newer read.
    await act(async () => held.splice(0).forEach((r) => r()));
    await settle();
    expect(qc.getQueryData<SessionInfo>(keys.session(23))?.worktree_status).toBe('ok');
  });

  it('a failed opening does not turn later automatic fetches into opens; Retry opens again, explicitly', async () => {
    answer = (touch) => (touch ? new Error('boom') : { worktree_status: 'ok' });
    await select(24);
    await settle();
    apiGet.mockClear();
    // An automatic refetch (react-query's retry, a focus refetch, an SSE push) is plain.
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.session(24), exact: true });
    });
    expect(sessionGets()).toEqual(['/api/sessions/24']);
    apiGet.mockClear();
    answer = () => ({ worktree_status: 'preparing' });
    await act(async () => {
      await retrySession(qc, 24);
    });
    expect(sessionGets()).toEqual(['/api/sessions/24?open=1']);
    expect(qc.getQueryData<SessionInfo>(keys.session(24))?.worktree_status).toBe('preparing');
    apiGet.mockClear();
    await invalidate(24);
    expect(sessionGets()).toEqual(['/api/sessions/24']);
  });

  it('Retry after a good opening is a plain refetch', async () => {
    await select(25);
    await settle();
    apiGet.mockClear();
    await act(async () => {
      await retrySession(qc, 25);
    });
    expect(sessionGets()).toEqual(['/api/sessions/25']);
  });
});

describe('Prepare worktree and newer reads', () => {
  it('does not overwrite the answer of a plain read that started after it', async () => {
    await select(26);
    await settle();
    qc.setQueryData(keys.session(26), { id: 26, worktree_status: 'unassigned', github_sync: { enabled: false, state: 'clean', error: null } });
    holdTouch = true;
    answer = (open) => ({ worktree_status: open ? 'preparing' : 'ok' });
    let done: Promise<unknown> = Promise.resolve();
    await act(async () => {
      done = prepare.mutateAsync();
    });
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.session(26), exact: true });
    });
    expect(qc.getQueryData<SessionInfo>(keys.session(26))?.worktree_status).toBe('ok');
    await act(async () => {
      held.splice(0).forEach((r) => r());
      await done;
    });
    expect(qc.getQueryData<SessionInfo>(keys.session(26))?.worktree_status).toBe('ok');
  });

  it('a failed Prepare changes nothing else: the next fetch stays plain', async () => {
    await select(27);
    await settle();
    apiGet.mockClear();
    answer = (open) => (open ? new Error('boom') : { worktree_status: 'unassigned' });
    await act(async () => {
      await prepare.mutateAsync().catch(() => {});
    });
    apiGet.mockClear();
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.session(27), exact: true });
    });
    expect(sessionGets()).toEqual(['/api/sessions/27']);
  });
});

describe('what does not touch', () => {
  it('a focus refetch is a plain GET', async () => {
    await select(30);
    await settle();
    apiGet.mockClear();
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settle();
    expect(sessionGets()).toEqual(['/api/sessions/30']);
  });

  it('useSession of a session that is not the selected one never touches', async () => {
    await select(31);
    await settle();
    apiGet.mockClear();
    await act(async () => {
      await qc.fetchQuery({ queryKey: keys.session(32), queryFn: () => apiGet('/api/sessions/32') });
    });
    function Other() {
      useSession(33);
      return null;
    }
    const el = document.createElement('div');
    const r = createRoot(el);
    await act(async () => r.render(createElement(QueryClientProvider, { client: qc }, createElement(Other))));
    await settle();
    expect(sessionGets().filter((p) => p.includes('/33'))).toEqual(['/api/sessions/33']);
    act(() => r.unmount());
  });

  it('selecting the same id again (no change) does not touch', async () => {
    await select(34);
    await settle();
    apiGet.mockClear();
    await select(34);
    await settle();
    expect(sessionGets()).toEqual([]);
  });

  it('invalidates the review requests when a pull request session is opened, not a local branch one', async () => {
    qc.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
    await select(11);
    await settle();
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(false);
    answer = () => ({ kind: { type: 'pull_request', number: 5 }, worktree_status: 'ok' });
    await select(12);
    await settle();
    expect(qc.getQueryState(keys.reviewRequests())?.isInvalidated).toBe(true);
  });
});
