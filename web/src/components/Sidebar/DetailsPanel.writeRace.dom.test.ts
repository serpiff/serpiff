// @vitest-environment happy-dom
//
// Overlapping Details writes (Issue #1061, docs/design.md §54 「変更」): a write's answer is the details as
// the server read them right after THAT write, so with two in the air no answer writes the cache and the
// last one to finish refetches; a write that ran alone replaces the cache and first cancels the reads in
// flight. The focus returns to the list when the final refetch removes the pressed rows.

import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DetailsInfo, LockReason, ReviewersInfo } from '../../api/types';
import { DetailsPanel } from './DetailsPanel';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';

vi.mock('./EmptyMark', () => ({
  EmptyMark: ({ text }: { text: string }) => createElement('div', null, text),
}));

const getDetails = vi.fn<() => Promise<DetailsInfo>>();
const setMilestone = vi.fn<(id: number, number: number | null) => Promise<DetailsInfo>>();
const removeLabels = vi.fn<(id: number, names: string[]) => Promise<DetailsInfo>>();
const setSubscription = vi.fn<(id: number, state: 'subscribed' | 'unsubscribed') => Promise<DetailsInfo>>();
const setLock = vi.fn<(id: number, locked: boolean, reason: LockReason | null) => Promise<DetailsInfo>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getDetails: () => getDetails(),
  getDetailsCandidates: () => Promise.resolve({ items: [] }),
  getReviewerCandidates: () => Promise.resolve({ items: [] }),
  removeLabels: (id: number, names: string[]) => removeLabels(id, names),
  setMilestone: (id: number, number: number | null) => setMilestone(id, number),
  setSubscription: (id: number, state: 'subscribed' | 'unsubscribed') => setSubscription(id, state),
  setLock: (id: number, locked: boolean, reason: LockReason | null) => setLock(id, locked, reason),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
