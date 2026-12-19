// @vitest-environment happy-dom
//
// Issue #233 (docs/design.md §16 "本文の空白"): the Conversation composer
// sends the draft as typed (no trim); a whitespace-only draft cannot be sent.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { LineThread, Thread, ThreadComment, ThreadsInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { ThreadCard } from '../DiffView/ThreadCard';
import { DevelopScopeProvider } from '../../lib/developScope';
import { ConversationPanel } from './ConversationPanel';

// Issue #1019: the threads a review started are drawn under it with the diff's own card.
const jumpToThread = vi.fn<(t: Thread, boundary: string | null) => Promise<void>>();
vi.mock('../../lib/useJumpToThread', () => ({ useJumpToThread: () => jumpToThread }));
vi.mock('../Search/searchContextValue', () => ({
  useSearchContext: () => ({ open: false, commentMatchesFor: () => [] }),
}));
vi.mock('../Avatar/Avatar', () => ({ Avatar: () => null }));
// What the last editor was given (`disabledHint`, `onOpen`), for the lost draft's field (#1580).
let editorProps: { disabledHint?: string; onOpen?: () => void } = {};
vi.mock('../DiffView/CommentEditor', () => ({
  CommentEditor: (props: { disabledHint?: string; onOpen?: () => void }) => {
    editorProps = props;
    return createElement('div', { 'data-editor': '', 'data-hint': props.disabledHint ?? '' });
  },
}));
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getThreads = vi.fn<(id: number) => Promise<ThreadsInfo>>();

const getConversation = vi.fn<(id: number) => Promise<unknown>>();
const postConversationComment = vi.fn<(id: number, body: { body: string }) => Promise<unknown>>();
const updateConversationComment = vi.fn<(id: number, itemId: string, body: { body: string }) => Promise<unknown>>();
const deleteConversationComment = vi.fn<(id: number, itemId: string) => Promise<unknown>>();
const updateConversationReview = vi.fn<(id: number, itemId: string, body: { body: string }) => Promise<unknown>>();
// `confirmAction` asks in the page's own dialog (docs/design.md §48), which these tests do not mount: it is
// answered by the `window.confirm` stub each test sets.
vi.mock('../../lib/tauri', async (importOriginal) =>
  (await import('../../testing/confirmViaWindow')).confirmViaWindow(await importOriginal<typeof import('../../lib/tauri')>()),
);
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getConversation: (id: number) => getConversation(id),
  apiGet: (path: string) => apiGet(path),
  getThreads: (id: number) => getThreads(id),
  postConversationComment: (id: number, body: { body: string }) => postConversationComment(id, body),
  updateConversationComment: (id: number, itemId: string, body: { body: string }) =>
    updateConversationComment(id, itemId, body),
  deleteConversationComment: (id: number, itemId: string) => deleteConversationComment(id, itemId),
  updateConversationReview: (id: number, itemId: string, body: { body: string }) =>
    updateConversationReview(id, itemId, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const md = (html: string) => ({ segments: [{ type: 'html', html }] });
const author = { login: 'a', avatar_url: '' };
const other = { login: 'b', avatar_url: '' };
const description = { author, created_at: '2026-01-01T00:00:00Z', body: 'desc', body_rendered: md('<p>desc</p>') };
const base = { created_at: '2026-01-02T00:00:00Z', submitted_at: '2026-01-02T00:00:00Z' };
const items = [
  { ...base, type: 'comment', id: 'IC_mine', author, body: 'my comment', body_rendered: md('<p>my comment</p>'), mine: true },
  { ...base, type: 'comment', id: 'IC_other', author: other, body: 'their comment', body_rendered: md('<p>their comment</p>'), mine: false },
  { ...base, type: 'review', id: 'PRR_mine', state: 'commented', author, body: 'my review', body_rendered: md('<p>my review</p>'), mine: true },
];

const HEAD = 'a'.repeat(40);
const PR = { id: 7, kind: { type: 'pull_request', number: 3 }, head_sha: HEAD, merge_base_sha: 'b'.repeat(40) };

/** The session and its files (`src/foo.rs` is in the diff, `gone.rs` is not) and the threads. */
function routeThreads(threads: Thread[]) {
  apiGet.mockImplementation(async (path) => {
    if (path.split('?')[0] === '/api/sessions/7') return PR;
    if (path === '/api/sessions/7/files') return [{ path: 'src/foo.rs' }, { path: 'src/bar.rs' }];
    throw new Error(`unexpected ${path}`);
  });
  getThreads.mockReset().mockResolvedValue({ head_sha: HEAD, last_review_at: null, threads, poll_interval_secs: 0 });
}

function mountPanel(qc: QueryClient, develop = false) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(DevelopScopeProvider, { value: develop }, createElement(ConversationPanel, { sessionId: 7 })),
      ),
    );
  });
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

