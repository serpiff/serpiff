// @vitest-environment happy-dom
//
// Any draft of the diff (new, reply, edit, file comment) is drawn in its file's section wherever the file is: folded, hidden by `h`,
// still a light shell (Issue #1585, docs/design.md §16 "下書き" の「畳んだファイル・`h` の下書き」). Exactly one editor, the draft's
// thread only (not the file's other threads), whatever the layout, `c`, Rendered, the file's kind or the state of its rows.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, Fragment } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry, FileThread, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { fileDomId } from '../../lib/domId';
import { useAppStore } from '../../store';
import type { CommentDraft, LineCommentDraft } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { SidebarPanels } from '../Sidebar/SidebarPanels';
import { WorktreeNotesContext } from '../../lib/worktreeNotesContext';
import { DiffView } from './DiffView';
import { resetFocusCarry } from './useFocusOnOpen';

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

let notesOn = false;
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
                  source,
                  // The sidebar first, as in the App: its cards' effects run before the diff's.
                  createElement(Fragment, null, sidebar ? createElement(SidebarPanels, { sessionId: 1, ...sidebar }) : null, createElement(WorktreeNotesContext.Provider, { value: notesOn ? { chatName: 'C', range: 'branch', reveal: () => undefined, unpushedGone: false } : null }, createElement(DiffView, { sessionId: 1 }))),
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
let source = SOURCE;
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



const COLL = entryOf('src/coll.ts', { collapsed: true });
const MD = entryOf('doc.md', { viewed: true, collapsed: true });
const TOO_LARGE = entryOf('big.ts', { collapsed: true, too_large: true });
const IMAGE = entryOf('pic.png', { collapsed: true });
const FILES = [OTHER, DONE, COLL, MD, TOO_LARGE, IMAGE];

const comment = (id: string) => ({
  id,
  author: { login: 'mika', avatar_url: '', bot: false },
  created_at: '2026-10-01T00:00:00Z',
  body: `remark ${id}`,
  body_rendered: { segments: [{ type: 'html' as const, html: `<p>remark ${id}</p>` }] },
  pending: false,
  published_at: null,
  review_id: null,
  url: 'https://github.com/o/r/pull/1#discussion_r1',
  mine: true,
});
const lineThread = (id: string, path: string, line: number, over: Partial<LineThread> = {}): LineThread => ({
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
  comments: [comment(`${id}-c`)],
  ...over,
});
const fileThread = (id: string, path: string): FileThread => ({
  id,
  path,
  subject: 'file',
  side: null,
  line: null,
  start_line: null,
  original_line: null,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [comment(`${id}-c`)],
});
const fileDraftOf = (over: Partial<Extract<CommentDraft, { subject: 'file' }>>): CommentDraft => ({
  origin: 'diff',
  subject: 'file',
  sessionId: 1,
  path: DONE.path,
  side: null,
  line: null,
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

const para = (line: number) => ({ type: 'html' as const, html: `<p data-sourcepos="${line}:1-${line}:3">hi</p>`, start_line: line, end_line: line, units: [{ start_line: line, end_line: line }] });
const mdRows = [{ base: para(1), head: para(1), status: 'unchanged' as const, added: 0, removed: 0 }];

let files: FileEntry[] = FILES;
const setThreads = (threads: (LineThread | FileThread)[]) => qc.setQueryData(keys.threads(1), { head_sha: 'h', threads });
const text = () => container.textContent ?? '';

beforeEach(() => {
  files = FILES;
  qc.setQueryData(keys.files(1), files);
  qc.setQueryData(keys.renderedDiff(1, MD.path), { rows: mdRows });
  for (const f of [COLL, MD, TOO_LARGE, IMAGE]) qc.setQueryData(keys.fileDiff(1, f.path), f === IMAGE ? { ...diff, rows: [], binary: true } : diff);
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return files;
    if (url.includes('/rendered/')) return { rows: mdRows };
    if (url.includes('/diff/')) return currentDiff;
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    return new Promise(() => {});
  });
});

