// @vitest-environment happy-dom
//
// The Threads panel in Japanese (Issue #855, docs/design.md §44 "サイドバーの文言"): the filters, the marks,
// the item titles and the empty notes (with the relative time) read the dictionary's `ja` side. The English
// side is in `ThreadsPanel.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileThread, LineThread, Thread, ThreadComment, ThreadsInfo } from '../../api/types';
import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { ThreadsPanel } from './ThreadsPanel';

const jumpToThread = vi.fn<(t: Thread, boundary: string | null) => Promise<void>>();
vi.mock('../../lib/useJumpToThread', () => ({ useJumpToThread: () => jumpToThread }));
vi.mock('../Search/searchContextValue', () => ({
  useSearchContext: () => ({ open: false, commentMatchesFor: () => [] }),
}));
vi.mock('../Avatar/Avatar', () => ({ Avatar: () => null }));
vi.mock('../DiffView/CommentEditor', () => ({ CommentEditor: () => createElement('div', { 'data-editor': '' }) }));
vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getThreads = vi.fn<(id: number) => Promise<ThreadsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  getThreads: (id: number) => getThreads(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const BOUNDARY = '2026-10-10T12:00:00Z';
const NEW_AT = '2026-10-10T13:00:00Z';
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: 'b'.repeat(40) };
// The server lists paths in byte order; the diff shows the tree's order: src/deep/c.go, src/b.go, z.go.
const FILES = [{ path: 'src/b.go' }, { path: 'src/deep/c.go' }, { path: 'z.go' }];

function comment(id: string, over: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id,
    author: { login: 'mika', avatar_url: '', bot: false },
    created_at: '2026-10-10T11:00:00Z',
    body: `Comment ${id}\nsecond line`,
    body_rendered: { segments: [] },
    pending: false,
    published_at: '2026-10-10T11:00:01Z',
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: false,
    ...over,
  };
}

let nextId = 1;
function thread(over: Partial<LineThread> = {}): LineThread {
  const id = `T${nextId++}`;
  return {
    id,
    path: 'src/b.go',
    subject: 'line',
    side: 'right',
    line: 12,
    start_line: null,
    original_line: 12,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment(`${id}-1`)],
    ...over,
  };
}
function fileThread(id: string, over: Partial<FileThread> = {}): FileThread {
  return {
    id,
    path: 'src/b.go',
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
const newComment = (id: string) => comment(id, { created_at: NEW_AT, published_at: NEW_AT });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function routeApi(threads: Thread[], lastReviewAt: string | null = BOUNDARY) {
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return FILES;
    throw new Error(`unexpected ${path}`);
  });
  getThreads.mockResolvedValue({ head_sha: HEAD, last_review_at: lastReviewAt, threads, poll_interval_secs: 0 });
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ThreadsPanel, { sessionId: 7 })));
  });
  await settle();
}

const items = () => [...container.querySelectorAll<HTMLButtonElement>('li > button')];
const filters = () => [...container.querySelectorAll<HTMLButtonElement>('[role="group"] button')];

beforeEach(() => {
  useAppStore.setState({ language: 'ja' });
  nextId = 1;
  jumpToThread.mockReset();
  jumpToThread.mockResolvedValue(undefined);
  apiGet.mockReset();
  getThreads.mockReset();
  useAppStore.setState({ threadsFilter: null, lastThreadId: null, threadsPanelOpen: new Set(), threadItemFocus: null, threadFolds: new Map(), commentDraft: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

describe('ThreadsPanel in Japanese', () => {
  it('reads the filters and the marks in Japanese', async () => {
    routeApi([
      thread({ comments: [comment('a'), newComment('b')], outdated: true }),
      thread({ resolved: true }),
      fileThread('F1'),
      thread({ path: 'gone.go' }),
    ]);
    await mount();
    expect(container.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(ja['sidebar.threads.filterLabel']);
    expect(filters().map((b) => b.textContent)).toEqual(['新着1', '未解決3', 'すべて4']);
    await act(async () => {
      filters()[2]!.click();
    });
    const text = container.textContent ?? '';
    expect(text).toContain('新着1件');
    expect(text).toContain(ja['sidebar.threads.resolved']);
    expect(text).toContain(ja['common.outdated']);
    expect(text).toContain(ja['common.file']);
    expect(text).toContain(ja['sidebar.threads.notInDiff']);
    expect(items().map((b) => b.title)).toContain('src/b.go:12へ移動');
  });

  it('says the empty notes in Japanese, with the time of the last review', async () => {
    routeApi([], null);
    await mount();
    await act(async () => {
      filters()[0]!.click();
    });
    expect(container.textContent).toContain(ja['sidebar.threads.emptyNoReview']);
    await act(async () => {
      filters()[1]!.click();
    });
    expect(container.textContent).toContain(ja['sidebar.threads.emptyUnresolved']);
  });

  it('says the time since the last review in Japanese', async () => {
    routeApi([], new Date(Date.now() - 3 * 3600_000).toISOString());
    await mount();
    expect(container.textContent).toContain('前回のレビュー（3時間前）以降の新着の返信はありません');
  });
});