beforeEach(() => {
  getConversation.mockReset().mockResolvedValue({ description, items: [] });
  postConversationComment.mockReset().mockResolvedValue({ id: 'c1' });
  updateConversationComment.mockReset();
  updateConversationReview.mockReset();
  deleteConversationComment.mockReset();
  jumpToThread.mockReset().mockResolvedValue(undefined);
  routeThreads([]);
  useAppStore.setState({
    conversationDrafts: {},
    conversationPostErrors: {},
    conversationDeleteErrors: {},
    conversationEdits: {},
    conversationThreadFolds: new Map(),
    threadFolds: new Map(),
    commentDraft: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

function button() {
  return [...container.querySelectorAll('button')].find((b) => b.textContent === 'Comment') as HTMLButtonElement;
}

describe('ConversationComposer', () => {
  beforeEach(() => mountPanel(newClient()));

  it('sends the draft untrimmed', async () => {
    const text = '    code\n  ';
    await act(async () => {
      useAppStore.getState().setConversationDraft(7, text);
    });
    expect(button().disabled).toBe(false);
    await act(async () => {
      button().click();
    });
    expect(postConversationComment).toHaveBeenCalledWith(7, { body: text });
  });

  it('cannot send a whitespace-only draft', async () => {
    await act(async () => {
      useAppStore.getState().setConversationDraft(7, '  \n ');
    });
    expect(button().disabled).toBe(true);
    await act(async () => {
      button().click();
    });
    expect(postConversationComment).not.toHaveBeenCalled();
  });
});

describe('review card band and icon', () => {
  it('puts a band and a state icon on reviews, not on comments', async () => {
    const rev = (id: string, state: string) => ({
      ...base, type: 'review', id, state, author: other, body: 'b', body_rendered: md('<p>b</p>'), mine: false,
    });
    getConversation.mockResolvedValue({
      description,
      items: [items[1], rev('a', 'approved'), rev('c', 'changes_requested'), rev('m', 'commented'), rev('d', 'dismissed')],
    });
    await mountPanel(newClient());
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('their comment'));
    });
    const byText = (t: string) =>
      [...container.querySelectorAll('div')].find(
        (d) => /(^|_)item_/.test(d.className) && d.textContent?.includes(t),
      ) as HTMLElement;
    const comment = byText('their comment');
    expect(comment.className).not.toMatch(/band/);
    expect(comment.querySelector('svg')).toBeNull();
    const expected: [string, string][] = [
      ['Approved', 'bandOk'],
      ['Changes requested', 'bandRemoved'],
      ['Commented', 'bandDefault'],
      ['Dismissed', 'bandDefault'],
    ];
    for (const [word, band] of expected) {
      const card = [...container.querySelectorAll('div')].find(
        (d) => d.className.includes('band') && d.textContent?.includes(word),
      ) as HTMLElement;
      expect(card.className).toContain(band);
      expect(card.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    }
  });
});

describe('editing your own items', () => {
  let qc: QueryClient;
  beforeEach(async () => {
    getConversation.mockResolvedValue({ description, items });
    qc = newClient();
    await mountPanel(qc);
    // let the conversation query resolve
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('their comment'));
    });
  });

  const edits = () => [...container.querySelectorAll('button[aria-label="Edit"]')] as HTMLButtonElement[];
  const update = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Submit') as HTMLButtonElement | undefined;
  const cancel = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Cancel') as HTMLButtonElement | undefined;
  const textareas = () => [...container.querySelectorAll('textarea')] as HTMLTextAreaElement[];
  const setText = (t: string) => act(async () => useAppStore.getState().setConversationEditText(7, t));
  const click = (b: HTMLElement | undefined) => act(async () => b!.click());
  /** A fetch that stays pending until `release` — keeps the post-success refetch from
   * racing the assertions, so only the cache write can put the new body on screen. */
  function holdRefetch() {
    let release!: () => void;
    getConversation.mockReturnValue(new Promise((r) => (release = () => r({ description, items }))));
    return () => release();
  }

  it('shows Edit only on my comment and my review', () => {
    expect(edits()).toHaveLength(2);
    expect(container.textContent).toContain('their comment');
    // the PR description has none
    expect(container.querySelector('[class*="description"] button')).toBeNull();
  });

  it('opens the box with the original body and closes on Cancel', async () => {
    await click(edits()[0]);
    expect(textareas()[0].value).toBe('my comment');
    expect(update()).toBeDefined();
    await click(cancel());
    expect(update()).toBeUndefined();
    expect(container.textContent).toContain('my comment');
  });

  it('cannot send a whitespace-only edit', async () => {
    await click(edits()[0]);
    await setText('  \n');
    expect(update()!.disabled).toBe(true);
    await click(update());
    expect(updateConversationComment).not.toHaveBeenCalled();
  });

  it('sends a comment edit to the comment route, then closes and shows the new body', async () => {
    updateConversationComment.mockResolvedValue({ ...items[0], body: 'new', body_rendered: md('<p>new</p>') });
    const release = holdRefetch();
    await click(edits()[0]);
    await setText('new');
    await click(update());
    expect(updateConversationComment).toHaveBeenCalledWith(7, 'IC_mine', { body: 'new' });
    expect(updateConversationReview).not.toHaveBeenCalled();
    // the refetch is still pending: only the cache write shows the new body
    expect(update()).toBeUndefined();
    expect(useAppStore.getState().conversationEdits[7]).toBeUndefined();
    expect(container.textContent).toContain('new');
    expect(container.textContent).not.toContain('my comment');
    release();
  });

  it('sends a review edit to the review route, then closes', async () => {
    updateConversationReview.mockResolvedValue({ ...items[2], body: 'newer', body_rendered: md('<p>newer</p>') });
    const release = holdRefetch();
    await click(edits()[1]);
    expect(textareas()[0].value).toBe('my review');
    await setText('newer');
    await click(update());
    expect(updateConversationReview).toHaveBeenCalledWith(7, 'PRR_mine', { body: 'newer' });
    expect(updateConversationComment).not.toHaveBeenCalled();
    expect(update()).toBeUndefined();
    expect(container.textContent).toContain('newer');
    release();
  });

  it('does not close a box that has moved to another item by the time a save succeeds', async () => {
    let resolve!: (v: unknown) => void;
    updateConversationComment.mockReturnValue(new Promise((r) => (resolve = r)));
    holdRefetch();
    await click(edits()[0]);
    await setText('new');
    await click(update());
    // while the save is in flight the reader cancels and opens the review's box instead
    await act(async () => {
      useAppStore.getState().closeConversationEdit(7);
      useAppStore.getState().openConversationEdit(7, 'review', 'PRR_mine', 'my review');
    });
    await act(async () => resolve({ ...items[0], body: 'new', body_rendered: md('<p>new</p>') }));
    expect(useAppStore.getState().conversationEdits[7]).toMatchObject({ itemType: 'review', itemId: 'PRR_mine' });
  });

  it('disables Update in a box remounted while a save is in flight', async () => {
    updateConversationComment.mockReturnValue(new Promise(() => {}));
    await click(edits()[0]);
    await click(update());
    expect(updateConversationComment).toHaveBeenCalledTimes(1);
    // remount (e.g. the sidebar <-> dialog swap)
    act(() => root.unmount());
    container.remove();
    await mountPanel(qc);
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('their comment'));
    });
    expect(update()!.disabled).toBe(true);
    await click(update());
    expect(updateConversationComment).toHaveBeenCalledTimes(1);
  });

  it('closes the box when a refetch drops its item, and another Edit then works', async () => {
    await click(edits()[0]);
    await setText('half-typed');
    getConversation.mockResolvedValue({ description, items: [items[1], items[2]] });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'conversation'] });
      await vi.waitFor(() => expect(useAppStore.getState().conversationEdits[7]).toBeUndefined());
    });
    expect(update()).toBeUndefined();
    await click(edits()[0]);
    expect(textareas()[0].value).toBe('my review');
  });

  it('closes the box when a refetch shows its item is no longer mine', async () => {
    await click(edits()[0]);
    getConversation.mockResolvedValue({ description, items: [{ ...items[0], mine: false }, items[1], items[2]] });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'conversation'] });
      await vi.waitFor(() => expect(useAppStore.getState().conversationEdits[7]).toBeUndefined());
    });
    expect(update()).toBeUndefined();
    expect(edits()).toHaveLength(1);
  });

  it('shows the 422 message and keeps the box open', async () => {
    updateConversationComment.mockRejectedValue(new ApiError(422, 'Body cannot be blank'));
    await click(edits()[0]);
    await click(update());
    expect(container.textContent).toContain('GitHub refused the edit: Body cannot be blank');
    expect(update()).toBeDefined();
  });

  it('shows the generic message for other errors, by item type', async () => {
    updateConversationComment.mockRejectedValue(new ApiError(500, 'boom'));
    await click(edits()[0]);
    await click(update());
    expect(container.textContent).toContain('Failed to update the comment: boom');
    await click(cancel());
    updateConversationReview.mockRejectedValue(new ApiError(500, 'bang'));
    await click(edits()[1]);
    await click(update());
    expect(container.textContent).toContain('Failed to update the review: bang');
  });
});

