import { describe, expect, it } from 'vitest';

import type { DiffRow, RowKind } from '../api/types';
import { commentableRows } from './comments';
import {
  autoScrollDelta,
  canEndOnCommentable,
  dragLineFor,
  draftTookTarget,
  dragOutcome,
  dragRangeLines,
  dragRowIndices,
  exceedsDragThreshold,
  limitAutoScroll,
  pressAnchorLine,
  selectionEndRow,
  selectionOutcome,
  selectionRowIndices,
  shrinkSelectionToCommentable,
  tapSelection,
} from './rangeDrag';
import type { LineSelection } from './rangeDrag';

/** `'.'` context, `'a'` added, `'r'` removed — line numbers per side count
 * only the rows that side has (so left and right numbers diverge). */
function rows(spec: string): DiffRow[] {
  const kinds: Record<string, RowKind> = { '.': 'context', a: 'added', r: 'removed' };
  let l = 0;
  let r = 0;
  return [...spec].map((c) => {
    const kind = kinds[c];
    const left = kind === 'added' ? null : { number: ++l, text: '' };
    const right = kind === 'removed' ? null : { number: ++r, text: '' };
    return { left, right, kind };
  });
}

describe('exceedsDragThreshold', () => {
  it('treats up to 3px on both axes as a click', () => {
    expect(exceedsDragThreshold(0, 0)).toBe(false);
    expect(exceedsDragThreshold(3, -3)).toBe(false);
  });
  it('is a drag past 3px on either axis, either direction', () => {
    expect(exceedsDragThreshold(4, 0)).toBe(true);
    expect(exceedsDragThreshold(0, -4)).toBe(true);
  });
});

describe('canEndOnCommentable', () => {
  // 20 context rows around one change: only rows within CONTEXT of the
  // change are commentable, the rest is a gap.
  const spec = '.'.repeat(20) + 'a' + '.'.repeat(20);
  const r = rows(spec);
  const commentable = commentableRows(r);
  const changed = 20;

  it('accepts a commentable row on the same side', () => {
    expect(canEndOnCommentable(commentable, 'right', changed + 1)).toBe(true);
    expect(canEndOnCommentable(commentable, 'right', changed - 1)).toBe(true);
  });
  it('refuses a row outside the accepted range (a gap)', () => {
    expect(canEndOnCommentable(commentable, 'right', 0)).toBe(false);
  });
  it('refuses a row with no commentable line on the dragged side', () => {
    // The added row has no left line: a left drag cannot end on it.
    expect(canEndOnCommentable(commentable, 'left', changed)).toBe(false);
    const rr = rows('.r.');
    expect(canEndOnCommentable(commentableRows(rr), 'right', 1)).toBe(false); // removed: no right line
    expect(canEndOnCommentable(commentableRows(rr), 'left', 1)).toBe(true);
  });
});

describe('dragRangeLines', () => {
  const r = rows('..r.a.');
  it('normalizes a downward drag', () => {
    expect(dragRangeLines(r, 'right', 0, 3)).toEqual({ start: 1, end: 3 });
  });
  it('normalizes an upward drag the same way', () => {
    expect(dragRangeLines(r, 'right', 3, 0)).toEqual({ start: 1, end: 3 });
  });
  it('is a single line when the ends coincide', () => {
    expect(dragRangeLines(r, 'right', 1, 1)).toEqual({ start: 2, end: 2 });
  });
  it('uses the dragged side numbering', () => {
    expect(dragRangeLines(r, 'left', 0, 3)).toEqual({ start: 1, end: 4 });
  });
  it('is null when an end has no line on that side', () => {
    expect(dragRangeLines(r, 'right', 0, 2)).toBeNull(); // row 2 is removed
  });
});

