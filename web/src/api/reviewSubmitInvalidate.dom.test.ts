// @vitest-environment happy-dom
//
// `useSubmitReview` (Issue #797, docs/design.md §34 「取り直すタイミング（web）」):
// a successful submit invalidates the review-request list and the picker of
// the session's repo only — the server does the removal, the web never edits.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys, useSubmitReview } from './queries';
import type { SessionRecord } from './types';

const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let review: ReturnType<typeof useSubmitReview>;

function Harness() {
  const r = useSubmitReview();
  useEffect(() => {
    review = r;
  });
  return null;
}

const session = (id: number, repo_id: number) => ({ id, repo_id }) as unknown as SessionRecord;
const isInvalidated = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;

beforeEach(async () => {
  apiPost.mockReset().mockResolvedValue({});
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(keys.reviewRequests(), { items: [], total: 0 });
  qc.setQueryData(keys.pullRequestPicker(1), {});
  qc.setQueryData(keys.pullRequestPicker(2), {});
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

const submit = () =>
  act(async () => {
    await review.mutateAsync({ sessionId: 7, event: 'comment', body: 'x' });
  });

describe('useSubmitReview invalidation (Issue #797)', () => {
  it('invalidates the review requests and only the session repo picker', async () => {
    qc.setQueryData(keys.session(7), session(7, 1));
    await submit();
    expect(isInvalidated(keys.reviewRequests())).toBe(true);
    expect(isInvalidated(keys.pullRequestPicker(1))).toBe(true);
    expect(isInvalidated(keys.pullRequestPicker(2))).toBe(false);
  });

  it('falls back to the sessions list for the repo', async () => {
    qc.setQueryData(keys.sessions(), [session(7, 2)]);
    await submit();
    expect(isInvalidated(keys.pullRequestPicker(2))).toBe(true);
    expect(isInvalidated(keys.pullRequestPicker(1))).toBe(false);
  });

  it('invalidates every picker when the repo is unknown', async () => {
    await submit();
    expect(isInvalidated(keys.reviewRequests())).toBe(true);
    expect(isInvalidated(keys.pullRequestPicker(1))).toBe(true);
    expect(isInvalidated(keys.pullRequestPicker(2))).toBe(true);
  });

  it('invalidates the threads, so the New boundary is read again (Issue #807)', async () => {
    qc.setQueryData(keys.threads(7), { head_sha: 'h', last_review_at: null, threads: [], poll_interval_secs: 0 });
    qc.setQueryData(keys.threads(8), { head_sha: 'h', last_review_at: null, threads: [], poll_interval_secs: 0 });
    await submit();
    expect(isInvalidated(keys.threads(7))).toBe(true);
    expect(isInvalidated(keys.threads(8))).toBe(false);
  });

  it('invalidates the session’s reviewers, so the viewer’s own row is read again (Issue #840)', async () => {
    qc.setQueryData(keys.reviewers(7), { reviewers: [], viewer_can_request: true, author_login: null });
    qc.setQueryData(keys.reviewers(8), { reviewers: [], viewer_can_request: true, author_login: null });
    await submit();
    expect(isInvalidated(keys.reviewers(7))).toBe(true);
    expect(isInvalidated(keys.reviewers(8))).toBe(false);
  });
});