afterEach(() => {
  resetFocusCarry();
  notesOn = false;
  source = SOURCE;
  useAppStore.setState({ diffLayout: 'split', rendered: false, hideComments: false, threadsPanelOpen: new Set(), sidebarPanel: null });
});

// The draft kinds on a file whose line 2 has the thread `T1` and whose other thread `U1` (line 1) has nothing to do with the draft.
type Kind = 'new' | 'reply' | 'edit' | 'file new' | 'file reply' | 'file edit';
const KINDS: Kind[] = ['new', 'reply', 'edit', 'file new', 'file reply', 'file edit'];
function setup(kind: Kind, path: string, line = 2, over: { text?: string; draftPath?: string } = {}) {
  const file = kind.startsWith('file');
  setThreads(
    file
      ? [fileThread('T1', path), fileThread('U1', path), lineThread('L1', path, line)]
      : [lineThread('T1', path, line), lineThread('U1', path, line === 2 ? 1 : 2), fileThread('F1', path)],
  );
  const text = over.text ?? 'typed';
  const p = over.draftPath ?? path;
  const nonce = 700000;
  useAppStore.setState({
    commentDraft: file
      ? fileDraftOf({ path: p, text, openedNonce: nonce, ...(kind === 'file reply' ? { replyToThreadId: 'T1' } : kind === 'file edit' ? { commentId: 'T1-c', editThreadId: 'T1' } : {}) })
      : draftOf({ path: p, text, line, openedNonce: nonce, ...(kind === 'reply' ? { replyToThreadId: 'T1' } : kind === 'edit' ? { commentId: 'T1-c', editThreadId: 'T1' } : {}) }),
  });
}
/** One editor, in the file's section, with the draft's text (when it has any); nothing of the file's other threads. */
function expectOne(path: string, kind: Kind, typed = 'typed', folded = true) {
  expect(container.querySelectorAll('textarea')).toHaveLength(1);
  const ta = container.querySelector('textarea') as HTMLTextAreaElement;
  expect(sectionOf(path)?.contains(ta)).toBe(true);
  expect(ta.value).toBe(typed);
  if (folded) {
    expect(text()).not.toContain('remark U1');
    expect(text()).not.toContain('remark L1');
    expect(text()).not.toContain('remark F1');
  }
  if (kind.startsWith('file')) {
    expect(sectionOf(path)?.querySelector('[data-file-comments] textarea')).not.toBeNull();
  }
  if (kind === 'reply' || kind === 'edit') {
    expect(sectionOf(path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
  }
  if (kind === 'file reply' || kind === 'file edit') {
    expect(sectionOf(path)?.querySelector('[data-file-comments] [data-thread-id="T1"] textarea')).not.toBeNull();
  }
}

describe('a draft of the diff in a folded file or one hidden by `h` (#1585)', () => {
  for (const layout of ['split', 'unified'] as const) {
    for (const c of [false, true]) {
      for (const kind of KINDS) {
        it(`${layout}${c ? ' with `c`' : ''}, ${kind}: folded by its entry`, async () => {
          useAppStore.setState({ diffLayout: layout, hideComments: c });
          setup(kind, COLL.path);
          await mount();
          expectOne(COLL.path, kind);
        });
        it(`${layout}${c ? ' with `c`' : ''}, ${kind}: a viewed file under \`h\``, async () => {
          useAppStore.setState({ diffLayout: layout, hideComments: c, hideViewed: true });
          setup(kind, DONE.path);
          await mount();
          expectOne(DONE.path, kind);
        });
      }
    }
  }

  it('a draft of an open file is as before: one editor, in the row or the card', async () => {
    setup('new', OTHER.path);
    await mount();
    expectOne(OTHER.path, 'new', 'typed', false);
  });

  it('a new draft in a folded file is the folded form: Submit on, the line named', async () => {
    setup('new', COLL.path);
    await mount();
    expect([...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit')?.disabled).toBe(false);
    expect(text()).toContain('This line is folded');
  });

  it('a draft with no text is drawn too (the editor does not vanish when its text is erased)', async () => {
    for (const kind of KINDS) {
      setup(kind, COLL.path, 2, { text: '' });
      await mount();
      expectOne(COLL.path, kind, '');
      await act(async () => root.render(createElement('div')));
    }
  });

  it('the text erased in a folded file keeps the editor, and Cancel closes it', async () => {
    setup('new', COLL.path);
    await mount();
    await act(async () => useAppStore.setState({ commentDraft: { ...useAppStore.getState().commentDraft!, text: '' } as CommentDraft }));
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    await act(async () => useAppStore.getState().closeCommentDraft());
    expect(container.querySelectorAll('textarea')).toHaveLength(0);
    expect(sectionOf(COLL.path)).not.toBeNull();
    expect(sectionOf(COLL.path)?.querySelector('[data-file-draft]')).toBeNull();
    expect(sectionOf(COLL.path)?.querySelector('textarea')).toBeNull();
    expect(text()).not.toContain('This line is folded');
  });

  it('unfolding the file moves the editor into the diff, still one', async () => {
    setup('new', COLL.path);
    await mount();
    files = FILES.map((f) => (f === COLL ? { ...COLL, collapsed: false } : f));
    qc.setQueryData(keys.files(1), files);
    await settle();
    expectOne(COLL.path, 'new', 'typed', false);
  });

  it('`h`: a viewed file that is still a shell turns real for the draft, and the other viewed file has no section', async () => {
    useAppStore.setState({ hideViewed: true });
    setup('reply', DONE.path);
    await mount();
    expectOne(DONE.path, 'reply');
    expect(sectionOf(MD.path)).toBeNull();
  });

  it('`h` while the draft is open: the file stays; closing the draft takes the hidden file away', async () => {
    setup('new', DONE.path);
    await mount();
    await act(async () => useAppStore.setState({ hideViewed: true }));
    expectOne(DONE.path, 'new');
    await act(async () => useAppStore.getState().closeCommentDraft());
    expect(sectionOf(DONE.path)).toBeNull();
  });

  it('a draft of a thread that a push moved to a renamed file: the file of the thread stays under `h`, one editor', async () => {
    useAppStore.setState({ hideViewed: true });
    setup('reply', DONE.path, 2, { draftPath: 'src/before-rename.ts' });
    await mount();
    expectOne(DONE.path, 'reply');
    expect(useAppStore.getState().commentDraft?.path).toBe(DONE.path);
  });

  it('a thread that is published-outdated: its card with the editor in the folded file, and in the Outdated block of an open one', async () => {
    setup('reply', COLL.path);
    setThreads([lineThread('T1', COLL.path, 2, { outdated: true }), lineThread('U1', COLL.path, 1, { outdated: true })]);
    await mount();
    expectOne(COLL.path, 'reply');
    await act(async () => {
      useAppStore.setState({ commentDraft: { ...useAppStore.getState().commentDraft!, path: OTHER.path } as CommentDraft });
      setThreads([lineThread('T1', OTHER.path, 2, { outdated: true }), lineThread('U1', OTHER.path, 1, { outdated: true })]);
    });
    await settle();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
  });

  it('the rows of the file are not read yet: one editor, in the folded form', async () => {
    qc.removeQueries({ queryKey: keys.fileDiff(1, COLL.path) });
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return files;
      if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
      return new Promise(() => {});
    });
    for (const kind of ['new', 'reply'] as const) {
      setup(kind, COLL.path);
      await mount();
      expectOne(COLL.path, kind);
      await act(async () => root.render(createElement('div')));
    }
  });

  it('a file whose rows cannot be read: one editor', async () => {
    qc.removeQueries({ queryKey: keys.fileDiff(1, COLL.path) });
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return files;
      if (url.includes('/diff/')) throw new Error('boom');
      if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
      return new Promise(() => {});
    });
    for (const kind of ['new', 'reply'] as const) {
      setup(kind, COLL.path);
      await mount();
      expectOne(COLL.path, kind);
      await act(async () => root.render(createElement('div')));
    }
  });

  it('a too large file (not forced) that is folded: one editor, for a new draft and for a reply', async () => {
    for (const kind of ['new', 'reply', 'file new'] as const) {
      setup(kind, TOO_LARGE.path);
      await mount();
      expectOne(TOO_LARGE.path, kind);
      await act(async () => root.render(createElement('div')));
    }
  });

  it('a too large file that is open (not forced): a reply and a new draft stay one editor', async () => {
    files = FILES.map((f) => (f === TOO_LARGE ? { ...TOO_LARGE, collapsed: false } : f));
    qc.setQueryData(keys.files(1), files);
    for (const kind of ['new', 'reply'] as const) {
      setup(kind, TOO_LARGE.path);
      await mount();
      expectOne(TOO_LARGE.path, kind, 'typed', false);
      await act(async () => root.render(createElement('div')));
    }
  });

  it('an image (no rows to be on) that is folded: one editor', async () => {
    for (const kind of ['new', 'reply'] as const) {
      setup(kind, IMAGE.path);
      await mount();
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      expect(sectionOf(IMAGE.path)?.querySelector('textarea')).not.toBeNull();
      await act(async () => root.render(createElement('div')));
    }
  });
});