describe('dragRowIndices', () => {
  const r = rows('..r.a.');
  it('is null for a single row', () => {
    expect(dragRowIndices(r, 'right', 2, 2)).toBeNull();
  });
  it('covers the rows between the ends that have a line on the side', () => {
    expect(dragRowIndices(r, 'right', 0, 4)).toEqual(new Set([0, 1, 3, 4]));
    expect(dragRowIndices(r, 'right', 4, 0)).toEqual(new Set([0, 1, 3, 4]));
    expect(dragRowIndices(r, 'left', 0, 4)).toEqual(new Set([0, 1, 2, 3]));
  });
});

describe('autoScrollDelta', () => {
  it('is 0 in the middle of the pane', () => {
    expect(autoScrollDelta(300, 0, 600)).toBe(0);
  });
  it('scrolls up near the top edge, faster the closer', () => {
    const slow = autoScrollDelta(40, 0, 600);
    const fast = autoScrollDelta(5, 0, 600);
    expect(slow).toBeLessThan(0);
    expect(fast).toBeLessThan(slow);
  });
  it('scrolls down near the bottom edge and caps the speed past it', () => {
    expect(autoScrollDelta(590, 0, 600)).toBeGreaterThan(0);
    expect(autoScrollDelta(5000, 0, 600)).toBe(24);
    expect(autoScrollDelta(-5000, 0, 600)).toBe(-24);
  });
});

describe('limitAutoScroll', () => {
  const pane = { top: 0, bottom: 600 };
  it('passes the delta while the grid extends past the pane edge', () => {
    expect(limitAutoScroll(-10, { top: -100, bottom: 900 }, pane)).toBe(-10);
    expect(limitAutoScroll(10, { top: -100, bottom: 900 }, pane)).toBe(10);
  });
  it('stops at the grid edge once it is inside the pane', () => {
    expect(limitAutoScroll(-10, { top: 20, bottom: 900 }, pane)).toBe(0);
    expect(limitAutoScroll(10, { top: -100, bottom: 580 }, pane)).toBe(0);
  });
});

describe('dragOutcome', () => {
  const range = { start: 3, end: 5 };
  const newDraft = { path: 'a.go', side: 'right' as const, commentId: null, replyToThreadId: null };
  it('changes only the range of the NEW draft open on the same file and side', () => {
    expect(dragOutcome(newDraft, 'a.go', 'right', range)).toEqual({ type: 'setRange', range });
  });
  it('opens a draft when none is open', () => {
    expect(dragOutcome(null, 'a.go', 'right', range)).toEqual({ type: 'open', line: 5, startLine: 3 });
  });
  it('opens (not retargets) for another side, another file, an EDIT or a REPLY', () => {
    const open = { type: 'open', line: 5, startLine: 3 };
    expect(dragOutcome({ ...newDraft, side: 'left' }, 'a.go', 'right', range)).toEqual(open);
    expect(dragOutcome({ ...newDraft, path: 'b.go' }, 'a.go', 'right', range)).toEqual(open);
    expect(dragOutcome({ ...newDraft, commentId: 'c1' }, 'a.go', 'right', range)).toEqual(open);
    expect(dragOutcome({ ...newDraft, replyToThreadId: 't1' }, 'a.go', 'right', range)).toEqual(open);
  });
  it('treats a one-line range as a plain click, even over the same NEW draft', () => {
    expect(dragOutcome(newDraft, 'a.go', 'right', { start: 4, end: 4 })).toEqual({ type: 'open', line: 4 });
  });
});

describe('pressAnchorLine', () => {
  const sel: LineSelection = { path: 'a.go', side: 'right', anchorLine: 4, endLine: 9 };
  it('keeps the anchor of a selection on the same file and side while Shift is held', () => {
    expect(pressAnchorLine(sel, 'a.go', 'right', 12, true)).toBe(4);
  });
  it('is the pressed line without Shift', () => {
    expect(pressAnchorLine(sel, 'a.go', 'right', 12, false)).toBe(12);
  });
  it('is the pressed line for another side, another file, or no selection', () => {
    expect(pressAnchorLine(sel, 'a.go', 'left', 12, true)).toBe(12);
    expect(pressAnchorLine(sel, 'b.go', 'right', 12, true)).toBe(12);
    expect(pressAnchorLine(null, 'a.go', 'right', 12, true)).toBe(12);
  });
});

