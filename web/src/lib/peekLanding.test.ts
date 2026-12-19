import { describe, expect, it } from 'vitest';

import { choosePeekLanding } from './peekLanding';

const H = 40;
const S = 24;

// Row 5 is the declaration's anchor row. Split draws it once (item 10); Unified draws
// its `-` line at 10 and its `+` line (rowDisplayIndex) at 11. Row 8 is mid-declaration.
const split = new Map([[5, 10], [8, 13]]);
const unified = new Map([[5, 10], [8, 14]]);

describe('choosePeekLanding', () => {
  it('lands on the requested line with the strip clearance when it is mid-declaration (Split)', () => {
    expect(choosePeekLanding({ callRowIndex: 8, callDisplayIndex: 13, anchorRow: 5, firstRowDisplayIndex: split, headerHeight: H, stripHeight: S })).toEqual({
      targetRow: 8,
      displayIndex: 13,
      clearance: H + S,
    });
  });

  it('lands on the requested line with the strip clearance when it is mid-declaration (Unified)', () => {
    expect(choosePeekLanding({ callRowIndex: 8, callDisplayIndex: 14, anchorRow: 5, firstRowDisplayIndex: unified, headerHeight: H, stripHeight: S })).toEqual({
      targetRow: 8,
      displayIndex: 14,
      clearance: H + S,
    });
  });

  it('lands on the anchor without the strip clearance when the line is the anchor row (Split)', () => {
    expect(choosePeekLanding({ callRowIndex: 5, callDisplayIndex: 10, anchorRow: 5, firstRowDisplayIndex: split, headerHeight: H, stripHeight: S })).toEqual({
      targetRow: 5,
      displayIndex: 10,
      clearance: H,
    });
  });

  it('lands on the anchor as drawn (its `-` line), not the `+` line, when the line is the anchor row (Unified)', () => {
    expect(choosePeekLanding({ callRowIndex: 5, callDisplayIndex: 11, anchorRow: 5, firstRowDisplayIndex: unified, headerHeight: H, stripHeight: S })).toEqual({
      targetRow: 5,
      displayIndex: 10,
      clearance: H,
    });
  });

  it.each([
    ['Split', split],
    ['Unified', unified],
  ])('falls back to the anchor when the line is not found (%s)', (_name, first) => {
    expect(choosePeekLanding({ callRowIndex: -1, callDisplayIndex: undefined, anchorRow: 5, firstRowDisplayIndex: first, headerHeight: H, stripHeight: S })).toEqual({
      targetRow: 5,
      displayIndex: 10,
      clearance: H,
    });
    // Found in `rows` but not displayed (a gap that could not be opened): same fallback.
    expect(choosePeekLanding({ callRowIndex: 8, callDisplayIndex: undefined, anchorRow: 5, firstRowDisplayIndex: first, headerHeight: H, stripHeight: S }).displayIndex).toBe(10);
  });

  it('has no target row when the line is not found and the declaration has no rows', () => {
    expect(choosePeekLanding({ callRowIndex: -1, callDisplayIndex: undefined, anchorRow: null, firstRowDisplayIndex: split, headerHeight: H, stripHeight: S }).targetRow).toBe(null);
  });

  it('reports an unmounted anchor row as an undefined display index', () => {
    expect(choosePeekLanding({ callRowIndex: -1, callDisplayIndex: undefined, anchorRow: 5, firstRowDisplayIndex: new Map(), headerHeight: H, stripHeight: S }).displayIndex).toBeUndefined();
  });
});
