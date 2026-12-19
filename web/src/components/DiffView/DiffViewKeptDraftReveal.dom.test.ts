// @vitest-environment happy-dom
//
// A "+" / Reply / file comment pressed at another target while a draft with text is open keeps that draft and brings its editor into
// view (Issues #1585, #1584, docs/design.md §16 "残った下書きへ寄せる"): aligned and focused when it is drawn, a search-style landing on its
// place when it is not (outside the virtualizer's window, a far file that is a shell, a file a push renamed).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, Fragment } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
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
import { resetFocusCarry, setRevealLanding } from './useFocusOnOpen';

const revealLandingSpy = vi.fn<(on: boolean, keepCarried?: boolean) => void>();
vi.mock('./useFocusOnOpen', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./useFocusOnOpen')>();
  return { ...orig, setRevealLanding: (on: boolean, keepCarried?: boolean) => (revealLandingSpy(on, keepCarried), orig.setRevealLanding(on, keepCarried)) };
});
void setRevealLanding;

const alignUnlessVisible = vi.fn<(...args: unknown[]) => () => void>(() => () => {});
vi.mock('../../lib/scrollReveal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/scrollReveal')>()),
  alignUnlessVisible: (...args: unknown[]) => alignUnlessVisible(...args),
}));

const alignUnderHeader = vi.fn<(...args: unknown[]) => () => void>(() => () => {});
vi.mock('../../lib/scrollAlign', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/scrollAlign')>();
  return { ...orig, alignUnderHeader: (...args: unknown[]) => (alignUnderHeader(...args), (orig.alignUnderHeader as (...a: unknown[]) => () => void)(...args)) };
});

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
const sectionOf = (path: string) => container.querySelector(`#${CSS.escape(fileDomId(path))}`);

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FarIntersectionObserver);
  vi.stubGlobal('ResizeObserver', QuietResizeObserver);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  apiGet.mockReset();
  alignUnderHeader.mockClear();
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
};const sectionText = () => container.textContent ?? '';
void sectionText;
const textareas = () => [...container.querySelectorAll('textarea')] as HTMLTextAreaElement[];
const press = (f: (s: ReturnType<typeof useAppStore.getState>) => void) => {
  act(() => f(useAppStore.getState()));
};
/** The reader (or the landing's scroll) takes the pane to `top`: the virtualizer mounts the rows of that place. */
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

describe('a draft that is drawn', () => {
  it('a new line draft pressed elsewhere: aligned unless visible, and focused', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 2, openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textareas()[0]);
    expect(textareas()).toHaveLength(1);
  });

  it('a fresh "+" (no draft kept) and a same-target press do not land or align', async () => {
    await mount();
    alignUnlessVisible.mockClear();
    const nonce = useAppStore.getState().selection.nonce;
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 2);
    });
    await settle();
    expect(alignUnlessVisible).not.toHaveBeenCalled();
    expect(useAppStore.getState().commentDraft?.revealNonce).toBeUndefined();
    useAppStore.setState({ commentDraft: { ...useAppStore.getState().commentDraft!, text: 'typed' } });
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 2);
    });
    await settle();
    expect(alignUnlessVisible).not.toHaveBeenCalled();
    expect(useAppStore.getState().commentDraft?.revealNonce).toBeUndefined();
    expect(useAppStore.getState().selection.nonce).toBe(nonce);
  });

  it('a reply draft in a folded file (the folded form): aligned and focused', async () => {
    setThreads([thread('T1', DONE.path)]);
    useAppStore.setState({ commentDraft: draftOf({ path: DONE.path, replyToThreadId: 'T1' }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textareas()[0]);
  });

  it('a file-level draft pressed elsewhere: aligned', async () => {
    useAppStore.setState({ commentDraft: { ...draftOf({ path: OTHER.path }), subject: 'file', side: null, line: null, startLine: null } as never });
    await mount();
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textareas()[0]);
  });

  it('a draft started in the Conversation is left alone (it has its own reveal)', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, origin: 'conversation' }) });
    await mount();
    alignUnlessVisible.mockClear();
    const sel = useAppStore.getState().selection;
    press((s) => s.openCommentDraft(OTHER.path, 'right', 1));
    await settle();
    expect(alignUnlessVisible).not.toHaveBeenCalled();
    expect(useAppStore.getState().selection).toBe(sel);
  });

  it('a lost draft (it reveals itself): not aligned twice', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: DONE.path, replyToThreadId: 'GONE' }) });
    await mount();
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
  });
});

