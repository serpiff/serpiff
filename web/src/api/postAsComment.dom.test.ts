// @vitest-environment happy-dom
//
// A comment sent from a draft made by a question card's `Post as comment` deletes that question thread
// (Issue #1007, docs/design.md §41 "行コメントにする").

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { cardTabKey } from '../lib/questions';
import { ApiError } from './client';
import { useAppStore } from '../store';
import { useAddComment } from './queries';

const addComment = vi.fn<() => Promise<unknown>>();
const deleteQuestionThread = vi.fn<(id: number, threadId: number) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  addComment: () => addComment(),
  deleteQuestionThread: (id: number, threadId: number) => deleteQuestionThread(id, threadId),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function send(draftFrom: number | undefined, whileSending?: () => void) {
  const qc = new QueryClient();
  useAppStore.setState({ cardTabs: {}, toasts: [], selectedSessionId: 1 });
  useAppStore.getState().closeCommentDraft();
  useAppStore.getState().openCommentDraft('a.go', 'right', 14, { text: '[memo] x', ...(draftFrom !== undefined ? { fromQuestionThreadId: draftFrom } : {}) });
  useAppStore.getState().setCardTab(cardTabKey('a.go', 'right', 14), 'comment');
  const holder: { m?: ReturnType<typeof useAddComment> } = {};
  function Probe() {
    const m = useAddComment(1);
    useEffect(() => {
      holder.m = m;
    });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe)));
  });
  await act(async () => {
    // What `CommentEditor.submit` sends: the question is read from the draft at that moment.
    const body = { subject: 'line', path: 'a.go', side: 'right', line: 14, body: 'x', fromQuestionThreadId: draftFrom } as never;
    if (whileSending) addComment.mockImplementationOnce(() => { whileSending(); return Promise.resolve({ id: 'C9' }); });
    await holder.m!.mutateAsync(body).catch(() => undefined);
  });
  act(() => root.unmount());
}

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  addComment.mockReset().mockResolvedValue({ id: 'C9' });
  deleteQuestionThread.mockReset().mockResolvedValue(undefined);
});

describe('a comment posted from a question', () => {
  it('deletes the question after the send, and stays on Comments', async () => {
    await send(5);
    expect(deleteQuestionThread).toHaveBeenCalledWith(1, 5);
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(useAppStore.getState().cardTabs[cardTabKey('a.go', 'right', 14)]?.tab).toBe('comment');
  });

  it('keeps the question when the send fails, and the draft', async () => {
    addComment.mockRejectedValue(new Error('nope'));
    await send(5);
    expect(deleteQuestionThread).not.toHaveBeenCalled();
    expect(useAppStore.getState().commentDraft?.fromQuestionThreadId).toBe(5);
  });

  it('tells when only the delete failed', async () => {
    deleteQuestionThread.mockRejectedValue(new Error('gone wrong'));
    await send(5);
    await vi.waitFor(() =>
      expect(useAppStore.getState().toasts.map((t) => t.text)).toEqual(['Posted the comment, but failed to remove the question: gone wrong']),
    );
    expect(useAppStore.getState().commentDraft).toBeNull();
  });

  it('deletes the question the send was made with when the draft is closed and reopened meanwhile', async () => {
    await send(5, () => {
      useAppStore.getState().closeCommentDraft();
      useAppStore.getState().openCommentDraft('b.go', 'right', 3, { text: 'other' });
    });
    expect(deleteQuestionThread).toHaveBeenCalledWith(1, 5);
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'b.go', text: 'other' });
  });

  it('does not delete a question whose Post replaced the draft meanwhile', async () => {
    await send(5, () => {
      useAppStore.getState().closeCommentDraft();
      useAppStore.getState().openCommentDraft('b.go', 'right', 3, { text: '[memo] other', fromQuestionThreadId: 6 });
    });
    expect(deleteQuestionThread).toHaveBeenCalledTimes(1);
    expect(deleteQuestionThread).toHaveBeenCalledWith(1, 5);
    expect(useAppStore.getState().commentDraft?.fromQuestionThreadId).toBe(6);
  });

  it('keeps the follow-up text when the delete fails, drops it when it succeeds, and stays quiet on a 404', async () => {
    useAppStore.setState({ followUpDrafts: { 5: 'asking more' } });
    deleteQuestionThread.mockRejectedValue(new Error('x'));
    await send(5);
    await vi.waitFor(() => expect(useAppStore.getState().toasts).toHaveLength(1));
    expect(useAppStore.getState().followUpDrafts[5]).toBe('asking more');
    deleteQuestionThread.mockRejectedValue(new ApiError(404, 'gone'));
    await send(5);
    await new Promise((r) => setTimeout(r, 0));
    expect(useAppStore.getState().toasts).toEqual([]);
    deleteQuestionThread.mockResolvedValue(undefined);
    await send(5);
    await vi.waitFor(() => expect(useAppStore.getState().followUpDrafts[5]).toBeUndefined());
  });

  it('deletes nothing for an ordinary draft', async () => {
    await send(undefined);
    expect(deleteQuestionThread).not.toHaveBeenCalled();
  });
});
