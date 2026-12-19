// @vitest-environment happy-dom
//
// A since-viewed candidate file whose file diff is read but whose since-viewed diff is not: its body shows "Loading diff…", so its draft
// is drawn at the end of the file in the folded form (as while the rows are not read) and moves onto its row when the diff arrives
// (Issue #1601, docs/design.md §16 "下書き", §6 "取得"). Exactly one editor at every step.

import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, createElement, Fragment } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { OFFLINE_TEST_DEFAULT_OPTIONS } from '../../api/queryDefaults';
import type { DiffRow, FileDiff, FileEntry, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { fileDomId } from '../../lib/domId';
import { useAppStore } from '../../store';
import type { LineCommentDraft } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { SidebarPanels } from '../Sidebar/SidebarPanels';
import { DiffView } from './DiffView';
import { resetFocusCarry } from './useFocusOnOpen';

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
  sessionId: 1,
  subject: 'line',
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
  qc = new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS });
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
    landedNonce: null,
    selection: { path: OTHER.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  headerSlot = document.createElement('div');
  footerSlot = document.createElement('div');
  document.body.append(container, headerSlot, footerSlot);
  root = createRoot(container);
});

afterEach(() => {
  resetFocusCarry();
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  headerSlot.remove();
  footerSlot.remove();
  useAppStore.setState({ hideViewed: false, commentDraft: null });
});

const CAND = entryOf('src/cand.ts', { since_viewed: true });
const rowsC: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'added', left: null, right: { number: 2, text: 'b' } },
];
const sinceResponse = (headSha = 'h') => ({ head_sha: headSha, decls: [], file: { rows: rowsC, base_changed_lines: 0 } });

