// @vitest-environment happy-dom
//
// A reply / edit whose thread (comment) is gone from the threads (Issue #1580, docs/design.md §16 "送り先が消えた下書き"): its editor is
// at the end of the file (or in "File comments"), Submit off, Cancel working, whatever the file is showing; exactly one editor.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileDiff, FileEntry, FileThread, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import type { CommentDraft } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FileDiffSection } from './FileDiffSection';

const stopAlign = vi.fn();
const alignUnderHeader = vi.fn<(...args: unknown[]) => () => void>(() => stopAlign);
vi.mock('../../lib/scrollAlign', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/scrollAlign')>()),
  alignUnderHeader: (...args: unknown[]) => alignUnderHeader(...args),
}));

const alignUnlessVisible = vi.fn<(...args: unknown[]) => () => void>();
vi.mock('../../lib/scrollReveal', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/scrollReveal')>();
  return { ...real, alignUnlessVisible: (...args: unknown[]) => alignUnlessVisible(...args) };
});

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const addReply = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const updateThreadComment = vi.fn<(...args: unknown[]) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  addReply: (...args: unknown[]) => addReply(...args),
  updateThreadComment: (...args: unknown[]) => updateThreadComment(...args),
  apiGet: (path: string) => apiGet(path),
  getThreads: () => apiGet('/threads'),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'a.go';
const HEAD = 'h1';
const ENTRY: FileEntry = {
  path: PATH,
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
  image: null,
};
const DIFF: FileDiff = {
  rows: [{ left: { number: 1, text: 'x' }, right: { number: 1, text: 'x' }, kind: 'context' }],
  added: 0,
  removed: 0,
  binary: false,
  too_large: false,
  head_sha: HEAD,
  decls: null,
  decls_unavailable: null,
  image: null,
};

