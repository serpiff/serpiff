// @vitest-environment happy-dom
//
// A send's result reaches the draft even when it was parked while the send was in flight (Issue #1596, docs/design.md §16
// "退避中の下書き"): sent from Changes, then Commits (or the Develop changes) shown, the answer closes the parked draft or writes
// its error on it, so coming back shows no draft that would be sent twice, or the error.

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
let container: HTMLDivElement;
let headerSlot: HTMLDivElement;
let footerSlot: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let answer: (v: unknown) => void;
let fail: (e: unknown) => void;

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
  send.mockReset().mockImplementation(() => new Promise((res, rej) => ((answer = res), (fail = rej))));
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
    view: 'changes',
    savedChanges: null,
    developDiffOpen: false,
    developDiffSaved: null,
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
  useAppStore.setState({ hideViewed: false, commentDraft: null, view: 'changes', savedChanges: null, developDiffOpen: false, developDiffSaved: null });
});


const thread = (id: string, path: string, over: { line?: number; pending?: boolean } = {}): LineThread => {
  const line = over.line ?? 2;
  return {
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
        pending: over.pending ?? false,
        published_at: null,
        review_id: null,
        url: 'https://github.com/o/r/pull/1#discussion_r1',
        mine: true,
      },
    ],
  };
};
const setThreads = (threads: LineThread[]) => qc.setQueryData(keys.threads(1), { head_sha: 'h', threads });
const text = () => container.textContent ?? '';
const GONE_PATH = 'src/removed.ts';
const store = () => useAppStore.getState();

// The editor's send button: "Submit", or "Ask" on the Question tab.
const submitIn = (scope: ParentNode) =>
  ([...scope.querySelectorAll('button')].find((b) => b.textContent === 'Submit' || b.textContent === 'Ask') as HTMLButtonElement | undefined) ?? null;
const editors = () => container.querySelectorAll('textarea[data-comment-editor]');
const FAILED = 'boom failure';
const ANSWER = { id: 'T1-c', body: 'typed', body_rendered: { segments: [] } };

// What is sent, where the draft shows (`diff`: a row of the open file; `panel`: a Threads card of a file the diff lacks).
const kinds: { name: string; sent: string; place: 'diff' | 'panel'; prepare: () => void }[] = [
  {
    name: 'a new line comment',
    sent: 'add',
    place: 'diff',
    prepare: () => useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, openedNonce: 880001 }) }),
  },
  {
    name: 'a question to Claude',
    sent: 'ask',
    place: 'diff',
    prepare: () => useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, mode: 'question', openedNonce: 880002 }) }),
  },
  {
    name: 'a reply (in the diff)',
    sent: 'reply',
    place: 'diff',
    prepare: () => {
      setThreads([thread('T1', OTHER.path)]);
      useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, replyToThreadId: 'T1', openedNonce: 880003 }) });
    },
  },
  {
    name: 'an edit of a pending comment (in the diff)',
    sent: 'update',
    place: 'diff',
    prepare: () => {
      setThreads([thread('T1', OTHER.path, { pending: true })]);
      useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, commentId: 'T1-c', openedNonce: 880004 }) });
    },
  },
  {
    name: 'an edit of a published comment (in the diff)',
    sent: 'updateThread',
    place: 'diff',
    prepare: () => {
      setThreads([thread('T1', OTHER.path)]);
      useAppStore.setState({ commentDraft: draftOf({ path: OTHER.path, commentId: 'T1-c', editThreadId: 'T1', openedNonce: 880005 }) });
    },
  },
  {
    name: 'a reply (in the Threads panel)',
    sent: 'reply',
    place: 'panel',
    prepare: () => {
      setThreads([thread('T1', GONE_PATH)]);
      useAppStore.setState({
        sidebarPanel: 'threads',
        narrowListOpen: false,
        threadsPanelOpen: new Set(['T1']),
        commentDraft: draftOf({ path: GONE_PATH, replyToThreadId: 'T1', openedNonce: 880006 }),
      });
    },
  },
  {
    name: 'an edit of a published comment (in the Threads panel)',
    sent: 'updateThread',
    place: 'panel',
    prepare: () => {
      setThreads([thread('T1', GONE_PATH)]);
      useAppStore.setState({
        sidebarPanel: 'threads',
        narrowListOpen: false,
        threadsPanelOpen: new Set(['T1']),
        commentDraft: draftOf({ path: GONE_PATH, commentId: 'T1-c', editThreadId: 'T1', openedNonce: 880007 }),
      });
    },
  },
];

