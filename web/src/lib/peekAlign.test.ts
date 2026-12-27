import { describe, expect, it } from 'vitest';

import type { DeclEntry } from '../api/types';

import { cascadeFollowsTick, isPeekAlignTargetOffscreen, movedSince, peekAlignClearance, peekAlignHold, peekAlignRowIndex, peekLinkOrigin } from './peekAlign';
import type { PeekChain } from './peekChain';
import { STRIP_HEIGHT_PX } from './scrollAlign';

const H = 40;
const PH = 29;
const link = (fromLocalIndex: number | null) => ({ decl: {} as never, fromLocalIndex });

describe('peekLinkOrigin', () => {
  const chain: PeekChain = [link(null), link(3), link(7), link(null)];
  it('is the root row for level 0', () => {
    expect(peekLinkOrigin(chain, 0, 12)).toEqual({ kind: 'row', row: 12, side: 'right' });
  });
  it('keeps the clicked side for level 0', () => {
    expect(peekLinkOrigin(chain, 0, 12, 'left')).toEqual({ kind: 'row', row: 12, side: 'left' });
  });
  it('is the parent card line for a deeper level', () => {
    expect(peekLinkOrigin(chain, 1, 12)).toEqual({ kind: 'peekLine', row: 12, depth: 0, localIndex: 3, side: 'right' });
    expect(peekLinkOrigin(chain, 2, 12)).toEqual({ kind: 'peekLine', row: 12, depth: 1, localIndex: 7, side: 'right' });
  });
  it('falls back to the root row without fromLocalIndex (defensive)', () => {
    expect(peekLinkOrigin(chain, 3, 12)).toEqual({ kind: 'row', row: 12, side: 'right' });
  });
});

// A unit covering rows 5..9 whose anchor row is 5.
const unit = { segments: [{ start: 5, end: 10 }] } as unknown as DeclEntry;
describe('peekAlignClearance', () => {
  const base = {
    decls: [unit],
    headerHeight: H,
    peekHeaderHeight: PH,
    rowDisplayIndex: new Map([[5, 11], [8, 14]]),
    baseRowDisplayIndex: new Map([[5, 10]]),
    firstRowDisplayIndex: new Map([[5, 10], [8, 14]]),
  };
  it('lowers a card line by its heading, whatever the units', () => {
    const t = { kind: 'peekLine', row: 8, depth: 0, localIndex: 1, side: 'right' } as const;
    expect(peekAlignClearance(t, base)).toBe(H + PH);
    expect(peekAlignClearance(t, { ...base, decls: null })).toBe(H + PH);
    expect(peekAlignClearance(t, { ...base, decls: [] })).toBe(H + PH);
    expect(peekAlignClearance(t, { ...base, peekHeaderHeight: 33 })).toBe(H + 33);
  });
  it('does not lower a row with no covering unit', () => {
    expect(peekAlignClearance({ kind: 'row', row: 8, side: 'right' }, { ...base, decls: [] })).toBe(H);
    expect(peekAlignClearance({ kind: 'row', row: 8, side: 'right' }, { ...base, decls: null })).toBe(H);
  });
  it('lowers a mid-declaration row, not the anchor row (Split)', () => {
    const split = new Map([[5, 10], [8, 13]]);
    const ctx = { ...base, rowDisplayIndex: split, firstRowDisplayIndex: split };
    expect(peekAlignClearance({ kind: 'row', row: 8, side: 'right' }, ctx)).toBe(H + STRIP_HEIGHT_PX);
    expect(peekAlignClearance({ kind: 'row', row: 5, side: 'right' }, ctx)).toBe(H);
  });
  it('compares display items in Unified: the anchor row aligned on its + line is lowered', () => {
    expect(peekAlignClearance({ kind: 'row', row: 5, side: 'right' }, base)).toBe(H + STRIP_HEIGHT_PX);
  });
  it('aligns a left click in Unified on the `-` line, which is the anchor item: no strip room', () => {
    expect(peekAlignRowIndex(5, 'left', base)).toBe(10);
    expect(peekAlignRowIndex(5, 'right', base)).toBe(11);
    expect(peekAlignRowIndex(8, 'left', base)).toBe(14); // No `-` line (Split): the head line
    expect(peekAlignClearance({ kind: 'row', row: 5, side: 'left' }, base)).toBe(H);
  });
});