describe('deleting your own comment', () => {
  const CONFIRM = 'Delete this comment on GitHub? It is already visible to others.';
  let qc: QueryClient;
  beforeEach(async () => {
    getConversation.mockResolvedValue({ description, items });
    deleteConversationComment.mockResolvedValue(undefined);
    qc = newClient();
    await mountPanel(qc);
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('their comment'));
    });
  });

  const trashes = () => [...container.querySelectorAll('button[aria-label="Delete"]')] as HTMLButtonElement[];
  const click = (b: HTMLElement | undefined) => act(async () => b!.click());
  const cachedCount = () => (qc.getQueryData(['session', 7, 'conversation']) as { items: unknown[] }).items.length;

  it('shows the trash only on my comment (not theirs, not my review)', () => {
    expect(trashes()).toHaveLength(1);
    const cards = [...container.querySelectorAll('[class*="itemHead"]')].map((h) => h.parentElement!);
    const cardOf = (text: string) => cards.find((el) => el.textContent?.includes(text))!;
    const myReview = cardOf('my review');
    expect(myReview.querySelector('button[aria-label="Edit"]')).not.toBeNull();
    expect(myReview.querySelector('button[aria-label="Delete"]')).toBeNull();
    expect(cardOf('my comment').querySelector('button[aria-label="Delete"]')).not.toBeNull();
  });

  it('asks first and sends nothing when declined', async () => {
    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmSpy);
    await click(trashes()[0]);
    expect(confirmSpy).toHaveBeenCalledWith(CONFIRM);
    expect(deleteConversationComment).not.toHaveBeenCalled();
    expect(container.textContent).toContain('my comment');
  });

  it('deletes once confirmed and drops it from the list and the count', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    let release!: () => void;
    getConversation.mockReturnValue(new Promise((r) => (release = () => r({ description, items: [items[1], items[2]] }))));
    expect(cachedCount()).toBe(3);
    await click(trashes()[0]);
    await vi.waitFor(() => expect(deleteConversationComment).toHaveBeenCalledWith(7, 'IC_mine'));
    await vi.waitFor(() => expect(container.textContent).not.toContain('my comment'));
    expect(cachedCount()).toBe(2);
    expect(trashes()).toHaveLength(0);
    await act(async () => release());
  });

  it('disables the trash while the delete is in flight', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    deleteConversationComment.mockReturnValue(new Promise(() => {}));
    // two of my own comments, so another card's trash can be checked too
    const second = { ...items[0], id: 'IC_mine2', body: 'my second', body_rendered: md('<p>my second</p>') };
    getConversation.mockResolvedValue({ description, items: [items[0], second, items[1], items[2]] });
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['session', 7, 'conversation'] });
      await vi.waitFor(() => expect(container.textContent).toContain('my second'));
    });
    expect(trashes()).toHaveLength(2);
    await click(trashes()[0]);
    await vi.waitFor(() => expect(trashes()[0].disabled).toBe(true));
    expect(trashes()[1].disabled).toBe(true);
    await click(trashes()[1]);
    expect(deleteConversationComment).toHaveBeenCalledTimes(1);
  });

  it('shows the 422 message under the header and keeps the comment', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    deleteConversationComment.mockRejectedValue(new ApiError(422, 'Cannot delete'));
    await click(trashes()[0]);
    await vi.waitFor(() => expect(container.textContent).toContain('GitHub refused the delete: Cannot delete'));
    expect(container.textContent).toContain('my comment');
    // The error is in the store before the observers are told, so the trash frees up a tick later.
    await vi.waitFor(() => expect(trashes()[0].disabled).toBe(false));
    // a retry that succeeds clears the error line
    deleteConversationComment.mockResolvedValue(undefined);
    await click(trashes()[0]);
    await vi.waitFor(() => expect(container.textContent).not.toContain('GitHub refused the delete'));
  });

  it('shows the generic message for other failures', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    deleteConversationComment.mockRejectedValue(new ApiError(500, 'boom'));
    await click(trashes()[0]);
    await vi.waitFor(() => expect(container.textContent).toContain('Failed to delete the comment: boom'));
  });

  it('closes an open edit box on the comment when it is deleted', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    await click(container.querySelectorAll<HTMLElement>('button[aria-label="Edit"]')[0]);
    expect(useAppStore.getState().conversationEdits[7]).toBeDefined();
    // hold the refetch so only the cache write (setQueryData) can drop the item
    getConversation.mockReturnValue(new Promise(() => {}));
    await click(trashes()[0]);
    await vi.waitFor(() => expect(useAppStore.getState().conversationEdits[7]).toBeUndefined());
    expect(container.querySelector('textarea[class*="textarea"]:not([placeholder])')).toBeNull();
  });
});

