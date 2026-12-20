// @vitest-environment happy-dom
//
// `useAddReply` switches the line's card to its Comments tab after a reply, except for an outdated
// thread: its draft line is the `original_line`, which can be another card's line at this head.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cardTabKey } from '../lib/questions';
import { useAppStore } from '../store';
import { keys, useAddReply } from './queries';
import type { LineThread } from './types';

vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  addReply: () => Promise.resolve({ id: 'C9' }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function thread(over: Partial<LineThread>): LineThread {
  return {
    id: 'T1',
    path: 'a.go',
    subject: 'line',
    side: 'right',
    line: 5,
    start_line: null,
    original_line: 5,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [],
    ...over,
  };
}

async function reply(cached: LineThread | null, threadsHead = 'h') {
  const qc = new QueryClient();
  qc.setQueryData(keys.session(1), { head_sha: 'h' });
  if (cached) qc.setQueryData(keys.threads(1), { head_sha: threadsHead, threads: [cached], poll_interval_secs: 0 });
  useAppStore.setState({ cardTabs: {}, selectedSessionId: 1 });
  useAppStore.getState().openReplyDraft('T1', 'a.go', 'right', 5);
  const holder: { mutation?: ReturnType<typeof useAddReply> } = {};
  function Probe() {
    const m = useAddReply(1);
    useEffect(() => {
      holder.mutation = m;
    });
    return null;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe)));
  });
  await act(async () => {
    await holder.mutation!.mutateAsync({ threadId: 'T1', body: { body: 'x' } as never });
  });
  act(() => root.unmount());
  expect(useAppStore.getState().commentDraft).toBeNull();
  return useAppStore.getState().cardTabs[cardTabKey('a.go', 'right', 5)]?.tab;
}

beforeEach(() => vi.stubGlobal('fetch', () => new Promise(() => {})));
afterEach(() => vi.unstubAllGlobals());

describe('useAddReply card tab', () => {
  it('switches to Comments for a thread placed on its line', async () => {
    expect(await reply(thread({}))).toBe('comment');
  });
  it('switches as before when the thread is not in the cache', async () => {
    expect(await reply(null)).toBe('comment');
  });
  it('does not switch for an outdated thread (its draft line is the original line)', async () => {
    expect(await reply(thread({ outdated: true, line: null }))).toBeUndefined();
  });
  it('does not switch for an outdated thread that still has a line', async () => {
    expect(await reply(thread({ outdated: true }))).toBeUndefined();
  });
  it("does not switch when the threads' head differs from the session's", async () => {
    expect(await reply(thread({}), 'other')).toBeUndefined();
  });
});
