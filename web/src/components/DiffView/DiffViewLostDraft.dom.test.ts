// @vitest-environment happy-dom
//
// A draft whose thread (comment) is gone, or whose file is not in the diff (Issue #1580, docs/design.md §16 "送り先が消えた下書き"):
// the file's section draws it wherever the file is (folded, hidden by `h`, still a shell); a file that is not in the diff has it at
// the end of the whole diff, also when no file is left; the Threads panel's card of a thread still there holds it instead.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, Fragment } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { registerThreadsPanelCard } from '../../lib/threadsPanelCards';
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
const editorIn = (path: string) => sectionOf(path)?.querySelector('textarea') ?? null;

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
  resetFocusCarry();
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
const setFiles = (files: FileEntry[]) => {
  qc.setQueryData(keys.files(1), files);
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return files;
    if (url.includes('/diff/')) return currentDiff;
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    throw new Error(`unexpected ${url}`);
  });
};
const endBlock = () => container.querySelector('[data-end-draft]');
const text = () => container.textContent ?? '';
const REPLY_GONE = 'The thread you were replying to is gone';
const EDIT_GONE = 'The comment you were editing is gone';
const FILE_GONE = 'This file is no longer in the diff';
const GONE_PATH = 'src/removed.ts';

describe('a file that is in the diff: its section draws the lost draft wherever the file is', () => {
  it('a folded file that is still a shell turns real and shows the editor, Submit off', async () => {
    useAppStore.setState({ commentDraft: draftOf({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(sectionOf(DONE.path)).not.toBeNull();
    expect(editorIn(DONE.path)).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit')?.disabled).toBe(true);
    expect(endBlock()).toBeNull();
  });

  it('`h` keeps the file of a lost edit, and a draft that is not lost still leaves the hidden file with no section', async () => {
    useAppStore.setState({ hideViewed: true, commentDraft: draftOf({ commentId: 'GONE-c' }) });
    await mount();
    expect(editorIn(DONE.path)).not.toBeNull();
    expect(text()).toContain(EDIT_GONE);
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('`h` with a reply whose thread is there: its file stays too (#1585), with the thread and one editor', async () => {
    setThreads([thread('T1', DONE.path)]);
    useAppStore.setState({ hideViewed: true, commentDraft: draftOf({ replyToThreadId: 'T1' }) });
    await mount();
    expect(sectionOf(DONE.path)).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
  });

  it('a lost draft of a file with file comments (a file draft) is shown in a folded file too', async () => {
    useAppStore.setState({ commentDraft: { ...draftOf({ replyToThreadId: 'GONE' }), subject: 'file', side: null, line: null, startLine: null } as never });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(DONE.path)?.querySelector('[data-file-comments] textarea')).not.toBeNull();
  });
});

describe('a lost reply / edit handed back from a peek card (#1572 + #1580)', () => {
  it('is the diff\'s own draft: one editor in its open file, with the note, Submit off', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'GONE', releasedFromCard: true }) });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.querySelector('[data-file-draft] textarea')).not.toBeNull();
    expect(text()).toContain(REPLY_GONE);
  });

  it('in a folded file too, and for an edit', async () => {
    useAppStore.setState({ commentDraft: draftOf({ replyToThreadId: null, commentId: 'GONE-c', releasedFromCard: true }) });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(DONE.path)?.querySelector('[data-file-draft] textarea')).not.toBeNull();
    expect(text()).toContain(EDIT_GONE);
  });
});