const comment = (id: string, over: Partial<LineThread['comments'][number]> = {}): LineThread['comments'][number] => ({
  id,
  author: { login: 'mika', avatar_url: '', bot: false },
  created_at: '2026-10-01T00:00:00Z',
  body: 'old remark',
  body_rendered: { segments: [{ type: 'html', html: '<p>old remark</p>' }] },
  pending: false,
  published_at: '2026-10-01T00:00:00Z',
  review_id: null,
  url: 'https://github.com/o/r/pull/1#discussion_r1',
  mine: true,
  ...over,
});
// On a line the diff does not have, so the card is in the tail block (the virtual grid draws no rows in happy-dom).
const thread = (id: string, over: Partial<LineThread> = {}): LineThread => ({
  id,
  path: PATH,
  subject: 'line',
  side: 'right',
  line: 50,
  start_line: null,
  original_line: 50,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [comment(`${id}-c`)],
  ...over,
});
const fileThread = (id: string): FileThread => ({
  id,
  path: PATH,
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

let nonce = 9000;
const lineDraft = (over: Partial<Extract<CommentDraft, { subject: 'line' }>> = {}): CommentDraft => ({
  origin: 'diff',
  subject: 'line',
  sessionId: 1,
  path: PATH,
  side: 'right',
  line: 1,
  text: 'typed text',
  commentId: null,
  editThreadId: null,
  startLine: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  openedNonce: nonce++,
  ...over,
});
const fileDraft = (over: Partial<Extract<CommentDraft, { subject: 'file' }>> = {}): CommentDraft => ({
  origin: 'diff',
  subject: 'file',
  sessionId: 1,
  path: PATH,
  side: null,
  line: null,
  text: 'typed text',
  commentId: null,
  editThreadId: null,
  startLine: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  openedNonce: nonce++,
  ...over,
});
const REPLY_GONE = 'The thread you were replying to is gone';
const EDIT_GONE = 'The comment you were editing is gone';

type ThreadsReply = 'ok' | 'fail' | 'hang' | 'defer';
let releaseThreads: () => void = () => {};
let THREADS: (LineThread | FileThread)[] = [];
let threadsReply: ThreadsReply = 'ok';
let diffReply: 'ok' | 'fail' | 'hang' = 'ok';
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let fetchSpy: ReturnType<typeof vi.fn>;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(entry: FileEntry = ENTRY) {
  const scrollElRef = createRef<HTMLDivElement>();
  (scrollElRef as { current: HTMLDivElement | null }).current = container;
  const contentRef = createRef<HTMLDivElement>();
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          SearchResultsContext.Provider,
          { value: EMPTY_SEARCH },
          createElement(
            SearchCurrentNavContext.Provider,
            { value: EMPTY_SEARCH_NAV },
            createElement(
              DiffSourceProvider,
              { readOnly: false, commit: null } as never,
              createElement(FileDiffSection, {
                sessionId: 1,
                entry,
                scrollElRef,
                contentRef,
                isPullRequest: true,
                commentsHeld: false,
                sessionHeadSha: HEAD,
                repo: null,
                baseSha: 'm',
              }),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

/** Reads the threads again, as the poll or a refetch after a write does. */
async function refetch() {
  await act(async () => {
    void qc.invalidateQueries({ queryKey: keys.threads(1) });
  });
  await settle();
}

const editors = () => container.querySelectorAll('textarea');
const text = () => container.textContent ?? '';
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const tailEditor = () => container.querySelector('[data-file-draft] textarea');
const cardEditor = (id: string) => container.querySelector(`[data-thread-id="${id}"] textarea`);

beforeEach(() => {
  THREADS = [];
  threadsReply = 'ok';
  diffReply = 'ok';
  apiGet.mockReset();
  alignUnderHeader.mockClear();
  addReply.mockReset();
  updateThreadComment.mockReset();
  alignUnlessVisible.mockReset();
  alignUnlessVisible.mockImplementation(() => stopAlign);
  stopAlign.mockClear();
  fetchSpy = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal('fetch', fetchSpy);
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/diff/')) {
      if (diffReply === 'fail') throw new Error('diff boom');
      if (diffReply === 'hang') return new Promise(() => {});
      return DIFF;
    }
    if (url.includes('/rendered/')) return { rows: [] };
    if (url === '/threads') {
      if (threadsReply === 'fail') throw new Error('threads boom');
      if (threadsReply === 'hang') return new Promise(() => {});
      if (threadsReply === 'defer') return new Promise((r) => (releaseThreads = () => r({ head_sha: HEAD, threads: THREADS })));
      return { head_sha: HEAD, threads: THREADS };
    }
    throw new Error(`unexpected ${url}`);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAppStore.setState({
    outdatedOpen: new Map(),
    threadFolds: new Map(),
    tailFolds: new Map(),
    hideComments: false,
    hideViewed: false,
    rendered: false,
    diffLayout: 'split',
    commentDraft: null,
    cardTabs: {},
    selection: { path: PATH, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAppStore.setState({ commentDraft: null, rendered: true, diffLayout: 'split' });
});

describe('a reply / edit whose target is gone: one editor at the end of the file, Submit off', () => {
  it('reply to a thread that is not there: the editor with the reply note, no thread card', async () => {
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(tailEditor()).not.toBeNull();
    expect(text()).toContain(REPLY_GONE);
    expect((tailEditor() as HTMLTextAreaElement).value).toBe('typed text');
    expect(container.textContent).toContain('L1');
  });

  it('an edit of a pending comment that is not there: the edit note', async () => {
    useAppStore.setState({ commentDraft: lineDraft({ commentId: 'GONE-c' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(EDIT_GONE);
  });

  it('an edit of a published comment that is gone while its thread stays: the thread card stays, the editor is at the end', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ commentId: 'T1-gone', editThreadId: 'T1' }) });
    await mount();
    expect(container.querySelector('[data-thread-id="T1"]')).not.toBeNull();
    expect(cardEditor('T1')).toBeNull();
    expect(editors()).toHaveLength(1);
    expect(tailEditor()).not.toBeNull();
    expect(text()).toContain(EDIT_GONE);
  });

  it('a reply whose thread is there stays in its card (nothing is lost)', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(cardEditor('T1')).not.toBeNull();
    expect(tailEditor()).toBeNull();
    expect(text()).not.toContain(REPLY_GONE);
  });

  it('a new comment is never turned into a lost draft', async () => {
    useAppStore.setState({ commentDraft: lineDraft() });
    await mount();
    expect(text()).not.toContain('is gone');
    expect(editors()).toHaveLength(1);
  });

  it('Unified layout: one editor, the same note', async () => {
    useAppStore.setState({ diffLayout: 'unified', commentDraft: lineDraft({ replyToThreadId: 'GONE', side: 'left' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
  });

  it('Rendered (Markdown): one editor, with the rendered view read and with it failed', async () => {
    useAppStore.setState({ rendered: true, commentDraft: lineDraft({ path: 'a.md', replyToThreadId: 'GONE' }) });
    await mount({ ...ENTRY, path: 'a.md' });
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
    await act(async () => root.unmount());
    root = createRoot(container);
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) return DIFF;
      if (url === '/threads') return { head_sha: HEAD, threads: THREADS };
      throw new Error(`unexpected ${url}`);
    });
    qc.clear();
    await mount({ ...ENTRY, path: 'a.md' });
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
  });

  it('rows that cannot be read: still one editor', async () => {
    diffReply = 'fail';
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
  });

  it('rows still loading: still one editor', async () => {
    diffReply = 'hang';
    useAppStore.setState({ commentDraft: lineDraft({ commentId: 'GONE-c' }) });
    await mount();
    expect(editors()).toHaveLength(1);
  });

  it('a too_large file whose diff is not shown: one editor', async () => {
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount({ ...ENTRY, too_large: true });
    expect(text()).toContain('File too large to display');
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
  });

  it('a folded file shows the editor under its header, and no other card', async () => {
    THREADS = [thread('LOOSE')];
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount({ ...ENTRY, collapsed: true });
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
    expect(container.querySelector('[data-thread-id="LOOSE"]')).toBeNull();
  });

  it('`c` (hide comments) keeps the editor', async () => {
    THREADS = [thread('LOOSE')];
    useAppStore.setState({ hideComments: true, commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(container.querySelector('[data-thread-id="LOOSE"]')).toBeNull();
  });

  it('a tail block the reader folded by hand still shows the editor', async () => {
    THREADS = [thread('LOOSE')];
    useAppStore.setState({ tailFolds: new Map([[PATH, true]]), commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(container.querySelector('[data-thread-id="LOOSE"]')).toBeNull();
  });

  it('a thread that is outdated (now in its own block) with a comment of the draft gone: one editor', async () => {
    THREADS = [thread('OLD', { outdated: true })];
    useAppStore.setState({ commentDraft: lineDraft({ commentId: 'OLD-gone', editThreadId: 'OLD' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(EDIT_GONE);
  });

  it('the editor has no tabs, range hint or Suggest change', async () => {
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(container.querySelector('button[role="tab"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Suggest change"]')).toBeNull();
    expect(text()).not.toContain('Drag the');
  });
});

describe('file comments', () => {
  it('a reply to a file thread that is gone: one editor at the end of File comments', async () => {
    THREADS = [fileThread('f1')];
    useAppStore.setState({ commentDraft: fileDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(container.querySelector('[data-file-comments] [data-file-draft] textarea')).not.toBeNull();
    expect(text()).toContain(REPLY_GONE);
  });

  it('an edit of a file comment that is gone', async () => {
    useAppStore.setState({ commentDraft: fileDraft({ commentId: 'GONE-c' }) });
    await mount();
    expect(container.querySelector('[data-file-comments] [data-file-draft] textarea')).not.toBeNull();
    expect(text()).toContain(EDIT_GONE);
  });

  it('a folded file, and `c`, still show it', async () => {
    useAppStore.setState({ hideComments: true, commentDraft: fileDraft({ replyToThreadId: 'GONE' }) });
    await mount({ ...ENTRY, collapsed: true });
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
  });

  it('a too_large file and the Rendered view show it too', async () => {
    useAppStore.setState({ commentDraft: fileDraft({ replyToThreadId: 'GONE' }) });
    await mount({ ...ENTRY, too_large: true });
    expect(editors()).toHaveLength(1);
    await act(async () => root.unmount());
    root = createRoot(container);
    useAppStore.setState({ rendered: true, commentDraft: fileDraft({ path: 'a.md', replyToThreadId: 'GONE' }) });
    await mount({ ...ENTRY, path: 'a.md' });
    expect(editors()).toHaveLength(1);
  });

  it('a reply to a file thread that is there stays in its card', async () => {
    THREADS = [fileThread('f1')];
    useAppStore.setState({ commentDraft: fileDraft({ replyToThreadId: 'f1' }) });
    await mount();
    expect(editors()).toHaveLength(1);
    expect(cardEditor('f1')).not.toBeNull();
  });
});

describe('when the target counts as gone', () => {
  it('threads not read yet (the read is pending): no lost editor, no other one either', async () => {
    threadsReply = 'hang';
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    expect(editors()).toHaveLength(0);
  });

  it('the first read failed: nothing is judged', async () => {
    threadsReply = 'fail';
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    expect(editors()).toHaveLength(0);
  });

  it('a refetch in flight or failing does not take a thread (and its editor) away', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    expect(cardEditor('T1')).not.toBeNull();
    threadsReply = 'hang';
    await refetch();
    expect(cardEditor('T1')).not.toBeNull();
    expect(editors()).toHaveLength(1);
    threadsReply = 'fail';
    await refetch();
    expect(cardEditor('T1')).not.toBeNull();
    expect(text()).not.toContain(REPLY_GONE);
  });

  it('once gone, the editor stays through a refetch in flight and a failed one, and goes back to its card when the thread returns', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    THREADS = [];
    await refetch();
    expect(tailEditor()).not.toBeNull();
    expect(editors()).toHaveLength(1);
    expect(text()).toContain(REPLY_GONE);
    threadsReply = 'hang';
    await refetch();
    expect(tailEditor()).not.toBeNull();
    expect(editors()).toHaveLength(1);
    threadsReply = 'fail';
    await refetch();
    expect(tailEditor()).not.toBeNull();
    expect(editors()).toHaveLength(1);
    threadsReply = 'ok';
    THREADS = [thread('T1')];
    await refetch();
    expect(cardEditor('T1')).not.toBeNull();
    expect(tailEditor()).toBeNull();
    expect(editors()).toHaveLength(1);
    expect(text()).not.toContain(REPLY_GONE);
    expect((cardEditor('T1') as HTMLTextAreaElement).value).toBe('typed text');
  });

  // Through the real mutation hooks (`useAddReply`, `useUpdateThreadComment`): the draft closes and the threads are read again with the
  // thread still there, so the lost editor never shows in between.
  async function sendAndWatch(submitted: () => void) {
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(text()));
    watch.observe(container, { childList: true, subtree: true, characterData: true });
    await act(async () => button('Submit')?.click());
    submitted();
    await settle();
    watch.disconnect();
    expect(editors()).toHaveLength(0);
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(seen.some((x) => x.includes('is gone'))).toBe(false);
  }

  it('a successful reply sent through useAddReply: the lost editor never shows', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    addReply.mockImplementation(async () => {
      THREADS = [thread('T1', { comments: [comment('T1-c'), comment('T1-r')] })];
      return comment('T1-r');
    });
    await sendAndWatch(() => expect(addReply).toHaveBeenCalledTimes(1));
    expect(container.querySelector('[data-thread-id="T1"]')?.textContent).toContain('old remark');
  });

  it('a successful edit of a published comment sent through useUpdateThreadComment: the lost editor never shows', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ commentId: 'T1-c', editThreadId: 'T1' }) });
    await mount();
    updateThreadComment.mockImplementation(async () => comment('T1-c', { body: 'typed text' }));
    await sendAndWatch(() => expect(updateThreadComment).toHaveBeenCalledTimes(1));
  });
});

describe('Submit and Cancel', () => {
  it('Submit is off, and Ctrl+Enter / Cmd+Enter sends nothing', async () => {
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(button('Submit')?.disabled).toBe(true);
    const ta = tailEditor() as HTMLTextAreaElement;
    for (const key of [{ ctrlKey: true }, { metaKey: true }]) {
      await act(async () => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...key }));
      });
    }
    await settle();
    expect(fetchSpy.mock.calls.filter((c) => JSON.stringify(c).match(/POST|PATCH|PUT/))).toHaveLength(0);
  });

  it('Cancel closes it, the text is gone, and a "+" opens a draft again', async () => {
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    await act(async () => button('Cancel')?.click());
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(editors()).toHaveLength(0);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 1, {}));
    await settle();
    expect(useAppStore.getState().commentDraft).toMatchObject({ commentId: null, replyToThreadId: null, text: '' });
    expect(editors()).toHaveLength(1);
    expect(text()).not.toContain('is gone');
  });

  it('with the draft kept by a "+" pressed elsewhere, the text stays and it is still the one editor', async () => {
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 1, {}));
    await settle();
    expect(useAppStore.getState().commentDraft).toMatchObject({ replyToThreadId: 'GONE', text: 'typed text' });
    expect(editors()).toHaveLength(1);
    expect((tailEditor() as HTMLTextAreaElement).value).toBe('typed text');
  });
});