// -- Issue #1019: reviews with the threads they started ---------------------------------------

function threadComment(id: string, reviewId: string | null, body = 'Is unwrap fine here?'): ThreadComment {
  return {
    id,
    author: { login: 'alice', avatar_url: '', bot: false },
    created_at: '2026-10-10T11:00:00Z',
    body,
    body_rendered: { segments: [{ type: 'html', html: `<p>${body}</p>` }] },
    pending: false,
    published_at: '2026-10-10T11:00:01Z',
    review_id: reviewId,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: false,
  };
}
function lineThread(id: string, reviewIds: (string | null)[], over: Partial<LineThread> = {}): LineThread {
  return {
    id,
    path: 'src/foo.rs',
    subject: 'line',
    side: 'right',
    line: 42,
    start_line: null,
    original_line: 42,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: reviewIds.map((r, i) => threadComment(`${id}-c${i}`, r, i === 0 ? `Question ${id}` : `Answer ${id}-${i}`)),
    ...over,
  };
}
const review = (id: string, state: string, body: string) => ({
  ...base, type: 'review', id, state, author: other, body, body_rendered: md(body === '' ? '' : `<p>${body}</p>`), mine: false,
});

async function settle() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

let panelClient: QueryClient;
async function mountWith(reviews: unknown[], threads: Thread[] | 'pending', develop = false) {
  getConversation.mockResolvedValue({ description, items: reviews });
  if (threads === 'pending') getThreads.mockReset().mockReturnValue(new Promise(() => {}));
  else routeThreads(threads);
  panelClient = newClient();
  await mountPanel(panelClient, develop);
  await settle();
}

