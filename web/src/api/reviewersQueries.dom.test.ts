// @vitest-environment happy-dom
//
// The Reviewers queries (Issue #840, docs/design.md §43 「取り直し」): the timed re-read follows the
// response's `poll_interval_secs` and stops on a 401 / 403 (a rate limit goes on); a manual Refresh
// re-reads the list; the viewer's own POST / DELETE write the answer in (with the interval),
// cancel an older read, and drop the cached candidates.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { keys, useRefresh, useRemoveReviewRequests, useRequestReviewers, useReviewers } from './queries';
import type { RequestedReviewersInfo, ReviewersBody, ReviewersInfo } from './types';
import { apiErrorWithCode } from './apiErrorWithCode';

const apiPost = vi.fn<(path: string) => Promise<unknown>>();
const getReviewers = vi.fn<(id: number) => Promise<ReviewersInfo>>();
const requestReviewers = vi.fn<(id: number, body: ReviewersBody) => Promise<RequestedReviewersInfo>>();
const removeReviewRequests = vi.fn<(id: number, body: ReviewersBody) => Promise<ReviewersInfo>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiPost: (path: string) => apiPost(path),
  getReviewers: (id: number) => getReviewers(id),
  requestReviewers: (id: number, body: ReviewersBody) => requestReviewers(id, body),
  removeReviewRequests: (id: number, body: ReviewersBody) => removeReviewRequests(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (poll: number, logins: string[] = []): ReviewersInfo => ({
  reviewers: logins.map((login) => ({ kind: 'user', login, name: null, avatar_url: null, state: 'awaiting', as_code_owner: false, is_viewer: false })),
  viewer_can_request: true,
  author_login: 'al',
  poll_interval_secs: poll,
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let refresh: ReturnType<typeof useRefresh>;
let request: ReturnType<typeof useRequestReviewers>;
let remove: ReturnType<typeof useRemoveReviewRequests>;

function Harness() {
  useReviewers(7, true);
  const a = useRefresh(7);
  const b = useRequestReviewers(7);
  const c = useRemoveReviewRequests(7);
  useEffect(() => {
    refresh = a;
    request = b;
    remove = c;
  });
  return null;
}

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
/** What the observer's `refetchInterval` says for the query as it is now. */
function interval(): number | false | undefined {
  const query = qc.getQueryCache().find({ queryKey: keys.reviewers(7) })!;
  const fn = query.observers[0].options.refetchInterval as (q: Query) => number | false | undefined;
  return fn(query);
}

beforeEach(async () => {
  apiPost.mockReset().mockResolvedValue({});
  getReviewers.mockReset().mockResolvedValue(info(45));
  requestReviewers.mockReset();
  removeReviewRequests.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useReviewers polling', () => {
  it('re-reads every poll_interval_secs of the response', () => {
    expect(interval()).toBe(45_000);
  });

  it('does not poll when the interval is 0', async () => {
    getReviewers.mockResolvedValue(info(0));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.reviewers(7) });
    });
    expect(interval()).toBe(false);
  });

  it('stops after a 401 or a permission 403', async () => {
    for (const status of [401, 403]) {
      getReviewers.mockRejectedValue(new ApiError(status, 'Resource not accessible'));
      await act(async () => {
        await qc.refetchQueries({ queryKey: keys.reviewers(7) });
      });
      expect(interval()).toBe(false);
    }
  });

  it('goes on after a rate-limit 403 or a 502', async () => {
    getReviewers.mockRejectedValue(apiErrorWithCode(403, 'API rate limit exceeded', 'rate_limited'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.reviewers(7) });
    });
    expect(interval()).toBe(45_000);
    getReviewers.mockRejectedValue(new ApiError(502, 'bad gateway'));
    await act(async () => {
      await qc.refetchQueries({ queryKey: keys.reviewers(7) });
    });
    expect(interval()).toBe(45_000);
  });
});

describe('Refresh and the viewer’s own changes', () => {
  it('a manual Refresh reads the list again', async () => {
    getReviewers.mockResolvedValue(info(45, ['new-one']));
    await act(async () => {
      await refresh.mutateAsync();
    });
    await settle();
    expect(qc.getQueryData<ReviewersInfo>(keys.reviewers(7))!.reviewers.map((r) => r.login)).toEqual(['new-one']);
  });

  it('POST writes the answer with its interval, and drops the cached candidates (not another session’s)', async () => {
    qc.setQueryData(keys.reviewerCandidates(7, ''), { items: [] });
    qc.setQueryData(keys.reviewerCandidates(8, ''), { items: [] });
    requestReviewers.mockResolvedValue({ ...info(30, ['bob']), not_added: [] });
    await act(async () => {
      await request.mutateAsync({ users: ['bob'], teams: [] });
    });
    const cached = qc.getQueryData<ReviewersInfo>(keys.reviewers(7))!;
    expect(cached.reviewers.map((r) => r.login)).toEqual(['bob']);
    expect(cached.poll_interval_secs).toBe(30);
    expect('not_added' in cached).toBe(false);
    expect(qc.getQueryState(keys.reviewerCandidates(7, ''))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.reviewerCandidates(8, ''))?.isInvalidated).toBe(false);
  });

  it('DELETE drops the cached candidates too', async () => {
    qc.setQueryData(keys.reviewerCandidates(7, 'x'), { items: [] });
    removeReviewRequests.mockResolvedValue(info(45));
    await act(async () => {
      await remove.mutateAsync({ users: ['bob'], teams: [] });
    });
    expect(qc.getQueryState(keys.reviewerCandidates(7, 'x'))?.isInvalidated).toBe(true);
  });

  it('a failed POST / DELETE reads the list again, since the cancel dropped the read in flight', async () => {
    removeReviewRequests.mockRejectedValue(new ApiError(502, 'down'));
    const reads = getReviewers.mock.calls.length;
    await act(async () => {
      await remove.mutateAsync({ users: ['bob'], teams: [] }).catch(() => undefined);
    });
    await settle();
    expect(getReviewers.mock.calls.length).toBe(reads + 1);
  });

  it('cancels a read in flight before it sends, so an older list does not land over the answer', async () => {
    const cancel = vi.spyOn(qc, 'cancelQueries');
    removeReviewRequests.mockResolvedValue(info(45));
    await act(async () => {
      await remove.mutateAsync({ users: ['bob'], teams: [] });
    });
    expect(cancel).toHaveBeenCalledWith({ queryKey: keys.reviewers(7) });
  });
});
