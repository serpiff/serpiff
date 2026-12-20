// @vitest-environment happy-dom
//
// Polling for other people's comments (Issue #44, docs/design.md §16 "他人のコメントの自動取得"):
// `useThreadsPolling` (its own timer, writes only when the head matches and nothing else wrote)
// and `useConversation`'s `poll` (one owner, a `refetchInterval`). Fake timers drive both.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Fragment, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { keys, useConversation, useThreadsPolling } from './queries';
import type { ConversationInfo, SessionInfo, ThreadsInfo } from './types';
import { apiErrorWithCode } from './apiErrorWithCode';

const getThreads = vi.fn<(id: number) => Promise<ThreadsInfo>>();
const getConversation = vi.fn<(id: number) => Promise<ConversationInfo>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  getThreads: (id: number) => getThreads(id),
  getConversation: (id: number) => getConversation(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

const threadsInfo = (head: string, poll: number, marker = 0): ThreadsInfo =>
  ({
    head_sha: head,
    threads: [],
    poll_interval_secs: poll,
    marker,
  }) as unknown as ThreadsInfo;
const conversationInfo = (poll: number): ConversationInfo => ({ poll_interval_secs: poll }) as unknown as ConversationInfo;
const session = (over: Partial<SessionInfo> = {}) =>
  ({
    id: 7,
    head_sha: HEAD,
    remote_head: null,
    ...over,
  }) as unknown as SessionInfo;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let enabled = true;
let sessionId = 7;
let convId = 7;

function ThreadsHarness() {
  useThreadsPolling(sessionId, enabled);
  return null;
}

function ConversationObserver({ poll }: { poll: boolean }) {
  useConversation(convId, true, poll);
  return null;
}

function ConversationHarness({ polls }: { polls: boolean[] }) {
  return createElement(
    Fragment,
    null,
    polls.map((p, i) => createElement(ConversationObserver, { key: i, poll: p })),
  );
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  getThreads.mockReset();
  getConversation.mockReset();
  enabled = true;
  sessionId = 7;
  convId = 7;
  setVisibility('visible');
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mountThreads(data: ThreadsInfo | undefined = threadsInfo(HEAD, 30), sess: SessionInfo | undefined = session()) {
  if (sess) qc.setQueryData(keys.session(7), sess);
  if (data) qc.setQueryData(keys.threads(7), data);
  await rerenderThreads();
}

async function rerenderThreads() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ThreadsHarness)));
  });
}

const cachedMarker = () =>
  (
    qc.getQueryData<ThreadsInfo>(keys.threads(7)) as unknown as {
      marker: number;
    }
  ).marker;

