// @vitest-environment happy-dom
//
// The commit-scope LSP status and the nudges around it (docs/design.md §28
// "LSP", stage 4): `lsp/status?commit=` is polled fast while the worktree is
// `preparing`, a commit-scope request answered 503 `starting` drops the
// status query at once, and `useJumpTo` in Commits writes nothing to the
// session's own file state. Same raw `createRoot` setup as
// `commitSource.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchProvider } from '../components/Search/SearchContext';
import { DiffSourceProvider } from '../components/DiffSourceProvider/DiffSourceProvider';
import { useJumpTo } from '../lib/useJumpTo';
import type { JumpTo } from '../lib/useJumpTo';
import { useAppStore } from '../store';
import { ApiError } from './client';
import { keys, useHover, useLspStatus } from './queries';
import type { LspStatusResponse } from './types';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'a'.repeat(40);
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function status(over: Partial<LspStatusResponse> & { state?: 'off' | 'starting' | 'ready' } = {}): LspStatusResponse {
  const { state = 'ready', ...rest } = over;
  return { enabled: true, languages: { typescript: { enabled: true, state, reason: null, extensions: ['ts'] } }, ...rest };
}

beforeEach(() => {
  apiGet.mockReset();
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  qc = new QueryClient();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount(readOnly: boolean, commit: string | null, child: ReactNode) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(DiffSourceProvider, { readOnly, commit } as ComponentProps<typeof DiffSourceProvider>, child),
      ),
    );
  });
  await settle();
}

/** What `refetchInterval` answers for the query under `key`, as the mounted observer computes it. */
function refetchIntervalOf(key: readonly unknown[]): unknown {
  const query = qc.getQueryCache().find({ queryKey: key });
  const observer = query?.observers[0];
  const interval = observer?.options.refetchInterval;
  if (typeof interval !== 'function') return interval;
  return (interval as (q: Query) => unknown)(query as unknown as Query);
}

function StatusProbe() {
  useLspStatus(7);
  return null;
}

describe('useLspStatus in a commit', () => {
  it('asks lsp/status?commit=<sha> and keys it under the commit', async () => {
    apiGet.mockResolvedValue(status());
    await mount(true, SHA, createElement(StatusProbe));
    expect(apiGet).toHaveBeenCalledWith(`/api/sessions/7/lsp/status?commit=${SHA}`);
    expect(qc.getQueryData(keys.commitLspStatus(7, SHA))).toBeDefined();
    expect(qc.getQueryData(keys.lspStatus(7))).toBeUndefined();
  });

  it('asks the plain route in Changes, and nothing while no commit is chosen', async () => {
    apiGet.mockResolvedValue(status());
    await mount(false, null, createElement(StatusProbe));
    expect(apiGet).toHaveBeenCalledWith('/api/sessions/7/lsp/status');
    apiGet.mockClear();
    qc.clear();
    await mount(true, null, createElement(StatusProbe));
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('polls every 2s while the worktree is preparing or a language is starting, else every 30s', async () => {
    const key = keys.commitLspStatus(7, SHA);
    apiGet.mockResolvedValue(status({ preparing: true }));
    await mount(true, SHA, createElement(StatusProbe));
    expect(refetchIntervalOf(key)).toBe(2_000);
    qc.setQueryData(key, status({ state: 'starting' }));
    expect(refetchIntervalOf(key)).toBe(2_000);
    qc.setQueryData(key, status({ preparing: false }));
    expect(refetchIntervalOf(key)).toBe(30_000);
    qc.setQueryData(key, status());
    expect(refetchIntervalOf(key)).toBe(30_000);
  });
});

describe('a commit-scope LSP request answered 503 starting', () => {
  function HoverProbe() {
    useHover(7, 'a.ts', 1, 2, true);
    return null;
  }
  const hoverUrl = (commit: boolean) =>
    `/api/sessions/7/lsp/hover?path=a.ts&line=1&character=2${commit ? `&commit=${SHA}` : ''}`;

  it('drops the commit\'s status query right away (preparing / starting show without waiting 30s)', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === hoverUrl(true)) throw new ApiError(503, 'preparing', undefined, undefined, 'starting', undefined, undefined, 'worktree');
      return status();
    });
    qc.setQueryData(keys.commitLspStatus(7, SHA), status());
    qc.setQueryData(keys.lspStatus(7), status());
    await mount(true, SHA, createElement(HoverProbe));
    expect(qc.getQueryState(keys.commitLspStatus(7, SHA))?.isInvalidated).toBe(true);
    // Head's status is not touched by a commit's request.
    expect(qc.getQueryState(keys.lspStatus(7))?.isInvalidated).toBe(false);
  });

  it('also does so for a plain 503 starting, but not for failed or other errors', async () => {
    for (const [state, expected] of [['starting', true], ['failed', false]] as const) {
      qc.clear();
      apiGet.mockImplementation(async (path) => {
        if (path === hoverUrl(true)) throw new ApiError(503, 'x', undefined, undefined, state);
        return status();
      });
      qc.setQueryData(keys.commitLspStatus(7, SHA), status());
      await mount(true, null, createElement('div'));
      await mount(true, SHA, createElement(HoverProbe));
      expect(qc.getQueryState(keys.commitLspStatus(7, SHA))?.isInvalidated, state).toBe(expected);
    }
  });

  it('leaves the status alone while it already says preparing or starting (no cancelling its fetch every retry)', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === hoverUrl(true)) throw new ApiError(503, 'x', undefined, undefined, 'starting', undefined, undefined, 'worktree');
      return status();
    });
    for (const known of [status({ preparing: true }), status({ state: 'starting' })]) {
      qc.clear();
      qc.setQueryData(keys.commitLspStatus(7, SHA), known);
      await mount(true, null, createElement('div'));
      await mount(true, SHA, createElement(HoverProbe));
      expect(qc.getQueryState(keys.commitLspStatus(7, SHA))?.isInvalidated).toBe(false);
    }
  });

  it('does not drop the status on every 1s re-ask while a ready language keeps answering 503 starting', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === hoverUrl(true)) throw new ApiError(503, 'x', undefined, undefined, 'starting');
      return status();
    });
    qc.setQueryData(keys.commitLspStatus(7, SHA), status());
    const spy = vi.spyOn(qc, 'invalidateQueries');
    await mount(true, SHA, createElement(HoverProbe));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 2500));
    });
    const hovers = apiGet.mock.calls.filter(([u]) => u === hoverUrl(true)).length;
    expect(hovers).toBeGreaterThanOrEqual(3);
    expect(spy.mock.calls.length).toBeLessThan(hovers);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('does not touch any status for head\'s own 503', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path === hoverUrl(false)) throw new ApiError(503, 'x', undefined, undefined, 'starting');
      return status();
    });
    qc.setQueryData(keys.commitLspStatus(7, SHA), status());
    await mount(false, null, createElement(HoverProbe));
    expect(qc.getQueryState(keys.commitLspStatus(7, SHA))?.isInvalidated).toBe(false);
  });
});

