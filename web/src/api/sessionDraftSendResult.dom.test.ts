// @vitest-environment happy-dom
//
// A send's result lands only on the draft of the session that sent it (Issue #1595, docs/design.md §16 「送ったセッションの下書きだけ」).
// The store holds ONE `commentDraft` (reset by switching sessions), so the send hooks must not take a draft of another session that sits at
// the same place / thread / comment for the one they sent, nor a Develop note's (§103); and a card tab is set only while the session is shown.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cardTabKey } from '../lib/questions';
import { useAppStore } from '../store';
import { keys, useAddComment, useAddReply, useAskFollowUp, useAskQuestion, useUpdateComment, useUpdateThreadComment } from './queries';

const HEAD = 'a'.repeat(40);
let settle: { ok: (v: unknown) => void; ko: (e: unknown) => void } | null = null;
const deferred = () => new Promise((ok, ko) => (settle = { ok, ko }));
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  addComment: () => deferred(),
  addReply: () => deferred(),
  updateComment: () => deferred(),
  updateThreadComment: () => deferred(),
  postQuestion: () => deferred(),
  postQuestionTurn: () => deferred(),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Hooks = {
  add: ReturnType<typeof useAddComment>;
  reply: ReturnType<typeof useAddReply>;
  update: ReturnType<typeof useUpdateComment>;
  updateThread: ReturnType<typeof useUpdateThreadComment>;
  ask: ReturnType<typeof useAskQuestion>;
  followUp: ReturnType<typeof useAskFollowUp>;
};
const hooks: { current?: Hooks } = {};
let root: Root;
let qc: QueryClient;

function Probe() {
  const h: Hooks = {
    add: useAddComment(1),
    reply: useAddReply(1),
    update: useUpdateComment(1),
    updateThread: useUpdateThreadComment(1),
    ask: useAskQuestion(1),
    followUp: useAskFollowUp(1),
  };
  useEffect(() => {
    hooks.current = h;
  });
  return null;
}

beforeEach(async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  settle = null;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { head_sha: HEAD });
  qc.setQueryData(keys.threads(1), { head_sha: HEAD, threads: [], poll_interval_secs: 0 });
  qc.setQueryData(keys.questions(1), {
    running_turn_id: null,
    threads: [{ id: 5, path: 'a.go', side: 'right', line: 3 }],
  });
  useAppStore.setState({ selectedSessionId: 1, commentDraft: null, cardTabs: {}, view: 'changes', savedChanges: null });
  root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe)));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  useAppStore.setState({ selectedSessionId: null, reviewViewOwner: null, commentDraft: null, cardTabs: {} });
});

const store = () => useAppStore.getState();
const H = () => hooks.current!;
const P = 'a.go';

interface Kind {
  name: string;
  /** Opens the draft this kind sends (in the session shown at that moment), with `text`. */
  open: (text: string) => void;
  send: () => void;
  ok: unknown;
}
const kinds: Kind[] = [
  {
    name: 'a new line comment',
    open: (text) => store().openCommentDraft(P, 'right', 3, { text }),
    send: () => H().add.mutate({ path: P, side: 'right', line: 3, body: 'x', draftMode: 'comment' }),
    ok: { id: 'C9' },
  },
  {
    name: 'a file comment',
    open: (text) => store().openFileCommentDraft(P, { text }),
    send: () => H().add.mutate({ path: P, subject: 'file', body: 'x', draftMode: 'comment' }),
    ok: { id: 'C9' },
  },
  {
    name: 'a reply',
    open: (text) => {
      store().openReplyDraft('T1', P, 'right', 3);
      store().setCommentDraftText(text);
    },
    send: () => H().reply.mutate({ threadId: 'T1', body: { body: 'x' } as never }),
    ok: { id: 'R1' },
  },
  {
    name: 'an edit of a pending comment',
    open: (text) => store().openCommentDraft(P, 'right', 3, { commentId: 'P1', text }),
    send: () => H().update.mutate({ commentId: 'P1', body: 'x' }),
    ok: { id: 'P1', body: 'x', body_rendered: 'x' },
  },
  {
    name: 'an edit of a published comment',
    open: (text) => store().openCommentDraft(P, 'right', 3, { commentId: 'P1', editThreadId: 'T1', text }),
    send: () => H().updateThread.mutate({ threadId: 'T1', commentId: 'P1', body: 'x' }),
    ok: { id: 'P1', body: 'x', body_rendered: 'x' },
  },
  {
    name: 'a question to Claude',
    open: (text) => store().openCommentDraft(P, 'right', 3, { text, mode: 'question' }),
    send: () => H().ask.mutate({ path: P, side: 'right', line: 3, question: 'x', model: 'sonnet' } as never),
    ok: { turn_id: 1 },
  },
];

