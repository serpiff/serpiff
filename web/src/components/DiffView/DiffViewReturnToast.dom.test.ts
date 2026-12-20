// @vitest-environment happy-dom
//
// A head that moves while the Develop changes show is announced once when Review comes back (Issue #1609, docs/design.md §3
// "head の照合", §69 "store の差分の状態"; the drafts parked for Review are marked, Issue #1603). The Develop diff of the
// session Review has selected reads the same session info, so its head reconcile sees the move first: it holds it for Review,
// whose reconcile of that session announces it (the toast and `markCommentDraftRefreshed`) and does not read the caches again.
// The Develop diff here is a `variant="develop"` DiffView; `setDevelopDiffOpen` and the store's open actions stand for the Develop
// screen opening and closing (they do not go through DevelopScreen itself), and no sidebar is drawn beside the DiffView.
// The Files range (b5) is simulated: DevelopChanges is not rendered, so the range is set in the store (`setDevelopRange`) and the DiffView
// is simply unmounted, which is what DevelopChanges does for that range.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, Fragment } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys, onSessionDeleted, resetSeenSessionInfoForTest } from '../../api/queries';
import type { DiffRow, FileDiff, FileEntry } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { cardTabKey } from '../../lib/questions';
import { selectIsNarrow, useAppStore } from '../../store';
import type { LineCommentDraft } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { DiffView } from './DiffView';

const alignUnlessVisible = vi.fn<(...args: unknown[]) => () => void>(() => () => {});
vi.mock('../../lib/scrollReveal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/scrollReveal')>()),
  alignUnlessVisible: (...args: unknown[]) => alignUnlessVisible(...args),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const send = vi.fn<(kind: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  addComment: () => send('add'),
  addReply: () => send('reply'),
  updateComment: () => send('update'),
  updateThreadComment: () => send('updateThread'),
  postQuestion: () => send('ask'),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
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
let currentSession = session;
// What each session's info answers over the shared one, set by `moved`: the sessions move one by one.
let overrides: Record<number, { head_sha?: string; merge_base_sha?: string }> = {};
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

async function mount(variant: 'review' | 'develop' = 'review', sessionId = 1, readOnly = false) {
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
                  readOnly ? ({ readOnly: true, commit: 'c1' } as unknown as ComponentProps<typeof DiffSourceProvider>) : SOURCE,
                  createElement(Fragment, null, createElement(DiffView, { sessionId, variant })),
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
beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FarIntersectionObserver);
  vi.stubGlobal('ResizeObserver', QuietResizeObserver);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  resetSeenSessionInfoForTest();
  apiGet.mockReset();
  send.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { ...currentSession, ...overrides[1] };
    if (url.split('?')[0] === '/api/sessions/2') return { ...currentSession, id: 2, ...overrides[2] };
    if (url === '/api/sessions/2/files') return [];
    if (url === '/api/sessions/1/files') return [OTHER, DONE];
    if (url.includes('/diff/')) return currentDiff;
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    throw new Error(`unexpected ${url}`);
  });
  currentDiff = diff;
  currentSession = session;
  overrides = {};
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), session);
  qc.setQueryData(keys.session(2), { ...session, id: 2 });
  qc.setQueryData(keys.files(2), []);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.files(1), [OTHER, DONE]);
  qc.setQueryData(keys.fileDiff(1, DONE.path), diff);
  qc.setQueryData(keys.fileDiff(1, OTHER.path), diff);
  useAppStore.setState({
    selectedSessionId: 1,
    reviewViewOwner: null,
    hideViewed: false,
    hideComments: false,
    view: 'changes',
    savedChanges: null,
    developDiffOpen: false,
    developDiffSaved: null,
    commentDraft: null,
    toasts: [],
    windowWidth: 1400,
    appMode: 'review',
    developFiles: {},
    developRanges: {},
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
  useAppStore.setState({ hideViewed: false, commentDraft: null, view: 'changes', savedChanges: null, developDiffOpen: false, developDiffSaved: null, appMode: 'review', toasts: [], windowWidth: 1400, developFiles: {}, developRanges: {} });
});


const store = () => useAppStore.getState();
const text = () => container.textContent ?? '';
const WARNING = 'The diff was refreshed';

