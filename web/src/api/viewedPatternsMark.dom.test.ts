// @vitest-environment happy-dom
//
// The mark by pattern (Issue #773, docs/design.md §40 「API」): the server sends no SSE for it, so
// the window reads the Viewed dependents (files, diffs, ...) again itself — after a failure too,
// since a failed batch may have written some files — and the session info as well on a moved head.

import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { keys, markViewedByPatternMutationOptions } from './queries';
import { markByPatternNow } from '../components/ViewedPatterns/run';
import { sinceViewedUnitKey, useAppStore } from '../store';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));

const HEAD = 'a'.repeat(40);
let qc: QueryClient;

function seed() {
  qc.setQueryData(keys.files(5), []);
  qc.setQueryData(keys.fileDiff(5, 'a.go'), {});
  qc.setQueryData(keys.allDiffs(5), {});
  qc.setQueryData(keys.viewedPatternsMatches(5, null), {});
  qc.setQueryData(keys.session(5), {});
  qc.setQueryData(keys.files(6), []); // another session's: a mark does not touch only one
  qc.setQueryData(keys.threads(5), {});
}

const invalidated = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;

beforeEach(() => {
  apiGet.mockReset();
  apiPost.mockReset();
  qc = new QueryClient();
  seed();
  useAppStore.setState({ toasts: [], viewedPatternsDialog: null });
});

afterEach(() => qc.clear());

describe('markViewedByPatternMutationOptions', () => {
  it('invalidates the Viewed dependents after a success, and nothing else', async () => {
    apiPost.mockResolvedValue({ marked: ['a.go'] });
    const observer = new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 5));
    await observer.mutate({ paths: ['a.go'], expected_head: HEAD });
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/5/viewed-patterns/mark', { paths: ['a.go'], expected_head: HEAD });
    expect(invalidated(keys.files(5))).toBe(true);
    expect(invalidated(keys.fileDiff(5, 'a.go'))).toBe(true);
    expect(invalidated(keys.allDiffs(5))).toBe(true);
    expect(invalidated(keys.viewedPatternsMatches(5, null))).toBe(true);
    expect(invalidated(keys.session(5))).toBe(false);
    expect(invalidated(keys.threads(5))).toBe(false);
  });

  it('invalidates them after a failure too, as a batch may have written some files', async () => {
    apiPost.mockRejectedValue(new ApiError(500, 'boom'));
    const observer = new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 5));
    await expect(observer.mutate({ paths: ['a.go'], expected_head: HEAD })).rejects.toThrow('boom');
    expect(invalidated(keys.files(5))).toBe(true);
    expect(invalidated(keys.fileDiff(5, 'a.go'))).toBe(true);
    expect(invalidated(keys.session(5))).toBe(false);
  });

  it('also reads the session info again on a 409 head_moved', async () => {
    apiPost.mockRejectedValue(new ApiError(409, 'moved', undefined, undefined, undefined, undefined, 'head_moved'));
    const observer = new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 5));
    await expect(observer.mutate({ paths: ['a.go'], expected_head: HEAD })).rejects.toThrow();
    expect(invalidated(keys.session(5))).toBe(true);
    expect(invalidated(keys.files(5))).toBe(true);
  });
});

describe('markByPatternNow', () => {
  const MATCHES = {
    head: HEAD,
    patterns: '*.go',
    to_mark: [{ path: 'a.go', status: { type: 'added' }, changed_since_viewed: false }],
    already_viewed: [],
  };
  function route(settings: { viewed_patterns: string; viewed_patterns_confirm: boolean }, matches: unknown = MATCHES) {
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/repos/1/settings') return { viewed_patterns_auto: false, ...settings };
      if (path === '/api/sessions/5/viewed-patterns/matches') return matches;
      throw new Error(`unexpected ${path}`);
    });
  }

  it('markByPatternNow sends the listed paths and head, and resolves to the count', async () => {
    route({ viewed_patterns: '*.go', viewed_patterns_confirm: false });
    apiPost.mockResolvedValue({ marked: ['a.go'] });
    expect(await markByPatternNow(qc, 5)).toBe(1);
    expect(apiPost).toHaveBeenCalledWith('/api/sessions/5/viewed-patterns/mark', { paths: ['a.go'], expected_head: HEAD });
  });
});

describe('markViewedByPatternMutationOptions: from-base overrides (Issue #1522)', () => {
  const unit = (p: string) => sinceViewedUnitKey(p, 'func:Foo');
  beforeEach(() => {
    useAppStore.setState({ selectedSessionId: 5, sinceViewedVsBase: new Set(), sinceViewedToggleSeq: 0 });
    useAppStore.getState().setSinceViewedVsBase('a.go', 'func:Foo', true);
    useAppStore.getState().setSinceViewedVsBase('b.go', 'func:Foo', true);
  });
  afterEach(() => useAppStore.setState({ reviewViewOwner: null }));

  it('clears the marked paths only, without moving the toggle seq', async () => {
    apiPost.mockResolvedValue({ marked: ['a.go'] });
    const seq = useAppStore.getState().sinceViewedToggleSeq;
    await new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 5)).mutate({ paths: ['a.go'], expected_head: HEAD });
    const set = useAppStore.getState().sinceViewedVsBase;
    expect(set.has(unit('a.go'))).toBe(false);
    expect(set.has(unit('b.go'))).toBe(true);
    expect(useAppStore.getState().sinceViewedToggleSeq).toBe(seq);
  });

  it('leaves the store alone when the mutation is for another session than the selected one', async () => {
    apiPost.mockResolvedValue({ marked: ['a.go'] });
    await new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 6)).mutate({ paths: ['a.go'], expected_head: HEAD });
    expect(useAppStore.getState().sinceViewedVsBase.has(unit('a.go'))).toBe(true);
  });

  it('follows the session Review\'s view belongs to while another window\'s selection is not cleaned up (§89)', async () => {
    useAppStore.setState({ selectedSessionId: 9, reviewViewOwner: { sessionId: 5 } });
    apiPost.mockResolvedValue({ marked: ['a.go'] });
    // Neither another session nor the (not yet cleaned up) selected one clears it.
    await new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 6)).mutate({ paths: ['a.go'], expected_head: HEAD });
    await new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 9)).mutate({ paths: ['a.go'], expected_head: HEAD });
    expect(useAppStore.getState().sinceViewedVsBase.has(unit('a.go'))).toBe(true);
    await new MutationObserver(qc, markViewedByPatternMutationOptions(qc, 5)).mutate({ paths: ['a.go'], expected_head: HEAD });
    expect(useAppStore.getState().sinceViewedVsBase.has(unit('a.go'))).toBe(false);
  });
});
