// @vitest-environment happy-dom
//
// A failed send is kept on the draft (Issue #1586, docs/design.md §16 "送信の失敗"), whatever the kind of send: the mutation hook's
// own `onError` writes `submitError` only while the open draft is the one that was sent, so it survives the editor unmounting
// mid-send, is not put on another draft, goes with the next send, and stays through edits of the text.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DiffRow } from '../../api/types';
import { resetPendingRefocusForTest } from '../../lib/editorRefocus';
import { useAppStore } from '../../store';
import { CommentEditor } from './CommentEditor';

const HEAD = 'a'.repeat(40);
const send = vi.fn<(kind: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  addComment: () => send('add'),
  addReply: () => send('reply'),
  updateComment: () => send('update'),
  updateThreadComment: () => send('updateThread'),
  postQuestion: () => send('ask'),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
  apiGet: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROWS: DiffRow[] = [1, 2, 3, 4].map((n) => ({ left: { number: n, text: 'c' }, right: { number: n, text: 'c' }, kind: 'context' }));

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let fail: (e: unknown) => void;

beforeEach(() => {
  // A refetch after a 409 must not reach the network.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  send.mockReset().mockImplementation(() => new Promise((_, reject) => (fail = reject)));
  try {
    localStorage.clear();
  } catch {
    // happy-dom without storage
  }
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { head_sha: HEAD });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({ commentDraft: null, selectedSessionId: 1 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  resetPendingRefocusForTest();
  container.remove();
  useAppStore.setState({ commentDraft: null, selectedSessionId: 1 });
});

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(CommentEditor, { sessionId: 1, position: 'L3', side: 'right', placement: 'inline', rows: ROWS, modes: { comment: true, question: true, held: false } }),
      ),
    );
  });
}
const unmount = () => act(async () => root.render(null));
const primary = () => container.querySelector('button[data-variant="primary"]') as HTMLButtonElement;
const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement;
const rejectWith = (e: unknown) => act(async () => fail(e));
const store = () => useAppStore.getState();
const api = (status: number, code?: string) => new ApiError(status, 'm', undefined, undefined, undefined, undefined, code);

const kinds: { name: string; open: () => void; sent: string; error: unknown; stored: unknown; shown: string }[] = [
  {
    name: 'a new comment (409: the head moved)',
    open: () => store().openCommentDraft('a.go', 'right', 3, { text: 'typed' }),
    sent: 'add',
    error: api(409),
    stored: { headMoved: true },
    shown: 'The pull request has new commits',
  },
  {
    name: 'a new comment (another failure)',
    open: () => store().openCommentDraft('a.go', 'right', 3, { text: 'typed' }),
    sent: 'add',
    error: new Error('server said no'),
    stored: { message: 'server said no' },
    shown: 'server said no',
  },
  {
    name: 'a reply',
    open: () => {
      store().openReplyDraft('T1', 'a.go', 'right', 3);
      store().setCommentDraftText('typed');
    },
    sent: 'reply',
    error: new Error('reply refused'),
    stored: { message: 'reply refused' },
    shown: 'reply refused',
  },
  {
    name: 'an edit of a pending comment',
    open: () => store().openCommentDraft('a.go', 'right', 3, { commentId: 'P1', text: 'typed' }),
    sent: 'update',
    error: new Error('edit refused'),
    stored: { message: 'edit refused' },
    shown: 'edit refused',
  },
  {
    name: 'an edit of a published comment',
    open: () => store().openCommentDraft('a.go', 'right', 3, { commentId: 'P1', editThreadId: 'T1', text: 'typed' }),
    sent: 'updateThread',
    error: new Error('publish edit refused'),
    stored: { message: 'publish edit refused' },
    shown: 'publish edit refused',
  },
  {
    name: 'a question to Claude',
    open: () => store().openCommentDraft('a.go', 'right', 3, { text: 'typed', mode: 'question' }),
    sent: 'ask',
    error: api(409, 'already_running'),
    stored: { askError: expect.any(ApiError) },
    shown: 'A question is already being answered',
  },
];

