import { describe, expect, it } from 'vitest';

import type { DevelopGroup, DevelopRow, DevelopWorktree } from './develop';
import { moveByOne, moveToSlot, orderBody, orderedWorktrees, repoGrabbable, slotAt, withPositions, worktreeGrabbable } from './developOrder';

const row = (over: Partial<DevelopRow> = {}) => ({ removing: false, ...over }) as DevelopRow;
const wt = (sessionId: number | null, over: Partial<DevelopWorktree> = {}): DevelopWorktree => ({
  repoId: 1,
  position: null,
  sessionId,
  isClone: false,
  creatingKey: null,
  rows: [row()],
  ...over,
});
const group = (worktrees: DevelopWorktree[], over: Partial<DevelopGroup> = {}) => ({ repo: { id: 1 }, worktrees, rows: [], heading: 'r', ...over }) as unknown as DevelopGroup;

describe('moveToSlot', () => {
  it('puts the card in the gap, counted in the order as it was', () => {
    expect(moveToSlot([1, 2, 3, 4], 1, 3)).toEqual([2, 3, 1, 4]);
    expect(moveToSlot([1, 2, 3, 4], 4, 1)).toEqual([1, 4, 2, 3]);
    expect(moveToSlot([1, 2, 3], 2, 0)).toEqual([2, 1, 3]);
    expect(moveToSlot([1, 2, 3], 2, 3)).toEqual([1, 3, 2]);
  });
  it('leaves the order alone for the gaps beside the card, and for an id that is not there', () => {
    expect(moveToSlot([1, 2, 3], 2, 1)).toEqual([1, 2, 3]);
    expect(moveToSlot([1, 2, 3], 2, 2)).toEqual([1, 2, 3]);
    expect(moveToSlot([1, 2, 3], 9, 0)).toEqual([1, 2, 3]);
  });
});

describe('moveByOne', () => {
  it('moves up and down, and is null at the ends', () => {
    expect(moveByOne([1, 2, 3], 2, -1)).toEqual([2, 1, 3]);
    expect(moveByOne([1, 2, 3], 2, 1)).toEqual([1, 3, 2]);
    expect(moveByOne([1, 2, 3], 1, -1)).toBeNull();
    expect(moveByOne([1, 2, 3], 3, 1)).toBeNull();
    expect(moveByOne([1, 2, 3], 9, 1)).toBeNull();
  });
});

describe('slotAt', () => {
  it('counts the cards whose middle is above the pointer', () => {
    const tops = [0, 50, 100];
    const bottoms = [40, 90, 140];
    expect(slotAt(-10, tops, bottoms)).toBe(0);
    expect(slotAt(19, tops, bottoms)).toBe(0);
    expect(slotAt(21, tops, bottoms)).toBe(1);
    expect(slotAt(95, tops, bottoms)).toBe(2);
    expect(slotAt(500, tops, bottoms)).toBe(3);
  });
});

describe('withPositions', () => {
  it('numbers the listed items from 0 in order and leaves the others', () => {
    const list = [
      { id: 1, develop_position: null },
      { id: 2, develop_position: 7 },
      { id: 3, develop_position: 4 },
    ];
    expect(withPositions(list, [3, 1, 99])).toEqual([
      { id: 1, develop_position: 1 },
      { id: 2, develop_position: 7 },
      { id: 3, develop_position: 0 },
    ]);
  });
});

describe('the range and what can be grabbed', () => {
  const clone = wt(null, { isClone: true });
  const made = wt(null, { creatingKey: 'k' });
  const a = wt(5);
  const deleting = wt(6, { rows: [row({ removing: true })] });
  const g = group([clone, made, a, deleting]);

  it('leaves out the default-branch row and a worktree being made, and keeps one being deleted', () => {
    expect(orderedWorktrees(g).map((w) => w.sessionId)).toEqual([5, 6]);
  });
  it('lets only an ordinary worktree be grabbed', () => {
    expect(worktreeGrabbable(a, g)).toBe(true);
    expect(worktreeGrabbable(clone, g)).toBe(false);
    expect(worktreeGrabbable(made, g)).toBe(false);
    expect(worktreeGrabbable(deleting, g)).toBe(false);
    expect(worktreeGrabbable(a, group([a], { deleting: true }))).toBe(false);
    expect(repoGrabbable(g)).toBe(true);
    expect(repoGrabbable(group([a], { deleting: true }))).toBe(false);
  });
});

describe('orderBody', () => {
  it('is the snake-case body of the API', () => {
    expect(orderBody({ repoIds: [2, 1] })).toEqual({ repo_ids: [2, 1] });
    expect(orderBody({ repoId: 1, sessionIds: [3, 2] })).toEqual({ repo_id: 1, session_ids: [3, 2] });
  });
});