describe('selectionRowIndices / selectionEndRow', () => {
  const r = rows('..r.a.');
  it('covers every row with a line on the side between the ends, even for one line', () => {
    expect(selectionRowIndices(r, { path: 'a', side: 'right', anchorLine: 4, endLine: 1 })).toEqual(new Set([0, 1, 3, 4]));
    expect(selectionRowIndices(r, { path: 'a', side: 'right', anchorLine: 2, endLine: 2 })).toEqual(new Set([1]));
    expect(selectionRowIndices(r, { path: 'a', side: 'left', anchorLine: 3, endLine: 4 })).toEqual(new Set([2, 3]));
  });
  it('finds the end line row on the selection side', () => {
    expect(selectionEndRow(r, { path: 'a', side: 'right', anchorLine: 1, endLine: 4 })).toBe(4);
    expect(selectionEndRow(r, { path: 'a', side: 'right', anchorLine: 1, endLine: 99 })).toBeNull();
  });
});

describe('shrinkSelectionToCommentable', () => {
  // 20 context rows, one change, 20 more: only rows near the change are
  // commentable; the right line numbers equal row index + 1 here.
  const r = rows('.'.repeat(20) + 'a' + '.'.repeat(20));
  const commentable = commentableRows(r);
  const near = [...commentable.keys()].filter((i) => commentable.get(i)?.right);
  const first = Math.min(...near);
  const last = Math.max(...near);
  it('keeps a range whose ends are both commentable (a gap between is fine)', () => {
    expect(shrinkSelectionToCommentable(r, commentable, 'right', first + 1, last + 1)).toEqual({ start: first + 1, end: last + 1 });
  });
  it('orders the ends whichever was chosen first', () => {
    expect(shrinkSelectionToCommentable(r, commentable, 'right', last + 1, first + 1)).toEqual({ start: first + 1, end: last + 1 });
  });
  it('shrinks an anchor outside the accepted range toward the end', () => {
    expect(shrinkSelectionToCommentable(r, commentable, 'right', 1, last + 1)).toEqual({ start: first + 1, end: last + 1 });
    expect(shrinkSelectionToCommentable(r, commentable, 'right', 41, first + 1)).toEqual({ start: first + 1, end: last + 1 });
  });
  it('is null when the end itself is not commentable', () => {
    expect(shrinkSelectionToCommentable(r, commentable, 'right', first + 1, 1)).toBeNull();
  });
  it('is one line when the ends coincide', () => {
    expect(shrinkSelectionToCommentable(r, commentable, 'right', first + 1, first + 1)).toEqual({ start: first + 1, end: first + 1 });
  });
});