describe('c3: the error stays on the draft across the editor unmounting mid-send', () => {
  for (const k of kinds) {
    it(k.name, async () => {
      k.open();
      await mount();
      await act(async () => primary().click());
      expect(send).toHaveBeenCalledWith(k.sent);
      await unmount();
      await rejectWith(k.error);
      expect(store().commentDraft?.submitError).toEqual(k.stored);
      await mount();
      expect(container.textContent).toContain(k.shown);
      expect(textarea().value).toBe('typed');
    });
  }
});

describe('c4: a draft that is gone or replaced by the time the failure comes gets nothing', () => {
  it('Cancel (closed): the error is nowhere, and the next draft has none', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await act(async () => store().closeCommentDraft());
    await rejectWith(new Error('late failure'));
    expect(store().commentDraft).toBeNull();
    await act(async () => store().openCommentDraft('a.go', 'right', 3, { text: 'again' }));
    expect(store().commentDraft?.submitError).toBeUndefined();
    expect(container.textContent).not.toContain('late failure');
  });

  it('replaced by a draft elsewhere (and of another kind): the new draft has no error', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await act(async () => {
      store().closeCommentDraft();
      store().openReplyDraft('T9', 'a.go', 'right', 4);
    });
    await rejectWith(new Error('late failure'));
    expect(store().commentDraft?.submitError).toBeUndefined();
    store().closeCommentDraft();
    store().openCommentDraft('a.go', 'right', 4, { text: 'other line' });
    expect(store().commentDraft?.submitError).toBeUndefined();
    expect(container.textContent).not.toContain('late failure');
  });

  it('a failed reply does not land on a reply to another thread', async () => {
    store().openReplyDraft('T1', 'a.go', 'right', 3);
    store().setCommentDraftText('typed');
    await mount();
    await act(async () => primary().click());
    await act(async () => {
      store().closeCommentDraft();
      store().openReplyDraft('T2', 'a.go', 'right', 3);
    });
    await rejectWith(new Error('late failure'));
    expect(store().commentDraft?.submitError).toBeUndefined();
  });
});

describe('c5: the error goes with the next send, and stays through edits of the text', () => {
  it('stays while the text is edited, and is gone once Submit is pressed again', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await rejectWith(new Error('first failure'));
    expect(container.textContent).toContain('first failure');
    await act(async () => store().setCommentDraftText('typed more'));
    expect(store().commentDraft?.submitError).toEqual({ message: 'first failure' });
    expect(container.textContent).toContain('first failure');
    await act(async () => primary().click());
    expect(store().commentDraft?.submitError).toBeUndefined();
    expect(container.textContent).not.toContain('first failure');
    await rejectWith(new Error('second failure'));
    expect(container.textContent).toContain('second failure');
  });

  it('kept when the same draft is pressed again with text, and cleared when the draft is closed or opened anew', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await rejectWith(new Error('first failure'));
    await act(async () => store().openCommentDraft('a.go', 'right', 3));
    expect(store().commentDraft?.submitError).toEqual({ message: 'first failure' });
    await act(async () => store().openCommentDraft('a.go', 'right', 4));
    expect(store().commentDraft?.line).toBe(3);
    expect(store().commentDraft?.submitError).toEqual({ message: 'first failure' });
    await act(async () => store().closeCommentDraft());
    await act(async () => store().openCommentDraft('a.go', 'right', 3));
    expect(store().commentDraft?.submitError).toBeUndefined();
  });
});