describe('useThreadsPolling', () => {
  it('re-reads every poll_interval_secs and writes the whole response', async () => {
    getThreads.mockResolvedValue(threadsInfo(HEAD, 30, 1));
    await mountThreads();
    await advance(29_000);
    expect(getThreads).not.toHaveBeenCalled();
    await advance(2_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    expect(cachedMarker()).toBe(1);
    expect(qc.getQueryData<ThreadsInfo>(keys.threads(7))?.poll_interval_secs).toBe(30);
    await advance(30_000);
    expect(getThreads).toHaveBeenCalledTimes(2);
  });

  it('throws away a response for another head', async () => {
    getThreads.mockResolvedValue(threadsInfo(OTHER, 30, 1));
    await mountThreads();
    await advance(31_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    expect(cachedMarker()).toBe(0);
  });

  it('does not fetch while remote_head is held', async () => {
    getThreads.mockResolvedValue(threadsInfo(HEAD, 30, 1));
    await mountThreads(undefined, session({ remote_head: OTHER }));
    qc.setQueryData(keys.threads(7), threadsInfo(HEAD, 30));
    await advance(120_000);
    expect(getThreads).not.toHaveBeenCalled();
  });

  it('does not write when the cache was updated while it was fetching', async () => {
    let resolve!: (v: ThreadsInfo) => void;
    getThreads.mockReturnValue(new Promise((r) => (resolve = r)));
    await mountThreads();
    await advance(31_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    await advance(1_000);
    act(() => void qc.setQueryData(keys.threads(7), threadsInfo(HEAD, 30, 2)));
    await act(async () => resolve(threadsInfo(HEAD, 30, 1)));
    expect(cachedMarker()).toBe(2);
  });

  it('does not write after it unmounted', async () => {
    let resolve!: (v: ThreadsInfo) => void;
    getThreads.mockReturnValue(new Promise((r) => (resolve = r)));
    await mountThreads();
    await advance(31_000);
    act(() => root.unmount());
    root = createRoot(container);
    await act(async () => resolve(threadsInfo(HEAD, 30, 1)));
    expect(cachedMarker()).toBe(0);
  });

  it('does not write an old response after sessionId changed while waiting', async () => {
    let resolve!: (v: ThreadsInfo) => void;
    getThreads.mockReturnValue(new Promise((r) => (resolve = r)));
    await mountThreads();
    await advance(31_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    sessionId = 8;
    await rerenderThreads();
    await act(async () => resolve(threadsInfo(HEAD, 30, 1)));
    expect(cachedMarker()).toBe(0);
  });

  it('does not fetch while another fetch of the threads is running', async () => {
    getThreads.mockResolvedValue(threadsInfo(HEAD, 30, 1));
    await mountThreads();
    void qc.fetchQuery({ queryKey: keys.threads(7), queryFn: () => new Promise<ThreadsInfo>(() => {}), staleTime: 0 });
    await advance(120_000);
    expect(getThreads).not.toHaveBeenCalled();
  });

  it('re-arms the timer when poll_interval_secs changes', async () => {
    getThreads.mockResolvedValue(threadsInfo(HEAD, 10, 1));
    await mountThreads();
    await advance(31_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    await advance(10_000);
    expect(getThreads).toHaveBeenCalledTimes(2);
    await advance(10_000);
    expect(getThreads).toHaveBeenCalledTimes(3);
  });

  it('starts again when the session is selected again after a 401 stopped it (A -> B -> A)', async () => {
    getThreads.mockRejectedValueOnce(new ApiError(401, 'denied'));
    await mountThreads();
    await advance(31_000);
    await advance(100_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    qc.setQueryData(keys.session(8), session({ id: 8 } as Partial<SessionInfo>));
    sessionId = 8;
    await rerenderThreads();
    sessionId = 7;
    getThreads.mockResolvedValue(threadsInfo(HEAD, 30, 1));
    await rerenderThreads();
    await advance(31_000);
    expect(getThreads).toHaveBeenCalledTimes(2);
    expect(cachedMarker()).toBe(1);
  });

  it.each([401, 403])('stops after a %i, silently, and resumes once the cache is written again', async (status) => {
    getThreads.mockRejectedValueOnce(new ApiError(status, 'denied'));
    await mountThreads();
    await advance(31_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    await advance(300_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
    expect(qc.getQueryState(keys.threads(7))?.status).toBe('success');
    getThreads.mockResolvedValue(threadsInfo(HEAD, 30, 1));
    act(() => void qc.setQueryData(keys.threads(7), threadsInfo(HEAD, 30, 3)));
    await advance(31_000);
    expect(getThreads).toHaveBeenCalledTimes(2);
    expect(cachedMarker()).toBe(1);
  });

  it.each([
    ['a 5xx', new ApiError(500, 'boom')],
    ['a rate limit', apiErrorWithCode(403, 'API rate limit exceeded', 'rate_limited')],
    ['a network error', new TypeError('Failed to fetch')],
  ])('keeps going after %s', async (_name, err) => {
    getThreads.mockRejectedValue(err);
    await mountThreads();
    await advance(31_000);
    await advance(30_000);
    expect(getThreads).toHaveBeenCalledTimes(2);
    expect(qc.getQueryState(keys.threads(7))?.status).toBe('success');
  });

  it('skips ticks while the page is hidden', async () => {
    getThreads.mockResolvedValue(threadsInfo(HEAD, 30, 1));
    setVisibility('hidden');
    await mountThreads();
    await advance(120_000);
    expect(getThreads).not.toHaveBeenCalled();
    setVisibility('visible');
    await advance(30_000);
    expect(getThreads).toHaveBeenCalledTimes(1);
  });

  it('does not poll with a zero interval, without poll_interval_secs, without data, or when disabled', async () => {
    getThreads.mockResolvedValue(threadsInfo(HEAD, 30, 1));
    await mountThreads(threadsInfo(HEAD, 0));
    await advance(600_000);
    qc.setQueryData(keys.threads(7), { head_sha: HEAD, threads: [] });
    await advance(600_000);
    qc.removeQueries({ queryKey: keys.threads(7) });
    await advance(600_000);
    qc.setQueryData(keys.threads(7), threadsInfo(HEAD, 30));
    enabled = false;
    await rerenderThreads();
    await advance(600_000);
    expect(getThreads).not.toHaveBeenCalled();
  });
});

describe('useConversation polling', () => {
  async function mountConversation(polls: boolean[]) {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(ConversationHarness, { polls })));
    });
    await advance(0);
  }

  it('only the owner holds the timer, even when other observers mount later', async () => {
    getConversation.mockResolvedValue(conversationInfo(30));
    await mountConversation([true]);
    expect(getConversation).toHaveBeenCalledTimes(1);
    await advance(10_000);
    await mountConversation([true, false]);
    await advance(10_000);
    await mountConversation([true, false, false]);
    expect(getConversation).toHaveBeenCalledTimes(1);
    await advance(11_000);
    expect(getConversation).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(getConversation).toHaveBeenCalledTimes(3);
  });

  it('starts again when the session is selected again after a 401 stopped it (A -> B -> A)', async () => {
    getConversation.mockImplementation(async (id) => (id === 7 ? conversationInfo(30) : conversationInfo(0)));
    await mountConversation([true]);
    getConversation.mockRejectedValueOnce(new ApiError(401, 'denied'));
    await advance(31_000);
    expect(getConversation).toHaveBeenCalledTimes(2);
    await advance(200_000);
    expect(getConversation).toHaveBeenCalledTimes(2);
    convId = 8;
    await mountConversation([true]);
    convId = 7;
    await mountConversation([true]);
    // The 401 left the query invalidated, so selecting it again re-reads it (refetch on mount);
    // the success of that read is what resumes the timer.
    expect(getConversation).toHaveBeenLastCalledWith(7);
    const before = getConversation.mock.calls.length;
    await advance(31_000);
    expect(getConversation.mock.calls.length).toBe(before + 1);
  });

  it('does not refetch without an owner', async () => {
    getConversation.mockResolvedValue(conversationInfo(30));
    await mountConversation([false, false]);
    await advance(300_000);
    expect(getConversation).toHaveBeenCalledTimes(1);
  });

  it('does not refetch with a zero interval', async () => {
    getConversation.mockResolvedValue(conversationInfo(0));
    await mountConversation([true]);
    await advance(300_000);
    expect(getConversation).toHaveBeenCalledTimes(1);
  });

  it('keeps the old data through a failed refetch, stops at 401 and keeps going after a 5xx', async () => {
    getConversation.mockResolvedValueOnce(conversationInfo(30)).mockRejectedValueOnce(new ApiError(500, 'boom'));
    await mountConversation([true]);
    await advance(31_000);
    expect(qc.getQueryData(keys.conversation(7))).toBeDefined();
    getConversation.mockRejectedValue(new ApiError(401, 'denied'));
    await advance(30_000);
    expect(getConversation).toHaveBeenCalledTimes(3);
    await advance(300_000);
    expect(getConversation).toHaveBeenCalledTimes(3);
    expect(qc.getQueryData(keys.conversation(7))).toBeDefined();
  });
});