/** Sends `k` from session 1, with the result held; returns once the request is in flight. */
async function sendFromA(k: Kind) {
  k.open('typed in A');
  expect(store().commentDraft?.sessionId).toBe(1);
  await act(async () => k.send());
  expect(settle).not.toBeNull();
}
const fail = () => act(async () => settle!.ko(new Error('boom')));
const succeed = (k: Kind) => act(async () => settle!.ok(k.ok));

describe('c1: the result of a send in session A does not touch a draft of session B at the same place', () => {
  for (const k of kinds) {
    it(`${k.name}: failure writes no error on B's draft`, async () => {
      await sendFromA(k);
      store().setSelectedSessionId(2);
      expect(store().commentDraft).toBeNull();
      k.open('typed in B');
      await fail();
      expect(store().commentDraft).toMatchObject({ text: 'typed in B', sessionId: 2 });
      expect(store().commentDraft?.submitError).toBeUndefined();
    });
    it(`${k.name}: success leaves B's draft open with its text`, async () => {
      await sendFromA(k);
      store().setSelectedSessionId(2);
      k.open('typed in B');
      await succeed(k);
      expect(store().commentDraft).toMatchObject({ text: 'typed in B', sessionId: 2 });
    });
  }
});

describe('c1b: nor a draft of session B parked in Commits (savedChanges, which #1596 searches too)', () => {
  const parkB = (k: Kind) => {
    store().setSelectedSessionId(2);
    k.open('typed in B');
    store().setView('commits');
    expect(store().savedChanges?.commentDraft).toMatchObject({ text: 'typed in B', sessionId: 2 });
  };
  for (const k of kinds) {
    it(`${k.name}: failure writes no error on it`, async () => {
      await sendFromA(k);
      parkB(k);
      await fail();
      expect(store().savedChanges?.commentDraft).toMatchObject({ text: 'typed in B', sessionId: 2 });
      expect(store().savedChanges?.commentDraft?.submitError).toBeUndefined();
    });
    it(`${k.name}: success does not close it`, async () => {
      await sendFromA(k);
      parkB(k);
      await succeed(k);
      expect(store().savedChanges?.commentDraft).toMatchObject({ text: 'typed in B', sessionId: 2 });
    });
  }
});

describe('c2: back in session A the result still applies', () => {
  for (const k of kinds) {
    it(`${k.name}: failure is written, success closes`, async () => {
      await sendFromA(k);
      store().setSelectedSessionId(2);
      k.open('typed in B');
      store().setSelectedSessionId(1);
      k.open('typed in A again');
      await fail();
      expect(store().commentDraft?.submitError).toEqual(
        k.name === 'a question to Claude' ? { askError: expect.any(Error) } : { message: 'boom' },
      );

      await sendFromA(k);
      await succeed(k);
      expect(store().commentDraft).toBeNull();
    });
  }
});

describe('c3: a Develop note draft at the same place is not a send\'s draft', () => {
  for (const k of [kinds[0]!, kinds[5]!]) {
    const note = () => {
      store().closeCommentDraft();
      store().openCommentDraft(P, 'right', 3, { text: 'a note', noteSurface: 'files', mode: k.name === 'a question to Claude' ? 'question' : 'comment' });
      expect(store().commentDraft).toMatchObject({ noteSurface: 'files', sessionId: 1 });
    };
    it(`${k.name}: failure gives it no error`, async () => {
      await sendFromA(k);
      note();
      await fail();
      expect(store().commentDraft).toMatchObject({ text: 'a note' });
      expect(store().commentDraft?.submitError).toBeUndefined();
    });
    it(`${k.name}: success does not close it`, async () => {
      await sendFromA(k);
      note();
      await succeed(k);
      expect(store().commentDraft).toMatchObject({ noteSurface: 'files', text: 'a note' });
    });
  }
});

