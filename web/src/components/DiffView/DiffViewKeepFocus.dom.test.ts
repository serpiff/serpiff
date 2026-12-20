// @vitest-environment happy-dom
//
// The focus of a reply / edit editor that is rebuilt elsewhere (Issue #1583, docs/design.md §16 "送り先が消えた下書き" →
// "フォーカスを引き継ぐ"): the thread / comment is gone, the file is gone from the diff, the file is renamed. The new editor takes
// the focus and the caret back, only if it is the same draft's and only if it is drawn at once.

import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, createElement, Fragment, useLayoutEffect } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { resetPendingRefocusForTest } from '../../lib/editorRefocus';
import { fileDomId } from '../../lib/domId';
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

async function mount(sidebar: Record<string, unknown> | null = null, extra: ReturnType<typeof createElement> | null = null) {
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
                  createElement(Fragment, null, extra, sidebar ? createElement(SidebarPanels, { sessionId: 1, ...sidebar }) : null, createElement(DiffView, { sessionId: 1 })),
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
  sessionId: null,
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
const sectionOf = (path: string) => container.querySelector(`#${CSS.escape(fileDomId(path))}`);

beforeEach(() => {
  resetPendingRefocusForTest();
  vi.stubGlobal('IntersectionObserver', FarIntersectionObserver);
  vi.stubGlobal('ResizeObserver', QuietResizeObserver);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  apiGet.mockReset();
  addReply.mockReset();
  nonce++;
  currentFiles = [OTHER, DONE];
  apiGet.mockImplementation(apiRoute(() => currentFiles));
  currentDiff = diff;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), session);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.files(1), [OTHER, DONE]);
  qc.setQueryData(keys.conversation(1), { description: { author: { login: 'mika', avatar_url: '', bot: false }, created_at: '2026-01-01T00:00:00Z', body: '', body_rendered: { segments: [] } }, items: [] });
  qc.setQueryData(keys.fileDiff(1, DONE.path), diff);
  qc.setQueryData(keys.fileDiff(1, OTHER.path), diff);
  useAppStore.setState({
    selectedSessionId: 1,
    hideViewed: false,
    hideComments: false,
    commentDraft: null,
    cardTabs: {},
    sidebarPanel: null,
    narrowListOpen: false,
    threadsPanelOpen: new Set<string>(),
    diffLayout: 'split',
    rendered: false,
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
  useAppStore.setState({ hideViewed: false, commentDraft: null, sidebarPanel: null, narrowListOpen: false });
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

const apiRoute = (files: () => FileEntry[]) => async (url: string): Promise<unknown> => {
  if (url.split('?')[0] === '/api/sessions/1') return session;
  if (url === '/api/sessions/1/files') return files();
  if (url.includes('/rendered/')) return { rows: mdRows };
  if (url.includes('/diff/')) return currentDiff;
  if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
  if (url.endsWith('/conversation')) return qc.getQueryData(keys.conversation(1));
  return new Promise(() => {});
};
let currentFiles: FileEntry[] = [OTHER, DONE];
const setFiles = (files: FileEntry[]) => {
  currentFiles = files;
  qc.setQueryData(keys.files(1), files);
};
const setThreads = (threads: LineThread[]) => qc.setQueryData(keys.threads(1), { head_sha: 'h', threads });
// Inside an `act` (`keepsFocus` wraps the change in one): no `act` of their own.
const threadsChanged = (threads: LineThread[]) => {
  setThreads(threads);
};
const filesChanged = (files: FileEntry[]) => {
  setFiles(files);
};

const MD = entryOf('doc.md');
const para = (line: number) => ({ type: 'html' as const, html: `<p data-sourcepos="${line}:1-${line}:3">hi</p>`, start_line: line, end_line: line, units: [{ start_line: line, end_line: line }] });
const mdRows = [{ base: para(1), head: para(1), status: 'unchanged' as const, added: 0, removed: 0 }];

const OLD_PATH = 'src/before-rename.ts';
const GONE_PATH = 'src/removed.ts';
const editors = () => [...container.querySelectorAll<HTMLTextAreaElement>('textarea[data-comment-editor]')];
const endBlock = () => container.querySelector('[data-end-draft]');
let nonce = 5000000;
const fileThread = (id: string, path: string): LineThread => ({ ...thread(id, path), subject: 'file', side: null, line: null, original_line: null }) as unknown as LineThread;
const fileDraftOf = (over: Partial<LineCommentDraft>) => ({ ...draftOf(over), subject: 'file', side: null, line: null, startLine: null }) as never;

/** Focuses the one editor with the caret at 2..4, runs the change, and expects the one editor that is there afterwards to have both. */
async function keepsFocus(change: () => Promise<void> | void, pickBefore: () => HTMLTextAreaElement[] = editors, remounts = true) {
  const before = pickBefore();
  expect(before).toHaveLength(1);
  const ta = before[0]!;
  ta.focus();
  ta.setSelectionRange(2, 4);
  expect(document.activeElement).toBe(ta);
  await act(async () => {
    await change();
  });
  await settle();
  const after = editors();
  expect(after).toHaveLength(1);
  if (remounts) expect(after[0]).not.toBe(ta);
  expect(after[0]!.value).toBe('typed');
  expect(document.activeElement).toBe(after[0]);
  expect(after[0]!.selectionStart).toBe(2);
  expect(after[0]!.selectionEnd).toBe(4);
  return after[0]!;
}
const goneThreads = () => threadsChanged([]);

describe('a reply whose thread is gone from a file that is open', () => {
  async function prepare(layout: 'split' | 'unified', rendered: boolean, over: Partial<LineCommentDraft> = {}, t?: LineThread) {
    const path = rendered ? MD.path : OTHER.path;
    setFiles([rendered ? MD : OTHER, DONE]);
    qc.setQueryData(keys.fileDiff(1, MD.path), diff);
    qc.setQueryData(keys.renderedDiff(1, MD.path), { rows: mdRows });
    setThreads([t ?? thread('T1', path, rendered ? 1 : 2)]);
    useAppStore.setState({
      diffLayout: layout,
      rendered,
      selection: { path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
      commentDraft: draftOf({ path, line: rendered ? 1 : 2, replyToThreadId: 'T1', openedNonce: nonce, ...over }),
    });
    await mount({});
  }

  for (const layout of ['split', 'unified'] as const) {
    it(`${layout}: the editor at the end of the file keeps the focus and the caret`, async () => {
      await prepare(layout, false);
      expect(sectionOf(OTHER.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
      const ta = await keepsFocus(goneThreads);
      expect(sectionOf(OTHER.path)?.querySelector('[data-file-draft]')?.contains(ta)).toBe(true);
    });
  }

  it('Rendered', async () => {
    await prepare('split', true);
    await keepsFocus(goneThreads);
  });

  it('an outdated thread', async () => {
    await prepare('split', false, {}, { ...thread('T1', OTHER.path, 2), outdated: true });
    await keepsFocus(goneThreads);
  });

  it('unified with an outdated thread', async () => {
    await prepare('unified', false, {}, { ...thread('T1', OTHER.path, 2), outdated: true });
    await keepsFocus(goneThreads);
  });

  for (const layout of ['split', 'unified'] as const) {
    it(`${layout} with \`c\` (comments hidden)`, async () => {
      useAppStore.setState({ hideComments: true });
      await prepare(layout, false);
      await keepsFocus(goneThreads);
    });
  }
});

describe('an edit whose comment is gone', () => {
  it('a published comment (editThreadId set)', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, commentId: 'T1-c', editThreadId: 'T1', openedNonce: nonce }) });
    await mount({});
    expect(sectionOf(OTHER.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    await keepsFocus(goneThreads);
  });

  it('a comment whose thread is gone with it (editThreadId null)', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, commentId: 'T1-c', openedNonce: nonce }) });
    await mount({});
    await keepsFocus(goneThreads);
  });

  it('the thread stays but the comment is gone', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, commentId: 'T1-c', editThreadId: 'T1', openedNonce: nonce }) });
    await mount({});
    const t2 = thread('T1', OTHER.path, 2);
    t2.comments = [{ ...t2.comments[0]!, id: 'T1-other' }];
    await keepsFocus(() => threadsChanged([t2]));
  });
});