function cleanupMount() {
  act(() => root.unmount());
  container.remove();
}
const cardCount = () => container.querySelectorAll('[class*="item_"]').length;
const labels = () => [...container.querySelectorAll<HTMLElement>('[class*="threadLabel"]')];
const threadCards = () => [...container.querySelectorAll<HTMLElement>('[data-thread-id]')];

describe('threads under a review', () => {
  it('shows a blank COMMENTED review that started a thread, not one that only replied', async () => {
    await mountWith(
      [review('R_start', 'commented', ''), review('R_reply', 'commented', ''), review('R_body', 'commented', 'hello')],
      [lineThread('T1', ['R_start']), lineThread('T2', ['R_body', 'R_reply'])],
    );
    expect(cardCount()).toBe(2);
    expect(container.textContent).toContain('hello');
    expect(threadCards().map((c) => c.getAttribute('data-thread-id'))).toEqual(['T1', 'T2']);
    // The blank review draws no body box, only its thread.
    expect(container.querySelector('[class*="itemBody"]')).not.toBeNull();
    const blank = [...container.querySelectorAll('[class*="item_"]')].find((d) => d.querySelector('[data-thread-id="T1"]'))!;
    expect(blank.querySelector('[class*="itemBody"]')).toBeNull();
  });

  it('offers no pencil on your own blank COMMENTED review shown for its thread, but does with a body', async () => {
    await mountWith(
      [{ ...review('R_blank', 'commented', ''), mine: true }, { ...review('R_body', 'commented', 'hello'), mine: true }],
      [lineThread('T1', ['R_blank'])],
    );
    const cardOf = (text: string) => [...container.querySelectorAll('[class*="item_"]')].find((d) => d.textContent?.includes(text))!;
    const blank = [...container.querySelectorAll('[class*="item_"]')].find((d) => d.querySelector('[data-thread-id="T1"]'))!;
    expect(blank.querySelector('button[aria-label="Edit"]')).toBeNull();
    expect(cardOf('hello').querySelector('button[aria-label="Edit"]')).not.toBeNull();
  });

  it('does not show blank COMMENTED reviews while the threads are not loaded', async () => {
    await mountWith([review('R1', 'commented', ''), review('R2', 'approved', '')], 'pending');
    expect(cardCount()).toBe(1);
    expect(container.textContent).toContain('Approved');
  });

  it('folds a thread with a reply or a resolved one with the reply count, and opens a lone comment', async () => {
    await mountWith(
      [review('R1', 'approved', '')],
      [
        lineThread('T_lone', ['R1']),
        lineThread('T_replied', ['R1', 'R1', 'R1'], { path: 'src/bar.rs', line: 10 }),
        lineThread('T_one_reply', ['R1', null], { path: 'src/bar.rs', line: 11 }),
        lineThread('T_resolved', ['R1'], { path: 'src/bar.rs', line: 12, resolved: true, resolved_by: 'bob' }),
      ],
    );
    const card = (id: string) => container.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;
    expect(card('T_lone').textContent).toContain('Reply');
    expect(card('T_lone').textContent).not.toContain('replies');
    expect(card('T_replied').textContent).toContain('2 replies');
    expect(card('T_replied').querySelector('[data-comment-id]')).toBeNull();
    expect(card('T_one_reply').textContent).toContain('1 reply');
    expect(card('T_resolved').textContent).not.toMatch(/repl(y|ies)\b/);
    expect(card('T_resolved').querySelector('[data-comment-id]')).toBeNull();
    // Expanding keeps to Conversations: the diff's fold is not touched.
    await act(async () => {
      card('T_replied').querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(card('T_replied').querySelector('[data-comment-id]')).not.toBeNull();
    expect(useAppStore.getState().conversationThreadFolds.get('T_replied')).toBe(false);
    expect(useAppStore.getState().threadFolds.size).toBe(0);
  });

  it('jumps from path:line, and a thread outside the diff is plain text', async () => {
    const gone = lineThread('T_gone', ['R1'], { path: 'gone.rs', line: 3 });
    const inDiff = lineThread('T_in', ['R1']);
    await mountWith([review('R1', 'approved', '')], [inDiff, gone]);
    const [first, second] = labels();
    expect(first!.textContent).toContain('src/foo.rs:42');
    expect(first!.tagName).toBe('BUTTON');
    expect(second!.textContent).toBe('gone.rs:3');
    expect(second!.tagName).toBe('SPAN');
    await act(async () => {
      first!.click();
    });
    expect(jumpToThread).toHaveBeenCalledWith(expect.objectContaining({ id: 'T_in' }), null);
    expect(jumpToThread).toHaveBeenCalledTimes(1);
  });

  it('closes the pop-out before jumping from inside it', async () => {
    await mountWith([review('R1', 'approved', '')], [lineThread('T_in', ['R1'])]);
    useAppStore.setState({ conversationDialogOpen: true });
    await act(async () => {
      labels()[0]!.click();
    });
    expect(useAppStore.getState().conversationDialogOpen).toBe(false);
    expect(jumpToThread).toHaveBeenCalledTimes(1);
  });

  it('shows the path as plain text until the files have loaded', async () => {
    getConversation.mockResolvedValue({ description, items: [review('R1', 'approved', '')] });
    routeThreads([lineThread('T_in', ['R1'])]);
    apiGet.mockImplementation(async (path) => {
      if (path.split('?')[0] === '/api/sessions/7') return PR;
      return new Promise(() => {});
    });
    await mountPanel(newClient());
    await settle();
    expect(labels()[0]!.tagName).toBe('SPAN');
    expect(container.querySelector('button[class*="threadLink"]')).toBeNull();
  });

  it('keeps a thread open that the reader has open when a reply arrives, and one folded by default', async () => {
    await mountWith([review('R1', 'approved', '')], [lineThread('T_lone', ['R1']), lineThread('T_replied', ['R1', 'R1'], { line: 50 })]);
    const card = (id: string) => container.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;
    expect(card('T_lone').querySelector('[data-comment-id]')).not.toBeNull();
    expect(card('T_replied').querySelector('[data-comment-id]')).toBeNull();
    // Someone replies to the lone thread (a poll lands).
    await act(async () => {
      panelClient.setQueryData(keys.threads(7), {
        head_sha: HEAD,
        last_review_at: null,
        poll_interval_secs: 0,
        threads: [lineThread('T_lone', ['R1', 'R1']), lineThread('T_replied', ['R1', 'R1'], { line: 50 })],
      });
    });
    await settle();
    expect(card('T_lone').querySelector('[data-comment-id]')).not.toBeNull();
    expect(card('T_lone').querySelectorAll('[data-comment-id]')).toHaveLength(2);
    expect(card('T_replied').querySelector('[data-comment-id]')).toBeNull();
  });

  it('shows the heading count of the cards shown in the pop-out', async () => {
    const { ConversationDialog } = await import('./ConversationDialog');
    getConversation.mockResolvedValue({ description, items: [review('R1', 'commented', ''), review('R2', 'commented', ''), review('R3', 'approved', '')] });
    routeThreads([lineThread('T1', ['R1'])]);
    useAppStore.setState({ conversationDialogOpen: true });
    const qc = newClient();
    qc.setQueryData(keys.session(7), PR);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const dialogRoot = createRoot(host);
    await act(async () => {
      dialogRoot.render(createElement(QueryClientProvider, { client: qc }, createElement(ConversationDialog, { sessionId: 7 })));
    });
    await settle();
    const title = document.querySelector('[role="dialog"]')!;
    expect(title.textContent).toMatch(/Conversations\s*2(?!\d)/);
    await act(async () => dialogRoot.unmount());
    host.remove();
    useAppStore.setState({ conversationDialogOpen: false });
  });
});

describe('an editor asked for from outside the open card (#1019)', () => {
  it('opens a folded Conversation thread and scrolls its editor into view when a diff Reply is refused for it', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await mountWith(
      [review('R1', 'approved', '')],
      [lineThread('T_replied', ['R1', 'R1']), lineThread('T_other', ['R1', 'R1'], { line: 50 })],
    );
    const card = (id: string) => container.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;
    expect(card('T_replied').querySelector('[data-comment-id]')).toBeNull();
    // A reply to T_replied is being typed in Conversations; a diff "+" is then refused (it reveals the panel).
    await act(async () => {
      useAppStore.getState().openReplyDraft('T_replied', 'src/foo.rs', 'right', 42, 'conversation');
    });
    expect(card('T_replied').querySelector('[data-comment-id]')).not.toBeNull();
    expect(container.querySelectorAll('[data-editor]')).toHaveLength(1);
    expect(scroll).toHaveBeenCalled();
    expect(card('T_other').querySelector('[data-comment-id]')).toBeNull();
    expect(useAppStore.getState().conversationThreadFolds.get('T_replied')).toBe(false);
  });
});

describe('a reply started in Conversations', () => {
  it('shows the editor there only, not on the diff-side card of the same thread', async () => {
    const t = lineThread('T1', ['R1']);
    await mountWith([review('R1', 'approved', '')], [t]);
    const reply = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Reply')!;
    await act(async () => {
      reply.click();
    });
    expect(useAppStore.getState().commentDraft?.origin).toBe('conversation');
    expect(container.querySelectorAll('[data-editor]')).toHaveLength(1);
    // The diff's card for the same thread, drawn beside the panel.
    const diffHost = document.createElement('div');
    document.body.appendChild(diffHost);
    const diffRoot = createRoot(diffHost);
    await act(async () => {
      diffRoot.render(
        createElement(
          QueryClientProvider,
          { client: newClient() },
          createElement(ThreadCard, {
            sessionId: 7, thread: t, headMatches: true, folded: false, onToggleFold: () => {}, rows: [],
          }),
        ),
      );
    });
    expect(diffHost.querySelector('[data-editor]')).toBeNull();
    expect(diffHost.textContent).toContain('Reply');
    // Starting the reply from the diff side moves the editor there.
    await act(async () => {
      [...diffHost.querySelectorAll('button')].find((b) => b.textContent === 'Reply')!.click();
    });
    expect(useAppStore.getState().commentDraft?.origin).toBe('diff');
    expect(diffHost.querySelector('[data-editor]')).not.toBeNull();
    expect(container.querySelector('[data-editor]')).toBeNull();
    await act(async () => diffRoot.unmount());
    diffHost.remove();
  });
});

describe('a "+" / Reply from the diff while a Conversation draft has text (#1019)', () => {
  it('shows the Conversation panel so the draft is in sight, and refocuses it', () => {
    const store = useAppStore;
    store.setState({ sidebarPanel: 'files', conversationDialogOpen: false });
    store.getState().openReplyDraft('T1', 'src/foo.rs', 'right', 42, 'conversation');
    store.getState().setCommentDraftText('typing');
    const nonce = store.getState().commentDraft!.openedNonce;
    store.getState().openCommentDraft('src/bar.rs', 'right', 3);
    expect(store.getState().sidebarPanel).toBe('conversation');
    expect(store.getState().commentDraft).toMatchObject({ origin: 'conversation', replyToThreadId: 'T1', text: 'typing' });
    expect(store.getState().commentDraft!.openedNonce).toBeGreaterThan(nonce);
  });

  it('leaves the panel alone when the pop-out is open, or the draft is the diff\'s own', () => {
    const store = useAppStore;
    store.setState({ sidebarPanel: 'files', conversationDialogOpen: true });
    store.getState().openReplyDraft('T1', 'src/foo.rs', 'right', 42, 'conversation');
    store.getState().setCommentDraftText('typing');
    store.getState().openReplyDraft('T2', 'src/foo.rs', 'right', 1);
    expect(store.getState().sidebarPanel).toBe('files');
    store.setState({ conversationDialogOpen: false, commentDraft: null });
    store.getState().openReplyDraft('T1', 'src/foo.rs', 'right', 42);
    store.getState().setCommentDraftText('typing');
    store.getState().openReplyDraft('T2', 'src/foo.rs', 'right', 1);
    expect(store.getState().sidebarPanel).toBe('files');
  });
});

// Issue #1167 (docs/design.md §68): in the Develop screen the threads are read-only and link to GitHub.
describe('threads in the Develop screen', () => {
  const thread = () => lineThread('T1', ['R1', 'R1'], { path: 'gone.rs' });
  it('draws the thread, its label a link to the comment on GitHub (no jump, even for a path the diff lacks)', async () => {
    const t = thread();
    t.comments[0]!.url = 'https://github.com/o/r/pull/3#discussion_r42';
    await mountWith([review('R1', 'approved', '')], [t], true);
    expect(threadCards().map((c) => c.getAttribute('data-thread-id'))).toEqual(['T1']);
    const [label] = labels();
    expect(label!.tagName).toBe('A');
    expect(label!.getAttribute('href')).toBe('https://github.com/o/r/pull/3#discussion_r42');
    expect(label!.textContent).toContain('gone.rs:42');
    label!.click();
    expect(jumpToThread).not.toHaveBeenCalled();
  });

  it('offers no Reply, Resolve, Edit or Delete on a thread, even an expanded one with your own comment', async () => {
    const t = thread();
    t.comments[1]!.mine = true;
    t.can_resolve = true;
    await mountWith([review('R1', 'approved', '')], [t], true);
    await act(async () => {
      threadCards()[0]!.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(threadCards()[0]!.querySelector('[data-comment-id]')).not.toBeNull();
    const text = threadCards()[0]!.textContent ?? '';
    expect(text).not.toContain('Reply');
    expect(text).not.toContain('Resolve');
    expect(threadCards()[0]!.querySelector('button[aria-label="Edit"]')).toBeNull();
    expect(threadCards()[0]!.querySelector('button[aria-label="Delete"]')).toBeNull();
  });

  it('offers no Unresolve on a folded resolved thread', async () => {
    const t = lineThread('T1', ['R1'], { resolved: true, resolved_by: 'bob', can_resolve: true });
    await mountWith([review('R1', 'approved', '')], [t], true);
    expect(threadCards()[0]!.querySelector('[data-comment-id]')).toBeNull();
    expect(threadCards()[0]!.textContent).not.toContain('Unresolve');
    cleanupMount();
    await mountWith([review('R1', 'approved', '')], [t]);
    expect(threadCards()[0]!.textContent).toContain('Unresolve');
  });

  it('offers no Edit or Delete on a pending comment', async () => {
    const t = lineThread('T1', ['R1']);
    t.comments[0]!.pending = true;
    t.comments[0]!.mine = true;
    await mountWith([review('R1', 'approved', '')], [t], true);
    expect(threadCards()[0]!.querySelector('[data-comment-id]')).not.toBeNull();
    expect(threadCards()[0]!.querySelector('button[aria-label="Edit"]')).toBeNull();
    expect(threadCards()[0]!.querySelector('button[aria-label="Delete"]')).toBeNull();
  });

  it('draws no edit box for a draft left from the Review mode', async () => {
    const t = lineThread('T1', ['R1']);
    t.comments[0]!.pending = true;
    t.comments[0]!.mine = true;
    useAppStore.setState({
      commentDraft: { origin: 'conversation', commentId: t.comments[0]!.id, replyToThreadId: null, openedNonce: 1 } as never,
    });
    await mountWith([review('R1', 'approved', '')], [t], true);
    expect(container.querySelector('[data-editor]')).toBeNull();
    expect(threadCards()[0]!.querySelector('[data-comment-id]')).not.toBeNull();
  });

  it('makes the label plain text when the comment has no URL', async () => {
    const t = thread();
    t.comments[0]!.url = '';
    await mountWith([review('R1', 'approved', '')], [t], true);
    expect(labels()[0]!.tagName).toBe('SPAN');
  });

  it('keeps the Review behavior: a jump button and a Reply button', async () => {
    await mountWith([review('R1', 'approved', '')], [lineThread('T1', ['R1'])]);
    expect(labels()[0]!.tagName).toBe('BUTTON');
    expect(threadCards()[0]!.textContent).toContain('Reply');
  });
});

describe('deleting your own comment over a remote connection (docs/design.md §94)', () => {
  it('has no trash on a .ts.net host, and keeps Edit', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    getConversation.mockResolvedValue({ description, items });
    await mountPanel(newClient());
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('their comment'));
    });
    expect(container.querySelectorAll('button[aria-label="Delete"]')).toHaveLength(0);
    expect(container.querySelectorAll('button[aria-label="Edit"]').length).toBeGreaterThan(0);
  });
});