describe('cascadeFollowsTick', () => {
  it('is true for the same row within the window', () => {
    expect(cascadeFollowsTick({ row: 4, at: 1000 }, 4, 1000)).toBe(true);
    expect(cascadeFollowsTick({ row: 4, at: 1000 }, 4, 3999)).toBe(true);
  });
  it('is false without a mark (a `v` key, a file-level Viewed, another file)', () => {
    expect(cascadeFollowsTick(null, 4, 1000)).toBe(false);
  });
  it('is false for another row or after the window', () => {
    expect(cascadeFollowsTick({ row: 5, at: 1000 }, 4, 1000)).toBe(false);
    expect(cascadeFollowsTick({ row: 4, at: 1000 }, 4, 4001)).toBe(false);
  });
});

describe('movedSince', () => {
  it('is true only for input strictly after the click', () => {
    expect(movedSince(100, 101)).toBe(true);
    expect(movedSince(100, 100)).toBe(false);
    expect(movedSince(100, 50)).toBe(false);
  });
  it('does not count the checkbox\'s own pointerdown before a tick mark (Viewed cascade)', () => {
    expect(movedSince(2000, 1990)).toBe(false);
    expect(movedSince(2000, 2500)).toBe(true);
  });
  it('is false without a click time (a pick from the list)', () => {
    expect(movedSince(undefined, 999)).toBe(false);
  });
});

describe('isPeekAlignTargetOffscreen', () => {
  const pane = { top: 100, bottom: 700 };
  it('is on screen when the whole row is inside the visible range', () => {
    expect(isPeekAlignTargetOffscreen({ top: 200, bottom: 220 }, pane, 40)).toBe(false);
    expect(isPeekAlignTargetOffscreen({ top: 140, bottom: 700 }, pane, 40)).toBe(false);
  });
  it('is off screen when the top is under the clearance', () => {
    expect(isPeekAlignTargetOffscreen({ top: 130, bottom: 160 }, pane, 40)).toBe(true);
  });
  it('tolerates exactly 1px of slack on each edge, no more', () => {
    expect(isPeekAlignTargetOffscreen({ top: 139, bottom: 160 }, pane, 40)).toBe(false);
    expect(isPeekAlignTargetOffscreen({ top: 138.5, bottom: 160 }, pane, 40)).toBe(true);
    expect(isPeekAlignTargetOffscreen({ top: 690, bottom: 701 }, pane, 40)).toBe(false);
    expect(isPeekAlignTargetOffscreen({ top: 690, bottom: 701.5 }, pane, 40)).toBe(true);
  });
  it('is off screen when the bottom sticks out of the pane', () => {
    expect(isPeekAlignTargetOffscreen({ top: 690, bottom: 720 }, pane, 40)).toBe(true);
  });
  it('is off screen when entirely outside', () => {
    expect(isPeekAlignTargetOffscreen({ top: -50, bottom: -30 }, pane, 40)).toBe(true);
    expect(isPeekAlignTargetOffscreen({ top: 900, bottom: 920 }, pane, 40)).toBe(true);
  });
  it('is off screen when the row element is not in the DOM', () => {
    expect(isPeekAlignTargetOffscreen(null, pane, 40)).toBe(true);
  });
});

describe('peekAlignHold', () => {
  const pane = { top: 100, bottom: 700 };
  const rect = (top: number) => ({ top, bottom: top + 20 });

  it('keeps a line in view at its offset below the pane top, on an open and on a close', () => {
    expect(peekAlignHold('open', rect(500), pane, 30)).toBe(400);
    expect(peekAlignHold('close', rect(500), pane, 30)).toBe(400);
  });

  it('an open keeps a drawn line even off screen or under the header', () => {
    expect(peekAlignHold('open', rect(-200), pane, 30)).toBe(-300);
    expect(peekAlignHold('open', rect(900), pane, 30)).toBe(800);
    expect(peekAlignHold('open', rect(110), pane, 30)).toBe(10);
  });

  it('a close keeps nothing for a line off screen or under the header', () => {
    expect(peekAlignHold('close', rect(-200), pane, 30)).toBeNull();
    expect(peekAlignHold('close', rect(900), pane, 30)).toBeNull();
    expect(peekAlignHold('close', rect(110), pane, 30)).toBeNull();
  });

  it('an open keeps nothing once the whole section is above the pane', () => {
    expect(peekAlignHold('open', rect(-200), pane, 30, { top: -900, bottom: 100 })).toBeNull();
    expect(peekAlignHold('open', rect(-200), pane, 30, { top: -900, bottom: 101 })).toBe(-300);
  });

  it('keeps nothing for a line that is not drawn', () => {
    expect(peekAlignHold('open', null, pane, 30)).toBeNull();
    expect(peekAlignHold('close', null, pane, 30)).toBeNull();
  });
});
