// @vitest-environment happy-dom
//
// A failed send is kept on the draft (Issue #1586, docs/design.md §16 "送信の失敗"): the hook's `onError` writes the draft's
// `submitError`, so an editor unmounted mid-send (the Threads panel hidden, a file's section left) shows it when drawn again, and an
// editor that is somewhere else shows it there.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, Fragment } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import type { LineCommentDraft } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { SidebarPanels } from '../Sidebar/SidebarPanels';
import { DiffView } from './DiffView';

const alignUnlessVisible = vi.fn<(...args: unknown[]) => () => void>(() => () => {});
vi.mock('../../lib/scrollReveal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/scrollReveal')>()),
  alignUnlessVisible: (...args: unknown[]) => alignUnlessVisible(...args),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const addReply = vi.fn<(...args: unknown[]) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  addReply: (...args: unknown[]) => addReply(...args),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

// No file is ever near the viewport: only a selected (or forced) one is real.
class FarIntersectionObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
}
class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const entryOf = (path: string, over: Partial<FileEntry> = {}): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
  ...over,
});
const OTHER = entryOf('src/other.ts');
const DONE = entryOf('src/done.ts', { viewed: true, collapsed: true });
const rows: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'added', left: null, right: { number: 2, text: 'b' } },
];
const diff: FileDiff = { rows, added: 1, removed: 0, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
const session = {
  id: 1,
  kind: { type: 'pull_request', number: 12 },
  repo_id: 1,
  head_label: 'o:b',
  pr_state: 'open',
  branch_pr: null,
  base_ref: 'origin/main',
  auto_update: true,
  polled_at: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: true, state: 'clean', error: null },
  worktree_status: null,
};

let currentDiff: FileDiff = diff;
let container: HTMLDivElement;
let headerSlot: HTMLDivElement;
let footerSlot: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(sidebar: Record<string, unknown> | null = null) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          HeaderSlotContext.Provider,
          { value: headerSlot },
          createElement(
            FooterSlotContext.Provider,
            { value: footerSlot },
            createElement(
              SearchResultsContext.Provider,
              { value: EMPTY_SEARCH },
              createElement(
                SearchCurrentNavContext.Provider,
                { value: EMPTY_SEARCH_NAV },
                createElement(
                  DiffSourceProvider,
                  SOURCE,
                  // The sidebar first, as in the App: its cards' effects run before the diff's.
                  createElement(Fragment, null, sidebar ? createElement(SidebarPanels, { sessionId: 1, ...sidebar }) : null, createElement(DiffView, { sessionId: 1 })),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

// The positional child is the provider's children.
const SOURCE = { readOnly: false, commit: null, snapshot: null } as ComponentProps<typeof DiffSourceProvider>;
const draftOf = (over: Partial<LineCommentDraft>): LineCommentDraft => ({
  origin: 'diff',
  subject: 'line',
  sessionId: 1,
  path: DONE.path,
  side: 'right',
  line: 2,
  text: 'typed',
  commentId: null,
  editThreadId: null,
  startLine: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  openedNonce: 1,
  ...over,
});

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FarIntersectionObserver);
  vi.stubGlobal('ResizeObserver', QuietResizeObserver);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  apiGet.mockReset();
  addReply.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return [OTHER, DONE];
    if (url.includes('/diff/')) return currentDiff;
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    throw new Error(`unexpected ${url}`);
  });
  currentDiff = diff;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), session);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.files(1), [OTHER, DONE]);
  qc.setQueryData(keys.fileDiff(1, DONE.path), diff);
  qc.setQueryData(keys.fileDiff(1, OTHER.path), diff);
  useAppStore.setState({
    selectedSessionId: 1,
    hideViewed: false,
    hideComments: false,
    commentDraft: null,
    cardTabs: {},
    selection: { path: OTHER.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  headerSlot = document.createElement('div');
  footerSlot = document.createElement('div');
  document.body.append(container, headerSlot, footerSlot);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  headerSlot.remove();
  footerSlot.remove();
  useAppStore.setState({ hideViewed: false, commentDraft: null });
});


const thread = (id: string, path: string, line = 50): LineThread => ({
  id,
  path,
  subject: 'line',
  side: 'right',
  line,
  start_line: null,
  original_line: line,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [
    {
      id: `${id}-c`,
      author: { login: 'mika', avatar_url: '', bot: false },
      created_at: '2026-10-01T00:00:00Z',
      body: `remark ${id}`,
      body_rendered: { segments: [{ type: 'html', html: `<p>remark ${id}</p>` }] },
      pending: false,
      published_at: null,
      review_id: null,
      url: 'https://github.com/o/r/pull/1#discussion_r1',
      mine: true,
    },
  ],
});
const setThreads = (threads: LineThread[]) => qc.setQueryData(keys.threads(1), { head_sha: 'h', threads });
const endBlock = () => container.querySelector('[data-end-draft]');
const text = () => container.textContent ?? '';
const GONE_PATH = 'src/removed.ts';

/** The reader takes the pane to `top`: the virtualizer mounts the rows of that place only. */
async function scrollPaneTo(top: number) {
  const pane = container.querySelector<HTMLElement>('[data-diff-scroll]')!;
  pane.scrollTop = top;
  await act(async () => {
    pane.dispatchEvent(new Event('scroll'));
  });
  await settle();
}
const bigRows = (n: number): DiffRow[] =>
  Array.from({ length: n }, (_, i) => ({ kind: 'added' as const, left: null, right: { number: i + 1, text: `l${i}` } }));

const submitIn = (scope: ParentNode) => [...scope.querySelectorAll('button')].find((b) => b.textContent === 'Submit') as HTMLButtonElement;
const showPanel = (id: 'threads' | 'files' | null) => act(async () => useAppStore.setState({ sidebarPanel: id }));
const failure = () => new Error('boom failure');
const FAILED = 'boom failure';
// The Threads panel's editor of the comment editors only: the Conversation panel's composer is mounted too.
const panelEditors = () => container.querySelectorAll('[data-sidebar-panel="threads"] textarea[data-comment-editor]');

describe('c1: a reply sent from a Threads card of a file the diff lacks', () => {
  beforeEach(() => {
    setThreads([thread('T1', GONE_PATH)]);
    useAppStore.setState({
      sidebarPanel: 'threads',
      narrowListOpen: false,
      threadsPanelOpen: new Set(['T1']),
      commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1', openedNonce: 770001 }),
    });
  });

  it('the panel is hidden before the failure comes: the error is at the end of the diff, and back in the card when shown again', async () => {
    let fail: (e: unknown) => void = () => {};
    addReply.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await mount({});
    await act(async () => submitIn(container.querySelector('[data-sidebar-panel="threads"]')!).click());
    expect(addReply).toHaveBeenCalledTimes(1);
    await showPanel('files');
    expect(panelEditors()).toHaveLength(0);
    await act(async () => fail(failure()));
    await settle();
    expect(endBlock()?.textContent).toContain(FAILED);
    await showPanel('threads');
    expect(endBlock()).toBeNull();
    expect(container.querySelector('[data-sidebar-panel="threads"]')?.textContent).toContain(FAILED);
    expect(text().split(FAILED)).toHaveLength(2);
  });

  it('the sidebar is closed before the failure comes: the error is at the end of the diff', async () => {
    let fail: (e: unknown) => void = () => {};
    addReply.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await mount({});
    await act(async () => submitIn(container.querySelector('[data-sidebar-panel="threads"]')!).click());
    await showPanel(null);
    await act(async () => fail(failure()));
    await settle();
    expect(endBlock()?.textContent).toContain(FAILED);
  });
});

describe('c2: a reply to a thread of an open file whose editor is unmounted mid-send', () => {
  it('the error is on the draft, and the rebuilt editor shows it', async () => {
    setThreads([thread('T1', OTHER.path)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: 770002 }) });
    let fail: (e: unknown) => void = () => {};
    addReply.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await mount();
    await act(async () => submitIn(container).click());
    expect(addReply).toHaveBeenCalledTimes(1);
    // The whole view goes (the editor is unmounted with the request in flight).
    await act(async () => root.render(null));
    await act(async () => fail(failure()));
    await settle();
    expect(useAppStore.getState().commentDraft?.submitError).toEqual({ message: FAILED });
    await mount();
    expect(container.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(text()).toContain(FAILED);
  });
});