describe('`h`: a viewed file stays for a draft handed back from a card', () => {
  it('the thread is gone: the editor in that file keeps the focus', async () => {
    setThreads([thread('T1', DONE.path, 2)]);
    useAppStore.setState({ hideViewed: true, commentDraft: draftOf({ path: DONE.path, replyToThreadId: 'T1', releasedFromCard: true, openedNonce: nonce }) });
    await mount({});
    expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    const ta = await keepsFocus(goneThreads);
    expect(sectionOf(DONE.path)?.contains(ta)).toBe(true);
  });
});

describe('a file level reply (File comments)', () => {
  it('the thread is gone: the editor keeps the focus', async () => {
    setThreads([fileThread('F1', OTHER.path)]);
    useAppStore.setState({ commentDraft: fileDraftOf({ path: OTHER.path, replyToThreadId: 'F1', openedNonce: nonce }) });
    await mount({});
    expect(sectionOf(OTHER.path)?.querySelector('[data-file-comments] [data-thread-id="F1"] textarea')).not.toBeNull();
    await keepsFocus(goneThreads);
  });
});

describe('an edit of a file level comment whose comment is gone', () => {
  it('the editor in File comments keeps the focus', async () => {
    setThreads([fileThread('F1', OTHER.path)]);
    useAppStore.setState({ commentDraft: fileDraftOf({ path: OTHER.path, commentId: 'F1-c', editThreadId: 'F1', openedNonce: nonce }) });
    await mount({});
    expect(sectionOf(OTHER.path)?.querySelector('[data-file-comments] [data-thread-id="F1"] textarea')).not.toBeNull();
    await keepsFocus(goneThreads);
  });
});