describe('useJumpTo in Commits (docs/design.md §28)', () => {
  const handle: { jump: JumpTo | null } = { jump: null };
  function JumpProbe() {
    const jump = useJumpTo(7);
    useEffect(() => {
      handle.jump = jump;
    }, [jump]);
    return null;
  }
  const FILE = { path: 'a.ts', collapsed: true, viewed: false, decls: [{ key: 'func:a', viewed: false, status: 'changed' }] };

  beforeEach(() => {
    useAppStore.setState({ commitCollapsed: {}, hideViewed: false, history: { entries: [], index: -1 } as never });
    apiGet.mockImplementation(async (path) => (path.endsWith('/files') ? [FILE] : {}));
  });

  it('unfolds a collapsed file locally and writes nothing to the session\'s file state', async () => {
    await mount(true, SHA, createElement(JumpProbe));
    await act(async () => {
      handle.jump!.jumpTo('a.ts', 'func:a');
    });
    await settle();
    expect(apiPut).not.toHaveBeenCalled();
    expect(useAppStore.getState().commitCollapsed).toEqual({ [SHA]: { 'a.ts': false } });
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.ts', decl: 'func:a' });
    // It read the commit's file list, not the session's.
    expect(apiGet).toHaveBeenCalledWith(`/api/sessions/7/commits/${SHA}/files`);
    expect(apiGet).not.toHaveBeenCalledWith('/api/sessions/7/files');
  });

  it('reveal alone does not write the session either', async () => {
    await mount(true, SHA, createElement(JumpProbe));
    await act(async () => {
      handle.jump!.reveal('a.ts', null);
    });
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('history back / forward in a commit write nothing to the session', async () => {
    await mount(true, SHA, createElement(JumpProbe));
    await act(async () => {
      handle.jump!.jumpTo('a.ts', 'func:a');
      handle.jump!.jumpTo('a.ts', null);
    });
    await act(async () => {
      handle.jump!.historyBack();
      handle.jump!.historyForward();
    });
    expect(apiPut).not.toHaveBeenCalled();
  });
});

describe('useSearch\'s peek source subscription (docs/design.md §28)', () => {
  const chain = [{ decl: { path: 'src/other.ts', key: 'func:o', in_diff: false }, fromLocalIndex: null, callLine: 1 }];
  const subscribed = (key: readonly unknown[]) => (qc.getQueryCache().find({ queryKey: key })?.getObserversCount() ?? 0) > 0;

  beforeEach(() => {
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return { id: 7, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h' };
      return path.endsWith('/files') ? [] : {};
    });
    qc.setQueryData(keys.threads(7), { head_sha: 'h', threads: [] });
    qc.setQueryData(keys.suggestions(7), { suggestions: [] });
    // `src/a.ts` is not in `/diffs` here, so its current version is `null`
    // (`versionByPath.get(path) ?? null`) and this `null`-stamped entry matches
    // it, i.e. it is read as live.
    useAppStore.setState({ peeksByPath: new Map([['src/a.ts', { version: null, chains: new Map([[0, chain as never]]) }]]) });
  });
  afterEach(() => {
    useAppStore.setState({ peeksByPath: new Map() });
  });

  it('watches the commit\'s own source entry, not head\'s, in a commit', async () => {
    await mount(true, SHA, createElement(SearchProvider, { sessionId: 7 } as never));
    expect(subscribed(keys.commitSource(7, SHA, 'src/other.ts'))).toBe(true);
    expect(subscribed(keys.source(7, 'src/other.ts'))).toBe(false);
  });

  it('watches head\'s entry in Changes', async () => {
    await mount(false, null, createElement(SearchProvider, { sessionId: 7 } as never));
    expect(subscribed(keys.source(7, 'src/other.ts'))).toBe(true);
    expect(subscribed(keys.commitSource(7, SHA, 'src/other.ts'))).toBe(false);
  });

  it('does not watch the sources of a chain stamped with another version than the file\'s', async () => {
    useAppStore.setState({ peeksByPath: new Map([['src/a.ts', { version: 'stale', chains: new Map([[0, chain as never]]) }]]) });
    await mount(false, null, createElement(SearchProvider, { sessionId: 7 } as never));
    expect(subscribed(keys.source(7, 'src/other.ts'))).toBe(false);
  });

  it('watches neither while no commit is chosen (a never-filled key)', async () => {
    qc.setQueryData(keys.source(7, 'src/other.ts'), { path: 'x', text: 'head', decls: null, unavailable: null });
    await mount(true, null, createElement(SearchProvider, { sessionId: 7 } as never));
    expect(subscribed(keys.source(7, 'src/other.ts'))).toBe(false);
    expect(subscribed(['readOnly', ...keys.source(7, 'src/other.ts')])).toBe(true);
  });
});

describe('hover / definition while a commit\'s worktree is preparing', () => {
  function HoverProbe() {
    useHover(7, 'a.ts', 1, 2, true);
    return null;
  }
  const hoverUrl = `/api/sessions/7/lsp/hover?path=a.ts&line=1&character=2&commit=${SHA}`;
  const wait = (ms: number) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });

  it('asks again about every second while preparing, until it answers', async () => {
    let n = 0;
    apiGet.mockImplementation(async (path) => {
      if (path !== hoverUrl) return status();
      n += 1;
      if (n < 2) throw new ApiError(503, 'preparing', undefined, undefined, 'starting', undefined, undefined, 'worktree');
      return { signature: 'ok' };
    });
    await mount(true, SHA, createElement(HoverProbe));
    expect(n).toBe(1);
    await wait(1200);
    expect(n).toBe(2);
    expect(qc.getQueryData(keys.commitLspHover(7, SHA, 'a.ts', 1, 2))).toEqual({ signature: 'ok' });
    await wait(1200);
    expect(n).toBe(2); // answered: no more polling
  });

  it('does not retry any other failure', async () => {
    let n = 0;
    apiGet.mockImplementation(async (path) => {
      if (path !== hoverUrl) return status();
      n += 1;
      throw new ApiError(503, 'failed', undefined, undefined, 'failed');
    });
    await mount(true, SHA, createElement(HoverProbe));
    await wait(1300);
    expect(n).toBe(1);
  });

  it('asks again after a plain 503 starting in head (C# file not loaded yet, language still ready), until it answers', async () => {
    const headHoverUrl = '/api/sessions/7/lsp/hover?path=a.ts&line=1&character=2';
    let n = 0;
    apiGet.mockImplementation(async (path) => {
      if (path !== headHoverUrl) return status();
      n += 1;
      if (n < 2) throw new ApiError(503, 'starting', undefined, undefined, 'starting');
      return { signature: 'ok' };
    });
    await mount(false, null, createElement(HoverProbe));
    expect(n).toBe(1);
    await wait(1200);
    expect(n).toBe(2);
    expect(qc.getQueryData(keys.lspHover(7, 'a.ts', 1, 2))).toEqual({ signature: 'ok' });
    await wait(1200);
    expect(n).toBe(2);
  });
});