describe('scrolling to the editor', () => {
  const revealCalls = () => alignUnlessVisible.mock.calls.length;

  it('it only appeared (the thread went away while its card was open): no scroll', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    THREADS = [];
    await refetch();
    expect(tailEditor()).not.toBeNull();
    expect(revealCalls()).toBe(0);
  });

  it('a "+" pressed elsewhere that keeps the draft scrolls to it (and moves the focus there), under the header', async () => {
    THREADS = [thread('T1')];
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'T1' }) });
    await mount();
    THREADS = [];
    await refetch();
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 1, {}));
    await settle();
    expect(revealCalls()).toBe(1);
    const getter = alignUnlessVisible.mock.calls[0]![1] as () => HTMLElement | null;
    expect(getter()?.hasAttribute('data-file-draft')).toBe(true);
    expect(document.activeElement).toBe(tailEditor());
    // Another press scrolls again; a remount of the same editor does not.
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 1, {}));
    expect(revealCalls()).toBe(2);
  });

  it('a press made while its editor was not mounted is spent: the editor that appears later neither scrolls nor takes the focus', async () => {
    threadsReply = 'defer';
    useAppStore.setState({ commentDraft: lineDraft({ replyToThreadId: 'GONE' }) });
    await mount();
    expect(editors()).toHaveLength(0);
    // A "+" is pressed meanwhile: the draft is kept and gets a new nonce, but there is no editor to answer it.
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 1, {}));
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    outside.focus();
    await act(async () => releaseThreads());
    await settle();
    expect(tailEditor()).not.toBeNull();
    expect(revealCalls()).toBe(0);
    expect(document.activeElement).toBe(outside);
    // The next press is answered.
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 1, {}));
    expect(revealCalls()).toBe(1);
    expect(document.activeElement).toBe(tailEditor());
    outside.remove();
  });

  it('a Reply pressed in another card (which keeps the draft) scrolls to the editor of a file draft as well', async () => {
    THREADS = [thread('OTHER'), fileThread('f1')];
    useAppStore.setState({ commentDraft: fileDraft({ replyToThreadId: 'f1' }) });
    await mount();
    THREADS = [thread('OTHER')];
    await refetch();
    expect(container.querySelector('[data-file-comments] [data-file-draft] textarea')).not.toBeNull();
    expect(revealCalls()).toBe(0);
    await act(async () => useAppStore.getState().openReplyDraft('OTHER', PATH, 'right', 1));
    await settle();
    expect(useAppStore.getState().commentDraft).toMatchObject({ replyToThreadId: 'f1' });
    expect(revealCalls()).toBe(1);
    expect(editors()).toHaveLength(1);
  });
});
