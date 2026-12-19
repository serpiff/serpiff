// @vitest-environment happy-dom
//
// `CommentEditor`'s submit routing for edits: a published comment
// (`draft.editThreadId` set) goes to `PATCH /threads/{id}/comments/{id}` and
// the button reads `Submit`, the same as a pending edit; a pending one still
// goes to `PATCH /comments/{id}`. Raw `createRoot`
// like `ThreadCard.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { COMMENT_EDITOR_ATTR } from '../../lib/conversation';
import { useAppStore } from '../../store';
import { CommentEditor } from './CommentEditor';

const rendered = { segments: [] };
const updateComment = vi.fn<(id: number, commentId: string, body: { body: string }) => Promise<unknown>>();
const updateThreadComment =
  vi.fn<(id: number, threadId: string, commentId: string, body: { body: string }) => Promise<unknown>>();
const addComment = vi.fn<(id: number, body: Record<string, unknown>) => Promise<unknown>>();
const addReply = vi.fn<(id: number, threadId: string, body: { body: string }) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  addComment: (id: number, body: Record<string, unknown>) => addComment(id, body),
  addReply: (id: number, threadId: string, body: { body: string }) => addReply(id, threadId, body),
  updateComment: (id: number, commentId: string, body: { body: string }) => updateComment(id, commentId, body),
  updateThreadComment: (id: number, threadId: string, commentId: string, body: { body: string }) =>
    updateThreadComment(id, threadId, commentId, body),
  // The editor reads the questions (Ask is off while one runs, §41); nothing here is under test.
  getQuestions: () => Promise.resolve({ running_turn_id: null, threads: [] }),
  apiGet: () => Promise.reject(new Error('stub')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1 });
  // The emoji completion reads `/api/emojis`: keep it away from a real fetch.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  updateComment.mockReset().mockResolvedValue({ id: 'P1', body: 'x', body_rendered: rendered });
  updateThreadComment.mockReset().mockResolvedValue({ id: 'C1', body: 'x', body_rendered: rendered });
  addComment.mockReset().mockResolvedValue({ id: 'P9', body: 'x', body_rendered: rendered });
  addReply.mockReset().mockResolvedValue({ id: 'C9', body: 'x', body_rendered: rendered });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ commentDraft: null, selectedSessionId: 1 });
});

async function mount(props: Record<string, unknown> = {}, client = new QueryClient()) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(CommentEditor, { sessionId: 1, position: 'L3', side: 'right', placement: 'inline', rows: [], ...props }),
      ),
    );
  });
}

function primary() {
  return container.querySelector('button[data-variant="primary"]') as HTMLButtonElement;
}

describe('CommentEditor edit submit', () => {
  it('marks its textarea so the pop-out leaves it the Esc key (#1019)', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3);
    await mount();
    expect(container.querySelector('textarea')?.hasAttribute(COMMENT_EDITOR_ATTR)).toBe(true);
  });

  it('sends a published edit to the thread route with the Submit button', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { commentId: 'C1', editThreadId: 'T1', text: 'edited' });
    await mount();
    expect(primary().textContent).toBe('Submit');
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(updateThreadComment).toHaveBeenCalledWith(1, 'T1', 'C1', { body: 'edited' }));
    expect(updateComment).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(useAppStore.getState().commentDraft).toBeNull());
  });

  it('keeps a pending edit on PATCH /comments with "Submit"', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { commentId: 'P1', text: 'edited' });
    await mount();
    expect(primary().textContent).toBe('Submit');
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(updateComment).toHaveBeenCalledWith(1, 'P1', { body: 'edited' }));
    expect(updateThreadComment).not.toHaveBeenCalled();
  });
});

describe('CommentEditor with a file draft (Issue #801)', () => {
  it('posts only { path, subject, body }, then closes the draft without touching the card tabs', async () => {
    const setCardTab = vi.fn();
    useAppStore.setState({ setCardTab });
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('about the file');
    await mount({ position: 'File', bare: true, side: undefined, placement: undefined, rows: undefined });
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(addComment).toHaveBeenCalledTimes(1));
    const body = addComment.mock.calls[0]![1];
    expect(body).toEqual({ path: 'a.go', subject: 'file', body: 'about the file' });
    expect(Object.keys(body).sort()).toEqual(['body', 'path', 'subject']);
    await vi.waitFor(() => expect(useAppStore.getState().commentDraft).toBeNull());
    expect(setCardTab).not.toHaveBeenCalled();
  });

  it('routes an edit of a file thread comment to updateComment, and a reply to addReply', async () => {
    useAppStore.getState().openFileCommentDraft('a.go', { commentId: 'P1', text: 'edited' });
    await mount({ bare: true });
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(updateComment).toHaveBeenCalledWith(1, 'P1', { body: 'edited' }));
    await vi.waitFor(() => expect(useAppStore.getState().commentDraft).toBeNull());

    useAppStore.getState().openFileReplyDraft('T1', 'a.go');
    useAppStore.getState().setCommentDraftText('reply');
    await mount({ bare: true });
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(addReply).toHaveBeenCalledWith(1, 'T1', { body: 'reply' }));
    expect(addComment).not.toHaveBeenCalled();
  });

  it('words a held head as Refresh to comment for a line draft (#1417)', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'text', mode: 'comment' });
    await mount({ modes: { comment: false, question: true, held: true } });
    expect(container.textContent).toContain('The pull request has new commits. Refresh to comment. Switch to');
    expect(container.textContent).not.toContain('Comments are unavailable');
    expect(primary().disabled).toBe(true);
  });

  it('words a held head for a NEW file draft too (#1417)', async () => {
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('text');
    await mount({ bare: true, modes: { comment: false, question: false, held: true } });
    expect(container.textContent).toContain('Refresh to comment, or close this draft.');
    expect(container.textContent).not.toContain('Comments are unavailable');
  });

  it('shows the head-moved line for a 409 on a new comment, and the server text for other failures (#1417)', async () => {
    useAppStore.getState().openCommentDraft('a.go', 'right', 3, { text: 'text', mode: 'comment' });
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await mount({}, client);
    addComment.mockRejectedValueOnce(new ApiError(409, 'head moved on the server'));
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain('The pull request has new commits. Refresh to comment.'));
    expect(container.textContent).not.toContain('head moved on the server');
    // The session is refetched, so a hold the poller wrote shows as held.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: keys.session(1), exact: true });
    addComment.mockRejectedValueOnce(new ApiError(500, 'boom'));
    await act(async () => {
      primary().click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain('boom'));
    expect(container.textContent).not.toContain('Refresh to comment');
  });

  it('blocks a NEW file draft before sending while comments are unavailable', async () => {
    useAppStore.getState().openFileCommentDraft('a.go');
    useAppStore.getState().setCommentDraftText('text');
    await mount({ bare: true, modes: { comment: false, question: false, held: false } });
    expect(primary().disabled).toBe(true);
    expect(container.textContent).toContain('Comments are unavailable right now');
    await act(async () => {
      primary().click();
    });
    expect(addComment).not.toHaveBeenCalled();
  });
});