const draftOf = (over: Partial<LineCommentDraft> = {}): LineCommentDraft => ({
  origin: 'diff',
  subject: 'line',
  path: OTHER.path,
  side: 'right',
  line: 2,
  text: 'typed',
  commentId: null,
  editThreadId: null,
  startLine: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  sessionId: 1,
  openedNonce: 990001,
  ...over,
});

/** The session info as the server answers after a push (`head_sha`) and/or a base move (`merge_base_sha`). */
async function moved(id: number, over: { head_sha?: string; merge_base_sha?: string }) {
  overrides[id] = { ...overrides[id], ...over };
  await act(async () => {
    qc.setQueryData(keys.session(id), { ...currentSession, id, ...overrides[id] });
  });
  await settle();
}
const pushed = (id: number, head_sha: string) => moved(id, { head_sha });

const toastTexts = () => store().toasts.map((x) => x.text);
const HEAD_TOAST = /Head updated to h2|h2/;
const BASE_TOAST = 'The base moved; the diff was updated';

/** Review's DiffView goes (Develop opens) and comes back. */
async function leaveReview() {
  await act(async () => root.render(null));
}

/** Review on session `id` with a draft, then Develop's changes of `developId` (opened the way the Develop screen does). */
async function reviewThenDevelop(opts: { developId?: number; overCommits?: boolean } = {}) {
  const { developId = 1, overCommits = false } = opts;
  useAppStore.setState({ commentDraft: draftOf() });
  if (overCommits) store().setView('commits');
  await mount('review', 1, overCommits);
  await leaveReview();
  useAppStore.setState({ appMode: 'develop', developSessionId: developId });
  store().setDevelopDiffOpen(true);
  await mount('develop', developId);
}

/** Closes the Develop changes and Review's DiffView is drawn again (a fresh mount, as in App: Review is not drawn in Develop). */
async function backToReview(readOnly = false) {
  await leaveReview();
  store().setAppMode('review');
  store().setDevelopDiffOpen(false);
  await mount('review', 1, readOnly);
}