describe('selectionOutcome', () => {
  const r = rows('...a...');
  const commentable = commentableRows(r);
  const sel: LineSelection = { path: 'a.go', side: 'right', anchorLine: 2, endLine: 5 };
  const newDraft = { path: 'a.go', side: 'right' as const, commentId: null, replyToThreadId: null };
  it('opens a range from the selection end line "+"', () => {
    expect(selectionOutcome(sel, null, 'a.go', 'right', 5, r, commentable)).toEqual({ type: 'open', line: 5, startLine: 2 });
  });
  it('sets the range of the NEW draft open on the same file and side', () => {
    expect(selectionOutcome(sel, newDraft, 'a.go', 'right', 5, r, commentable)).toEqual({ type: 'setRange', range: { start: 2, end: 5 } });
  });
  it('sets even a one-line range on the open NEW draft, but only opens a plain one otherwise', () => {
    const one = { ...sel, anchorLine: 5 };
    expect(selectionOutcome(one, newDraft, 'a.go', 'right', 5, r, commentable)).toEqual({ type: 'setRange', range: { start: 5, end: 5 } });
    expect(selectionOutcome(one, null, 'a.go', 'right', 5, r, commentable)).toEqual({ type: 'open', line: 5 });
    expect(selectionOutcome(one, { ...newDraft, replyToThreadId: 't' }, 'a.go', 'right', 5, r, commentable)).toEqual({ type: 'open', line: 5 });
  });
  it('goes the single click way when a many-line selection shrank to one line, even over the same NEW draft', () => {
    const r2 = rows('.'.repeat(20) + 'a' + '.'.repeat(20));
    const c2 = commentableRows(r2);
    const near = [...c2.keys()].filter((i) => c2.get(i)?.right);
    const first = Math.min(...near) + 1;
    const far = { path: 'a.go', side: 'right' as const, anchorLine: 1, endLine: first };
    expect(selectionOutcome(far, newDraft, 'a.go', 'right', first, r2, c2)).toEqual({ type: 'open', line: first });
    expect(selectionOutcome(far, null, 'a.go', 'right', first, r2, c2)).toEqual({ type: 'open', line: first });
  });
  it('is null for any other "+": another line, side, file, or no selection', () => {
    expect(selectionOutcome(sel, null, 'a.go', 'right', 3, r, commentable)).toBeNull();
    expect(selectionOutcome(sel, null, 'a.go', 'left', 5, r, commentable)).toBeNull();
    expect(selectionOutcome(sel, null, 'b.go', 'right', 5, r, commentable)).toBeNull();
    expect(selectionOutcome(null, null, 'a.go', 'right', 5, r, commentable)).toBeNull();
  });
});

describe('draftTookTarget', () => {
  const d = { path: 'a.go', side: 'right' as const, line: 5, commentId: null, replyToThreadId: null };
  it('is true for the NEW draft at that very line (opened, or re-hit)', () => {
    expect(draftTookTarget(d, 'a.go', 'right', 5)).toBe(true);
  });
  it('is false when another file, side or line holds the draft (text kept elsewhere)', () => {
    expect(draftTookTarget({ ...d, path: 'b.go' }, 'a.go', 'right', 5)).toBe(false);
    expect(draftTookTarget({ ...d, side: 'left' }, 'a.go', 'right', 5)).toBe(false);
    expect(draftTookTarget({ ...d, line: 9 }, 'a.go', 'right', 5)).toBe(false);
  });
  it('is false for an EDIT or a REPLY left open, or no draft', () => {
    expect(draftTookTarget({ ...d, commentId: 'c1' }, 'a.go', 'right', 5)).toBe(false);
    expect(draftTookTarget({ ...d, replyToThreadId: 't1' }, 'a.go', 'right', 5)).toBe(false);
    expect(draftTookTarget(null, 'a.go', 'right', 5)).toBe(false);
  });
});

describe('dragLineFor', () => {
  it('has no line for a one-row range or outside the range', () => {
    expect(dragLineFor(3, 3, 3, 'right')).toBeNull();
    expect(dragLineFor(1, 3, 6, 'right')).toBeNull();
    expect(dragLineFor(7, 3, 6, 'right')).toBeNull();
  });
  it('splits a downward drag into start, mid and end pieces (every row between counts)', () => {
    expect(dragLineFor(3, 3, 6, 'left')).toEqual({ side: 'left', part: 'start', down: true });
    expect(dragLineFor(4, 3, 6, 'left')).toEqual({ side: 'left', part: 'mid', down: true });
    expect(dragLineFor(6, 3, 6, 'left')).toEqual({ side: 'left', part: 'end', down: true });
  });
  it('knows an upward drag', () => {
    expect(dragLineFor(6, 6, 3, 'right')).toEqual({ side: 'right', part: 'start', down: false });
    expect(dragLineFor(3, 6, 3, 'right')).toEqual({ side: 'right', part: 'end', down: false });
    expect(dragLineFor(5, 6, 3, 'right')).toMatchObject({ part: 'mid', down: false });
  });
});

