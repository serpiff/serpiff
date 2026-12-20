// @vitest-environment happy-dom
//
// `useChecks`' refetch (Issue #427, docs/design.md §29 "取り直し"): every `poll_interval_secs`
// while a check is pending or there are no checks yet; nothing once all are settled, and nothing
// at all with a zero interval. Fake timers drive react-query's interval.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { useChecks, useRerunChecks } from './queries';
import { useAppStore } from '../store';
import type { CheckItem, ChecksInfo } from './types';

const getChecks = vi.fn<(id: number) => Promise<ChecksInfo>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  getChecks: (id: number) => getChecks(id),
  rerunChecks: () => Promise.resolve(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (category: CheckItem['category']): CheckItem => ({
  type: 'status',
  context: 'ci',
  state: category === 'pending' ? 'PENDING' : 'SUCCESS',
  category,
  description: null,
  target_url: null,
  created_at: null,
  required: false,
});

function info(items: CheckItem[], poll: number): ChecksInfo {
  return {
    head_sha: 'a'.repeat(40),
    summary: { failing: 0, pending: 0, success: 0, neutral: 0, skipped: 0, cancelled: 0 },
    items,
    poll_interval_secs: poll,
  };
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

let pollAlways = false;
const rerun: { current: ReturnType<typeof useRerunChecks> | null } = { current: null };
function Harness() {
  useChecks(7, true, pollAlways);
  const r = useRerunChecks(7);
  useEffect(() => {
    rerun.current = r;
  });
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  getChecks.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function mount() {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Harness)));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useChecks after a re-run', () => {
  afterEach(() => useAppStore.setState({ checksRerunAt: null }));

  it('refetches every 3 s for 60 s although the same settled list keeps coming back, then stops', async () => {
    vi.setSystemTime(1_000_000);
    getChecks.mockResolvedValue(info([item('success')], 30));
    await mount();
    expect(getChecks).toHaveBeenCalledTimes(1);
    await advance(120_000);
    expect(getChecks).toHaveBeenCalledTimes(1);
    act(() => useAppStore.getState().setChecksRerunAt(Date.now()));
    await advance(3_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
    await advance(6_000);
    expect(getChecks).toHaveBeenCalledTimes(4);
    await advance(60_000);
    const calls = getChecks.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(20);
    expect(calls).toBeLessThanOrEqual(22);
    await advance(60_000);
    expect(getChecks).toHaveBeenCalledTimes(calls);
  });
});

describe('useChecks refetch', () => {
  it('refetches every poll_interval_secs while a check is pending, and stops once none is', async () => {
    getChecks.mockResolvedValueOnce(info([item('pending')], 30)).mockResolvedValue(info([item('success')], 30));
    await mount();
    expect(getChecks).toHaveBeenCalledTimes(1);
    await advance(29_000);
    expect(getChecks).toHaveBeenCalledTimes(1);
    await advance(2_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
    await advance(120_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
  });

  it('keeps refetching while there are no items (CI not registered yet)', async () => {
    getChecks.mockResolvedValue(info([], 30));
    await mount();
    await advance(31_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(getChecks).toHaveBeenCalledTimes(3);
  });

  it('does not refetch with a zero interval, even with a pending check', async () => {
    getChecks.mockResolvedValue(info([item('pending')], 0));
    await mount();
    await advance(600_000);
    expect(getChecks).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('stops polling once a refetch fails with %i, keeping the old data, and resumes after a manual refetch succeeds', async (status) => {
    getChecks.mockResolvedValueOnce(info([item('pending')], 30)).mockRejectedValueOnce(new ApiError(status, 'denied'));
    await mount();
    await advance(31_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
    await advance(300_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData(['session', 7, 'checks'])).toBeDefined();
    getChecks.mockResolvedValue(info([item('pending')], 30));
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['session', 7, 'checks'] });
    });
    expect(getChecks).toHaveBeenCalledTimes(3);
    await advance(31_000);
    expect(getChecks).toHaveBeenCalledTimes(4);
  });

  it('keeps polling after a 5xx', async () => {
    getChecks.mockResolvedValueOnce(info([item('pending')], 30)).mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    await advance(31_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(getChecks).toHaveBeenCalledTimes(3);
  });

  it('does not refetch when everything is settled', async () => {
    getChecks.mockResolvedValue(info([item('success')], 30));
    await mount();
    await advance(120_000);
    expect(getChecks).toHaveBeenCalledTimes(1);
  });
});

// Issue #1167 (docs/design.md §68 「取り直し」): the Develop screen's open panel reads the list every
// `poll_interval_secs` even when everything is settled (`pollAlways`); the pending rule stays.
describe('useChecks in the Develop screen\'s open panel', () => {
  afterEach(() => {
    pollAlways = false;
  });

  it('refetches a settled list every poll_interval_secs, and not with a zero interval', async () => {
    pollAlways = true;
    getChecks.mockResolvedValue(info([item('success')], 30));
    await mount();
    await advance(31_000);
    expect(getChecks).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(getChecks).toHaveBeenCalledTimes(3);
    getChecks.mockReset().mockResolvedValue(info([item('success')], 0));
    await advance(31_000);
    const calls = getChecks.mock.calls.length;
    await advance(300_000);
    expect(getChecks.mock.calls.length).toBeLessThanOrEqual(calls + 1);
  });
});

// The re-run's watch is for the session on screen: the Develop screen's own in the Develop mode.
describe('useRerunChecks stamps checksRerunAt for the session on screen', () => {
  afterEach(() => useAppStore.setState({ checksRerunAt: null, appMode: 'review', developSessionId: null, selectedSessionId: null }));

  const run = async () => {
    getChecks.mockResolvedValue(info([item('success')], 30));
    await mount();
    await act(async () => {
      await rerun.current!.mutateAsync({} as never);
    });
  };

  it('in the Develop mode when the Develop session is the one', async () => {
    useAppStore.setState({ appMode: 'develop', developSessionId: 7, selectedSessionId: 3, checksRerunAt: null });
    await run();
    expect(useAppStore.getState().checksRerunAt).not.toBeNull();
  });

  it('not for another worktree, in either mode', async () => {
    useAppStore.setState({ appMode: 'develop', developSessionId: 8, selectedSessionId: 7, checksRerunAt: null });
    await run();
    expect(useAppStore.getState().checksRerunAt).toBeNull();
    useAppStore.setState({ appMode: 'review', developSessionId: 7, selectedSessionId: 8 });
    await run();
    expect(useAppStore.getState().checksRerunAt).toBeNull();
  });

  it('in the Review mode with the selected session', async () => {
    useAppStore.setState({ appMode: 'review', developSessionId: 8, selectedSessionId: 7, checksRerunAt: null });
    await run();
    expect(useAppStore.getState().checksRerunAt).not.toBeNull();
  });
});
