// @vitest-environment happy-dom
//
// Issue #233 (docs/design.md §16 "本文の空白"): `useAddConversationComment` and
// `useSubmitReview` send the body as received (no trim), and clear the stored
// draft only when it is exactly what was sent. The fetch wrappers are mocked.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAddConversationComment, useSubmitReview } from './queries';
import { useAppStore } from '../store';

const postConversationComment = vi.fn<(id: number, body: { body: string }) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  postConversationComment: (id: number, body: { body: string }) => postConversationComment(id, body),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let conv: ReturnType<typeof useAddConversationComment>;
let review: ReturnType<typeof useSubmitReview>;

function Harness() {
  const c = useAddConversationComment(7);
  const r = useSubmitReview();
  useEffect(() => {
    conv = c;
    review = r;
  });
  return null;
}

beforeEach(async () => {
  postConversationComment.mockReset().mockResolvedValue({ id: 'c1' });
  apiPost.mockReset().mockResolvedValue({});
  useAppStore.setState({ conversationDrafts: {}, reviewDrafts: {} });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const BODY = '    code\n  ';

function deferred() {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('useAddConversationComment', () => {
  it('sends the body untrimmed and clears a draft that is exactly what was sent', async () => {
    useAppStore.getState().setConversationDraft(7, BODY);
    await act(async () => {
      await conv.mutateAsync({ body: BODY });
    });
    expect(postConversationComment).toHaveBeenCalledWith(7, { body: BODY });
    expect(useAppStore.getState().conversationDrafts[7]).toBe('');
  });

  it('keeps a draft edited while in flight, even by one space', async () => {
    const d = deferred();
    postConversationComment.mockReturnValue(d.promise);
    useAppStore.getState().setConversationDraft(7, BODY);
    let p!: Promise<unknown>;
    await act(async () => {
      p = conv.mutateAsync({ body: BODY });
    });
    useAppStore.getState().setConversationDraft(7, BODY + ' ');
    await act(async () => {
      d.resolve({ id: 'c1' });
      await p;
    });
    expect(useAppStore.getState().conversationDrafts[7]).toBe(BODY + ' ');
  });

  it('does not clear a draft that only equals the sent body after trimming', async () => {
    useAppStore.getState().setConversationDraft(7, 'hi');
    await act(async () => {
      await conv.mutateAsync({ body: '  hi  ' });
    });
    expect(useAppStore.getState().conversationDrafts[7]).toBe('hi');
  });
});

describe('useSubmitReview', () => {
  it('sends the body untrimmed and clears a draft that is exactly what was sent', async () => {
    useAppStore.getState().setReviewDraft(7, BODY);
    await act(async () => {
      await review.mutateAsync({ sessionId: 7, event: 'comment', body: BODY });
    });
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/7/review', { event: 'comment', body: BODY });
    expect(useAppStore.getState().reviewDrafts[7]).toBe('');
  });

  it('keeps a draft that differs by whitespace', async () => {
    useAppStore.getState().setReviewDraft(7, BODY + ' ');
    await act(async () => {
      await review.mutateAsync({ sessionId: 7, event: 'comment', body: BODY });
    });
    expect(useAppStore.getState().reviewDrafts[7]).toBe(BODY + ' ');
  });
});