// docs/design.md §10 "範囲と Suggest change": a selection made in a card belongs to that card — the diff's lines of the same
// file and side, and another card's, are other places.
describe('selections in a peek card', () => {
  const cardA = { hostPath: 'h.ts', originRow: 3, depth: 0, cardId: 'a' };
  const cardB = { hostPath: 'h.ts', originRow: 3, depth: 1, cardId: 'b' };
  const inA: LineSelection = { path: 'a.go', side: 'right', anchorLine: 4, endLine: 9, card: cardA };
  const inDiff: LineSelection = { path: 'a.go', side: 'right', anchorLine: 4, endLine: 9 };

  it('pressAnchorLine: Shift widens only a selection of the same place', () => {
    expect(pressAnchorLine(inA, 'a.go', 'right', 12, true, cardA)).toBe(4);
    expect(pressAnchorLine(inA, 'a.go', 'right', 12, true, cardB)).toBe(12);
    expect(pressAnchorLine(inA, 'a.go', 'right', 12, true)).toBe(12);
    expect(pressAnchorLine(inDiff, 'a.go', 'right', 12, true, cardA)).toBe(12);
    expect(pressAnchorLine(inDiff, 'a.go', 'right', 12, true)).toBe(4);
  });
  it('pressAnchorLine: the rows signature is not part of the place', () => {
    expect(pressAnchorLine(inA, 'a.go', 'right', 12, true, { ...cardA, rowsSig: 'later' })).toBe(4);
  });
  it('tapSelection: starts, widens and lets go in its own place; another place starts afresh and carries its card', () => {
    expect(tapSelection(null, 'a.go', 'right', 5, cardA)).toEqual({ path: 'a.go', side: 'right', anchorLine: 5, endLine: 5, card: cardA });
    expect(tapSelection(inA, 'a.go', 'right', 12, cardA)).toEqual({ path: 'a.go', side: 'right', anchorLine: 4, endLine: 12, card: cardA });
    expect(tapSelection(inA, 'a.go', 'right', 6, cardA)).toBeNull();
    expect(tapSelection(inA, 'a.go', 'right', 6, cardB)).toEqual({ path: 'a.go', side: 'right', anchorLine: 6, endLine: 6, card: cardB });
    expect(tapSelection(inA, 'a.go', 'right', 6)).toEqual({ path: 'a.go', side: 'right', anchorLine: 6, endLine: 6 });
    expect(tapSelection(inDiff, 'a.go', 'right', 6, cardA)).toEqual({ path: 'a.go', side: 'right', anchorLine: 6, endLine: 6, card: cardA });
  });
  it('selectionOutcome: the "+" of the selection end only in the selection\'s own place', () => {
    const r = rows('...a...');
    const commentable = commentableRows(r);
    const sel: LineSelection = { path: 'a.go', side: 'right', anchorLine: 2, endLine: 5, card: cardA };
    expect(selectionOutcome(sel, null, 'a.go', 'right', 5, r, commentable, cardA)).toEqual({ type: 'open', line: 5, startLine: 2 });
    expect(selectionOutcome(sel, null, 'a.go', 'right', 5, r, commentable)).toBeNull();
    expect(selectionOutcome(sel, null, 'a.go', 'right', 5, r, commentable, cardB)).toBeNull();
    expect(selectionOutcome({ ...sel, card: undefined }, null, 'a.go', 'right', 5, r, commentable, cardA)).toBeNull();
  });
  it('selectionOutcome: a left range shrinks against the whole file\'s rows, over a removed line the card does not draw', () => {
    // File rows: "r . r" — a card cut from the right lines draws only the context row; both removed rows (left lines 1 and 3) are the file's.
    const file = rows('r.r');
    const commentable = commentableRows(file);
    const sel: LineSelection = { path: 'a.go', side: 'left', anchorLine: 1, endLine: 3, card: cardA };
    expect(selectionOutcome(sel, null, 'a.go', 'left', 3, file, commentable, cardA)).toEqual({ type: 'open', line: 3, startLine: 1 });
  });
});