describe('a draft that is not drawn: the diff lands on its place', () => {
  it('a new draft whose row is outside the virtualizer window: the selection lands on the row, the editor mounts and takes the focus', async () => {
    currentDiff = { ...diff, rows: bigRows(400) };
    qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 390, openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(0);
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    const sel = useAppStore.getState().selection;
    expect(sel.anchor).toMatchObject({ kind: 'row', rowIndex: 389 });
    expect(sel).toMatchObject({ path: OTHER.path, flash: false, unfold: false, scroll: true });
    expect(useAppStore.getState().landedNonce).toBe(sel.nonce);
    alignUnlessVisible.mockClear();
    // The landing's scroll, as a browser would take it (the rows measure 600px here): far enough to mount the draft's row.
    await scrollPaneTo(400000);
    expect(textareas()).toHaveLength(1);
    expect(document.activeElement).toBe(textareas()[0]);
    // The editor that mounts for this press is aligned once, after the landing's own alignment is over (b1).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700));
    });
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
  });

  it('a reply whose row is outside the virtualizer window: the thread is landed on (anchor thread), flash and unfold off', async () => {
    currentDiff = { ...diff, rows: bigRows(400) };
    qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
    setThreads([thread('T1', OTHER.path, 390)]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 390, replyToThreadId: 'T1', openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(0);
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    const sel = useAppStore.getState().selection;
    expect(sel.anchor).toEqual({ kind: 'thread', threadId: 'T1', commentId: 'T1-c' });
    expect(sel).toMatchObject({ path: OTHER.path, flash: false, unfold: false, scroll: true });
    expect(useAppStore.getState().landedNonce).toBe(sel.nonce);
    await scrollPaneTo(400000);
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(OTHER.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(document.activeElement).toBe(textareas()[0]);
  });

  it('#1584: a reply on a thread of a file a push renamed to a far path (a shell): the press lands, the rows arrive, one editor in the row\'s thread, focused', async () => {
    const A = 'a/old.ts';
    const B = 'z/new.ts';
    setFiles([entryOf(A), OTHER]);
    setThreads([thread('T1', A, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: A, replyToThreadId: 'T1' }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    // The push renames the file: it now has another path that sorts far away, a shell whose diff is not read.
    setFiles([OTHER, entryOf(B)]);
    setThreads([thread('T1', B, 2)]);
    await act(async () => {
      void qc.invalidateQueries({ queryKey: keys.threads(1) });
      void qc.invalidateQueries({ queryKey: keys.files(1) });
    });
    await settle();
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: B });
    expect(sectionOf(B)?.querySelector('[data-rows-pending]')).not.toBeNull();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(useAppStore.getState().selection.path).toBe(B);
    expect(useAppStore.getState().selection.anchor).toMatchObject({ kind: 'thread', threadId: 'T1' });
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(B)?.querySelector('[data-rows-pending]')).toBeNull();
    expect(sectionOf(B)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(document.activeElement).toBe(textareas()[0]);
  });

  describe('a new draft in a far file whose diff is still being read (the landing waits for the row)', () => {
    const Z = entryOf('z/far.ts');
    let release: () => void;
    async function setup() {
      let resolve!: () => void;
      const gate = new Promise<void>((r) => (resolve = r));
      release = resolve;
      setFiles([OTHER, Z]);
      const before = apiGet.getMockImplementation()!;
      apiGet.mockImplementation(async (url) => {
        if (url.includes('/diff/')) {
          await gate;
          return currentDiff;
        }
        return before(url);
      });
      qc.removeQueries({ queryKey: keys.fileDiff(1, Z.path) });
      useAppStore.setState({ commentDraft: draftOf({ path: Z.path, line: 2, openedNonce: 1 }) });
      await mount();
      expect(textareas()).toHaveLength(1); // The tail form: its rows are not read yet.
    }
    const finish = async () => {
      await act(async () => {
        release();
      });
      await settle();
    };

    it('the draft closed before the diff arrives: nothing lands', async () => {
      await setup();
      const nonce = useAppStore.getState().selection.nonce;
      await act(async () => {
        useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
      });
      await act(async () => {
        useAppStore.getState().closeCommentDraft();
      });
      await finish();
      expect(useAppStore.getState().selection.nonce).toBe(nonce);
    });

    it('two quick presses: only the second one lands', async () => {
      await setup();
      const nonce = useAppStore.getState().selection.nonce;
      await act(async () => {
        useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
      });
      await act(async () => {
        useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
      });
      await finish();
      expect(useAppStore.getState().selection.nonce).toBe(nonce + 1);
      expect(useAppStore.getState().selection.path).toBe(Z.path);
    });
  });

  it('`c` on: a reply whose thread is outside the window still lands, mounts and takes the focus', async () => {
    currentDiff = { ...diff, rows: bigRows(400) };
    qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
    setThreads([thread('T1', OTHER.path, 390)]);
    useAppStore.setState({ hideComments: true, commentDraft: draftOf({ path: OTHER.path, line: 390, replyToThreadId: 'T1', openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(0);
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    const sel = useAppStore.getState().selection;
    expect(sel.anchor).toMatchObject({ kind: 'thread', threadId: 'T1' });
    expect(useAppStore.getState().landedNonce).toBe(sel.nonce);
    await scrollPaneTo(400000);
    expect(textareas()).toHaveLength(1);
    expect(document.activeElement).toBe(textareas()[0]);
  });

  it('Unified: a new draft outside the window lands on its row, mounts and takes the focus', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    currentDiff = { ...diff, rows: bigRows(400) };
    qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 390, openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(0);
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    const sel = useAppStore.getState().selection;
    expect(sel.anchor).toMatchObject({ kind: 'row', rowIndex: 389 });
    expect(useAppStore.getState().landedNonce).toBe(sel.nonce);
    await scrollPaneTo(400000);
    expect(textareas()).toHaveLength(1);
    expect(document.activeElement).toBe(textareas()[0]);
    useAppStore.setState({ diffLayout: 'split' });
  });

  it('a too large file (not forced): its draft is in the tail, aligned and focused', async () => {
    const BIG = entryOf('src/big.ts', { too_large: true });
    setFiles([OTHER, BIG]);
    useAppStore.setState({ commentDraft: draftOf({ path: BIG.path, line: 2, openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textareas()[0]);
    expect(textareas()).toHaveLength(1);
  });

  it('a reply in the Outdated block: aligned and focused', async () => {
    setThreads([{ ...thread('T1', OTHER.path, 2), outdated: true }]);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textareas()[0]);
  });

  it('while the Conversation dialog covers the diff: no scroll, no selection move, and the press is not answered later', async () => {
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 2, openedNonce: 1 }), conversationDialogOpen: true });
    await mount();
    alignUnlessVisible.mockClear();
    const sel = useAppStore.getState().selection;
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    await act(async () => {
      useAppStore.setState({ conversationDialogOpen: false });
    });
    await settle();
    expect(alignUnlessVisible).not.toHaveBeenCalled();
    expect(useAppStore.getState().selection).toBe(sel);
  });

  it('a field that appears later with no press does not scroll or take the focus (spendOnMount)', async () => {
    await mount();
    alignUnlessVisible.mockClear();
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    await act(async () => {
      useAppStore.setState({ commentDraft: draftOf({ path: DONE.path, replyToThreadId: 'GONE', openedNonce: 777 }) });
    });
    await settle();
    expect(alignUnlessVisible).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    input.remove();
  });
});

describe('Rendered Markdown', () => {
  it('a drawn editor in the rendered view is aligned and focused when pressed elsewhere', async () => {
    const MD = entryOf('doc.md');
    const para = (line: number) => ({ type: 'html' as const, html: `<p data-sourcepos="${line}:1-${line}:3">hi</p>`, start_line: line, end_line: line, units: [{ start_line: line, end_line: line }] });
    const mdRows = [{ base: para(1), head: para(1), status: 'unchanged' as const, added: 0, removed: 0 }];
    setFiles([MD, OTHER]);
    qc.setQueryData(keys.renderedDiff(1, MD.path), { rows: mdRows });
    qc.setQueryData(keys.fileDiff(1, MD.path), diff);
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return [MD, OTHER];
      if (url.includes('/rendered/')) return { rows: mdRows };
      if (url.includes('/diff/')) return currentDiff;
      if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
      throw new Error(`unexpected ${url}`);
    });
    useAppStore.setState({ selection: { path: MD.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 }, commentDraft: draftOf({ path: MD.path, line: 1, openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    alignUnlessVisible.mockClear();
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(alignUnlessVisible).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(textareas()[0]);
  });
});

describe('the focus follows an editor that moves', () => {
  it('a folded file with a focused reply draft is unfolded while its rows load: the editor moves into the rows and keeps the focus', async () => {
    let resolve!: () => void;
    const gate = new Promise<void>((r) => (resolve = r));
    const before = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) {
        await gate;
        return currentDiff;
      }
      return before(url);
    });
    qc.removeQueries({ queryKey: keys.fileDiff(1, DONE.path) });
    setThreads([thread('T1', DONE.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: DONE.path, replyToThreadId: 'T1', openedNonce: 5001 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    textareas()[0].focus();
    expect(document.activeElement).toBe(textareas()[0]);
    const open = [OTHER, { ...DONE, collapsed: false }];
    qc.setQueryData(keys.files(1), open);
    // The reader scrolls to it: its diff is read (the gate holds the rows back).
    await act(async () => {
      useAppStore.setState({ selection: { path: DONE.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 9 } });
    });
    await settle();
    await act(async () => {
      resolve();
    });
    await settle();
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(DONE.path)?.querySelector('[data-rows-pending]')).toBeNull();
    expect(document.activeElement).toBe(textareas()[0]);
  });

  it('an editor that appears with no press while nothing of the draft was focused does not take the focus', async () => {
    const input = document.createElement('input');
    document.body.append(input);
    setThreads([thread('T1', DONE.path, 2)]);
    useAppStore.setState({ commentDraft: draftOf({ path: DONE.path, replyToThreadId: 'T1', openedNonce: 5002 }) });
    await mount();
    input.focus();
    qc.setQueryData(keys.files(1), [OTHER, { ...DONE, collapsed: false }]);
    await settle();
    expect(document.activeElement).toBe(input);
    input.remove();
  });
});

describe('outside a reveal landing the focus is not carried (Issue #1583: only editorRefocus hands it on)', () => {
  async function focusedThenScrolledAway() {
    currentDiff = { ...diff, rows: bigRows(400) };
    qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
    useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, line: 5, openedNonce: 6001 }) });
    await mount();
    expect(textareas()).toHaveLength(1);
    textareas()[0].focus();
    expect(document.activeElement).toBe(textareas()[0]);
    await scrollPaneTo(400000);
    expect(textareas()).toHaveLength(0);
  }

  it('an editor scrolled out of the window and back within 2 s does not take the focus back', async () => {
    await focusedThenScrolledAway();
    await scrollPaneTo(0);
    expect(textareas()).toHaveLength(1);
    expect(document.activeElement).not.toBe(textareas()[0]);
  });
});