// Issue #1580 (docs/design.md §16 "送り先が消えた下書き"): a reply / edit started here whose thread (comment) is gone from the threads.
describe('a Conversation reply / edit whose thread or comment is gone (#1580)', () => {
  const lostField = () => container.querySelector('[data-lost-draft]');
  const startReply = (id: string, origin: 'conversation' | 'diff' = 'conversation') => {
    useAppStore.getState().openReplyDraft(id, 'src/foo.rs', 'right', 42, origin);
    useAppStore.getState().setCommentDraftText('typed');
  };

  it('puts the editor at the end of the panel, once, with the reply note', async () => {
    await mountWith([review('R1', 'approved', '')], [lineThread('T1', ['R1'])]);
    startReply('GONE');
    await act(async () => {});
    expect(lostField()?.querySelector('[data-editor]')).not.toBeNull();
    expect(container.querySelectorAll('[data-editor]')).toHaveLength(1);
    expect(editorProps.disabledHint).toBe('The thread you were replying to is gone — copy the text and write it somewhere else.');
    // After the timeline, inside the scroll area.
    const items = container.querySelector('[class*="items"]')!;
    expect(items.compareDocumentPosition(lostField()!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it('an edit of a comment that is gone says so', async () => {
    await mountWith([review('R1', 'approved', '')], [lineThread('T1', ['R1'])]);
    useAppStore.getState().openCommentDraft('src/foo.rs', 'right', 42, { commentId: 'GONE-c', text: 'typed', origin: 'conversation' });
    await act(async () => {});
    expect(lostField()).not.toBeNull();
    expect(editorProps.disabledHint).toContain('The comment you were editing is gone');
  });

  it('is drawn in an empty conversation, and when the conversation failed to load', async () => {
    await mountWith([], []);
    startReply('GONE');
    await act(async () => {});
    expect(lostField()).not.toBeNull();
    cleanupMount();
    getConversation.mockReset().mockRejectedValue(new Error('boom'));
    routeThreads([]);
    await mountPanel(newClient());
    await settle();
    expect(container.textContent).toContain('boom');
    expect(lostField()).not.toBeNull();
    expect(container.querySelectorAll('[data-editor]')).toHaveLength(1);
  });

  it('is not drawn while the threads are not read, or when the thread is there (its card holds the editor)', async () => {
    await mountWith([review('R1', 'approved', '')], 'pending');
    startReply('T1');
    await act(async () => {});
    expect(lostField()).toBeNull();
    cleanupMount();
    useAppStore.setState({ commentDraft: null });
    await mountWith([review('R1', 'approved', '')], [lineThread('T1', ['R1'])]);
    startReply('T1');
    await act(async () => {});
    expect(lostField()).toBeNull();
    expect(container.querySelectorAll('[data-editor]')).toHaveLength(1);
  });

  it('a draft started in the diff is the diff\'s: not drawn here', async () => {
    await mountWith([review('R1', 'approved', '')], [lineThread('T1', ['R1'])]);
    startReply('GONE', 'diff');
    await act(async () => {});
    expect(lostField()).toBeNull();
    expect(container.querySelectorAll('[data-editor]')).toHaveLength(0);
  });

  it('asked for again it scrolls itself into view (not for its mere appearance)', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await mountWith([review('R1', 'approved', '')], [lineThread('T1', ['R1'])]);
    startReply('GONE');
    await act(async () => {});
    expect(scroll).not.toHaveBeenCalled();
    act(() => editorProps.onOpen?.());
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('is not drawn in the Develop screen (read-only threads)', async () => {
    await mountWith([review('R1', 'approved', '')], [lineThread('T1', ['R1'])], true);
    startReply('GONE');
    await act(async () => {});
    expect(lostField()).toBeNull();
  });
});
