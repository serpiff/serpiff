import { describe, expect, it } from 'vitest';

import { computeSearchOrigin, isRowOnScreen, type SearchOriginFile } from './searchOrigin';

describe('computeSearchOrigin', () => {
  it('returns null for no files', () => {
    expect(computeSearchOrigin([], 0)).toBeNull();
  });

  it('picks the file straddling the threshold, and its first row at/after it', () => {
    const files: SearchOriginFile[] = [
      { path: 'a.go', top: -500, bottom: -10, rows: [{ row: 0, top: -500 }] },
      {
        path: 'b.go',
        top: -10,
        bottom: 200,
        rows: [
          { row: 0, top: -10 },
          { row: 1, top: 10 },
          { row: 2, top: 30 },
        ],
      },
      { path: 'c.go', top: 200, bottom: 400, rows: [{ row: 0, top: 200 }] },
    ];
    expect(computeSearchOrigin(files, 0)).toEqual({ path: 'b.go', row: 1 });
  });

  it('the threshold in the GAP between two cards picks the NEXT file, not the previous one', () => {
    // a.go ends at 100, b.go starts at 120 — a 20px gap straddles neither.
    const files: SearchOriginFile[] = [
      { path: 'a.go', top: -400, bottom: 100, rows: [{ row: 9, top: 80 }] },
      { path: 'b.go', top: 120, bottom: 500, rows: [{ row: 0, top: 120 }] },
    ];
    expect(computeSearchOrigin(files, 110)).toEqual({ path: 'b.go', row: 0 });
  });

  it('falls back to the last file whose top is at or above the threshold when there is no next file either', () => {
    // Scrolled past the end of the list of mounted sections (e.g. right at
    // the very bottom) — no file's [top, bottom) actually contains 0, and
    // none starts AFTER 0 either.
    const files: SearchOriginFile[] = [
      { path: 'a.go', top: -800, bottom: -400, rows: [{ row: 0, top: -800 }] },
      { path: 'b.go', top: -400, bottom: -100, rows: [{ row: 0, top: -400 }] },
    ];
    expect(computeSearchOrigin(files, 0)?.path).toBe('b.go');
  });

  it('falls back to the very first file when none has a top at or above the threshold either', () => {
    const files: SearchOriginFile[] = [
      { path: 'a.go', top: 50, bottom: 100, rows: [{ row: 0, top: 50 }] },
      { path: 'b.go', top: 100, bottom: 150, rows: [{ row: 0, top: 100 }] },
    ];
    expect(computeSearchOrigin(files, -1000)?.path).toBe('a.go');
  });

  it('row 0 (not null) when the chosen file has no mounted rows at all', () => {
    const files: SearchOriginFile[] = [{ path: 'a.go', top: -50, bottom: 500, rows: [] }];
    expect(computeSearchOrigin(files, 0)).toEqual({ path: 'a.go', row: 0 });
  });

  it('the LAST (nearest) mounted row when every mounted row is above the threshold', () => {
    const files: SearchOriginFile[] = [
      {
        path: 'a.go',
        top: -50,
        bottom: 500,
        rows: [
          { row: 5, top: -40 },
          { row: 6, top: -20 },
        ],
      },
    ];
    expect(computeSearchOrigin(files, 0)).toEqual({ path: 'a.go', row: 6 });
  });
});

describe('isRowOnScreen', () => {
  it('null row (no DOM element at all -- a different file, or hidden inside a fold) is never on screen', () => {
    expect(isRowOnScreen(null, 800)).toBe(false);
  });

  it('a row fully inside the pane is on screen', () => {
    expect(isRowOnScreen({ top: 100, bottom: 120 }, 800)).toBe(true);
  });

  it('a row straddling the pane\'s own top edge (scrolled halfway past) is still on screen', () => {
    expect(isRowOnScreen({ top: -10, bottom: 10 }, 800)).toBe(true);
  });

  it('a row straddling the pane\'s own bottom edge is still on screen', () => {
    expect(isRowOnScreen({ top: 790, bottom: 810 }, 800)).toBe(true);
  });

  it('a row entirely above the pane (scrolled fully past) is not on screen', () => {
    expect(isRowOnScreen({ top: -50, bottom: -5 }, 800)).toBe(false);
  });

  it('a row entirely below the pane is not on screen', () => {
    expect(isRowOnScreen({ top: 850, bottom: 900 }, 800)).toBe(false);
  });

  it('a row exactly touching the pane\'s edges (zero-overlap) is not on screen', () => {
    expect(isRowOnScreen({ top: -20, bottom: 0 }, 800)).toBe(false);
    expect(isRowOnScreen({ top: 800, bottom: 820 }, 800)).toBe(false);
  });
});