describe('m1: a push that renames the file moves the thread, not the draft\'s path', () => {
  const OLD_PATH = 'src/before-rename.ts';
  const submit = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit') as HTMLButtonElement;
  const replyTo = (id: string) => useAppStore.setState({ commentDraft: draftOf({ path: OLD_PATH, replyToThreadId: id }) });
  const oneEditorInCard = (id: string) => {
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.querySelector(`[data-thread-id="${id}"] textarea`)).not.toBeNull();
    expect(endBlock()).toBeNull();
    expect(submit().disabled).toBe(false);
  };

  it('a thread in the tail (its row is not shown): one editor, in its card, Submit on', async () => {
    setThreads([thread('T1', OTHER.path)]);
    replyTo('T1');
    await mount();
    oneEditorInCard('T1');
  });

  it('an outdated thread: one editor', async () => {
    setThreads([{ ...thread('T1', OTHER.path), outdated: true }]);
    replyTo('T1');
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(endBlock()).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  it('an edit of a published comment: one editor in the card', async () => {
    setThreads([thread('T1', OTHER.path)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OLD_PATH, commentId: 'T1-c', editThreadId: 'T1' }) });
    await mount();
    oneEditorInCard('T1');
  });

  it('a file thread: one editor in File comments', async () => {
    const ft = { ...thread('F1', OTHER.path), subject: 'file', side: null, line: null, original_line: null } as unknown as LineThread;
    setThreads([ft]);
    useAppStore.setState({ commentDraft: { ...draftOf({ path: OLD_PATH, replyToThreadId: 'F1' }), subject: 'file', side: null, line: null, startLine: null } as never });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.querySelector('[data-file-comments] [data-thread-id="F1"] textarea')).not.toBeNull();
    expect(endBlock()).toBeNull();
  });

  it('the draft is rewritten to the new path (text, nonce and mode kept); then the thread goes: the editor is at the end of that file, once', async () => {
    setThreads([thread('T1', OTHER.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OLD_PATH, side: 'left', line: 9, replyToThreadId: 'T1', openedNonce: 4242 }) });
    await mount();
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: OTHER.path, side: 'right', line: 2, text: 'typed', openedNonce: 4242, mode: 'comment' });
    setThreads([]);
    await act(async () => {
      void qc.invalidateQueries({ queryKey: keys.threads(1) });
    });
    await settle();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.querySelector('[data-file-draft] textarea')).not.toBeNull();
    expect(endBlock()).toBeNull();
    expect(text()).toContain(REPLY_GONE);
  });

  it('a draft handed back from a card follows its thread too (the viewed file stays under `h`)', async () => {
    setThreads([thread('T1', DONE.path)]);
    useAppStore.setState({ hideViewed: true, commentDraft: draftOf({ path: OLD_PATH, replyToThreadId: 'T1', releasedFromCard: true }) });
    await mount();
    expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(endBlock()).toBeNull();
  });
});

// Where the thread is on a ROW of the diff (Split / Unified) or on a unit (Rendered), not in a tail: the file's own view reads the
// store's draft by `path`, so the draft has to follow the thread to the new path (`rehomeCommentDraft`).
describe('m1: a renamed file whose thread is on its line', () => {
  const OLD_PATH = 'src/before-rename.ts';
  const MD = entryOf('doc.md');
  const para = (line: number) => ({ type: 'html' as const, html: `<p data-sourcepos="${line}:1-${line}:3">hi</p>`, start_line: line, end_line: line, units: [{ start_line: line, end_line: line }] });
  const mdRows = [{ base: para(1), head: para(1), status: 'unchanged' as const, added: 0, removed: 0 }];
  let NEW_NONCE = 990000;

  async function run(path: string, layout: 'split' | 'unified', hideComments: boolean, rendered: boolean) {
    NEW_NONCE++;
    const entry = path === MD.path ? MD : OTHER;
    const t = thread('T1', path, path === MD.path ? 1 : 2);
    setThreads([t]);
    if (path === MD.path) {
      qc.setQueryData(keys.renderedDiff(1, MD.path), { rows: mdRows });
      qc.setQueryData(keys.fileDiff(1, MD.path), diff);
    }
    setFiles([entry, DONE]);
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return [entry, DONE];
      if (url.includes('/rendered/')) return { rows: mdRows };
      if (url.includes('/diff/')) return currentDiff;
      if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
      throw new Error(`unexpected ${url}`);
    });
    useAppStore.setState({
      diffLayout: layout,
      hideComments,
      rendered,
      selection: { path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
      commentDraft: draftOf({ path: OLD_PATH, side: 'right', line: 1, replyToThreadId: 'T1', openedNonce: NEW_NONCE, text: 'kept text' }),
    });
    await mount();
  }
  const expectOne = (path: string) => {
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.value).toBe('kept text');
    expect(sectionOf(path)?.contains(ta)).toBe(true);
    expect(endBlock()).toBeNull();
    expect(document.activeElement).toBe(ta);
    expect(useAppStore.getState().commentDraft).toMatchObject({ path, text: 'kept text', openedNonce: NEW_NONCE });
  };

  for (const layout of ['split', 'unified'] as const) {
    for (const c of [false, true]) {
      it(`${layout}${c ? ' with `c`' : ''}: one editor, in the thread's card, with its text and the focus`, async () => {
        await run(OTHER.path, layout, c, false);
        expectOne(OTHER.path);
        expect(sectionOf(OTHER.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
      });
    }
  }
  for (const c of [false, true]) {
    it(`Rendered${c ? ' with `c`' : ''}: one editor`, async () => {
      await run(MD.path, 'split', c, true);
      expectOne(MD.path);
    });
  }
});