// The since-viewed endpoint answers when the test says so (every call is one deferred answer).
let sinceCalls: { resolve: (r: unknown) => void }[] = [];
const releaseSince = async (headSha = 'h') => {
  await act(async () => {
    for (const c of sinceCalls.splice(0)) c.resolve(sinceResponse(headSha));
  });
  await settle();
};
function setFiles(files: FileEntry[]) {
  qc.setQueryData(keys.files(1), files);
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return files;
    if (url.includes('/since-viewed/')) return new Promise((resolve) => sinceCalls.push({ resolve }));
    if (url.includes('/diff/')) return currentDiff;
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    throw new Error(`unexpected ${url}`);
  });
}
const thread = (id: string, path: string, line = 2): LineThread => ({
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
const textareas = () => [...container.querySelectorAll('textarea')] as HTMLTextAreaElement[];
const tail = () => sectionOf(CAND.path)?.querySelector('[data-rows-pending]') ?? null;
const submit = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit');
const selectCand = () =>
  useAppStore.setState({ selection: { path: CAND.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 } });

beforeEach(() => {
  sinceCalls = [];
  qc.setQueryData(keys.fileDiff(1, CAND.path), diff);
  setFiles([CAND, OTHER]);
  selectCand();
});
afterEach(() => {
  resetFocusCarry();
  useAppStore.setState({ diffLayout: 'split', hideComments: false, rendered: false });
  sinceCalls = [];
});

/** One editor, in the tail while the hold lasts and in the row (not the tail) after. */
function expectHolding() {
  expect(textareas()).toHaveLength(1);
  expect(tail()?.contains(textareas()[0]!)).toBe(true);
  expect(sectionOf(CAND.path)?.contains(textareas()[0]!)).toBe(true);
}
function expectInline() {
  expect(textareas()).toHaveLength(1);
  expect(tail()).toBeNull();
  expect(sectionOf(CAND.path)?.contains(textareas()[0]!)).toBe(true);
}

describe('a since-viewed candidate whose since-viewed diff is still loading (#1601)', () => {
  for (const layout of ['split', 'unified'] as const) {
    it(`${layout}: a new draft is in the tail (folded form, Submit on) while it loads, then in the row`, async () => {
      useAppStore.setState({ diffLayout: layout, commentDraft: draftOf({ path: CAND.path, line: 2 }) });
      await mount();
      expect(sinceCalls.length).toBeGreaterThan(0);
      expect(container.textContent).toContain('Loading diff');
      expectHolding();
      expect(submit()?.disabled).toBe(false);
      expect(container.textContent).toContain('This line is folded');
      await releaseSince();
      expect(container.textContent).not.toContain('Loading diff');
      expectInline();
    });

    it(`${layout}: a reply draft: the thread with its editor is in the tail while it loads, then in the row`, async () => {
      setThreads([thread('T1', CAND.path)]);
      useAppStore.setState({ diffLayout: layout, commentDraft: draftOf({ path: CAND.path, replyToThreadId: 'T1' }) });
      await mount();
      expectHolding();
      expect(tail()?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
      await releaseSince();
      expectInline();
      expect(sectionOf(CAND.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    });

    it(`${layout}: an edit draft: likewise`, async () => {
      setThreads([thread('T1', CAND.path)]);
      useAppStore.setState({ diffLayout: layout, commentDraft: draftOf({ path: CAND.path, commentId: 'T1-c', editThreadId: 'T1' }) });
      await mount();
      expectHolding();
      expect(tail()?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
      await releaseSince();
      expectInline();
    });
  }

  it('a decl-level candidate (a unit since_viewed in the file list) holds the same way', async () => {
    const withDecls = entryOf(CAND.path, { decls: [{ key: 'func:a', kind: 'func', name: 'a', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: true }] });
    setFiles([withDecls, OTHER]);
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 2 }) });
    await mount();
    expectHolding();
    await releaseSince();
    expectInline();
  });

  it('a folded file with a draft, then opened while the diff loads: the same editor stays, with its focus and caret', async () => {
    setFiles([{ ...CAND, collapsed: true }, OTHER]);
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 2, text: 'typed' }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    const ta = textareas()[0]!;
    ta.focus();
    ta.setSelectionRange(2, 3);
    expect(document.activeElement).toBe(ta);
    setFiles([CAND, OTHER]);
    await settle();
    expect(container.textContent).toContain('Loading diff');
    expect(textareas()).toHaveLength(1);
    expect(textareas()[0]).toBe(ta);
    expect(document.activeElement).toBe(ta);
    expect(ta.selectionStart).toBe(2);
    expect(ta.selectionEnd).toBe(3);
    await releaseSince();
    expectInline();
  });

  it('`c`: the reply draft\'s thread is still shown while it loads, and in the row after', async () => {
    setThreads([thread('T1', CAND.path), thread('U1', CAND.path, 1)]);
    useAppStore.setState({ hideComments: true, commentDraft: draftOf({ path: CAND.path, replyToThreadId: 'T1' }) });
    await mount();
    expectHolding();
    expect(tail()?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(container.textContent).not.toContain('remark U1');
    await releaseSince();
    expectInline();
    expect(container.textContent).not.toContain('remark U1');
  });

  it('a draft whose line is gone stays an orphan (Submit off) while it loads', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 99 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    expect(tail()?.contains(textareas()[0]!)).toBe(true);
    expect(submit()?.disabled).toBe(true);
    expect(container.textContent).not.toContain('This line is folded');
    await releaseSince();
    expect(textareas()).toHaveLength(1);
    expect(submit()?.disabled).toBe(true);
  });

  it('once the body has rendered, a head change that leaves the since-viewed response stale keeps the draft in the row, with no placeholder', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 2 }) });
    await mount();
    await releaseSince();
    expectInline();
    const ta = textareas()[0]!;
    // The since-viewed response now belongs to another head and a fresh one is in flight.
    await act(async () => {
      qc.setQueryData(keys.sinceViewed(1, CAND.path), sinceResponse('old'));
      void qc.invalidateQueries({ queryKey: keys.sinceViewed(1, CAND.path) });
    });
    await settle();
    expect(sinceCalls.length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain('Loading diff');
    expectInline();
    expect(textareas()[0]).toBe(ta);
    await releaseSince();
    expect(textareas()[0]).toBe(ta);
  });

  it('a body that went away (folded) and comes back with the since-viewed diff gone from the cache holds again', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 2 }) });
    await mount();
    await releaseSince();
    expectInline();
    setFiles([{ ...CAND, collapsed: true }, OTHER]);
    await settle();
    await act(async () => {
      qc.removeQueries({ queryKey: keys.sinceViewed(1, CAND.path) });
    });
    setFiles([CAND, OTHER]);
    await settle();
    expect(container.textContent).toContain('Loading diff');
    expectHolding();
    await releaseSince();
    expectInline();
  });

  for (const kind of ['reply', 'edit'] as const) {
    it(`a ${kind} on an Outdated thread keeps its one editor in the Outdated block while it loads`, async () => {
      setThreads([{ ...thread('T1', CAND.path), outdated: true, line: null }]);
      useAppStore.setState({
        commentDraft: draftOf({ path: CAND.path, ...(kind === 'reply' ? { replyToThreadId: 'T1' } : { commentId: 'T1-c', editThreadId: 'T1' }) }),
      });
      await mount();
      expect(container.textContent).toContain('Loading diff');
      expect(textareas()).toHaveLength(1);
      expect(container.querySelectorAll('[data-thread-id="T1"]')).toHaveLength(1);
      await releaseSince();
      expect(textareas()).toHaveLength(1);
      expect(container.querySelectorAll('[data-thread-id="T1"]')).toHaveLength(1);
    });
  }

  it('a since-viewed response of an old head that was invalidated: opening the folded file holds until the new answer (no base flash)', async () => {
    qc.setQueryData(keys.sinceViewed(1, CAND.path), sinceResponse('old'));
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.sinceViewed(1, CAND.path) });
    });
    setFiles([{ ...CAND, collapsed: true }, OTHER]);
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 2 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    setFiles([CAND, OTHER]);
    await settle();
    expect(container.textContent).toContain('Loading diff');
    expectHolding();
    expect(submit()?.disabled).toBe(false);
    await releaseSince();
    expect(container.textContent).not.toContain('Loading diff');
    expectInline();
  });

  // Issue #1610: the server is on this machine, so the fetch runs (and the body leaves its placeholder) while the OS says offline.
  describe('while the OS says offline', () => {
    afterEach(() => {
      // Unmount first: going back online with the tree mounted would refetch outside the test.
      // `finally`: a throwing unmount must not leave the next tests offline.
      try {
        act(() => root.unmount());
      } finally {
        onlineManager.setOnline(true);
      }
    });

    for (const layout of ['split', 'unified'] as const) {
      it(`${layout}: an invalidated old-head response still gets its new answer (no hold forever)`, async () => {
        onlineManager.setOnline(false);
        qc.setQueryData(keys.sinceViewed(1, CAND.path), sinceResponse('old'));
        await act(async () => {
          await qc.invalidateQueries({ queryKey: keys.sinceViewed(1, CAND.path) });
        });
        setFiles([{ ...CAND, collapsed: true }, OTHER]);
        useAppStore.setState({ diffLayout: layout, commentDraft: draftOf({ path: CAND.path, line: 2 }) });
        await mount();
        expect(textareas()).toHaveLength(1);
        setFiles([CAND, OTHER]);
        await settle();
        expect(sinceCalls.length).toBeGreaterThan(0);
        expect(container.textContent).toContain('Loading diff');
        expectHolding();
        await releaseSince();
        expect(container.textContent).not.toContain('Loading diff');
        expectInline();
      });

      it(`${layout}: with nothing cached yet, the first answer still arrives`, async () => {
        onlineManager.setOnline(false);
        useAppStore.setState({ diffLayout: layout, commentDraft: draftOf({ path: CAND.path, line: 2 }) });
        await mount();
        expect(sinceCalls.length).toBeGreaterThan(0);
        expect(container.textContent).toContain('Loading diff');
        expectHolding();
        await releaseSince();
        expect(container.textContent).not.toContain('Loading diff');
        expectInline();
      });
    }
  });

  it('a rendered Markdown view and a too_large file never hold (the raw body is not shown)', async () => {
    const MDC = entryOf('doc.md', { since_viewed: true });
    qc.setQueryData(keys.fileDiff(1, MDC.path), diff);
    qc.setQueryData(keys.renderedDiff(1, MDC.path), { rows: [] });
    setFiles([MDC, OTHER]);
    useAppStore.setState({
      rendered: true,
      selection: { path: MDC.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 4 },
      commentDraft: draftOf({ path: MDC.path, line: 2 }),
    });
    await mount();
    expect(sinceCalls).toHaveLength(0);
    expect(container.textContent).not.toContain('Loading diff');
    expect(textareas()).toHaveLength(1);
    await act(async () => root.render(createElement('div')));
    const BIG = entryOf('big.ts', { since_viewed: true, too_large: true });
    qc.setQueryData(keys.fileDiff(1, BIG.path), diff);
    setFiles([BIG, OTHER]);
    useAppStore.setState({
      rendered: false,
      selection: { path: BIG.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 5 },
      commentDraft: draftOf({ path: BIG.path, line: 2 }),
    });
    await mount();
    expect(sinceCalls).toHaveLength(0);
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(BIG.path)?.querySelector('[data-rows-pending]')).toBeNull();
  });

  it('a non-candidate file draws its draft in the row at once; a file-level draft is not held', async () => {
    useAppStore.setState({ selection: { path: OTHER.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 2 }, commentDraft: draftOf({ path: OTHER.path, line: 2 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.querySelector('[data-rows-pending]')).toBeNull();
    expect(sinceCalls).toHaveLength(0);
    await act(async () => root.render(createElement('div')));
    useAppStore.setState({
      selection: { path: CAND.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 3 },
      commentDraft: { ...draftOf({ path: CAND.path }), subject: 'file', side: null, line: null, startLine: null } as never,
    });
    await mount();
    expect(container.textContent).toContain('Loading diff');
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(CAND.path)?.querySelector('[data-file-comments] textarea')).not.toBeNull();
    expect(tail()).toBeNull();
  });

  it('an image (binary, no rows) candidate keeps its folded-form draft in the tail before and after', async () => {
    qc.setQueryData(keys.fileDiff(1, CAND.path), { ...diff, rows: [], binary: true });
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 2 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    expect(submit()?.disabled).toBe(false);
    await releaseSince();
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(CAND.path)?.contains(textareas()[0]!)).toBe(true);
    expect(submit()?.disabled).toBe(false);
  });

  it('"+" pressed elsewhere while it loads: lands on the file, waits, then aligns and focuses the editor in the row', async () => {
    // The candidate stays selected (only a selected file fetches here); "+" is pressed in the other file.
    useAppStore.setState({ commentDraft: draftOf({ path: CAND.path, line: 2 }) });
    await mount();
    expectHolding();
    // The reader was typing in it (the focus is carried to the editor that replaces it).
    textareas()[0]!.focus();
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    // The editor in the tail of a file that is still loading is not aligned to (it will move).
    expect(alignUnlessVisible).not.toHaveBeenCalled();
    expect(textareas()).toHaveLength(1);
    await releaseSince();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700));
    });
    expectInline();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textareas()[0]);
  });
});
