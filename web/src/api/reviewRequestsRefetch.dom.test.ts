// @vitest-environment happy-dom
//
// `useReviewRequests`' refetch (docs/design.md §45 「取り直すタイミング」): a plain
// `GET /api/review-requests` every 30 seconds, `?refresh=1` when the window gains focus and when
// `refreshReviewRequests` is called (the dialog opening), and no `refresh` for an invalidate.
// Fake timers drive react-query's interval.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  keys,
  refreshReviewRequests,
  resetReviewRequestsRefreshForTest,
  REVIEW_REQUESTS_FOCUS_REFRESH_MIN_MS,
  REVIEW_REQUESTS_INTERVAL_MS,
  useReviewRequests,
} from './queries';
import { ApiError } from './client';
import type { ReviewRequestsResponse } from './types';

const apiGet = vi.fn<(path: string, signal?: AbortSignal) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string, signal?: AbortSignal) => apiGet(path, signal),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const response = (total: number): ReviewRequestsResponse => ({ items: [], total });
const paths = () => apiGet.mock.calls.map((c) => c[0]);

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const data = () => qc.getQueryData<ReviewRequestsResponse>(keys.reviewRequests());

function Harness() {
  useReviewRequests();
  return null;
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const flush = () => advance(0);

beforeEach(async () => {
  // Fakes `performance` too (the focus throttle's clock) in vitest's defaults.
  vi.useFakeTimers();
  resetReviewRequestsRefreshForTest();
  apiGet.mockReset();
  apiGet.mockResolvedValue(response(1));
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness))));
  await flush();
  apiGet.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('useReviewRequests refetch', () => {
  it('reads the server every 30 seconds, without refresh', async () => {
    expect(REVIEW_REQUESTS_INTERVAL_MS).toBe(30_000);
    await advance(29_000);
    expect(paths()).toEqual([]);
    await advance(1_000);
    expect(paths()).toEqual(['/api/review-requests']);
    await advance(30_000);
    expect(paths()).toEqual(['/api/review-requests', '/api/review-requests']);
  });

  const focus = () => act(async () => void window.dispatchEvent(new Event('focus')));

  it('asks for refresh=1 on every window focus, at least 15 seconds apart', async () => {
    expect(REVIEW_REQUESTS_FOCUS_REFRESH_MIN_MS).toBe(15_000);
    await focus();
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1']);
    // Within 15 seconds: skipped.
    await advance(10_000);
    await focus();
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1']);
    // 15 seconds after the first: refreshes again (the second focus did not move the clock).
    await advance(5_000);
    await focus();
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1', '/api/review-requests?refresh=1']);
  });

  it('also refreshes when the page becomes visible, but not when it becomes hidden', async () => {
    const state = vi.spyOn(document, 'visibilityState', 'get');
    state.mockReturnValue('hidden');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(paths()).toEqual([]);
    state.mockReturnValue('visible');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1']);
    state.mockRestore();
  });

  it('opening the dialog refreshes even right after a focus refresh', async () => {
    await focus();
    await flush();
    await act(async () => refreshReviewRequests(qc));
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1', '/api/review-requests?refresh=1']);
  });

  it('asks for refresh=1 when the dialog opens (refreshReviewRequests)', async () => {
    await act(async () => refreshReviewRequests(qc));
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1']);
  });

  it('keeps a refresh already in flight instead of restarting it', async () => {
    let finish!: (v: unknown) => void;
    apiGet.mockReturnValueOnce(new Promise((r) => (finish = r)));
    await act(async () => refreshReviewRequests(qc));
    await act(async () => refreshReviewRequests(qc));
    await focus();
    // A poll tick joins it too.
    await advance(30_000);
    expect(paths()).toEqual(['/api/review-requests?refresh=1']);
    await act(async () => finish(response(7)));
    await flush();
    expect(data()?.total).toBe(7);
  });

  it('does not let a plain fetch already in flight overwrite the refresh', async () => {
    let finishPlain!: (v: unknown) => void;
    apiGet.mockReturnValueOnce(new Promise((r) => (finishPlain = r)));
    await advance(30_000);
    expect(paths()).toEqual(['/api/review-requests']);
    apiGet.mockResolvedValueOnce(response(5));
    await act(async () => refreshReviewRequests(qc));
    await flush();
    expect(paths()).toEqual(['/api/review-requests', '/api/review-requests?refresh=1']);
    // The plain answer is the older, cached one: it lands late and is dropped.
    await act(async () => finishPlain(response(2)));
    await flush();
    expect(data()?.total).toBe(5);
  });

  it('refetches an invalidate without refresh', async () => {
    await act(async () => void qc.invalidateQueries({ queryKey: keys.reviewRequests() }));
    await flush();
    expect(paths()).toEqual(['/api/review-requests']);
  });

  it('keeps the refresh owed when an in-flight one is cancelled by an invalidate', async () => {
    apiGet.mockImplementationOnce((_p, signal) => new Promise((_, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))));
    await act(async () => refreshReviewRequests(qc));
    await flush();
    await act(async () => void qc.invalidateQueries({ queryKey: keys.reviewRequests() }));
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1', '/api/review-requests?refresh=1']);
    // Paid: the next poll is plain.
    await advance(30_000);
    expect(paths().at(-1)).toBe('/api/review-requests');
  });

  it('keeps the refresh owed when cancelQueries (a Dismiss) cancels it', async () => {
    apiGet.mockImplementationOnce((_p, signal) => new Promise((_, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))));
    await act(async () => refreshReviewRequests(qc));
    await flush();
    await act(async () => void qc.cancelQueries({ queryKey: keys.reviewRequests() }));
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1']);
    await act(async () => void qc.invalidateQueries({ queryKey: keys.reviewRequests() }));
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1', '/api/review-requests?refresh=1']);
  });

  it('refreshes after a first fetch that was still plain when the refresh was asked for', async () => {
    // Remount with no data and a first fetch in flight.
    act(() => root.unmount());
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiGet.mockClear();
    let finish!: (v: unknown) => void;
    apiGet.mockReturnValueOnce(new Promise((r) => (finish = r)));
    root = createRoot(container);
    await act(async () => root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness))));
    await act(async () => refreshReviewRequests(qc));
    expect(paths()).toEqual(['/api/review-requests']);
    await act(async () => finish(response(1)));
    await flush();
    expect(paths()).toEqual(['/api/review-requests', '/api/review-requests?refresh=1']);
  });

  it('keeps the last data and stops owing the refresh when refresh=1 fails', async () => {
    apiGet.mockRejectedValueOnce(new ApiError(502, 'github down'));
    await act(async () => refreshReviewRequests(qc));
    await flush();
    expect(data()?.total).toBe(1);
    await advance(30_000);
    expect(paths()).toEqual(['/api/review-requests?refresh=1', '/api/review-requests']);
  });

  it('does not let an aborted older refresh settle the newer one (fetch sequence)', async () => {
    const rejectors: Array<(e: Error) => void> = [];
    const resolvers: Array<(v: unknown) => void> = [];
    // Both refreshes hang; the first one ignores its abort until it is rejected by hand.
    apiGet.mockImplementation(
      () => new Promise((res, rej) => { resolvers.push(res); rejectors.push(rej); }),
    );
    await act(async () => refreshReviewRequests(qc));
    await flush();
    await act(async () => void qc.invalidateQueries({ queryKey: keys.reviewRequests() }));
    await flush();
    expect(paths()).toEqual(['/api/review-requests?refresh=1', '/api/review-requests?refresh=1']);
    // R1's late rejection, then a third request for a refresh: R2 is still in flight and is kept.
    await act(async () => rejectors[0](new Error('aborted')));
    await flush();
    await act(async () => refreshReviewRequests(qc));
    await flush();
    expect(paths()).toHaveLength(2);
    apiGet.mockResolvedValue(response(3));
    await act(async () => resolvers[1](response(3)));
    await flush();
    await advance(30_000);
    expect(paths().at(-1)).toBe('/api/review-requests');
  });
});