describe('s6: the draft\'s file is not in the diff', () => {
  it('a new comment: the editor is after the last card with the file note, Submit off, and nothing else draws one', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH }) });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    expect(endBlock()?.textContent).toContain(GONE_PATH);
    expect(endBlock()?.textContent).toContain(FILE_GONE);
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit')?.disabled).toBe(true);
    // After the last file's card, inside the same pane.
    const sections = container.querySelectorAll('[id^="file-"]');
    expect(endBlock()!.compareDocumentPosition(sections[sections.length - 1]!) & Node.DOCUMENT_POSITION_PRECEDING).not.toBe(0);
  });

  it('a reply whose thread is gone: the reply note', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'GONE' }) });
    await mount();
    expect(endBlock()?.textContent).toContain(REPLY_GONE);
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('an edit whose comment is gone: the edit note', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, commentId: 'GONE-c' }) });
    await mount();
    expect(endBlock()?.textContent).toContain(EDIT_GONE);
  });

  it('a reply whose thread is still there (its file is not in the diff, the Threads panel is not drawing its card): the file note', async () => {
    setThreads([thread('T1', GONE_PATH)]);
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1' }) });
    await mount();
    expect(endBlock()?.textContent).toContain(FILE_GONE);
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('an edit of a comment whose thread is still there: the file note', async () => {
    setThreads([thread('T1', GONE_PATH)]);
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, commentId: 'T1-c', editThreadId: 'T1' }) });
    await mount();
    expect(endBlock()?.textContent).toContain(FILE_GONE);
  });

  it('a file draft (a new comment on the file) of a file that is gone', async () => {
    useAppStore.setState({ commentDraft: { ...draftOf({ path: GONE_PATH }), subject: 'file', side: null, line: null, startLine: null } as never });
    await mount();
    expect(endBlock()?.textContent).toContain(FILE_GONE);
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('with no file left in the diff the editor is still drawn', async () => {
    setFiles([]);
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH }) });
    await mount();
    expect(container.textContent).toContain('no changed files');
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('the Threads panel is drawing the card of the thread: it holds the editor, so the end of the diff draws none', async () => {
    setThreads([thread('T1', GONE_PATH)]);
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1' }) });
    const unregister = registerThreadsPanelCard('T1');
    await mount();
    expect(endBlock()).toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(0);
    // The panel is closed (or shows another panel, or the card is closed): the card is gone and the end of the diff takes the draft.
    await act(async () => unregister());
    expect(endBlock()?.textContent).toContain(FILE_GONE);
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    // Pressing Reply in the card again: it is drawn there at once, and the end block does not show in between.
    const seen: boolean[] = [];
    const watch = new MutationObserver(() => seen.push(endBlock() !== null));
    watch.observe(container, { childList: true, subtree: true });
    let again: () => void = () => {};
    await act(async () => {
      again = registerThreadsPanelCard('T1');
    });
    watch.disconnect();
    expect(endBlock()).toBeNull();
    expect(seen.every((x) => !x)).toBe(true);
    again();
  });

  it('Reply pressed in the panel\'s card (drawn already): the end of the diff never shows the editor, not even for a frame', async () => {
    setThreads([thread('T1', GONE_PATH)]);
    const unregister = registerThreadsPanelCard('T1');
    await mount();
    const seen: boolean[] = [];
    const watch = new MutationObserver(() => seen.push(endBlock() !== null));
    watch.observe(container, { childList: true, subtree: true });
    await act(async () => useAppStore.getState().openReplyDraft('T1', GONE_PATH, 'right', 50));
    await settle();
    watch.disconnect();
    expect(useAppStore.getState().commentDraft).toMatchObject({ replyToThreadId: 'T1' });
    expect(endBlock()).toBeNull();
    expect(seen.every((x) => !x)).toBe(true);
    unregister();
  });

  it('a draft of a file that is in the diff, a note, and the read-only screens draw nothing at the end', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path }) });
    await mount();
    expect(endBlock()).toBeNull();
    await act(async () => useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, noteSurface: 'diff', noteRange: 'branch' }) }));
    await settle();
    expect(endBlock()).toBeNull();
  });

  it('the file list not read yet: nothing is judged', async () => {
    qc.removeQueries({ queryKey: keys.files(1) });
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return new Promise(() => {});
      throw new Error(`unexpected ${url}`);
    });
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH }) });
    await mount();
    expect(endBlock()).toBeNull();
  });

  it('a "+" pressed elsewhere that keeps the draft scrolls to the editor; its mere appearance does not', async () => {
    setThreads([thread('T1', GONE_PATH)]);
    // Started in the Threads panel's card (so the nonce is spent there), whose card then goes away.
    const unregister = registerThreadsPanelCard('T1');
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1', openedNonce: 777001 }) });
    await mount();
    await act(async () => unregister());
    expect(endBlock()).not.toBeNull();
    alignUnlessVisible.mockClear();
    await act(async () => useAppStore.getState().openCommentDraft(OTHER.path, 'right', 2, {}));
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect((alignUnlessVisible.mock.calls[0]![1] as () => HTMLElement | null)()?.hasAttribute('data-file-draft')).toBe(true);
    expect(document.activeElement).toBe(endBlock()?.querySelector('textarea'));
  });

  it('Cancel closes it; a draft kept by a "+" pressed elsewhere stays the one editor', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'GONE' }) });
    await mount();
    await act(async () => useAppStore.getState().openCommentDraft(OTHER.path, 'right', 2, {}));
    await settle();
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: GONE_PATH, text: 'typed' });
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')?.click());
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(0);
    expect(endBlock()).toBeNull();
  });
});

