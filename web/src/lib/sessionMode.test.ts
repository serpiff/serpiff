import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../api/queries';
import type { SessionRecord } from '../api/types';
import { useAppStore } from '../store';
import { overrideRemoteModeForStory } from './remoteAccess';
import { resetReviewOnlyForTest } from './reviewOnly';
import {
  developPrTargetFor,
  findPullRequestSession,
  isDevelopBranchSession,
  isListedInReview,
  OPEN_MODE_READ_MS,
  openRequestedSession,
  openSessionInItsMode,
  prHeadBranch,
  readOpenMode,
  reviewTargetFor,
  selectOrOpenInDevelop,
} from './sessionMode';

const read = vi.hoisted(() => ({ answer: (_id: number): Promise<unknown> => Promise.resolve(null) }));
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: (path: string) => read.answer(Number(path.split('/').pop())),
}));

const rec = (id: number, over: Partial<SessionRecord>): SessionRecord =>
  ({ id, repo_id: 1, develop: false, kind: { type: 'local_branch', name: 'feat' }, ...over }) as SessionRecord;
const devBranch = (id: number, name = 'feat') => rec(id, { develop: true, kind: { type: 'local_branch', name } });
const prSession = (id: number, number: number, over: Partial<SessionRecord> = {}) =>
  rec(id, { kind: { type: 'pull_request', number }, ...over });

describe('isDevelopBranchSession / isListedInReview', () => {
  it('only a Develop branch session is kept out of Review', () => {
    expect(isDevelopBranchSession(devBranch(1))).toBe(true);
    expect(isListedInReview(devBranch(1))).toBe(false);
    expect(isListedInReview(rec(2, {}))).toBe(true);
    expect(isListedInReview(prSession(3, 7, { develop: true }))).toBe(true);
  });
});

describe('openSessionInItsMode', () => {
  beforeEach(() => useAppStore.setState({ appMode: 'review', selectedSessionId: 1, developSessionId: null }));

  it('opens a Develop branch session in Develop, leaving the Review selection', () => {
    openSessionInItsMode(5, [devBranch(5)]);
    const s = useAppStore.getState();
    expect([s.appMode, s.developSessionId, s.selectedSessionId]).toEqual(['develop', 5, 1]);
  });

  it('opens any other session, and one missing from the list, in Review', () => {
    useAppStore.setState({ appMode: 'develop' });
    openSessionInItsMode(6, [prSession(6, 3, { develop: true })]);
    expect([useAppStore.getState().appMode, useAppStore.getState().selectedSessionId]).toEqual(['review', 6]);
    useAppStore.setState({ appMode: 'develop' });
    openSessionInItsMode(9, undefined);
    expect([useAppStore.getState().appMode, useAppStore.getState().selectedSessionId]).toEqual(['review', 9]);
  });
});

describe('openSessionInItsMode from outside (§98)', () => {
  let undo: () => void;
  beforeEach(() => {
    useAppStore.setState({ appMode: 'review', selectedSessionId: 1, developSessionId: null });
    undo = overrideRemoteModeForStory(true);
  });
  afterEach(() => undo());

  it('opens a Develop branch session in Develop', () => {
    openSessionInItsMode(5, [devBranch(5)]);
    expect(useAppStore.getState()).toMatchObject({ appMode: 'develop', developSessionId: 5 });
  });
});

describe('reviewTargetFor (R)', () => {
  const branch = devBranch(1);
  it('opens the PR session of the badge, creates it when missing, and is off without a badge', () => {
    expect(reviewTargetFor(branch, 12, [branch, prSession(30, 12), prSession(31, 13)])).toEqual({ action: 'open', sessionId: 30 });
    expect(reviewTargetFor(branch, 12, [branch])).toEqual({ action: 'create', repoId: 1, number: 12 });
    expect(reviewTargetFor(branch, null, [branch, prSession(30, 12)])).toEqual({ action: 'disabled', reason: 'noPr' });
    expect(reviewTargetFor(null, null, [])).toEqual({ action: 'disabled', reason: 'none' });
  });
  it('does not take another repository\'s PR session', () => {
    expect(reviewTargetFor(branch, 12, [branch, prSession(30, 12, { repo_id: 2 })]).action).toBe('create');
  });
  it('opens a PR session itself', () => {
    expect(reviewTargetFor(prSession(4, 8, { develop: true }), 8, [])).toEqual({ action: 'open', sessionId: 4 });
  });
});

describe('prHeadBranch / developPrTargetFor (D)', () => {
  const pr = (over: Partial<Parameters<typeof developPrTargetFor>[0]> = {}) => ({
    repoId: 1,
    number: 12,
    headLabel: 'feat',
    prState: 'open' as const,
    ...over,
  });
  it('reads the branch after the colon and calls an owner:branch label a fork', () => {
    expect(prHeadBranch('feat')).toEqual({ branch: 'feat', fork: false });
    expect(prHeadBranch('mika:feat')).toEqual({ branch: 'feat', fork: true });
    expect(prHeadBranch(null)).toBeNull();
  });
  it('opens the Develop branch session of the head branch in the same repository', () => {
    expect(developPrTargetFor(pr(), [devBranch(5, 'feat')])).toEqual({ action: 'open', sessionId: 5 });
    // a Review branch session of that name, or another repository's, is not it.
    expect(developPrTargetFor(pr(), [rec(6, {}), { ...devBranch(7), repo_id: 2 }])).toEqual({ action: 'create', number: 12 });
  });
  it('creates a worktree from an open PR with no Develop session', () => {
    expect(developPrTargetFor(pr(), [])).toEqual({ action: 'create', number: 12 });
    expect(developPrTargetFor(pr({ headLabel: null }), [])).toEqual({ action: 'create', number: 12 });
  });
  it('is off for a fork, and for a closed or merged PR with no Develop session', () => {
    expect(developPrTargetFor(pr({ headLabel: 'mika:feat' }), [devBranch(5, 'feat')])).toEqual({ action: 'disabled', reason: 'fork' });
    expect(developPrTargetFor(pr({ prState: 'merged' }), [])).toEqual({ action: 'disabled', reason: 'closed' });
    expect(developPrTargetFor(pr({ prState: 'closed' }), [devBranch(5, 'feat')])).toEqual({ action: 'open', sessionId: 5 });
  });
});

