// @vitest-environment happy-dom
//
// Overlapping Reviewers writes (Issue #1061, docs/design.md §43 「取り直し」, §54 「変更」): a write's
// answer is the list as the server read it right after THAT write, so with two in the air no answer
// writes the cache and the last one to finish refetches; a write that ran alone replaces the cache and
// first cancels the reads in flight. The focus returns to the list when the final refetch removes the
// pressed rows.

import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RequestedReviewersInfo, Reviewer, ReviewersBody, ReviewersInfo } from '../../api/types';
import { ReviewersPanel } from './ReviewersPanel';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const getReviewers = vi.fn<() => Promise<ReviewersInfo>>();
const requestReviewers = vi.fn<(id: number, body: ReviewersBody) => Promise<RequestedReviewersInfo>>();
const removeReviewRequests = vi.fn<(id: number, body: ReviewersBody) => Promise<ReviewersInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getReviewers: () => getReviewers(),
  getReviewerCandidates: () => Promise.resolve({ items: [] }),
  requestReviewers: (id: number, body: ReviewersBody) => requestReviewers(id, body),
  removeReviewRequests: (id: number, body: ReviewersBody) => removeReviewRequests(id, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function reviewer(login: string, state: Reviewer['state'] = 'awaiting'): Reviewer {
  return { kind: 'user', login, name: login, avatar_url: null, state, as_code_owner: false, is_viewer: false };
}
function info(...logins: string[]): ReviewersInfo {
  return { reviewers: logins.map((l) => reviewer(l)), viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let unsubscribe: () => void;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
// `SidebarPanels` is the enabled observer in the app; an invalidate only refetches active queries.
async function mount(data: ReviewersInfo) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.reviewers(7), data);
  const observer = new QueryObserver(qc, { queryKey: keys.reviewers(7), queryFn: () => getReviewers(), staleTime: Infinity });
  unsubscribe = observer.subscribe(() => undefined);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ReviewersPanel, { sessionId: 7 })));
  });
  await settle();
}
const button = (login: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="Remove review request from ${login}"]`)!;
const rows = () => [...container.querySelectorAll('li')].map((li) => li.textContent?.replace(/(●|✓).*/, ''));
const press = (login: string) =>
  act(async () => {
    button(login).click();
  });

beforeEach(() => {
  getReviewers.mockReset();
  removeReviewRequests.mockReset();
  requestReviewers.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  unsubscribe();
  act(() => root.unmount());
  container.remove();
});

describe('ReviewersPanel — overlapping writes', () => {
  it('t-a: a stale answer arriving last does not stay; one GET at the end shows the truth', async () => {
    const a = deferred<ReviewersInfo>();
    const b = deferred<ReviewersInfo>();
    removeReviewRequests.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getReviewers.mockResolvedValue(info());
    await mount(info('a', 'b'));
    await press('a');
    await press('b');
    await act(async () => b.resolve(info('a')));
    await act(async () => a.resolve(info('b'))); // read right after A: B still present
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
    expect(qc.getQueryData<ReviewersInfo>(keys.reviewers(7))!.reviewers).toEqual([]);
  });

  it('t-b: a write that ran alone issues no GET and its answer replaces the cache', async () => {
    removeReviewRequests.mockResolvedValue(info('b'));
    await mount(info('a', 'b'));
    await press('a');
    await settle();
    expect(getReviewers).not.toHaveBeenCalled();
    expect(rows()).toEqual(['b']);
  });

  it('t-c: a poll in flight before a lone write does not overwrite its answer', async () => {
    const poll = deferred<ReviewersInfo>();
    getReviewers.mockReturnValue(poll.promise);
    removeReviewRequests.mockResolvedValue(info('b'));
    await mount(info('a', 'b'));
    void qc.refetchQueries({ queryKey: keys.reviewers(7) });
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    await press('a');
    await settle();
    await act(async () => poll.resolve(info('a', 'b')));
    await settle();
    expect(rows()).toEqual(['b']);
  });

  it('refetches once when a write fails while another is running', async () => {
    const a = deferred<ReviewersInfo>();
    const b = deferred<ReviewersInfo>();
    removeReviewRequests.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getReviewers.mockResolvedValue(info('a'));
    await mount(info('a', 'b'));
    await press('a');
    await press('b');
    await act(async () => a.reject(new ApiError(502, 'bad gateway')));
    await settle();
    expect(getReviewers).not.toHaveBeenCalled();
    await act(async () => b.resolve(info('a')));
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['a']);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('refetches after a lone failure too', async () => {
    removeReviewRequests.mockRejectedValue(new ApiError(502, 'bad gateway'));
    getReviewers.mockResolvedValue(info('a', 'b'));
    await mount(info('a', 'b'));
    await press('a');
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
  });

  it('returns the focus to the list when the final refetch removes both pressed rows', async () => {
    const a = deferred<ReviewersInfo>();
    const b = deferred<ReviewersInfo>();
    removeReviewRequests.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getReviewers.mockResolvedValue(info());
    await mount(info('a', 'b'));
    button('a').focus();
    await press('a');
    await press('b');
    await act(async () => a.resolve(info('b')));
    await settle();
    expect(rows()).toEqual(['a', 'b']); // nothing written yet
    expect(document.activeElement).toBe(button('a'));
    await act(async () => b.resolve(info('a')));
    await settle();
    expect(rows()).toEqual([]);
    expect(document.activeElement).toBe(container.firstElementChild);
  });

  it('same tick: resolving both at once refetches once, and the next lone write is not affected', async () => {
    const a = deferred<ReviewersInfo>();
    const b = deferred<ReviewersInfo>();
    removeReviewRequests.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getReviewers.mockResolvedValue(info('c'));
    await mount(info('a', 'b', 'c'));
    await press('a');
    await press('b');
    await act(async () => {
      a.resolve(info('b', 'c'));
      b.resolve(info('a', 'c'));
    });
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['c']);
    removeReviewRequests.mockResolvedValueOnce(info());
    await press('c');
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
  });

  it('a ↻ re-request overlapping a × is one overlap too', async () => {
    const a = deferred<ReviewersInfo>();
    const b = deferred<RequestedReviewersInfo>();
    removeReviewRequests.mockReturnValueOnce(a.promise);
    requestReviewers.mockReturnValueOnce(b.promise);
    getReviewers.mockResolvedValue(info('b'));
    await mount({ ...info('a'), reviewers: [reviewer('a'), reviewer('b', 'approved')] });
    await press('a');
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Re-request review from b"]')!.click());
    await act(async () => a.resolve(info('b')));
    await act(async () => b.resolve({ ...info('a', 'b'), not_added: [] }));
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['b']);
  });

  it('a poll that starts during a lone write and resolves after its answer does not overwrite it', async () => {
    const write = deferred<ReviewersInfo>();
    const poll = deferred<ReviewersInfo>();
    removeReviewRequests.mockReturnValue(write.promise);
    getReviewers.mockReturnValue(poll.promise);
    await mount(info('a', 'b'));
    await press('a');
    void qc.refetchQueries({ queryKey: keys.reviewers(7) });
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    await act(async () => write.resolve(info('b')));
    await settle();
    await act(async () => poll.resolve(info('a', 'b')));
    await settle();
    expect(rows()).toEqual(['b']);
  });

  it('a lone write waiting in cancelQueries does not write when another starts', async () => {
    const a = deferred<ReviewersInfo>();
    const b = deferred<ReviewersInfo>();
    const gate = deferred<void>();
    removeReviewRequests.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getReviewers.mockResolvedValue(info());
    await mount(info('a', 'b'));
    vi.spyOn(qc, 'cancelQueries').mockImplementationOnce(() => gate.promise);
    await press('a');
    await act(async () => a.resolve(info('b')));
    await settle();
    await press('b');
    await act(async () => gate.resolve());
    await settle();
    expect(rows()).toEqual(['a', 'b']);
    await act(async () => b.resolve(info('a')));
    await settle();
    expect(getReviewers).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
  });

  it('keeps the first finished row disabled until the final refetch', async () => {
    const a = deferred<ReviewersInfo>();
    const b = deferred<ReviewersInfo>();
    const get = deferred<ReviewersInfo>();
    removeReviewRequests.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getReviewers.mockReturnValue(get.promise);
    await mount(info('a', 'b'));
    await press('a');
    await press('b');
    await act(async () => a.resolve(info('b')));
    await settle();
    expect(button('a').getAttribute('aria-disabled')).toBe('true');
    await act(async () => b.resolve(info('a')));
    await settle();
    expect(button('a').getAttribute('aria-disabled')).toBe('true'); // the refetch is still out
    await act(async () => get.resolve(info()));
    await settle();
    expect(rows()).toEqual([]);
  });

  it('a failure disarms the focus return', async () => {
    removeReviewRequests.mockRejectedValue(new ApiError(502, 'bad gateway'));
    getReviewers.mockResolvedValue(info('b'));
    await mount(info('a', 'b'));
    button('a').focus();
    await press('a');
    await settle();
    expect(rows()).toEqual(['b']);
    expect(document.activeElement).toBe(document.body);
  });
});
