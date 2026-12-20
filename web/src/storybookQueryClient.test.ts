// The story client's `parameters.stubbedFetch` (docs/design.md §26 「fetch を story が自分で受ける」): `true` lets a mutation reach
// its function while the client is offline, a query stays paused; `'all'` lets the query run too; without it both stay paused.

import { MutationObserver, QueryObserver, onlineManager } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { createStoryQueryClient } from '../.storybook/queryClient';

type Stub = boolean | 'all';

async function runMutation(stubbedFetch: Stub) {
  const client = createStoryQueryClient([], stubbedFetch);
  const mutationFn = vi.fn(async () => 'ok');
  const observer = new MutationObserver(client, { mutationFn });
  void observer.mutate().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 0));
  return { mutationFn, status: observer.getCurrentResult().status, isPaused: observer.getCurrentResult().isPaused };
}

async function runQuery(stubbedFetch: Stub) {
  const client = createStoryQueryClient([], stubbedFetch);
  const queryFn = vi.fn(async () => 'ok');
  const observer = new QueryObserver(client, { queryKey: ['q'], queryFn });
  const unsubscribe = observer.subscribe(() => undefined);
  await new Promise((r) => setTimeout(r, 0));
  const result = observer.getCurrentResult();
  unsubscribe();
  return { queryFn, status: result.status, fetchStatus: result.fetchStatus };
}

describe('createStoryQueryClient while offline', () => {
  it('pauses a mutation and a query by default', async () => {
    const m = await runMutation(false);
    expect(onlineManager.isOnline()).toBe(false);
    expect(m.isPaused).toBe(true);
    expect(m.mutationFn).not.toHaveBeenCalled();
    const q = await runQuery(false);
    expect(q.fetchStatus).toBe('paused');
    expect(q.queryFn).not.toHaveBeenCalled();
  });

  it('runs a mutation but not a query with stubbedFetch: true', async () => {
    const m = await runMutation(true);
    expect(m.mutationFn).toHaveBeenCalled();
    expect(m.status).toBe('success');
    const q = await runQuery(true);
    expect(q.fetchStatus).toBe('paused');
    expect(q.queryFn).not.toHaveBeenCalled();
  });

  it('runs a query too with stubbedFetch: all', async () => {
    const m = await runMutation('all');
    expect(m.status).toBe('success');
    const q = await runQuery('all');
    expect(q.queryFn).toHaveBeenCalled();
    expect(q.status).toBe('success');
  });
});
