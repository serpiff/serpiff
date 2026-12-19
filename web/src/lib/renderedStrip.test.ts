import { describe, expect, it } from 'vitest';
import { landingNeedsStrip, stickyStripKey, type StripLookup, type StripRow } from './renderedStrip';
import { STICKY_SLIVER_PX } from './scrollAlign';

// Pane top at y=0, header 40px tall (so the header line is y=40).
const PANE_TOP = 0;
const HEADER = 40;

function row(rowIndex: number, top: number, height: number): StripRow {
  return { top, bottom: top + height, kind: 'row', rowIndex };
}

/** `keys[i]` is the declaration covering row i; `anchors` maps a key to its anchor's bottom edge. */
function lookup(keys: (string | null)[], anchors: Record<string, number | null>): StripLookup {
  return {
    keyOfRow: (i) => keys[i] ?? null,
    anchorBottom: (k) => anchors[k] ?? null,
  };
}

describe('stickyStripKey', () => {
  const rows = [row(0, 0, 30), row(1, 30, 100)];
  const lk = lookup(['a', 'a'], { a: 30 });

  it('is null when the first row below the header has its anchor visible', () => {
    expect(stickyStripKey(rows, lk, 20)).toBeNull();
  });
  it('is the key when the anchor is scrolled above the header line', () => {
    expect(stickyStripKey(rows, lk, 50)).toBe('a');
  });
  it('treats an anchor bottom exactly on the header line as not visible', () => {
    const line = 40 + STICKY_SLIVER_PX;
    expect(stickyStripKey(rows, lookup(['a', 'a'], { a: line }), line)).toBe('a');
    expect(stickyStripKey(rows, lookup(['a', 'a'], { a: line + 1 }), line)).toBeNull();
  });
  it('treats a row bottom exactly on the header line as scrolled past', () => {
    expect(stickyStripKey(rows, lk, 30)).toBe('a'); // row 0 skipped, row 1 decides
  });
  it('is null for a preamble row or a folded/gap row, and the key when the anchor element is missing', () => {
    expect(stickyStripKey(rows, lookup([null, null], {}), 50)).toBeNull();
    const gap: StripRow = {
      top: 0,
      bottom: 100,
      kind: 'declFolded',
      rowIndex: null,
    };
    expect(stickyStripKey([gap, row(1, 100, 50)], lk, 50)).toBeNull();
    expect(stickyStripKey(rows, lookup(['a', 'a'], {}), 50)).toBe('a');
  });
  it('is null when every row is above the header line', () => {
    expect(stickyStripKey(rows, lk, 500)).toBeNull();
  });
});

describe('landingNeedsStrip', () => {
  const needs = (rows: StripRow[], lk: StripLookup, targetTop: number) =>
    landingNeedsStrip(rows, lk, PANE_TOP, HEADER, targetTop);

  it('lowers for a thread on a heading row (the popover is absolute, so the row height is unchanged)', () => {
    // The popover sits below the heading unit's bottom edge (30) by a gap, so
    // its top is 38; lining that up with the header pushes the heading row
    // off the top and row 1 (same declaration) becomes the first row below it.
    const rows = [row(0, 0, 30), row(1, 30, 60), row(2, 90, 60)];
    const lk = lookup(['h', 'h', 'h'], { h: 30 });
    expect(needs(rows, lk, 38)).toBe(true);
  });
  it('lowers for a match in the middle of a tall paragraph', () => {
    const rows = [row(0, 0, 30), row(1, 30, 400), row(2, 430, 40)];
    const lk = lookup(['h', 'h', 'h'], { h: 30 });
    expect(needs(rows, lk, 230)).toBe(true);
  });
  it('does not lower for a tall paragraph in the preamble (no covering declaration)', () => {
    const rows = [row(0, 0, 400), row(1, 400, 30), row(2, 430, 40)];
    const lk = lookup([null, 'h', 'h'], { h: 430 });
    expect(needs(rows, lk, 230)).toBe(false);
  });
  it('does not lower when no declaration covers any row (no ranges, no anchors)', () => {
    const rows = [row(0, 0, 400), row(1, 400, 40)];
    expect(needs(rows, lookup([null, null], {}), 230)).toBe(false);
  });
  it('does not lower for a match on the heading row itself (the anchor stays visible)', () => {
    const rows = [row(0, 0, 30), row(1, 30, 60)];
    const lk = lookup(['h', 'h'], { h: 30 });
    expect(needs(rows, lk, 0)).toBe(false);
  });
  it('does not lower when the first row after landing is a gap / declFolded row', () => {
    const gap: StripRow = {
      top: 100,
      bottom: 130,
      kind: 'declFolded',
      rowIndex: null,
    };
    const rows = [row(0, 0, 30), row(1, 30, 70), gap, row(2, 130, 40)];
    const lk = lookup(['h', 'h', 'h'], { h: 30 });
    expect(needs(rows, lk, 100)).toBe(false);
  });
  it('does not depend on the current scroll position', () => {
    const rows = [row(0, 0, 30), row(1, 30, 400)];
    const lk = lookup(['h', 'h'], { h: 30 });
    const moved = rows.map((r) => ({
      ...r,
      top: r.top - 500,
      bottom: r.bottom - 500,
    }));
    const movedLk = lookup(['h', 'h'], { h: -470 });
    expect(landingNeedsStrip(moved, movedLk, PANE_TOP, HEADER, 230 - 500)).toBe(needs(rows, lk, 230));
  });
});