describe('selectOrOpenInDevelop', () => {
  beforeEach(() => useAppStore.setState({ appMode: 'review', selectedSessionId: 1, developSessionId: null }));
  it('picks an ordinary session with the given select and sends a Develop branch session to Develop', () => {
    const picked: number[] = [];
    selectOrOpenInDevelop(3, [rec(3, {}), devBranch(5)], (id) => picked.push(id));
    expect(picked).toEqual([3]);
    selectOrOpenInDevelop(5, [rec(3, {}), devBranch(5)], (id) => picked.push(id));
    expect(picked).toEqual([3]);
    expect([useAppStore.getState().appMode, useAppStore.getState().developSessionId]).toEqual(['develop', 5]);
  });
});

describe('readOpenMode (?session= and CLI opens, Issue #1168)', () => {
  let qc: QueryClient;
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    read.answer = (id) => Promise.resolve({ id, develop: false, kind: { type: 'pull_request', number: 1 } });
  });
  afterEach(() => vi.useRealTimers());

  it('says Develop for a Develop branch session and Review for the others, and caches the session', async () => {
    read.answer = (id) => Promise.resolve({ id, develop: true, kind: { type: 'local_branch', name: 'feat' } });
    expect(await readOpenMode(qc, 4)).toBe('develop');
    expect(qc.getQueryData(keys.session(4))).toMatchObject({ id: 4 });
    read.answer = (id) => Promise.resolve({ id, develop: true, kind: { type: 'pull_request', number: 2 } });
    expect(await readOpenMode(qc, 5)).toBe('review');
  });

  it('decides from the cached list when the read fails, and opens in Review with nothing cached', async () => {
    read.answer = () => Promise.reject(new Error('down'));
    expect(await readOpenMode(qc, 4)).toBe('review');
    qc.setQueryData(keys.sessions(), [devBranch(4)]);
    expect(await readOpenMode(qc, 4)).toBe('develop');
  });

  it('stops waiting at the limit, decides from the caches and clears its timer', async () => {
    vi.useFakeTimers();
    read.answer = () => new Promise(() => {});
    qc.setQueryData(keys.sessions(), [devBranch(4)]);
    const result = readOpenMode(qc, 4);
    await vi.advanceTimersByTimeAsync(OPEN_MODE_READ_MS);
    expect(await result).toBe('develop');
    const fast = vi.spyOn(globalThis, 'clearTimeout');
    read.answer = (id) => Promise.resolve({ id, develop: false, kind: { type: 'pull_request', number: 1 } });
    await readOpenMode(qc, 9);
    expect(fast).toHaveBeenCalled();
  });

});

describe('findPullRequestSession', () => {
  const list = [prSession(1, 7), prSession(2, 8, { repo_id: 2 }), devBranch(3), prSession(4, 9, { develop: true })];

  it('finds the PR session of the same repository by number (a Develop-moved one too)', () => {
    expect(findPullRequestSession(list, 1, 7)?.id).toBe(1);
    expect(findPullRequestSession(list, 1, 9)?.id).toBe(4);
  });

  it('does not find another repository’s, a branch session, or a missing list', () => {
    expect(findPullRequestSession(list, 1, 8)).toBeUndefined();
    expect(findPullRequestSession(list, 1, 99)).toBeUndefined();
    expect(findPullRequestSession(undefined, 1, 7)).toBeUndefined();
  });
});

describe('the entrances on the Review-only page (docs/design.md §107)', () => {
  beforeEach(() => {
    resetReviewOnlyForTest(true);
    useAppStore.setState({ appMode: 'review', selectedSessionId: 1, developSessionId: null, developOpenNonce: 0, toasts: [], openingModes: [] });
  });
  afterEach(() => resetReviewOnlyForTest());

  it('a list row of a Develop branch session says so and selects nothing', () => {
    const select = vi.fn();
    selectOrOpenInDevelop(5, [devBranch(5)], select);
    const s = useAppStore.getState();
    expect(select).not.toHaveBeenCalled();
    expect([s.appMode, s.developSessionId, s.selectedSessionId, s.developOpenNonce]).toEqual(['review', null, 1, 0]);
    expect(s.toasts).toHaveLength(1);
  });

  it('?session= of a Develop branch session ends in Review with no selection, and a notice', async () => {
    read.answer = (id) => Promise.resolve({ id, develop: true, kind: { type: 'local_branch', name: 'feat' } });
    await openRequestedSession(new QueryClient(), 5);
    const s = useAppStore.getState();
    expect([s.appMode, s.selectedSessionId, s.developSessionId, s.developOpenNonce, s.openingModes]).toEqual(['review', null, null, 0, []]);
    expect(s.toasts).toHaveLength(1);
  });

  it('?session= of a PR session opens it in Review', async () => {
    read.answer = (id) => Promise.resolve({ id, develop: false, kind: { type: 'pull_request', number: 3 } });
    await openRequestedSession(new QueryClient(), 6);
    expect(useAppStore.getState().selectedSessionId).toBe(6);
    expect(useAppStore.getState().toasts).toEqual([]);
  });
});
