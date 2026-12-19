// @vitest-environment happy-dom
//
// The five sending hooks answer a draft wherever it is (Issue #1596, docs/design.md §16 "退避中の下書き"): the live one, or the one
// parked in `savedChanges` / `developDiffSaved`. Success closes it where it is; failure writes its `submitError`; a draft the
// send was not from is left alone. (The whole screen is in `DiffViewParkedSend.dom.test.ts`.)

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';
import type { CommentDraft } from '../store';
import { ApiError } from './client';
import { keys, useAddComment, useAddReply, useAskQuestion, useUpdateComment, useUpdateThreadComment } from './queries';

const send = vi.fn<(kind: string) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  addComment: () => send('add'),
  addReply: () => send('reply'),
  updateComment: () => send('update'),
  updateThreadComment: () => send('updateThread'),
  postQuestion: () => send('ask'),
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
  apiGet: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
let root: Root;
let container: HTMLDivElement;
let qc: QueryClient;
let answer: (v: unknown) => void;
let fail: (e: unknown) => void;
type Hooks = {
  add: ReturnType<typeof useAddComment>;
  ask: ReturnType<typeof useAskQuestion>;
  reply: ReturnType<typeof useAddReply>;
  update: ReturnType<typeof useUpdateComment>;
  updateThread: ReturnType<typeof useUpdateThreadComment>;
};
const hooks = {} as Hooks;
function Harness() {
  Object.assign(hooks, {
    add: useAddComment(1),
    ask: useAskQuestion(1),
    reply: useAddReply(1),
    update: useUpdateComment(1),
    updateThread: useUpdateThreadComment(1),
  });
  return null;
}

const st = () => useAppStore.getState();
const RESET = { view: 'changes' as const, savedChanges: null, developDiffOpen: false, developDiffSaved: null, commentDraft: null, selectedSessionId: 1 };

beforeEach(async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  send.mockReset().mockImplementation(() => new Promise((res, rej) => ((answer = res), (fail = rej))));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { head_sha: HEAD });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  qc.setQueryData(keys.threads(1), { head_sha: HEAD, threads: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState(RESET);
  await act(async () => root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness))));
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState(RESET);
});

const ANSWER = { id: 'C1', body: 'typed', body_rendered: { segments: [] } };
const POS = { path: 'a.go', side: 'right' as const, line: 3 };

// Each send: the draft it comes from, the other draft it must not touch, and the call.
const kinds: {
  name: string;
  open: () => void;
  other: () => void;
  call: () => void;
  error: unknown;
  stored: unknown;
}[] = [
  {
    name: 'useAddComment',
    open: () => st().openCommentDraft(POS.path, POS.side, POS.line, { text: 'typed' }),
    other: () => st().openCommentDraft(POS.path, POS.side, 4, { text: 'typed' }),
    call: () => hooks.add.mutate({ ...POS, body: 'typed', draftMode: 'comment' } as never),
    error: new ApiError(409, 'm', undefined, undefined, undefined, undefined, 'head_moved'),
    stored: { headMoved: true },
  },
  {
    name: 'useAskQuestion',
    open: () => st().openCommentDraft(POS.path, POS.side, POS.line, { text: 'typed', mode: 'question' }),
    other: () => st().openCommentDraft(POS.path, POS.side, 4, { text: 'typed', mode: 'question' }),
    call: () => hooks.ask.mutate({ ...POS, question: 'typed' } as never),
    error: new Error('ask refused'),
    stored: { askError: expect.any(Error) },
  },
  {
    name: 'useAddReply',
    open: () => {
      st().openReplyDraft('T1', POS.path, POS.side, POS.line);
      st().setCommentDraftText('typed');
    },
    other: () => {
      st().openReplyDraft('T2', POS.path, POS.side, POS.line);
      st().setCommentDraftText('typed');
    },
    call: () => hooks.reply.mutate({ threadId: 'T1', body: { body: 'typed' } } as never),
    error: new Error('reply refused'),
    stored: { message: 'reply refused' },
  },
  {
    name: 'useUpdateComment',
    open: () => st().openCommentDraft(POS.path, POS.side, POS.line, { commentId: 'C1', text: 'typed' }),
    other: () => st().openCommentDraft(POS.path, POS.side, POS.line, { commentId: 'C2', text: 'typed' }),
    call: () => hooks.update.mutate({ commentId: 'C1', body: 'typed' }),
    error: new Error('edit refused'),
    stored: { message: 'edit refused' },
  },
  {
    name: 'useUpdateThreadComment',
    open: () => st().openCommentDraft(POS.path, POS.side, POS.line, { commentId: 'C1', editThreadId: 'T1', text: 'typed' }),
    other: () => st().openCommentDraft(POS.path, POS.side, POS.line, { commentId: 'C2', editThreadId: 'T1', text: 'typed' }),
    call: () => hooks.updateThread.mutate({ threadId: 'T1', commentId: 'C1', body: 'typed' }),
    error: new Error('edit refused'),
    stored: { message: 'edit refused' },
  },
];

// Where the draft is when the answer comes.
const places: { name: string; park: () => void; read: () => CommentDraft | null | undefined }[] = [
  { name: 'live', park: () => {}, read: () => st().commentDraft },
  { name: 'savedChanges', park: () => st().setView('commits'), read: () => st().savedChanges?.commentDraft },
  { name: 'developDiffSaved', park: () => st().setDevelopDiffOpen(true), read: () => st().developDiffSaved?.view.commentDraft },
  {
    name: 'savedChanges under the Develop changes opened over Commits',
    park: () => {
      st().setView('commits');
      st().setDevelopDiffOpen(true);
    },
    read: () => st().savedChanges?.commentDraft,
  },
];

describe('each hook, for a draft in each place', () => {
  for (const k of kinds) {
    for (const p of places) {
      describe(`${k.name}, draft ${p.name}`, () => {
        beforeEach(async () => {
          k.open();
          p.park();
          await act(async () => k.call());
          expect(send).toHaveBeenCalledTimes(1);
        });

        it('success closes it', async () => {
          await act(async () => answer(ANSWER));
          expect(p.read()).toBeNull();
        });

        it('failure writes its submitError, keeping the text', async () => {
          await act(async () => fail(k.error));
          expect(p.read()).toMatchObject({ text: 'typed', submitError: k.stored });
        });
      });
    }

    describe(`${k.name}, a draft it was not sent from`, () => {
      for (const p of places) {
        it(`is left alone (${p.name})`, async () => {
          k.other();
          p.park();
          const before = p.read();
          await act(async () => k.call());
          await act(async () => fail(k.error));
          expect(p.read()).toBe(before);
          await act(async () => k.call());
          await act(async () => answer(ANSWER));
          expect(p.read()).toBe(before);
        });
      }
    });
  }
});