function info(...names: string[]): DetailsInfo {
  return {
    assignees: [],
    labels: names.map((name) => ({ name, color: 'd73a4a', description: null })),
    milestone: null,
    ...DETAILS_QUIET,
    viewer_can_edit: true,
    viewer_can_create_labels: true,
    viewer_login: 'noi',
    poll_interval_secs: 0,
  };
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
async function mount(data: DetailsInfo) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.details(7), data);
  qc.setQueryData(keys.reviewers(7), REVIEWERS);
  const observer = new QueryObserver(qc, { queryKey: keys.details(7), queryFn: () => getDetails(), staleTime: Infinity });
  unsubscribe = observer.subscribe(() => undefined);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: true })));
  });
  await settle();
}
const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="Remove label ${name}"]`)!;
const rows = () => [...container.querySelectorAll('[data-details-section="labels"] li')].map((li) => li.textContent);
const press = (name: string) =>
  act(async () => {
    button(name).click();
  });

beforeEach(() => {
  getDetails.mockReset();
  removeLabels.mockReset();
  setMilestone.mockReset();
  setSubscription.mockReset();
  setLock.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  unsubscribe();
  act(() => root.unmount());
  container.remove();
});

describe('DetailsPanel — overlapping writes', () => {
  it('t-a: a stale answer arriving last does not stay; one GET at the end shows the truth', async () => {
    const a = deferred<DetailsInfo>();
    const b = deferred<DetailsInfo>();
    removeLabels.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getDetails.mockResolvedValue(info());
    await mount(info('a', 'b'));
    await press('a');
    await press('b');
    await act(async () => b.resolve(info('a')));
    await act(async () => a.resolve(info('b'))); // read right after A: B still present
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
    expect(qc.getQueryData<DetailsInfo>(keys.details(7))!.labels).toEqual([]);
  });

  it('t-b: a write that ran alone issues no GET and its answer replaces the cache', async () => {
    removeLabels.mockResolvedValue(info('b'));
    await mount(info('a', 'b'));
    await press('a');
    await settle();
    expect(getDetails).not.toHaveBeenCalled();
    expect(rows()).toEqual(['b']);
  });

  it('t-c: a poll in flight before a lone write does not overwrite its answer', async () => {
    const poll = deferred<DetailsInfo>();
    getDetails.mockReturnValue(poll.promise);
    removeLabels.mockResolvedValue(info('b'));
    await mount(info('a', 'b'));
    void qc.refetchQueries({ queryKey: keys.details(7) });
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    await press('a');
    await settle();
    await act(async () => poll.resolve(info('a', 'b')));
    await settle();
    expect(rows()).toEqual(['b']);
  });

  it('refetches once when a write fails while another is running', async () => {
    const a = deferred<DetailsInfo>();
    const b = deferred<DetailsInfo>();
    removeLabels.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getDetails.mockResolvedValue(info('a'));
    await mount(info('a', 'b'));
    await press('a');
    await press('b');
    await act(async () => a.reject(new ApiError(502, 'bad gateway')));
    await settle();
    expect(getDetails).not.toHaveBeenCalled();
    await act(async () => b.resolve(info('a')));
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['a']);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('refetches after a lone failure too', async () => {
    removeLabels.mockRejectedValue(new ApiError(502, 'bad gateway'));
    getDetails.mockResolvedValue(info('a', 'b'));
    await mount(info('a', 'b'));
    await press('a');
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
  });

  it('returns the focus to the list when the final refetch removes both pressed rows', async () => {
    const a = deferred<DetailsInfo>();
    const b = deferred<DetailsInfo>();
    removeLabels.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getDetails.mockResolvedValue(info());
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
    expect(document.activeElement).toBe(container.querySelector('[data-details-section="labels"] [tabindex="-1"]'));
  });

  it('same tick: resolving both at once refetches once, and the next lone write is not affected', async () => {
    const a = deferred<DetailsInfo>();
    const b = deferred<DetailsInfo>();
    removeLabels.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getDetails.mockResolvedValue(info('c'));
    await mount(info('a', 'b', 'c'));
    await press('a');
    await press('b');
    await act(async () => {
      a.resolve(info('b', 'c'));
      b.resolve(info('a', 'c'));
    });
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['c']);
    removeLabels.mockResolvedValueOnce(info());
    await press('c');
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
  });

  it('a label × overlapping a milestone × is one overlap too', async () => {
    const a = deferred<DetailsInfo>();
    const b = deferred<DetailsInfo>();
    removeLabels.mockReturnValueOnce(a.promise);
    setMilestone.mockReturnValueOnce(b.promise);
    const withMs: DetailsInfo = { ...info('a', 'b'), milestone: { number: 3, title: 'v1', state: 'open', due_on: null } };
    getDetails.mockResolvedValue(info('b'));
    await mount(withMs);
    await press('a');
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Remove milestone v1"]')!.click());
    await act(async () => a.resolve({ ...withMs, labels: withMs.labels.slice(1) }));
    await act(async () => b.resolve({ ...withMs, milestone: null }));
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['b']);
  });

  it('a poll that starts during a lone write and resolves after its answer does not overwrite it', async () => {
    const write = deferred<DetailsInfo>();
    const poll = deferred<DetailsInfo>();
    removeLabels.mockReturnValue(write.promise);
    getDetails.mockReturnValue(poll.promise);
    await mount(info('a', 'b'));
    await press('a');
    void qc.refetchQueries({ queryKey: keys.details(7) });
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    await act(async () => write.resolve(info('b')));
    await settle();
    await act(async () => poll.resolve(info('a', 'b')));
    await settle();
    expect(rows()).toEqual(['b']);
  });

  it('a lone write waiting in cancelQueries does not write when another starts', async () => {
    const a = deferred<DetailsInfo>();
    const b = deferred<DetailsInfo>();
    const gate = deferred<void>();
    removeLabels.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getDetails.mockResolvedValue(info());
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
    expect(getDetails).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
  });

  it('keeps the first finished row disabled until the final refetch', async () => {
    const a = deferred<DetailsInfo>();
    const b = deferred<DetailsInfo>();
    const get = deferred<DetailsInfo>();
    removeLabels.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    getDetails.mockReturnValue(get.promise);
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
    removeLabels.mockRejectedValue(new ApiError(502, 'bad gateway'));
    getDetails.mockResolvedValue(info('b'));
    await mount(info('a', 'b'));
    button('a').focus();
    await press('a');
    await settle();
    expect(rows()).toEqual(['b']);
    expect(document.activeElement).toBe(document.body);
  });

  it('t-sub: Subscribe and Unlock share the write queue; stale answers do not stay and one GET shows the truth', async () => {
    const sub = deferred<DetailsInfo>();
    const unlock = deferred<DetailsInfo>();
    setSubscription.mockReturnValue(sub.promise);
    setLock.mockReturnValue(unlock.promise);
    const locked = { ...info(), lock: { locked: true, reason: 'spam' as const } };
    const truth = { ...info(), subscription: { state: 'subscribed' as const, viewer_can_subscribe: true } };
    getDetails.mockResolvedValue(truth);
    await mount(locked);
    const find = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text)!;
    await act(async () => find('Subscribe').click());
    await act(async () => find('Unlock conversation').click());
    // Each button is disabled while its own write runs.
    expect(find('Subscribe').getAttribute('aria-disabled')).toBe('true');
    expect(find('Unlock conversation').getAttribute('aria-disabled')).toBe('true');
    await act(async () => unlock.resolve(info())); // read right after the unlock: not subscribed yet
    await act(async () => sub.resolve(locked)); // read right after the subscribe: still locked
    await settle();
    expect(getDetails).toHaveBeenCalledTimes(1);
    const cached = qc.getQueryData<DetailsInfo>(keys.details(7))!;
    expect(cached.subscription.state).toBe('subscribed');
    expect(cached.lock.locked).toBe(false);
    expect(find('Unsubscribe').getAttribute('aria-disabled')).not.toBe('true');
    expect(find('Lock conversation')).toBeDefined();
  });
});