describe('c4: the result of a session that is not shown leaves the card tabs alone', () => {
  it('a new comment', async () => {
    await sendFromA(kinds[0]!);
    store().setSelectedSessionId(2);
    useAppStore.setState({ cardTabs: {} });
    await succeed(kinds[0]!);
    expect(store().cardTabs[cardTabKey(P, 'right', 3)]).toBeUndefined();
  });
  it('a question to Claude', async () => {
    await sendFromA(kinds[5]!);
    store().setSelectedSessionId(2);
    useAppStore.setState({ cardTabs: {} });
    await succeed(kinds[5]!);
    expect(store().cardTabs[cardTabKey(P, 'right', 3)]).toBeUndefined();
  });
  it('a follow-up', async () => {
    await act(async () => H().followUp.mutate({ threadId: 5, body: { question: 'q' } as never }));
    store().setSelectedSessionId(2);
    useAppStore.setState({ cardTabs: {} });
    await act(async () => settle!.ok({ turn_id: 2 }));
    expect(store().cardTabs[cardTabKey(P, 'right', 3)]).toBeUndefined();
  });
  it('a reply (its draft is of A)', async () => {
    await sendFromA(kinds[2]!);
    useAppStore.setState({ selectedSessionId: 2 });
    useAppStore.setState({ cardTabs: {} });
    await succeed(kinds[2]!);
    expect(store().cardTabs[cardTabKey(P, 'right', 3)]).toBeUndefined();
  });
  it('with another window\'s selection not cleaned up (§89), the card tab follows the session Review\'s view belongs to, not the selection', async () => {
    await sendFromA(kinds[0]!);
    useAppStore.setState({ selectedSessionId: 9, reviewViewOwner: { sessionId: 5 }, cardTabs: {} });
    await succeed(kinds[0]!);
    expect(store().cardTabs[cardTabKey(P, 'right', 3)]).toBeUndefined();
  });
  it('... and a send of the session the view belongs to sets its tab though another is selected', async () => {
    await sendFromA(kinds[0]!);
    useAppStore.setState({ selectedSessionId: 9, reviewViewOwner: { sessionId: 1 }, cardTabs: {} });
    await succeed(kinds[0]!);
    expect(store().cardTabs[cardTabKey(P, 'right', 3)]?.tab).toBe('comment');
  });
  it('the shown session still gets its tab', async () => {
    await sendFromA(kinds[0]!);
    await succeed(kinds[0]!);
    expect(store().cardTabs[cardTabKey(P, 'right', 3)]?.tab).toBe('comment');
  });
});

describe('c5: the stamp is kept where a draft is kept, moved or parked', () => {
  it('Commits and back (savedChanges)', () => {
    store().openCommentDraft(P, 'right', 3, { text: 'kept' });
    store().setView('commits');
    expect(store().commentDraft).toBeNull();
    store().setView('changes');
    expect(store().commentDraft).toMatchObject({ text: 'kept', sessionId: 1 });
  });
  it('the Develop diff and back (developDiffSaved)', () => {
    store().openCommentDraft(P, 'right', 3, { text: 'kept' });
    store().setDevelopDiffOpen(true);
    expect(store().commentDraft).toBeNull();
    store().setDevelopDiffOpen(false);
    expect(store().commentDraft).toMatchObject({ text: 'kept', sessionId: 1 });
  });
  it('a repeated "+" on the same place keeps the draft and its stamp', () => {
    store().openCommentDraft(P, 'right', 3, { text: 'kept' });
    const first = store().commentDraft;
    store().openCommentDraft(P, 'right', 3);
    expect(store().commentDraft).toMatchObject({ text: 'kept', sessionId: 1, openedNonce: expect.any(Number) });
    expect(first?.sessionId).toBe(1);
  });
  it('a draft opened with no session shown has none, and no send matches it', () => {
    useAppStore.setState({ selectedSessionId: null });
    store().openCommentDraft(P, 'right', 3, { text: 'x' });
    expect(store().commentDraft?.sessionId).toBeNull();
  });
});