describe('the file is gone from the diff: the editor is at the end of the whole diff', () => {
  const X = entryOf('src/x.ts');
  async function prepare(reply: boolean) {
    setFiles([OTHER, X, DONE]);
    qc.setQueryData(keys.fileDiff(1, X.path), diff);
    setThreads([thread('T1', X.path, 2)]);
    useAppStore.setState({
      selection: { path: X.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
      commentDraft: reply ? draftOf({ path: X.path, replyToThreadId: 'T1', openedNonce: nonce }) : draftOf({ path: X.path, commentId: 'T1-c', editThreadId: 'T1', openedNonce: nonce }),
    });
    await mount({});
    expect(sectionOf(X.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
  }

  for (const reply of [true, false]) {
    it(`${reply ? 'a reply' : 'an edit'}: the thread is gone with the file`, async () => {
      await prepare(reply);
      await keepsFocus(async () => {
        setThreads([]);
        setFiles([OTHER, DONE]);
        void qc.invalidateQueries();
      });
      expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    });
    it(`${reply ? 'a reply' : 'an edit'}: the thread is still there`, async () => {
      await prepare(reply);
      await keepsFocus(() => filesChanged([OTHER, DONE]));
      expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    });
  }

  it('a draft already at the end of the diff (the thread is still there) whose thread then goes too', async () => {
    setThreads([thread('T1', GONE_PATH)]);
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1', openedNonce: nonce }) });
    await mount({});
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    // The same editor stays (nothing is rebuilt): the focus just must not be lost.
    await keepsFocus(goneThreads, editors, false);
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
  });

  it('a new line draft keeps the focus as before (its place is its position)', async () => {
    setFiles([OTHER, X, DONE]);
    qc.setQueryData(keys.fileDiff(1, X.path), diff);
    useAppStore.setState({
      selection: { path: X.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
      commentDraft: draftOf({ path: X.path, line: 2, openedNonce: nonce }),
    });
    await mount({});
    await keepsFocus(() => filesChanged([OTHER, DONE]));
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
  });
});

describe('a rename: the thread moves to a new path', () => {
  const OLD = entryOf(OLD_PATH);
  async function prepare() {
    setFiles([OLD, DONE]);
    qc.setQueryData(keys.fileDiff(1, OLD_PATH), diff);
    setThreads([thread('T1', OLD_PATH, 2)]);
    useAppStore.setState({
      selection: { path: OLD_PATH, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
      commentDraft: draftOf({ path: OLD_PATH, replyToThreadId: 'T1', openedNonce: nonce }),
    });
    await mount({});
    expect(sectionOf(OLD_PATH)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
  }
  const select = () => useAppStore.setState({ selection: { path: OTHER.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 2 } });

  const act1 = async (f: () => void) => {
    await act(async () => f());
    await settle();
  };
  const moveThreads = () => setThreads([thread('T1', OTHER.path, 2)]);
  const moveFiles = () => setFiles([OTHER, DONE]);
  const focusEditor = () => {
    const ta = editors()[0]!;
    ta.focus();
    ta.setSelectionRange(2, 4);
    return ta;
  };

  it('when the new path\'s section is drawn (selected): the threads and the files arrive together, the focus is kept', async () => {
    await prepare();
    const ta = await keepsFocus(async () => {
      moveThreads();
      moveFiles();
      select();
    });
    expect(sectionOf(OTHER.path)?.contains(ta)).toBe(true);
  });

  it('when the new path\'s section is drawn: the threads arrive first (the editor is at the end of the diff, focused), the files after', async () => {
    await prepare();
    const first = focusEditor();
    await act1(() => {
      select();
      moveThreads();
    });
    expect(editors()).toHaveLength(1);
    expect(editors()[0]).not.toBe(first);
    expect(endBlock()?.contains(editors()[0]!)).toBe(true);
    expect(document.activeElement).toBe(editors()[0]);
    expect(editors()[0]!.selectionStart).toBe(2);
    expect(editors()[0]!.selectionEnd).toBe(4);
    const mid = editors()[0]!;
    await act1(moveFiles);
    expect(editors()).toHaveLength(1);
    expect(editors()[0]).not.toBe(mid);
    expect(sectionOf(OTHER.path)?.contains(editors()[0]!)).toBe(true);
    expect(document.activeElement).toBe(editors()[0]);
    expect(editors()[0]!.selectionStart).toBe(2);
    expect(editors()[0]!.selectionEnd).toBe(4);
  });

  // The selection stays on the old path, so the new path's section is not the selected one (a shell when it is far): a draft is drawn in
  // its file all the same (§16 "畳んだファイル・`h` の下書き", Issue #1585), so the editor is rebuilt there in the same commit and keeps the focus.
  it('when the new path\'s section is not the selected one (far, a shell): the editor is drawn there all the same and keeps the focus and the caret', async () => {
    await prepare();
    focusEditor();
    await act1(() => {
      moveThreads();
      moveFiles();
    });
    expect(editors()).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.contains(editors()[0]!)).toBe(true);
    expect(document.activeElement).toBe(editors()[0]);
    expect(editors()[0]!.selectionStart).toBe(2);
    expect(editors()[0]!.selectionEnd).toBe(4);
  });

  it('when the new path\'s section is not the selected one: the threads first (the end of the diff keeps the focus), then the files (the editor moves into the section with the focus)', async () => {
    await prepare();
    focusEditor();
    await act1(moveThreads);
    expect(editors()).toHaveLength(1);
    expect(endBlock()?.contains(editors()[0]!)).toBe(true);
    expect(document.activeElement).toBe(editors()[0]);
    await act1(moveFiles);
    expect(editors()).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.contains(editors()[0]!)).toBe(true);
    expect(document.activeElement).toBe(editors()[0]);
    expect(editors()[0]!.selectionStart).toBe(2);
    expect(editors()[0]!.selectionEnd).toBe(4);
  });
});

// An input that takes the focus in a layout effect of the very commit that rebuilds the editor (it is before the diff, so its effect runs first).
function Grabber() {
  const { data } = useQuery({ queryKey: keys.threads(1), queryFn: async () => qc.getQueryData(keys.threads(1)) });
  const gone = (data as { threads: unknown[] } | undefined)?.threads.length === 0;
  useLayoutEffect(() => {
    if (gone) document.querySelector<HTMLInputElement>('[data-grabber]')?.focus();
  }, [gone]);
  return createElement('input', { 'data-grabber': '' });
}

describe('who takes the focus', () => {
  it('something else that takes the focus in the same commit keeps it', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: nonce }) });
    await mount({}, createElement(Grabber));
    editors()[0]!.focus();
    await act(async () => {
      goneThreads();
    });
    await settle();
    expect(editors()).toHaveLength(1);
    expect(document.activeElement).toBe(container.querySelector('[data-grabber]'));
  });

  it('another draft\'s editor does not take it', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: nonce }) });
    await mount({});
    const ta = editors()[0]!;
    ta.focus();
    await act(async () => {
      useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 1, openedNonce: nonce }) });
    });
    await settle();
    expect(editors()).toHaveLength(1);
    expect(editors()[0]).not.toBe(ta);
    expect(document.activeElement).not.toBe(editors()[0]);
    // The leftover is gone at the microtask: a later mount of the first draft's editor takes nothing.
    await act(async () => {
      useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: nonce }) });
    });
    await settle();
    expect(document.activeElement).not.toBe(editors()[0]);
  });

  it('with nothing focused, nothing gets the focus', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: nonce }) });
    await mount({});
    editors()[0]!.blur();
    await act(async () => goneThreads());
    await settle();
    expect(editors()).toHaveLength(1);
    expect(document.activeElement).toBe(document.body);
  });

  it('a destination far from the viewport (a shell) is drawn with the editor, which takes the focus in the same commit', async () => {
    const Z = entryOf('src/z.ts');
    setFiles([OTHER, Z, DONE]);
    qc.setQueryData(keys.fileDiff(1, Z.path), diff);
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: nonce }) });
    await mount({});
    editors()[0]!.focus();
    editors()[0]!.setSelectionRange(2, 4);
    // The thread moves to a file that is not the selected one (far from the viewport): the draft follows it there and its editor is drawn there (§16, Issue #1585).
    await act(async () => {
      setThreads([thread('T1', Z.path, 2)]);
      void qc.invalidateQueries({ queryKey: keys.threads(1) });
    });
    await settle();
    expect(editors()).toHaveLength(1);
    expect(sectionOf(Z.path)?.contains(editors()[0]!)).toBe(true);
    expect(document.activeElement).toBe(editors()[0]);
    expect(editors()[0]!.selectionStart).toBe(2);
    expect(editors()[0]!.selectionEnd).toBe(4);
  });
});