describe('d3: only the editor is made again, the view stays', () => {
  it('a reply on a line whose file is folded mid-send: the editor stays drawn (a draft is drawn in a folded file, #1585), and shows the error when the send fails', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: 770003 }) });
    let fail: (e: unknown) => void = () => {};
    addReply.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await mount();
    expect(container.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    await act(async () => submitIn(container).click());
    await act(async () => qc.setQueryData(keys.files(1), [{ ...OTHER, collapsed: true }, DONE]));
    await settle();
    expect(container.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    await act(async () => fail(failure()));
    await settle();
    expect(container.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(text()).toContain(FAILED);
    expect(submitIn(container).disabled).toBe(false);
    // Unfolded again, the rebuilt editor still shows the error.
    await act(async () => qc.setQueryData(keys.files(1), [OTHER, DONE]));
    await settle();
    expect(container.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(text()).toContain(FAILED);
  });

  it('a reply whose row leaves the virtualizer window mid-send (only the editor goes, the view stays): the error is shown when the row is back', async () => {
    currentDiff = { ...diff, rows: bigRows(400) };
    qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
    setThreads([thread('T1', OTHER.path, 5)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 5, replyToThreadId: 'T1', openedNonce: 770004 }) });
    let fail: (e: unknown) => void = () => {};
    addReply.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    await mount();
    expect(container.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    await act(async () => submitIn(container).click());
    expect(addReply).toHaveBeenCalledTimes(1);
    await scrollPaneTo(400000);
    expect(container.querySelector('[data-thread-id="T1"] textarea')).toBeNull();
    await act(async () => fail(failure()));
    await settle();
    expect(useAppStore.getState().commentDraft?.submitError).toEqual({ message: FAILED });
    await scrollPaneTo(0);
    expect(container.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(text()).toContain(FAILED);
    expect(submitIn(container).disabled).toBe(false);
  });
});