// Where the draft is parked while the answer is awaited, and how the reader comes back.
const routes: { name: string; leave: () => void; back: () => void; parkedAt: () => unknown }[] = [
  {
    name: 'Commits',
    leave: () => store().setView('commits'),
    back: () => store().setView('changes'),
    parkedAt: () => store().savedChanges?.commentDraft,
  },
  // The Develop routes switch the store only (`appMode` stays review, the Review DiffView stays mounted): they check the parking
  // and the restore (`leaveDevelopDiffPatch`), not the Develop screen itself.
  {
    name: 'the Develop changes',
    leave: () => store().setDevelopDiffOpen(true),
    back: () => store().setDevelopDiffOpen(false),
    parkedAt: () => store().developDiffSaved?.view.commentDraft,
  },
  {
    name: 'the Develop changes opened over Commits',
    leave: () => {
      store().setView('commits');
      store().setDevelopDiffOpen(true);
    },
    back: () => {
      store().setDevelopDiffOpen(false);
      store().setView('changes');
    },
    parkedAt: () => store().savedChanges?.commentDraft,
  },
];

const mountFor = (k: (typeof kinds)[number]) => mount(k.place === 'panel' ? {} : null);
const panelOrContainer = (k: (typeof kinds)[number]) => (k.place === 'panel' ? container.querySelector('[data-sidebar-panel="threads"]')! : container);
const act2 = (f: () => void) => act(async () => f());

describe('a send answered while its draft is parked', () => {
  for (const k of kinds) {
    for (const r of routes) {
      describe(`${k.name}, left for ${r.name}`, () => {
        beforeEach(async () => {
          k.prepare();
          await mountFor(k);
          expect(editors().length).toBeGreaterThan(0);
          await act(async () => submitIn(panelOrContainer(k))?.click());
          expect(send).toHaveBeenCalledTimes(1);
          expect(send).toHaveBeenCalledWith(k.sent);
          await act2(r.leave);
          await settle();
          expect(r.parkedAt()).toMatchObject({ text: 'typed' });
          expect(editors()).toHaveLength(0);
        });

        it('succeeded: the draft is closed, so coming back has no editor and nothing to send twice', async () => {
          await act(async () => answer(ANSWER));
          await settle();
          expect(r.parkedAt()).toBeNull();
          await act2(r.back);
          await settle();
          expect(store().commentDraft).toBeNull();
          expect(editors()).toHaveLength(0);
          expect(submitIn(container)).toBeNull();
          expect(send).toHaveBeenCalledTimes(1);
        });

        it('failed: coming back shows the error on the editor, and the text is kept', async () => {
          await act(async () => fail(new Error(FAILED)));
          await settle();
          expect(r.parkedAt()).toMatchObject({ text: 'typed' });
          await act2(r.back);
          await settle();
          expect(store().commentDraft?.submitError).toBeDefined();
          expect(editors().length).toBeGreaterThan(0);
          expect(text()).toContain(FAILED);
          expect((container.querySelector('textarea[data-comment-editor]') as HTMLTextAreaElement).value).toBe('typed');
          expect(submitIn(panelOrContainer(k))!.disabled).toBe(false);
        });

        // Only the Commits route: these pass without #1596 and need no more than one way back.
        if (r.name === 'Commits') it('regression of the send-in-progress check (#1586), not of #1596: back before the answer, Submit stays off (two presses in one act send nothing more), and the answer then closes the draft', async () => {
          await act2(r.back);
          await settle();
          const button = submitIn(panelOrContainer(k))!;
          expect(button.disabled).toBe(true);
          await act(async () => {
            button.click();
            button.click();
          });
          expect(send).toHaveBeenCalledTimes(1);
          await act(async () => answer(ANSWER));
          await settle();
          expect(store().commentDraft).toBeNull();
          expect(editors()).toHaveLength(0);
        });

        if (r.name === 'Commits') it('regression of #1586, not of #1596: back before the answer, a failure is written on the editor', async () => {
          await act2(r.back);
          await settle();
          await act(async () => fail(new Error(FAILED)));
          await settle();
          expect(store().commentDraft?.submitError).toBeDefined();
          expect(editors().length).toBeGreaterThan(0);
        });
      });
    }
  }
});
