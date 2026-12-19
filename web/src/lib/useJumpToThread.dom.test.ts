// @vitest-environment happy-dom
//
// Going to a review thread from outside the diff (Issue #807, docs/design.md §16 "Threads 区画と
// New の印" "ジャンプ"): the thread is made visible first (its fold, the tail / Outdated block it
// sits in, `c`), then the selection lands with the search's `thread` anchor on the first New
// comment and `unfold: true`; in Rendered it only goes to the line.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeclEntry, DiffRow, FileDiff, FileThread, LineThread, SessionInfo, Thread, ThreadComment, ThreadsInfo } from '../api/types';
import { useAppStore } from '../store';
import { useJumpToThread } from './useJumpToThread';

const reveal = vi.fn<(path: string, decl: string | null) => void>();
vi.mock('./useJumpTo', () => ({ useJumpTo: () => ({ reveal }) }));
const jumpToRow = vi.fn<(path: string, side: 'left' | 'right', line: number) => Promise<void>>();
vi.mock('./useJumpToRow', () => ({ useJumpToRow: () => jumpToRow }));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getThreads = vi.fn<(id: number) => Promise<ThreadsInfo>>();
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getThreads: (id: number) => getThreads(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BOUNDARY = '2026-10-10T12:00:00Z';
const NEW_AT = '2026-10-10T13:00:00Z';
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: 'b'.repeat(40) } as SessionInfo;

const rows: DiffRow[] = [1, 2, 3, 4].map((n) => ({ left: { number: n, text: '' }, right: { number: n, text: '' }, kind: 'context' as const }));
const decls = [
  { key: 'first', segments: [{ start: 0, end: 2 }] },
  { key: 'second', segments: [{ start: 2, end: 4 }] },
] as unknown as DeclEntry[];
const DIFF = { rows, decls } as unknown as FileDiff;

function comment(id: string, over: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id,
    author: { login: 'mika', avatar_url: '', bot: false },
    created_at: '2026-10-10T11:00:00Z',
    body: id,
    body_rendered: { segments: [] },
    pending: false,
    published_at: '2026-10-10T11:00:01Z',
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: false,
    ...over,
  };
}
function thread(over: Partial<LineThread> = {}): LineThread {
  return {
    id: 'T1',
    path: 'a.go',
    subject: 'line',
    side: 'right',
    line: 3,
    start_line: null,
    original_line: 3,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment('c1'), comment('c2', { published_at: NEW_AT })],
    ...over,
  };
}

function fileThread(id: string, over: Partial<FileThread> = {}): FileThread {
  return {
    id,
    path: 'a.go',
    subject: 'file',
    side: null,
    line: null,
    start_line: null,
    original_line: null,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment(`${id}-1`)],
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
const handle: { jump: ReturnType<typeof useJumpToThread> | null } = { jump: null };

function Probe() {
  const jump = useJumpToThread(7);
  useEffect(() => {
    handle.jump = jump;
  }, [jump]);
  return null;
}

async function mount(threadsHead = HEAD) {
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return [{ path: 'a.go' }, { path: 'a.md' }];
    if (path === '/api/sessions/7/diff/a.go' || path === '/api/sessions/7/diff/a.md') return DIFF;
    throw new Error(`unexpected ${path}`);
  });
  getThreads.mockResolvedValue({ head_sha: threadsHead, last_review_at: BOUNDARY, threads: [], poll_interval_secs: 0 });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe)));
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function go(t: Thread) {
  await act(async () => {
    await handle.jump!(t, BOUNDARY);
  });
}