describe('the Threads panel', () => {
  const panelEditors = () => [...container.querySelectorAll<HTMLTextAreaElement>('[data-sidebar-panel="threads"] textarea[data-comment-editor]')];
  const T = () => thread('T1', GONE_PATH);
  beforeEach(() => {
    setThreads([T()]);
    useAppStore.setState({
      sidebarPanel: 'threads',
      threadsPanelOpen: new Set(['T1']),
      commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1', openedNonce: nonce }),
    });
  });

  it('the thread is gone while its card is in the panel: the editor at the end of the diff keeps the focus', async () => {
    await mount({});
    expect(panelEditors()).toHaveLength(1);
    await keepsFocus(goneThreads, panelEditors);
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
  });

  it('the panel is hidden: the editor is at the end of the diff (SidebarPanels sends a focus inside the panel to the diff scroll pane, so the editor does not take it)', async () => {
    await mount({});
    await act(async () => {
      useAppStore.setState({ sidebarPanel: 'files' });
    });
    await settle();
    expect(editors()).toHaveLength(1);
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
  });

  it('the narrow screen: the thread is gone while the list is open', async () => {
    useAppStore.setState({ narrowListOpen: true });
    await mount({ narrowPanel: 'threads' });
    expect(panelEditors()).toHaveLength(1);
    await keepsFocus(goneThreads, panelEditors);
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
  });
});