describe('Rendered Markdown, folded (#1585)', () => {
  const kindsOf: Kind[] = ['new', 'reply', 'edit', 'file new', 'file reply', 'file edit'];
  for (const c of [false, true]) {
    for (const kind of kindsOf) {
      it(`${kind}${c ? ' with `c`' : ''}: one editor in the folded file`, async () => {
        useAppStore.setState({ rendered: true, hideComments: c });
        setup(kind, MD.path, 1);
        await mount();
        expectOne(MD.path, kind);
      });
      it(`${kind}${c ? ' with `c`' : ''}: a viewed file under \`h\``, async () => {
        useAppStore.setState({ rendered: true, hideComments: c, hideViewed: true });
        setup(kind, MD.path, 1);
        await mount();
        expectOne(MD.path, kind);
      });
    }
  }
});

describe('the folded form (#1585)', () => {
  const submit = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit');

  it('has no "Outside the diff" heading, for a reply, an edit, and a draft handed back from a card', async () => {
    for (const over of [{ replyToThreadId: 'T1' }, { commentId: 'T1-c', editThreadId: 'T1' }, { replyToThreadId: 'T1', releasedFromCard: true }]) {
      setThreads([lineThread('T1', COLL.path, 2)]);
      useAppStore.setState({ commentDraft: draftOf({ path: COLL.path, openedNonce: 700000, ...over }) });
      await mount();
      expectOne(COLL.path, 'reply');
      expect(text()).not.toContain('Outside the diff');
      await act(async () => root.render(createElement('div')));
    }
  });

  it('a new draft: no heading either, the folded note, Submit on', async () => {
    setup('new', COLL.path);
    await mount();
    expect(text()).not.toContain('Outside the diff');
    expect(submit()?.disabled).toBe(false);
  });

  it('a viewed file that is open, kept past `h` only for the draft: header and the draft\'s thread and editor, no body', async () => {
    const OPEN = entryOf('src/viewed-open.ts', { viewed: true, collapsed: false });
    files = [OTHER, OPEN];
    qc.setQueryData(keys.files(1), files);
    for (const kind of ['new', 'reply', 'file reply'] as const) {
      useAppStore.setState({ hideViewed: true });
      setup(kind, OPEN.path);
      apiGet.mockClear();
      await mount();
      expectOne(OPEN.path, kind);
      expect(apiGet.mock.calls.some((c) => String(c[0]).includes('viewed-open'.concat('.ts')) && String(c[0]).includes('/diff/'))).toBe(false);
      await act(async () => root.render(createElement('div')));
    }
  });

  it('the header of a file kept for the draft has no expand chevron and no fold-all; without `h` the file is as it was', async () => {
    const OPEN = entryOf('src/viewed-open.ts', { viewed: true, collapsed: false });
    files = [OTHER, OPEN];
    qc.setQueryData(keys.files(1), files);
    useAppStore.setState({ hideViewed: true });
    setup('new', OPEN.path);
    await mount();
    expect(sectionOf(OPEN.path)?.querySelector('[class*="expandButton"]')).toBeNull();
    expect(sectionOf(OTHER.path)?.querySelector('[class*="expandButton"]')).not.toBeNull();
    await act(async () => useAppStore.setState({ hideViewed: false }));
    expect(sectionOf(OPEN.path)?.querySelector('[class*="expandButton"]')).not.toBeNull();
    expect(sectionOf(OPEN.path)?.querySelector('[aria-label="Collapse file"]')).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('the same file without a draft under `h` has no section', async () => {
    const OPEN = entryOf('src/viewed-open.ts', { viewed: true, collapsed: false });
    files = [OTHER, OPEN];
    qc.setQueryData(keys.files(1), files);
    useAppStore.setState({ hideViewed: true });
    await mount();
    expect(sectionOf(OPEN.path)).toBeNull();
  });
});

describe('rows that are not there (#1585)', () => {
  const submit = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit');
  const unread = () => qc.removeQueries({ queryKey: keys.fileDiff(1, COLL.path) });

  it('an image: cached empty rows, and rows not read: the folded form with Submit on, folded or open', async () => {
    for (const collapsed of [true, false]) {
      for (const cached of [true, false]) {
        files = FILES.map((f) => (f === IMAGE ? { ...IMAGE, collapsed } : f));
        qc.setQueryData(keys.files(1), files);
        if (cached) qc.setQueryData(keys.fileDiff(1, IMAGE.path), { ...diff, rows: [], binary: true });
        else qc.removeQueries({ queryKey: keys.fileDiff(1, IMAGE.path) });
        apiGet.mockImplementation(async (url) => {
          if (url.split('?')[0] === '/api/sessions/1') return session;
          if (url === '/api/sessions/1/files') return files;
          if (url.includes('/diff/')) return cached ? { ...diff, rows: [], binary: true } : new Promise(() => {});
          if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
          return new Promise(() => {});
        });
        setup('new', IMAGE.path);
        await mount();
        expect(container.querySelectorAll('textarea')).toHaveLength(1);
        expect(sectionOf(IMAGE.path)?.querySelector('textarea')).not.toBeNull();
        expect(submit()?.disabled).toBe(false);
        // (Not read yet, nothing says it is an image: the note stays until the diff is read.)
        if (cached) expect(text()).not.toContain('This line is folded');
        await act(async () => root.render(createElement('div')));
      }
    }
  });

  it('the diff is read again and fails while the stale rows stay cached: the draft is drawn once, in the tail (new and reply)', async () => {
    for (const kind of ['new', 'reply'] as const) {
      setup(kind, OTHER.path);
      await mount();
      expectOne(OTHER.path, kind, 'typed', false);
      apiGet.mockImplementation(async (url) => {
        if (url.split('?')[0] === '/api/sessions/1') return session;
        if (url === '/api/sessions/1/files') return files;
        if (url.includes('/diff/')) throw new Error('boom');
        if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
        return new Promise(() => {});
      });
      await act(async () => {
        await qc.invalidateQueries({ queryKey: keys.fileDiff(1, OTHER.path) });
      });
      await settle();
      expect(qc.getQueryState(keys.fileDiff(1, OTHER.path))?.status).toBe('error');
      expect(qc.getQueryData(keys.fileDiff(1, OTHER.path))).toBeDefined();
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      expect(sectionOf(OTHER.path)?.querySelector('textarea')).not.toBeNull();
      await act(async () => root.render(createElement('div')));
      qc.setQueryData(keys.fileDiff(1, OTHER.path), diff);
    }
  });

  it('an open file whose rows are still loading, then loaded: one editor throughout (reply and new)', async () => {
    for (const kind of ['new', 'reply'] as const) {
      unread();
      let release: (d: FileDiff) => void = () => {};
      apiGet.mockImplementation(async (url) => {
        if (url.split('?')[0] === '/api/sessions/1') return session;
        if (url === '/api/sessions/1/files') return files;
        if (url.includes('/diff/')) return new Promise<FileDiff>((r) => (release = r));
        if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
        return new Promise(() => {});
      });
      files = FILES;
      qc.setQueryData(keys.files(1), files);
      setup(kind, COLL.path);
      await mount();
      // Folded, rows not read.
      expectOne(COLL.path, kind);
      // Unfolded: the rows are loading.
      files = FILES.map((f) => (f === COLL ? { ...COLL, collapsed: false } : f));
      qc.setQueryData(keys.files(1), files);
      await settle();
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      expect(sectionOf(COLL.path)?.querySelector('textarea')).not.toBeNull();
      // Loaded.
      await act(async () => release(diff));
      await settle();
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      await act(async () => root.render(createElement('div')));
    }
  });

  it('an open file whose rows failed: one editor (reply and new)', async () => {
    for (const kind of ['new', 'reply'] as const) {
      unread();
      apiGet.mockImplementation(async (url) => {
        if (url.split('?')[0] === '/api/sessions/1') return session;
        if (url === '/api/sessions/1/files') return files;
        if (url.includes('/diff/')) throw new Error('boom');
        if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
        return new Promise(() => {});
      });
      files = FILES.map((f) => (f === COLL ? { ...COLL, collapsed: false } : f));
      qc.setQueryData(keys.files(1), files);
      setup(kind, COLL.path);
      await mount();
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      expect(sectionOf(COLL.path)?.querySelector('textarea')).not.toBeNull();
      await act(async () => root.render(createElement('div')));
    }
  });
});

describe('a note (§103) in a folded file of the Develop changes (#1585)', () => {
  it('is drawn: exactly one editor in that file\'s section (the Develop changes\' own files come from a snapshot with no Viewed state; the file is kept and made real by the note all the same)', async () => {
    notesOn = true;
    useAppStore.setState({
      commentDraft: draftOf({ path: COLL.path, noteSurface: 'diff', noteRange: 'branch', text: 'a note', openedNonce: 700000 } as Partial<LineCommentDraft>),
    });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(COLL.path)?.querySelector('textarea')).not.toBeNull();
  });

  it('a viewed file under `h` stays for its note too', async () => {
    notesOn = true;
    useAppStore.setState({
      hideViewed: true,
      commentDraft: draftOf({ path: DONE.path, noteSurface: 'diff', noteRange: 'branch', text: 'a note', openedNonce: 700000 } as Partial<LineCommentDraft>),
    });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(DONE.path)?.querySelector('textarea')).not.toBeNull();
  });

  it('a comment draft is not drawn there, nor a note in Review', async () => {
    notesOn = true;
    setup('new', COLL.path);
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(0);
    await act(async () => root.render(createElement('div')));
    notesOn = false;
    useAppStore.setState({
      commentDraft: draftOf({ path: COLL.path, noteSurface: 'diff', noteRange: 'branch', openedNonce: 700000 } as Partial<LineCommentDraft>),
    });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(0);
  });

  it('the real Develop changes shape (readOnly, a snapshot): a note in a folded file is drawn once', async () => {
    notesOn = true;
    source = { readOnly: true, commit: null, snapshot: { base: 'b', tree: 't' } } as ComponentProps<typeof DiffSourceProvider>;
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url.endsWith('/files')) return files;
      if (url.includes('/diff/')) return currentDiff;
      if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
      return new Promise(() => {});
    });
    useAppStore.setState({
      commentDraft: draftOf({ path: COLL.path, noteSurface: 'diff', noteRange: 'branch', text: 'a note', openedNonce: 700000 } as Partial<LineCommentDraft>),
    });
    await mount();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
    expect(sectionOf(COLL.path)?.querySelector('textarea')).not.toBeNull();
  });
});