describe('a reply in a far file whose rows are being read (the landing waits for the thread to move inline)', () => {
  const Z = entryOf('z/far.ts');
  let release: () => void;
  async function setup() {
    let resolve!: () => void;
    const gate = new Promise<void>((r) => (resolve = r));
    release = resolve;
    setFiles([OTHER, Z]);
    currentDiff = { ...diff, rows: bigRows(400) };
    const before = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) {
        await gate;
        return currentDiff;
      }
      return before(url);
    });
    qc.removeQueries({ queryKey: keys.fileDiff(1, Z.path) });
    setThreads([thread('T1', Z.path, 350)]);
    useAppStore.setState({ commentDraft: draftOf({ path: Z.path, line: 350, replyToThreadId: 'T1', openedNonce: 1 }) });
    await mount();
    expect(textareas()).toHaveLength(1); // The tail form: its rows are not read yet.
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
  }
  const arrive = async () => {
    await act(async () => {
      release();
    });
    await settle();
  };

  it('the thread landing does not claim the nonce from the tail: it lands on the row when the rows arrive, the editor mounts aligned and focused', async () => {
    await setup();
    const sel = useAppStore.getState().selection;
    expect(sel.anchor).toMatchObject({ kind: 'thread', threadId: 'T1' });
    expect(useAppStore.getState().landedNonce).not.toBe(sel.nonce);
    await arrive();
    expect(useAppStore.getState().landedNonce).toBe(sel.nonce);
    alignUnlessVisible.mockClear();
    await scrollPaneTo(31000); // (the rows measure less here than in the OTHER file's landing above: row 350 is mounted around this offset)
    expect(textareas()).toHaveLength(1);
    expect(sectionOf(Z.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    expect(document.activeElement).toBe(textareas()[0]);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700));
    });
    expect(alignUnlessVisible).toHaveBeenCalled();
  });

  it('the reader scrolling (wheel on the pane) while the rows are read: the editor that mounts is not aligned afterwards', async () => {
    await setup();
    const pane = container.querySelector<HTMLElement>('[data-diff-scroll]')!;
    await act(async () => {
      pane.dispatchEvent(new Event('wheel', { bubbles: true }));
    });
    await arrive();
    alignUnlessVisible.mockClear();
    await scrollPaneTo(31000);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 700));
    });
    expect(alignUnlessVisible).not.toHaveBeenCalled();
  });

  describe('the focus carried while the landing waits', () => {
    // The tail editor holds the focus when the rows arrive; its row is then scrolled into the window.
    const focusTail = () => {
      textareas()[0].focus();
      expect(document.activeElement).toBe(textareas()[0]);
    };
    const arriveUnmounted = async () => {
      await arrive();
      expect(textareas()).toHaveLength(0); // The rows are in, the editor is outside the window.
    };

    it('the reader pressing a key (not a modifier) before the editor is drawn ends the carry', async () => {
      await setup();
      focusTail();
      await arriveUnmounted();
      await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      });
      await scrollPaneTo(31000);
      expect(textareas()).toHaveLength(1);
      expect(document.activeElement).not.toBe(textareas()[0]);
    });

    it('a modifier-only key does not end the carry: the editor drawn later takes the focus', async () => {
      await setup();
      focusTail();
      await arriveUnmounted();
      await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
      });
      await scrollPaneTo(31000);
      expect(textareas()).toHaveLength(1);
      expect(document.activeElement).toBe(textareas()[0]);
    });

    it('the carry is gone 2 s after the unmount', async () => {
      await setup();
      focusTail();
      await arriveUnmounted();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 2100));
      });
      await scrollPaneTo(31000);
      expect(textareas()).toHaveLength(1);
      expect(document.activeElement).not.toBe(textareas()[0]);
    });

    it('after the wait ended (the reader scrolled) an editor that is unmounted with the focus is not carried', async () => {
      await setup();
      focusTail();
      const pane = container.querySelector<HTMLElement>('[data-diff-scroll]')!;
      await act(async () => {
        pane.dispatchEvent(new Event('wheel', { bubbles: true }));
      });
      await arriveUnmounted();
      await scrollPaneTo(31000);
      expect(textareas()).toHaveLength(1);
      expect(document.activeElement).not.toBe(textareas()[0]);
    });

    it('after the wait ended (5 s) an editor focused, scrolled out of the window and back does not take the focus', async () => {
      await setup();
      await arrive();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 5100));
      });
      await scrollPaneTo(31000);
      expect(textareas()).toHaveLength(1);
      textareas()[0].focus();
      expect(document.activeElement).toBe(textareas()[0]);
      await scrollPaneTo(0);
      expect(textareas()).toHaveLength(0);
      await scrollPaneTo(31000);
      expect(textareas()).toHaveLength(1);
      expect(document.activeElement).not.toBe(textareas()[0]);
    }, 15000);
  });

  it('the diff unmounted before the rows arrive: nothing lands afterwards', async () => {
    await setup();
    const nonce = useAppStore.getState().selection.nonce;
    act(() => root.unmount());
    root = createRoot(container);
    await arrive();
    expect(useAppStore.getState().selection.nonce).toBe(nonce);
    expect(alignUnlessVisible).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.anything());
  });
});