describe('the Conversation panel', () => {
  const panelEditors = () => [...container.querySelectorAll<HTMLTextAreaElement>('[data-sidebar-panel="conversation"] textarea[data-comment-editor]')];

  it('a reply in a thread under a review: the thread is gone, the editor at the end of the panel keeps the focus', async () => {
    const t = thread('T1', OTHER.path, 2);
    t.comments = [{ ...t.comments[0]!, review_id: 'PRR1' }];
    setThreads([t]);
    const author = { login: 'mika', avatar_url: '', bot: false };
    qc.setQueryData(keys.conversation(1), {
      description: { author, created_at: '2026-01-01T00:00:00Z', body: '', body_rendered: { segments: [] } },
      items: [
        {
          type: 'review',
          id: 'PRR1',
          state: 'approved',
          author,
          body: 'looks fine',
          body_rendered: { segments: [{ type: 'html', html: '<p>looks fine</p>' }] },
          mine: false,
          created_at: '2026-01-02T00:00:00Z',
          submitted_at: '2026-01-02T00:00:00Z',
        },
      ],
    });
    useAppStore.setState({ sidebarPanel: 'conversation', commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', origin: 'conversation', openedNonce: nonce }) });
    await mount({});
    expect(panelEditors()).toHaveLength(1);
    await keepsFocus(goneThreads, panelEditors);
    expect(container.querySelector('[data-lost-draft] textarea')).not.toBeNull();
  });
});