beforeEach(() => {
  reveal.mockReset();
  jumpToRow.mockReset();
  jumpToRow.mockResolvedValue(undefined);
  apiGet.mockReset();
  getThreads.mockReset();
  useAppStore.setState({
    selectedSessionId: 7,
    threadFolds: new Map(),
    tailFolds: new Map(),
    outdatedOpen: new Map(),
    hideComments: false,
    rendered: false,
    lastThreadId: null,
    threadsFilter: null,
    threadsPanelOpen: new Set(),
    sidebarPanel: null,
    selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useJumpToThread', () => {
  it('opens the fold and lands on the first New comment under the covering declaration, unfolding', async () => {
    await mount();
    useAppStore.getState().setThreadFolded('T1', true);
    await go(thread({ resolved: true }));
    const s = useAppStore.getState();
    expect(s.threadFolds.get('T1')).toBe(false);
    expect(s.lastThreadId).toBe('T1');
    expect(reveal).toHaveBeenCalledWith('a.go', 'second');
    expect(s.selection).toMatchObject({
      path: 'a.go',
      decl: 'second',
      unfold: true,
      anchor: { kind: 'thread', threadId: 'T1', commentId: 'c2' },
    });
  });

  it('lands on the first comment when none is New', async () => {
    await mount();
    await go(thread({ comments: [comment('c1'), comment('c2')] }));
    expect(useAppStore.getState().selection.anchor).toEqual({ kind: 'thread', threadId: 'T1', commentId: 'c1' });
  });

  it('turns hideComments off', async () => {
    await mount();
    useAppStore.setState({ hideComments: true });
    await go(thread());
    expect(useAppStore.getState().hideComments).toBe(false);
  });

  it('opens the tail block for a thread outside the diff, with no declaration', async () => {
    await mount();
    useAppStore.getState().setTailFolded('a.go', true);
    await go(thread({ line: 99, original_line: 99 }));
    const s = useAppStore.getState();
    expect(s.tailFolds.get('a.go')).toBe(false);
    expect(s.selection.decl).toBeNull();
    expect(s.selection.anchor).toMatchObject({ kind: 'thread', threadId: 'T1' });
  });

  it('treats a head that moved as tail too', async () => {
    await mount('c'.repeat(40));
    useAppStore.getState().setTailFolded('a.go', true);
    await go(thread());
    expect(useAppStore.getState().tailFolds.get('a.go')).toBe(false);
    expect(useAppStore.getState().selection.decl).toBeNull();
  });

  it('opens the Outdated block for a published outdated thread', async () => {
    await mount();
    await go(thread({ outdated: true, line: null }));
    const s = useAppStore.getState();
    expect(s.outdatedOpen.get('a.go')).toBe(true);
    expect(s.tailFolds.has('a.go')).toBe(false);
  });

  it('only goes to the line in Rendered (Markdown)', async () => {
    await mount();
    useAppStore.setState({ rendered: true });
    useAppStore.getState().setThreadFolded('T2', true);
    await go(thread({ id: 'T2', path: 'a.md', side: 'left', line: 3 }));
    expect(jumpToRow).toHaveBeenCalledWith('a.md', 'left', 3);
    expect(useAppStore.getState().threadFolds.get('T2')).toBe(false);
    expect(useAppStore.getState().lastThreadId).toBe('T2');
    expect(useAppStore.getState().selection.anchor).toBeNull();
  });

  it('lands a tail or Outdated thread on its block with the thread anchor in Rendered too', async () => {
    await mount();
    useAppStore.setState({ rendered: true });
    useAppStore.getState().setTailFolded('a.md', true);
    await go(thread({ id: 'T3', path: 'a.md', line: 99, original_line: 99 }));
    expect(useAppStore.getState().tailFolds.get('a.md')).toBe(false);
    expect(useAppStore.getState().selection.anchor).toMatchObject({ kind: 'thread', threadId: 'T3' });
    await go(thread({ id: 'T4', path: 'a.md', outdated: true, line: null, original_line: 7 }));
    expect(useAppStore.getState().outdatedOpen.get('a.md')).toBe(true);
    expect(useAppStore.getState().selection.anchor).toMatchObject({ kind: 'thread', threadId: 'T4' });
    expect(jumpToRow).not.toHaveBeenCalled();
  });

  it('lands a file-level thread on the File comments section by the anchor, without placing it', async () => {
    await mount();
    useAppStore.setState({ hideComments: true });
    useAppStore.getState().setThreadFolded('F1', true);
    useAppStore.getState().setTailFolded('a.go', true);
    await go(fileThread('F1', { outdated: true, comments: [comment('c1'), comment('c2', { published_at: NEW_AT })] }));
    const s = useAppStore.getState();
    expect(s.threadFolds.get('F1')).toBe(false);
    expect(s.hideComments).toBe(false);
    expect(s.lastThreadId).toBe('F1');
    expect(s.tailFolds.get('a.go')).toBe(true); // not the tail ...
    expect(s.outdatedOpen.has('a.go')).toBe(false); // ... nor the Outdated block, even when outdated
    expect(reveal).toHaveBeenCalledWith('a.go', null);
    expect(s.selection).toMatchObject({
      path: 'a.go',
      decl: null,
      unfold: true,
      anchor: { kind: 'thread', threadId: 'F1', commentId: 'c2' },
    });
    expect(apiGet).not.toHaveBeenCalledWith('/api/sessions/7/diff/a.go');
  });

  it('lands a file-level thread by the anchor in Rendered too, never on a row', async () => {
    await mount();
    useAppStore.setState({ rendered: true });
    await go(fileThread('F2', { path: 'a.md' }));
    expect(jumpToRow).not.toHaveBeenCalled();
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.md', decl: null, anchor: { kind: 'thread', threadId: 'F2' } });
  });

  // Issue #818 (§16 "ジャンプ"): a thread on a path the diff does not have is opened in the panel.
  describe('a thread on a path missing from the diff', () => {
    const gone = (over: Partial<LineThread> = {}) => thread({ path: 'gone/old.go', outdated: true, line: null, original_line: 9, ...over });
    it('switches the sidebar to Threads, opens the item and asks for the focus, without going to the diff', async () => {
      await mount();
      await go(gone());
      const s = useAppStore.getState();
      expect(s.sidebarPanel).toBe('threads');
      expect(s.sidebarLastPanel).toBe('threads');
      expect(s.threadsPanelOpen.has('T1')).toBe(true);
      expect(s.threadFolds.get('T1')).toBe(false);
      expect(s.lastThreadId).toBe('T1');
      expect(s.threadItemFocus?.threadId).toBe('T1');
      expect(reveal).not.toHaveBeenCalled();
      expect(apiGet).not.toHaveBeenCalledWith('/api/sessions/7/diff/gone/old.go');
      expect(s.selection.path).toBeNull();
    });

    it('switches away from the panel that was open (it is hidden, not closed), and leaves the sidebar alone for a thread in the diff', async () => {
      await mount();
      useAppStore.setState({ sidebarPanel: 'calls', sidebarLastPanel: 'calls' });
      await go(gone());
      expect(useAppStore.getState().sidebarPanel).toBe('threads');
      useAppStore.setState({ sidebarPanel: 'calls', sidebarLastPanel: 'calls' });
      await go(thread({ path: 'a.go' }));
      expect(useAppStore.getState().sidebarPanel).toBe('calls');
    });

    it('switches a filter that hides the thread to New, and keeps one that shows it', async () => {
      await mount();
      useAppStore.setState({ threadsFilter: 'unresolved' });
      await go(gone({ resolved: true }));
      expect(useAppStore.getState().threadsFilter).toBe('new');
      useAppStore.setState({ threadsFilter: 'all' });
      await go(gone());
      expect(useAppStore.getState().threadsFilter).toBe('all');
    });

    it('reads the files itself when they have not loaded yet', async () => {
      await mount();
      useAppStore.setState({ threadItemFocus: null });
      await go(gone());
      expect(useAppStore.getState().threadsPanelOpen.has('T1')).toBe(true);
    });

    it('treats a path the diff has as before', async () => {
      await mount();
      await go(thread());
      expect(useAppStore.getState().threadsPanelOpen.size).toBe(0);
      expect(reveal).toHaveBeenCalled();
    });
  });
});