describe('a field that reveals itself in a tail whose rows are not read yet', () => {
  it('a lost draft in a far shell file: left alone, no landing', async () => {
    const Z = entryOf('z/far.ts');
    setFiles([OTHER, Z]);
    qc.removeQueries({ queryKey: keys.fileDiff(1, Z.path) });
    useAppStore.setState({ commentDraft: draftOf({ path: Z.path, replyToThreadId: 'GONE', openedNonce: 1 }) });
    await mount();
    alignUnlessVisible.mockClear();
    const sel = useAppStore.getState().selection;
    await act(async () => {
      useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
    });
    await settle();
    expect(useAppStore.getState().selection.path).toBe(sel.path);
    expect(useAppStore.getState().selection.anchor).toBeNull();
  });
});

// Issue #1602 (docs/design.md §16 "残った下書きへ寄せる", last paragraph): the reader's input after the press stops the reveal, even
// while the landing still waits for the file's diff (or for its read to fail).
describe('the reader acts after the press, before the landing lands', () => {
  const Z = entryOf('z/far.ts');
  let gate: { resolve: () => void; reject: () => void };
  let scrollToSpy: ReturnType<typeof vi.fn>;
  const pane = () => container.querySelector<HTMLElement>('[data-diff-scroll]')!;
  const input = async (type = 'wheel', init: KeyboardEventInit = {}) => {
    await act(async () => {
      pane().dispatchEvent(type === 'keydown' ? new KeyboardEvent(type, { bubbles: true, ...init }) : new Event(type, { bubbles: true }));
    });
  };
  /** Anything that takes the pane to the landing: the tail landing's align, or the virtualizer's scroll to an offset (`behavior` set; a bare `{ top: 0 }` is the pane resetting as rows arrive). */
  const moves = () => alignUnderHeader.mock.calls.length + scrollToSpy.mock.calls.filter(([o]) => (o as { behavior?: string }).behavior !== undefined).length;
  const settleGate = async (how: 'resolve' | 'reject') => {
    await act(async () => {
      gate[how]();
    });
    await settle();
  };
  /** Capturing wheel listeners on the pane that are added and not yet removed. */
  const liveWheelListeners = () => {
    const set = new Set<unknown>();
    return {
      watch(el: HTMLElement) {
        const add = el.addEventListener.bind(el);
        const remove = el.removeEventListener.bind(el);
        const isCap = (o: unknown) => o === true || (typeof o === 'object' && o !== null && (o as { capture?: boolean }).capture === true);
        vi.spyOn(el, 'addEventListener').mockImplementation(((t: string, l: never, o: never) => {
          if (t === 'wheel' && isCap(o) && (l as { name?: string }).name === 'onReaderInput') set.add(l);
          return add(t, l, o);
        }) as never);
        vi.spyOn(el, 'removeEventListener').mockImplementation(((t: string, l: never, o: never) => {
          if (t === 'wheel' && isCap(o) && (l as { name?: string }).name === 'onReaderInput') set.delete(l);
          return remove(t, l, o);
        }) as never);
      },
      get live() {
        return set.size;
      },
    };
  };

  /** `target` is a file whose diff is held back; the draft is in it (a thread reply, or a new line comment), and is pressed for from another file. */
  async function setup(opts: { target?: FileEntry; kind: 'reply' | 'edit' | 'new'; layout?: 'split' | 'unified'; press?: boolean }) {
    const target = opts.target ?? Z;
    useAppStore.setState({ diffLayout: opts.layout ?? 'split' });
    let resolve!: () => void;
    let reject!: () => void;
    const held = new Promise<void>((res, rej) => {
      resolve = res;
      reject = () => rej(new Error('read failed'));
    });
    held.catch(() => {});
    gate = { resolve, reject };
    setFiles([OTHER, Z]);
    currentDiff = { ...diff, rows: bigRows(400) };
    const before = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes(`/diff/${encodeURIComponent(target.path)}`) || (url.includes('/diff/') && url.includes(target.path))) {
        await held;
        return currentDiff;
      }
      return before(url);
    });
    qc.removeQueries({ queryKey: keys.fileDiff(1, target.path) });
    if (opts.kind === 'reply') {
      setThreads([thread('T1', target.path, 350)]);
      useAppStore.setState({ commentDraft: draftOf({ path: target.path, line: 350, replyToThreadId: 'T1', openedNonce: 1 }) });
    } else if (opts.kind === 'edit') {
      setThreads([thread('T1', target.path, 350)]);
      useAppStore.setState({ commentDraft: draftOf({ path: target.path, line: 350, commentId: 'T1-c', editThreadId: 'T1', openedNonce: 1 }) });
    } else {
      useAppStore.setState({ commentDraft: draftOf({ path: target.path, line: 350, openedNonce: 1 }) });
    }
    await mount();
    expect(textareas()).toHaveLength(1); // The tail form: its rows are not read yet.
    scrollToSpy = HTMLElement.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>;
    scrollToSpy.mockClear();
    alignUnderHeader.mockClear();
    if (opts.press !== false) {
      const from = target === OTHER ? Z : OTHER;
      await act(async () => {
        useAppStore.getState().openCommentDraft(from.path, 'right', 1);
      });
      await settle();
    }
  }
  afterEach(() => {
    vi.useRealTimers();
    gate.resolve();
    useAppStore.setState({ diffLayout: 'split' });
  });

  describe('a reply in a far file (a shell, §105): the landing is asked for at the press', () => {
    it('t1 control: no input, the read fails: the landing goes to the tail', async () => {
      await setup({ kind: 'reply' });
      const sel = useAppStore.getState().selection;
      expect(sel.path).toBe(Z.path);
      await settleGate('reject');
      expect(useAppStore.getState().landedNonce).toBe(sel.nonce);
      expect(alignUnderHeader).toHaveBeenCalled();
    });

    it('t1: wheel before the read fails: the tail does not pull the pane back, the nonce is claimed', async () => {
      await setup({ kind: 'reply' });
      const sel = useAppStore.getState().selection;
      expect(useAppStore.getState().landedNonce).not.toBe(sel.nonce);
      await input('wheel');
      expect(useAppStore.getState().landedNonce).toBe(sel.nonce);
      await settleGate('reject');
      expect(moves()).toBe(0);
    });

    for (const type of ['touchstart', 'pointerdown', 'keydown']) {
      it(`t1: ${type} also stops it`, async () => {
        await setup({ kind: 'reply' });
        await input(type, { key: 'j' });
        await settleGate('reject');
        expect(moves()).toBe(0);
      });
    }

    for (const layout of ['split', 'unified'] as const) {
      it(`t2/t4 control (${layout}): no input, the rows arrive: the landing scrolls to the row`, async () => {
        await setup({ kind: 'reply', layout });
        await settleGate('resolve');
        expect(moves()).toBeGreaterThan(0);
      });

      it(`t2/t4 (${layout}): wheel after the landing was asked for, the rows arrive: the pane is not pulled back`, async () => {
        await setup({ kind: 'reply', layout });
        await input('wheel');
        await settleGate('resolve');
        expect(moves()).toBe(0);
      });
    }

    it('t5: a modifier key alone does not stop it', async () => {
      await setup({ kind: 'reply' });
      await input('keydown', { key: 'Shift' });
      await settleGate('resolve');
      expect(moves()).toBeGreaterThan(0);
    });

    it('t6: the reader chose another place after the input: that nonce is not claimed', async () => {
      await setup({ kind: 'reply' });
      const asked = useAppStore.getState().selection.nonce;
      // The reader selects elsewhere first (a new nonce), then acts.
      act(() => useAppStore.getState().selectDecl(OTHER.path, null, { unfold: false, anchor: null, flash: false }));
      const other = useAppStore.getState().selection.nonce;
      expect(other).not.toBe(asked);
      // The place the reader chose has landed meanwhile: the old press must not take that claim back.
      useAppStore.setState({ landedNonce: other });
      await input('wheel');
      expect(useAppStore.getState().landedNonce).toBe(other);
    });

    it('t7: pressed again while the diff is fetched: the first press listeners are gone, one watch is left', async () => {
      await setup({ kind: 'new', press: false });
      const probe = liveWheelListeners();
      probe.watch(pane());
      for (let i = 0; i < 2; i++) {
        await act(async () => {
          useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
        });
        await settle();
      }
      expect(probe.live).toBe(1);
      await act(async () => {
        useAppStore.getState().closeCommentDraft();
      });
      expect(probe.live).toBe(0);
    });

    it('t7: the draft closed: a later wheel claims nothing', async () => {
      await setup({ kind: 'reply' });
      const sel = useAppStore.getState().selection;
      await act(async () => {
        useAppStore.getState().closeCommentDraft();
      });
      await input('wheel');
      expect(useAppStore.getState().landedNonce).not.toBe(sel.nonce);
    });

    it('t7: unmounted: a wheel on the old pane claims nothing', async () => {
      await setup({ kind: 'reply' });
      const sel = useAppStore.getState().selection;
      const p = pane();
      act(() => root.unmount());
      root = createRoot(container);
      p.dispatchEvent(new Event('wheel', { bubbles: true }));
      expect(useAppStore.getState().landedNonce).not.toBe(sel.nonce);
    });
  });

  describe('t1 in the selected file: its rows are still being read when the press comes', () => {
    it('control: no input, the read fails: the landing goes to the tail', async () => {
      await setup({ target: OTHER, kind: 'reply' });
      await settleGate('reject');
      expect(moves()).toBeGreaterThan(0);
    });

    it('wheel, then the read fails: not pulled back', async () => {
      await setup({ target: OTHER, kind: 'reply' });
      await input('wheel');
      await settleGate('reject');
      expect(moves()).toBe(0);
    });
  });

  describe('a new comment: the diff is fetched before the landing is asked for', () => {
    for (const how of ['resolve', 'reject'] as const) {
      it(`t3 control (${how}): no input: the file is landed on`, async () => {
        await setup({ kind: 'new' });
        const nonce = useAppStore.getState().selection.nonce;
        await settleGate(how);
        expect(useAppStore.getState().selection.nonce).toBe(nonce + 1);
        expect(useAppStore.getState().selection.path).toBe(Z.path);
      });

      it(`t3 (${how}): wheel while waiting for the fetch: nothing is selected, nothing scrolls`, async () => {
        await setup({ kind: 'new' });
        const sel = useAppStore.getState().selection;
        await input('wheel');
        await settleGate(how);
        expect(useAppStore.getState().selection).toEqual(sel);
        expect(moves()).toBe(0);
      });
    }

    describe('the file-level landing whose section is not drawn yet (the read failed) waits 50ms (§11 「ファイル単位の着地の追従」)', () => {
      const intoView = vi.fn();
      const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
      beforeEach(() => {
        intoView.mockClear();
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: intoView });
      });
      afterEach(() => {
        if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original);
        else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      });
      /**
       * The file is not in the list when the read fails, so its section is not drawn; it is drawn again inside the 50ms.
       * No `settle` after the read fails: it would be real time passing before the reader's input.
       */
      const failWithoutSection = async () => {
        // 1ms steps, taken only when the event loop turns (what was lost while it was blocked is not caught up), and few
        // macrotask turns between the wait starting and the reader's input: real time cannot run the 50ms out; the test moves the rest.
        vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1 });
        await setup({ kind: 'new' });
        await act(async () => {
          qc.setQueryData(keys.files(1), [OTHER]);
          gate.reject();
        });
        for (let i = 0; i < 20 && useAppStore.getState().selection.path !== Z.path; i++) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(0); // Timers of 0ms only: the clock does not move
          });
        }
        expect(useAppStore.getState().selection.path).toBe(Z.path);
        expect(document.getElementById(fileDomId(Z.path))).toBeNull();
        intoView.mockClear();
        await act(async () => {
          qc.setQueryData(keys.files(1), [OTHER, Z]);
        });
        for (let i = 0; i < 10 && !document.getElementById(fileDomId(Z.path)); i++) {
          await act(async () => {
            vi.advanceTimersByTime(1);
          });
        }
        expect(document.getElementById(fileDomId(Z.path))).not.toBeNull();
      };

      it('control: no input: the file is landed on after the 50ms', async () => {
        await failWithoutSection();
        await act(async () => {
          vi.advanceTimersByTime(100);
        });
        expect(intoView).toHaveBeenCalled();
      });

      it('a modifier key alone during the 50ms does not cancel it: the file is landed on', async () => {
        await failWithoutSection();
        await input('keydown', { key: 'Shift' });
        await act(async () => {
          vi.advanceTimersByTime(100);
        });
        expect(intoView).toHaveBeenCalled();
      });

      it('wheel during the 50ms: the file is not landed on later', async () => {
        await failWithoutSection();
        expect(intoView).not.toHaveBeenCalled(); // The landing is still waiting
        await input('wheel');
        await act(async () => {
          vi.advanceTimersByTime(100);
        });
        expect(intoView).not.toHaveBeenCalled();
      });
    });

    it('t5: a modifier key alone while waiting does not stop it', async () => {
      await setup({ kind: 'new' });
      const nonce = useAppStore.getState().selection.nonce;
      await input('keydown', { key: 'Shift' });
      await settleGate('resolve');
      expect(useAppStore.getState().selection.nonce).toBe(nonce + 1);
    });

    it('b4: a fetch slower than 5 s still lands, and the reader input is still watched during it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await setup({ kind: 'new' });
      const nonce = useAppStore.getState().selection.nonce;
      await act(async () => {
        vi.advanceTimersByTime(5500);
      });
      await settleGate('resolve');
      expect(useAppStore.getState().selection.nonce).toBe(nonce + 1);
    });

    it('b4: input after 5 s of waiting for the fetch still stops the reveal', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await setup({ kind: 'new' });
      const sel = useAppStore.getState().selection;
      await act(async () => {
        vi.advanceTimersByTime(5500);
      });
      await input('wheel');
      await settleGate('resolve');
      expect(useAppStore.getState().selection).toEqual(sel);
    });
  });

  /** The landing was asked for at the press and its rows are still being read when the 5 s of the mount watch are over (Issue #1602 review). */
  describe('the 5 s of the mount watch are over and the landing has not landed yet', () => {
    const past5s = async () => {
      await act(async () => {
        vi.advanceTimersByTime(5500);
      });
    };
    for (const kind of ['reply', 'edit'] as const) {
      it(`${kind} control: no input, the rows arrive after 5 s: the landing lands`, async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await setup({ kind });
        await past5s();
        await settleGate('resolve');
        expect(moves()).toBeGreaterThan(0);
      });

      for (const how of ['resolve', 'reject'] as const) {
        it(`${kind}: wheel after 5 s, then the read ${how === 'resolve' ? 'arrives' : 'fails'}: not pulled back, the asked nonce is claimed`, async () => {
          vi.useFakeTimers({ shouldAdvanceTime: true });
          await setup({ kind });
          const asked = useAppStore.getState().selection.nonce;
          await past5s();
          expect(useAppStore.getState().landedNonce).not.toBe(asked);
          await input('wheel');
          expect(useAppStore.getState().landedNonce).toBe(asked);
          await settleGate(how);
          expect(moves()).toBe(0);
        });
      }
    }

    /** Store subscriptions made after `start()` and not yet dropped (the components' own ones, made before, are left out). */
    const trackSubscriptions = () => {
      let subs = 0;
      let counting = false;
      const realSubscribe = useAppStore.subscribe as (l: never) => () => void;
      const spy = vi.spyOn(useAppStore, 'subscribe').mockImplementation(((l: never) => {
        const mine = counting;
        if (mine) subs++;
        const un = realSubscribe(l);
        return () => {
          if (mine) subs--;
          un();
        };
      }) as never);
      return {
        start: () => {
          counting = true;
        },
        get subs() {
          return subs;
        },
        restore: () => spy.mockRestore(),
      };
    };
    /** A reply pressed for after the setup, with the listener and subscription counters on. */
    async function pressWithProbes(run: (p: { live: () => number; subs: () => number }) => Promise<void>) {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const tracker = trackSubscriptions();
      try {
        await setup({ kind: 'reply', press: false });
        const probe = liveWheelListeners();
        probe.watch(pane());
        tracker.start();
        await act(async () => {
          useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
        });
        await settle();
        await run({ live: () => probe.live, subs: () => tracker.subs });
      } finally {
        tracker.restore();
      }
    }

    it('rows that arrive after the 5 s: the watch waits for the landing, then 5 s more; then listeners and subscription are gone', async () => {
      await pressWithProbes(async (p) => {
        await past5s();
        expect(p.live()).toBe(1);
        expect(p.subs()).toBe(1);
        await settleGate('resolve');
        expect(p.live()).toBe(1); // Landed: the editor is still to be drawn and aligned.
        expect(p.subs()).toBe(0);
        await past5s();
        expect(p.live()).toBe(0);
        expect(p.subs()).toBe(0);
      });
    });

    it('the listeners and the store subscription are gone when the landing landed before the 5 s are over', async () => {
      await pressWithProbes(async (p) => {
        await settleGate('resolve');
        expect(p.live()).toBe(1); // The mount watch still runs: its last align can still be stopped.
        expect(p.subs()).toBe(0);
        await past5s();
        expect(p.live()).toBe(0);
        expect(p.subs()).toBe(0);
      });
    });

    it('f1: a new comment whose read failed (a file-level landing, never claimed): after the 5 s listeners, subscription and the landing flag are gone', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const tracker = trackSubscriptions();
      try {
        await setup({ kind: 'new', press: false });
        const probe = liveWheelListeners();
        probe.watch(pane());
        tracker.start();
        revealLandingSpy.mockClear();
        await act(async () => {
          useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
        });
        await settle();
        const nonce = useAppStore.getState().selection.nonce;
        await settleGate('reject');
        const sel = useAppStore.getState().selection;
        expect(sel.nonce).toBe(nonce + 1);
        expect(sel.decl === null && sel.anchor === null).toBe(true);
        expect(useAppStore.getState().landedNonce).not.toBe(sel.nonce); // Nobody claims it.
        expect(probe.live).toBe(1);
        expect(revealLandingSpy).toHaveBeenLastCalledWith(false, true); // The editor is drawn: the wait is over, the carry is kept.
        await past5s();
        expect(probe.live).toBe(0);
        expect(tracker.subs).toBe(0);
        expect(revealLandingSpy).toHaveBeenLastCalledWith(false, undefined); // `finish`: the carry is dropped too.
      } finally {
        tracker.restore();
      }
    });

    it('the reader chose another place while the landing waits after the 5 s: everything is dropped at once', async () => {
      await pressWithProbes(async (p) => {
        await past5s();
        expect(p.live()).toBe(1);
        expect(p.subs()).toBe(1);
        act(() => useAppStore.getState().selectDecl(OTHER.path, null, { unfold: false, anchor: null, flash: false }));
        expect(p.live()).toBe(0);
        expect(p.subs()).toBe(0);
      });
    });

    it('rows that arrive after the 5 s: the editor in the rows is aligned and takes the focus from the tail editor', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await setup({ kind: 'reply', press: false });
      const tailEditor = textareas()[0]!;
      act(() => tailEditor.focus());
      expect(document.activeElement).toBe(tailEditor);
      await act(async () => {
        useAppStore.getState().openCommentDraft(OTHER.path, 'right', 1);
      });
      await settle();
      await past5s();
      await settleGate('resolve');
      alignUnlessVisible.mockClear();
      await scrollPaneTo(31000);
      const inRows = sectionOf(Z.path)?.querySelector<HTMLTextAreaElement>('[data-thread-id="T1"] textarea');
      expect(inRows).not.toBeNull();
      expect(document.activeElement).toBe(inRows);
      await act(async () => {
        vi.advanceTimersByTime(700);
      });
      expect(alignUnlessVisible).toHaveBeenCalled();
    });
  });

  describe('typing or pressing in the editor the reveal is for does not stop it (the editor moves into the rows when they arrive)', () => {
    const tail = () => textareas()[0]!;
    for (const type of ['keydown', 'pointerdown'] as const) {
      it(`${type} in the tail editor: not stopped, the rows arrive, the landing lands`, async () => {
        await setup({ kind: 'reply' });
        const asked = useAppStore.getState().selection.nonce;
        await act(async () => {
          tail().dispatchEvent(type === 'keydown' ? new KeyboardEvent(type, { bubbles: true, key: 'a' }) : new Event(type, { bubbles: true }));
        });
        expect(useAppStore.getState().landedNonce).not.toBe(asked);
        await settleGate('resolve');
        expect(moves()).toBeGreaterThan(0);
      });
    }

    it('keydown in the editor of a new comment (waiting for the fetch): the landing is still asked for', async () => {
      await setup({ kind: 'new' });
      const nonce = useAppStore.getState().selection.nonce;
      await act(async () => {
        tail().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
      });
      await settleGate('resolve');
      expect(useAppStore.getState().selection.nonce).toBe(nonce + 1);
    });

    for (const key of ['Tab', 'PageUp', 'PageDown']) {
      it(`${key} in the editor does stop it (it can move the focus or the screen)`, async () => {
        await setup({ kind: 'reply' });
        const asked = useAppStore.getState().selection.nonce;
        await act(async () => {
          tail().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key }));
        });
        expect(useAppStore.getState().landedNonce).toBe(asked);
        await settleGate('resolve');
        expect(moves()).toBe(0);
      });
    }

    it('typing in the focused tail editor, the rows arrive: the focus moves to the editor in the rows', async () => {
      await setup({ kind: 'reply' });
      const tailEditor = tail();
      act(() => tailEditor.focus());
      await act(async () => {
        tailEditor.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
      });
      await settleGate('resolve');
      await scrollPaneTo(31000);
      const inRows = sectionOf(Z.path)?.querySelector<HTMLTextAreaElement>('[data-thread-id="T1"] textarea');
      expect(inRows).not.toBeNull();
      expect(document.activeElement).toBe(inRows);
    });

    it('wheel over the editor does stop it', async () => {
      await setup({ kind: 'reply' });
      const asked = useAppStore.getState().selection.nonce;
      await act(async () => {
        tail().dispatchEvent(new Event('wheel', { bubbles: true }));
      });
      expect(useAppStore.getState().landedNonce).toBe(asked);
      await settleGate('resolve');
      expect(moves()).toBe(0);
    });

    it('keydown outside the editor (another element of the pane) does stop it', async () => {
      await setup({ kind: 'reply' });
      const asked = useAppStore.getState().selection.nonce;
      await input('keydown', { key: 'j' });
      expect(useAppStore.getState().landedNonce).toBe(asked);
    });
  });
});