describe('Review coming back to the session the Develop changes showed', () => {
  it('b1: a head that moved while the Develop changes showed is toasted once on return, and the restored draft is marked', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    // Nothing in Develop: no toast, and the parked draft is not marked there (Review does it on return).
    expect(toastTexts()).toEqual([]);
    expect(store().developDiffSaved?.view.commentDraft?.refreshedSinceOpened).toBe(false);
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toMatch(HEAD_TOAST);
    expect(store().commentDraft).toMatchObject({ text: 'typed', refreshedSinceOpened: true });
    expect(text()).toContain(WARNING);
  });

  it('b1: only the base moved: the base wording', async () => {
    await reviewThenDevelop();
    await moved(1, { merge_base_sha: 'm2' });
    expect(toastTexts()).toEqual([]);
    await backToReview();
    expect(toastTexts()).toEqual([BASE_TOAST]);
    expect(store().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('b1: the base and the head moved separately while Develop showed: the head wording, once', async () => {
    await reviewThenDevelop();
    await moved(1, { merge_base_sha: 'm2' });
    await pushed(1, 'h2');
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toMatch(HEAD_TOAST);
  });

  it('b1: a head move then a base move keeps the head wording', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await moved(1, { merge_base_sha: 'm2' });
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toMatch(HEAD_TOAST);
  });

  it('nothing moved: no toast and no mark', async () => {
    await reviewThenDevelop();
    await backToReview();
    expect(toastTexts()).toEqual([]);
    expect(store().commentDraft?.refreshedSinceOpened).toBe(false);
  });

  it('b2: coming back does not read the caches again; it closes the card tabs again (the Develop changes closed them with Review\'s draft parked)', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const realClear = store().clearCardTabs;
    const clear = vi.fn(realClear);
    useAppStore.setState({ clearCardTabs: clear });
    try {
      await backToReview();
      expect(toastTexts()).toHaveLength(1);
      // `reconcileHead`'s own drop is the only one with a predicate.
      expect(invalidate.mock.calls.filter(([f]) => f && 'predicate' in f)).toEqual([]);
      expect(clear).toHaveBeenCalledTimes(1);
    } finally {
      useAppStore.setState({ clearCardTabs: realClear });
      invalidate.mockRestore();
    }
  });

  it('b3: the move is announced once: entering the Develop changes again and coming back toasts nothing more, and none in Develop', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    await leaveReview();
    useAppStore.setState({ appMode: 'develop' });
    store().setDevelopDiffOpen(true);
    await mount('develop');
    expect(toastTexts()).toHaveLength(1);
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
  });

  it('b4: the changes closed for the chat before returning: the held move is still announced', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await leaveReview();
    store().setDevelopDiffOpen(false);
    expect(toastTexts()).toEqual([]);
    store().setAppMode('review');
    await mount('review');
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft).toMatchObject({ text: 'typed', refreshedSinceOpened: true });
  });

  it('b5: the Files range shown after the move: still announced once (simulated: no DiffView mounted)', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await leaveReview();
    store().setDevelopRange(1, 'files');
    store().setDevelopFilesPath(1, 'src/other.ts');
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('b5: the head moved while the Files range was shown (no reconcile in Develop): Review sees it itself, once', async () => {
    await reviewThenDevelop();
    await leaveReview();
    store().setDevelopRange(1, 'files');
    store().setDevelopFilesPath(1, 'src/other.ts');
    await pushed(1, 'h2');
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('b6: from Commits to Develop: back in Commits the toast comes and the draft parked in savedChanges is marked', async () => {
    await reviewThenDevelop({ overCommits: true });
    expect(store().savedChanges?.commentDraft).toMatchObject({ text: 'typed' });
    await pushed(1, 'h2');
    expect(store().savedChanges?.commentDraft?.refreshedSinceOpened).toBe(false);
    await backToReview(true);
    expect(store().view).toBe('commits');
    expect(toastTexts()).toHaveLength(1);
    expect(store().savedChanges?.commentDraft).toMatchObject({ refreshedSinceOpened: true });
  });

  it('b7: Open in Review of the same session from Develop', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await leaveReview();
    store().openSessionInReview(1);
    expect(store().appMode).toBe('review');
    expect(store().developDiffOpen).toBe(false);
    await mount('review');
    // (`openSessionInReview` selects the session again, which drops Review's draft as it always did: only the toast is checked.)
    expect(toastTexts()).toHaveLength(1);
  });

  it('b7: entered Develop by Open in Develop, then back by the mode toggle', async () => {
    useAppStore.setState({ commentDraft: draftOf() });
    await mount('review');
    await leaveReview();
    store().openSessionInDevelop(1);
    expect(store().appMode).toBe('develop');
    store().setDevelopDiffOpen(true);
    await mount('develop');
    await pushed(1, 'h2');
    expect(toastTexts()).toEqual([]);
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('b8: the worktree changed in the Develop changes after the move, then back', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await leaveReview();
    await mount('develop', 2);
    expect(toastTexts()).toEqual([]);
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('b11: the move is also seen again on return (a newer head): one toast, with the latest sha', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await leaveReview();
    store().setAppMode('review');
    store().setDevelopDiffOpen(false);
    // Nothing is mounted: this one is only seen by Review's own reconcile.
    await pushed(1, 'h3');
    await mount('review');
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toContain('h3');
    expect(toastTexts()[0]).not.toContain('h2');
  });

  it('b12: the same on a narrow window', async () => {
    useAppStore.setState({ windowWidth: 500 });
    expect(selectIsNarrow(store())).toBe(true);
    await reviewThenDevelop();
    await pushed(1, 'h2');
    expect(toastTexts()).toEqual([]);
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('b13: deleting the session forgets the held move', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await leaveReview();
    store().setDevelopDiffOpen(false);
    act(() => onSessionDeleted(qc, 1));
    // The same id comes back (a new session): its first sighting only records.
    useAppStore.setState({ selectedSessionId: 1, appMode: 'review' });
    await mount('review');
    expect(toastTexts()).toEqual([]);
  });
});

describe('Review and another session than the Develop changes show', () => {
  it('b9: the ordinary case: Review sees its own session move on return, once', async () => {
    await reviewThenDevelop({ developId: 2 });
    // The Develop changes of session 2 see their own head move: nothing is held for Review's session 1.
    await pushed(2, 'h2');
    expect(toastTexts()).toEqual([]);
    await backToReview();
    // Session 1's info is the one in the cache and did not move; the moved one is session 1 only when it did.
    expect(toastTexts()).toEqual([]);
    await leaveReview();
    useAppStore.setState({ appMode: 'develop' });
    store().setDevelopDiffOpen(true);
    await mount('develop', 2);
    // Nothing is mounted for session 1 while the Develop changes show session 2 (no SSE either): it is read again on return.
    overrides[1] = { head_sha: 'h3' };
    qc.setQueryData(keys.session(1), { ...currentSession, id: 1, head_sha: 'h3' });
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toContain('h3');
    expect(store().commentDraft?.refreshedSinceOpened).toBe(true);
  });

  it('b10: a move of a session Review has not selected is not held: opening it later in Review says nothing', async () => {
    await reviewThenDevelop({ developId: 2 });
    await pushed(2, 'h2');
    await leaveReview();
    store().setDevelopDiffOpen(false);
    store().setAppMode('review');
    useAppStore.setState({ selectedSessionId: 2 });
    await mount('review', 2);
    expect(toastTexts()).toEqual([]);
  });
});

describe('another window moved the selection while in Develop (§89「Develop モードの間の Review の選択」)', () => {
  // The move of the session Review's view belongs to (`reviewViewOwner`) is held, not the one of the selection another window
  // made: Review saw that session's old head, so it is announced when Review shows that session again.
  it('g1: held for the owner, not for the moved selection: Review on the new selection says nothing, back on the owner it toasts once', async () => {
    await reviewThenDevelop();
    useAppStore.setState({ selectedSessionId: 2, reviewViewOwner: { sessionId: 1 } });
    await pushed(1, 'h2');
    await leaveReview();
    store().setAppMode('review');
    store().setDevelopDiffOpen(false);
    await mount('review', 2);
    expect(toastTexts()).toEqual([]);
    await leaveReview();
    useAppStore.setState({ selectedSessionId: 1 });
    await mount('review', 1);
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toMatch(HEAD_TOAST);
  });
});

describe('further cases', () => {
  it('d1: a reload that starts in Develop (Review never reconciled the session): the first Review drawing is not toasted', async () => {
    useAppStore.setState({ appMode: 'develop', developSessionId: 1 });
    store().setDevelopDiffOpen(true);
    await mount('develop');
    await pushed(1, 'h2');
    await backToReview();
    expect(toastTexts()).toEqual([]);
  });

  it('f1: the new-line Ask draft Review parked has its card tab again after coming back', async () => {
    useAppStore.setState({ commentDraft: draftOf({ mode: 'question' }) });
    await mount('review');
    await leaveReview();
    useAppStore.setState({ appMode: 'develop', developSessionId: 1 });
    store().setDevelopDiffOpen(true);
    await mount('develop');
    await pushed(1, 'h2');
    await backToReview();
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft).toMatchObject({ mode: 'question', refreshedSinceOpened: true });
    expect(store().cardTabs[cardTabKey(OTHER.path, 'right', 2)]?.tab).toBe('question');
  });

  it('d2: a live note draft in the Develop changes is not marked when the head moves', async () => {
    await reviewThenDevelop();
    useAppStore.setState({ commentDraft: draftOf({ noteSurface: 'diff', text: 'a note', openedNonce: 990002 }) });
    await pushed(1, 'h2');
    expect(store().commentDraft?.refreshedSinceOpened).toBe(false);
    expect(toastTexts()).toEqual([]);
  });

  it('d2: the session info cache dropped before returning: the info read again still toasts once and marks the draft', async () => {
    await reviewThenDevelop();
    await pushed(1, 'h2');
    await leaveReview();
    qc.removeQueries({ queryKey: keys.session(1), exact: true });
    store().setAppMode('review');
    store().setDevelopDiffOpen(false);
    await mount('review');
    expect(toastTexts()).toHaveLength(1);
    expect(store().commentDraft).toMatchObject({ text: 'typed', refreshedSinceOpened: true });
  });
});