// The second press of Submit (or Ctrl/Cmd+Enter) comes before the observers' notification re-renders the editor (Issue #1586 review d1).
describe('d1: one send per draft, however fast the second press comes', () => {
  const press = (ta: HTMLTextAreaElement) => {
    primary().click();
    primary().click();
    for (const key of [{ ctrlKey: true }, { metaKey: true }]) ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...key }));
  };
  for (const k of kinds.filter((x) => x.name !== 'a new comment (another failure)')) {
    it(`${k.name}: sent once, and the cache says so at once`, async () => {
      k.open();
      await mount();
      await act(async () => {
        press(textarea());
        expect(qc.isMutating({ predicate: (m) => m.state.status === 'pending' })).toBe(1);
      });
      expect(send).toHaveBeenCalledTimes(1);
    });
  }

  it('an editor made again while a new comment is on its way has Submit off, and sends nothing more', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await unmount();
    await mount();
    expect(primary().disabled).toBe(true);
    await act(async () => {
      textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ctrlKey: true }));
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a draft of another place is not held back', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await act(async () => {
      store().closeCommentDraft();
      store().openCommentDraft('a.go', 'right', 4, { text: 'other' });
    });
    expect(primary().disabled).toBe(false);
  });
});

describe('d2: the tab switched while sending', () => {
  it('a failed comment is not told on a draft that is a question now', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await act(async () => store().setCommentDraftMode('question'));
    await rejectWith(new Error('comment failure'));
    expect(store().commentDraft?.submitError).toBeUndefined();
  });

  it('a failed question is not told on a draft that is a comment now', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed', mode: 'question' });
    await mount();
    await act(async () => primary().click());
    await act(async () => store().setCommentDraftMode('comment'));
    await rejectWith(api(409, 'already_running'));
    expect(store().commentDraft?.submitError).toBeUndefined();
  });
});

describe('e1: a draft on the Question tab where Question is not available', () => {
  it('is sent as a comment, and its failure is told', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed', mode: 'question' });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(CommentEditor, { sessionId: 1, position: 'L3', side: 'right', placement: 'inline', rows: ROWS, modes: { comment: true, question: false, held: false } }),
        ),
      );
    });
    await act(async () => primary().click());
    expect(send).toHaveBeenCalledWith('add');
    await rejectWith(new Error('comment failure'));
    expect(store().commentDraft?.submitError).toEqual({ message: 'comment failure' });
    expect(container.textContent).toContain('comment failure');
  });
});

describe('d3: where the error lands', () => {
  it('a file draft keeps it; a line draft of the same path does not get it', async () => {
    store().openFileCommentDraft('a.go', { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await unmount();
    await rejectWith(new Error('file failure'));
    expect(store().commentDraft?.submitError).toEqual({ message: 'file failure' });
    await mount();
    expect(container.textContent).toContain('file failure');

    store().closeCommentDraft();
    store().openFileCommentDraft('a.go', { text: 'typed' });
    await act(async () => primary().click());
    await act(async () => {
      store().closeCommentDraft();
      store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    });
    await rejectWith(new Error('late'));
    expect(store().commentDraft?.submitError).toBeUndefined();
  });

  it('closed and opened again at the same place while sending: it is the same place, so it gets the error', async () => {
    store().openCommentDraft('a.go', 'right', 3, { text: 'typed' });
    await mount();
    await act(async () => primary().click());
    await act(async () => {
      store().closeCommentDraft();
      store().openCommentDraft('a.go', 'right', 3, { text: 'typed again' });
    });
    await rejectWith(new Error('same place'));
    expect(store().commentDraft?.submitError).toEqual({ message: 'same place' });
  });

  it('survives `rehomeCommentDraft` (a renamed file)', async () => {
    store().openReplyDraft('T1', 'a.go', 'right', 3);
    store().setCommentDraftText('typed');
    await mount();
    await act(async () => primary().click());
    await rejectWith(new Error('reply refused'));
    await act(async () => store().rehomeCommentDraft({ replyToThreadId: 'T1', commentId: null }, { path: 'b.go', side: 'right', line: 4 }));
    expect(store().commentDraft).toMatchObject({ path: 'b.go', line: 4, submitError: { message: 'reply refused' } });
  });
});
