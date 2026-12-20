import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { keys } from '../api/queries';
import type { PrStack, PrStackEntry, SessionRecord, StackInfo } from '../api/types';
import { translate } from '../i18n';
import { developStackRowAction, reviewStackRowAction, seedStackForMove, stackOfPr } from './stackRows';

const entry = (position: number, state: PrStackEntry['state'], head_ref = `b${position}`): PrStackEntry => ({ position, number: 100 + position, title: `t${position}`, state, head_ref });
const STACK: PrStack = {
  number: 9,
  url: 'https://github.com/o/r/stack/9',
  position: 2,
  size: 3,
  base_ref: 'main',
  total: 3,
  entries: [entry(1, 'merged'), entry(2, 'open'), entry(3, 'draft')],
};
const info = (stack: PrStack | null): StackInfo => ({ stack, poll_interval_secs: 60 });
const rec = (id: number, over: Partial<SessionRecord>): SessionRecord => ({ id, repo_id: 1, develop: false, kind: { type: 'local_branch', name: 'feat' }, ...over }) as SessionRecord;
const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate('en', key, params);

describe('stackOfPr', () => {
  it('is the stack for the PR it was read for', () => {
    expect(stackOfPr(info(STACK), 102)).toBe(STACK);
  });

  it('is null for a PR that is not the stack’s current one (the cache is per session: another PR took its place)', () => {
    expect(stackOfPr(info(STACK), 55)).toBeNull();
  });

  it('is null with no answer, no stack or no PR target, and trusts an answer whose current entry is not listed', () => {
    expect(stackOfPr(undefined, 102)).toBeNull();
    expect(stackOfPr(info(null), 102)).toBeNull();
    expect(stackOfPr(info(STACK), null)).toBeNull();
    expect(stackOfPr(info({ ...STACK, position: 150, total: 200 }), 55)).not.toBeNull();
  });
});

describe('reviewStackRowAction', () => {
  const sessions = [rec(1, { kind: { type: 'pull_request', number: 101 } }), rec(2, { repo_id: 2, kind: { type: 'pull_request', number: 103 } })];
  it('is current for the position, open for a PR with a session, create for the rest (merged and draft too)', () => {
    expect(reviewStackRowAction(STACK.entries[1], STACK, 1, sessions)).toEqual({ kind: 'current' });
    expect(reviewStackRowAction(STACK.entries[0], STACK, 1, sessions)).toEqual({ kind: 'open' });
    expect(reviewStackRowAction(STACK.entries[2], STACK, 1, sessions)).toEqual({ kind: 'create' });
    expect(reviewStackRowAction(STACK.entries[2], STACK, 1, undefined)).toEqual({ kind: 'create' });
  });
});

describe('developStackRowAction', () => {
  const branch = (id: number, name: string) => rec(id, { develop: true, kind: { type: 'local_branch', name } });
  it('opens the worktree of the PR’s branch, creates one for an open or draft PR, and disables a closed one with no worktree', () => {
    const sessions = [branch(5, 'b3'), branch(6, 'b1')];
    expect(developStackRowAction(STACK.entries[1], STACK, 1, sessions, t)).toEqual({ kind: 'current' });
    expect(developStackRowAction(STACK.entries[2], STACK, 1, sessions, t)).toEqual({ kind: 'open' });
    expect(developStackRowAction(STACK.entries[0], STACK, 1, sessions, t)).toEqual({ kind: 'open' });
    expect(developStackRowAction(entry(4, 'draft'), STACK, 1, sessions, t)).toEqual({ kind: 'create' });
    expect(developStackRowAction(entry(5, 'merged'), STACK, 1, sessions, t)).toEqual({
      kind: 'disabled',
      reason: t('diff.header.openInDevelopClosed'),
    });
    expect(developStackRowAction(entry(6, 'closed'), STACK, 1, [], t).kind).toBe('disabled');
  });
});

describe('seedStackForMove', () => {
  const read = (qc: QueryClient, id: number) => qc.getQueryData<StackInfo>(keys.stack(id));
  const seeded = (answer: StackInfo | null = info(STACK)) => {
    const qc = new QueryClient();
    if (answer !== null) qc.setQueryData(keys.stack(1), answer);
    return qc;
  };

  it('puts the answer of the session moved from in the cache of the target, at the pressed entry’s position', () => {
    const qc = seeded();
    seedStackForMove(qc, 1, 2, STACK.entries[2]);
    expect(read(qc, 2)).toEqual({ stack: { ...STACK, position: 3 }, poll_interval_secs: 60 });
    expect(stackOfPr(read(qc, 2), 103)).not.toBeNull();
    expect(read(qc, 1)!.stack!.position).toBe(2);
  });

  it('leaves a cache the target has alone', () => {
    const qc = seeded();
    const own = info({ ...STACK, position: 1 });
    qc.setQueryData(keys.stack(2), own);
    seedStackForMove(qc, 1, 2, STACK.entries[2]);
    expect(read(qc, 2)).toBe(own);
  });

  it('seeds nothing without an answer to start from, or for a session in no stack', () => {
    const none = seeded(null);
    seedStackForMove(none, 1, 2, STACK.entries[2]);
    expect(read(none, 2)).toBeUndefined();
    const out = seeded(info(null));
    seedStackForMove(out, 1, 2, STACK.entries[2]);
    expect(read(out, 2)).toBeUndefined();
  });

  it('seeds nothing when the entries and the positions do not agree (a stack of more than 100)', () => {
    const trimmed = { ...STACK, position: 150, total: 200, entries: STACK.entries };
    const a = seeded(info(trimmed));
    seedStackForMove(a, 1, 2, STACK.entries[2]);
    expect(read(a, 2)).toBeUndefined();
    const b = seeded();
    seedStackForMove(b, 1, 2, { ...entry(150, 'open') });
    expect(read(b, 2)).toBeUndefined();
    const c = seeded();
    seedStackForMove(c, 1, 2, { ...STACK.entries[2], number: 999 });
    expect(read(c, 2)).toBeUndefined();
  });
});