// The real Threads panel beside the real diff (Issue #1580 review): the card of a thread whose file the diff lacks holds the editor
// while the panel is what is shown, and the end of the diff holds it otherwise.
describe('the Threads panel and the end of the diff', () => {
  // The comment editors only: the Conversation panel's composer is mounted too.
  const panelEditors = () => container.querySelectorAll('[data-sidebar-panel="threads"] textarea[data-comment-editor]');
  const THREAD = () => thread('T1', GONE_PATH);
  const reply = () =>
    useAppStore.setState({
      threadsPanelOpen: new Set(['T1']),
      commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1', openedNonce: 880001 }),
    });
  const showPanel = (id: 'threads' | 'files' | null) => act(async () => useAppStore.setState({ sidebarPanel: id }));

  beforeEach(() => {
    setThreads([THREAD()]);
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return [OTHER, DONE];
      if (url.includes('/diff/')) return currentDiff;
      if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
      return new Promise(() => {});
    });
    useAppStore.setState({ sidebarPanel: 'threads', narrowListOpen: false });
  });

  it('shown: one editor, in the card. Hidden (another panel, or none): one editor, at the end. Shown again: back in the card', async () => {
    reply();
    await mount({});
    expect(panelEditors()).toHaveLength(1);
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
    expect(endBlock()).toBeNull();
    await showPanel('files');
    expect(panelEditors()).toHaveLength(0);
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    await showPanel(null);
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
    expect(endBlock()).not.toBeNull();
    await showPanel('threads');
    expect(panelEditors()).toHaveLength(1);
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
    expect(endBlock()).toBeNull();
    expect((panelEditors()[0] as HTMLTextAreaElement).value).toBe('typed');
  });

  it('a "+" pressed while the panel is hidden moves the focus to the editor at the end and scrolls to it', async () => {
    reply();
    await mount({});
    await showPanel('files');
    alignUnlessVisible.mockClear();
    await act(async () => useAppStore.getState().openCommentDraft(OTHER.path, 'right', 2, {}));
    await settle();
    expect(useAppStore.getState().commentDraft).toMatchObject({ replyToThreadId: 'T1' });
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(endBlock()?.querySelector('textarea'));
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
  });

  it('the narrow screen: a closed list is not on screen, an open one is', async () => {
    reply();
    await mount({ narrowPanel: 'threads' });
    expect(panelEditors()).toHaveLength(0);
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
    await act(async () => useAppStore.setState({ narrowListOpen: true }));
    expect(panelEditors()).toHaveLength(1);
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
    expect(endBlock()).toBeNull();
    await act(async () => useAppStore.setState({ narrowListOpen: false }));
    expect(panelEditors()).toHaveLength(0);
    expect(endBlock()).not.toBeNull();
  });

  it('the narrow screen: after the list is closed, a "+" moves the focus to the editor at the end and scrolls to it', async () => {
    reply();
    await mount({ narrowPanel: 'threads' });
    await act(async () => useAppStore.setState({ narrowListOpen: true }));
    await act(async () => useAppStore.setState({ narrowListOpen: false }));
    expect(endBlock()?.querySelector('textarea')).not.toBeNull();
    alignUnlessVisible.mockClear();
    await act(async () => useAppStore.getState().openCommentDraft(OTHER.path, 'right', 2, {}));
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(endBlock()?.querySelector('textarea'));
    expect(container.querySelectorAll('textarea[data-comment-editor]')).toHaveLength(1);
  });

  it('a reply on its way: hiding the panel and showing it again leaves Submit off, and the reply is sent once', async () => {
    addReply.mockImplementation(() => new Promise(() => {}));
    reply();
    await mount({});
    const submit = () => [...container.querySelectorAll('[data-sidebar-panel="threads"] button')].find((b) => b.textContent === 'Submit') as HTMLButtonElement;
    expect(submit().disabled).toBe(false);
    // Two presses in one go: the second one finds the first send in flight, before any re-render.
    await act(async () => {
      submit().click();
      submit().click();
    });
    expect(addReply).toHaveBeenCalledTimes(1);
    expect(submit().disabled).toBe(true);
    await showPanel('files');
    await showPanel('threads');
    expect(panelEditors()).toHaveLength(1);
    expect(submit().disabled).toBe(true);
    const ta = panelEditors()[0] as HTMLTextAreaElement;
    for (const key of [{ ctrlKey: true }, { metaKey: true }]) {
      await act(async () => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...key }));
      });
    }
    expect(addReply).toHaveBeenCalledTimes(1);
  });
});
