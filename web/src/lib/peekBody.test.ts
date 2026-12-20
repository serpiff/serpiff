import { describe, expect, it } from 'vitest';

import type { DeclRef, DiffRow } from '../api/types';
import { PEEK_CONTEXT_ABOVE, PEEK_EXPAND_STEP, PEEK_MAX_LINES, peekBodyLineDrawn, peekHeaderIndex, peekHeaderSelector, peekBodyWindow, peekBodyWindowOf, sliceDeclBodyRows } from './peekBody';
import type { PeekLink } from './peekChain';

function decl(overrides: Partial<DeclRef> = {}): DeclRef {
  return {
    path: 'a.go',
    key: 'Foo',
    name: 'Foo',
    kind: 'func',
    start_line: 2,
    end_line: 4,
    in_repo: true,
    in_diff: true,
    status: null,
    viewed: null,
    changed_since_viewed: null,
    is_definition_site: false,
    name_span: null,
    resolved_line: 2,
    resolved_char: 0,
    narrowed: false,
    head_end_line: null,
    ...overrides,
  };
}

function contextRow(n: number, text = `line ${n}`): DiffRow {
  return { left: { number: n, text }, right: { number: n, text }, kind: 'context' };
}

function removedRow(n: number, text = `removed ${n}`): DiffRow {
  return { left: { number: n, text }, right: null, kind: 'removed' };
}

describe('sliceDeclBodyRows', () => {
  it('returns null when no source is given at all (still loading/errored)', () => {
    expect(sliceDeclBodyRows(decl(), null)).toBeNull();
  });

  describe('kind: "diff"', () => {
    it('keeps only rows whose RIGHT line falls within [start_line, end_line]', () => {
      const rows = [contextRow(1), contextRow(2), contextRow(3), contextRow(4), contextRow(5)];
      const out = sliceDeclBodyRows(decl({ start_line: 2, end_line: 4 }), { kind: 'diff', rows });
      expect(out).toEqual([contextRow(2), contextRow(3), contextRow(4)]);
    });

    it('never includes a removed (left-only) row, even inside the range', () => {
      const rows = [contextRow(2), removedRow(3), contextRow(4)];
      const out = sliceDeclBodyRows(decl({ start_line: 2, end_line: 4 }), { kind: 'diff', rows });
      expect(out).toEqual([contextRow(2), contextRow(4)]);
    });
  });

  describe('kind: "source"', () => {
    it('builds one synthetic all-context row per line in range, left always null', () => {
      const text = 'one\ntwo\nthree\nfour\nfive';
      const out = sliceDeclBodyRows(decl({ start_line: 2, end_line: 4 }), { kind: 'source', text });
      expect(out).toEqual([
        { left: null, right: { number: 2, text: 'two' }, kind: 'context' },
        { left: null, right: { number: 3, text: 'three' }, kind: 'context' },
        { left: null, right: { number: 4, text: 'four' }, kind: 'context' },
      ]);
    });

    it('stops early if the text has fewer lines than end_line (a stale/mismatched decl)', () => {
      const text = 'one\ntwo\nthree';
      const out = sliceDeclBodyRows(decl({ start_line: 2, end_line: 10 }), { kind: 'source', text });
      expect(out).toEqual([
        { left: null, right: { number: 2, text: 'two' }, kind: 'context' },
        { left: null, right: { number: 3, text: 'three' }, kind: 'context' },
      ]);
    });
  });
});

describe('peekBodyWindow (Issue #152)', () => {
  it('draws a body of at most PEEK_MAX_LINES whole, whatever the header and expansion', () => {
    expect(peekBodyWindow(0, null)).toEqual({ start: 0, end: 0, above: 0, below: 0 });
    expect(peekBodyWindow(PEEK_MAX_LINES, 150)).toEqual({ start: 0, end: PEEK_MAX_LINES, above: 0, below: 0 });
  });

  it('starts PEEK_CONTEXT_ABOVE lines above the header line for a longer body', () => {
    expect(peekBodyWindow(1000, 300)).toEqual({
      start: 300 - PEEK_CONTEXT_ABOVE,
      end: 300 - PEEK_CONTEXT_ABOVE + PEEK_MAX_LINES,
      above: 290,
      below: 1000 - 490,
    });
  });

  it('keeps the header line near the top when it is near the end, with a shorter window', () => {
    expect(peekBodyWindow(1000, 995)).toEqual({ start: 985, end: 1000, above: 985, below: 0 });
  });

  it('shifts to the start when the header line is near it, and when it is unknown', () => {
    expect(peekBodyWindow(1000, 3)).toEqual({ start: 0, end: 200, above: 0, below: 800 });
    expect(peekBodyWindow(1000, null)).toEqual({ start: 0, end: 200, above: 0, below: 800 });
  });

  it('widens by the expanded lines, clamped to the body', () => {
    expect(peekBodyWindow(1000, 300, { above: PEEK_EXPAND_STEP, below: 0 })).toMatchObject({ start: 90, end: 490 });
    expect(peekBodyWindow(1000, 300, { above: 0, below: PEEK_EXPAND_STEP })).toMatchObject({ start: 290, end: 690 });
    expect(peekBodyWindow(1000, 300, { above: 5000, below: 5000 })).toEqual({ start: 0, end: 1000, above: 0, below: 0 });
  });

  it('opens a whole side with Infinity ("all")', () => {
    expect(peekBodyWindow(1000, 300, { above: Infinity, below: 0 })).toEqual({ start: 0, end: 490, above: 0, below: 510 });
    expect(peekBodyWindow(1000, 300, { above: 0, below: Infinity })).toEqual({ start: 290, end: 1000, above: 290, below: 0 });
  });

  it('draws all of a body one line over the limit as a window, not whole', () => {
    expect(peekBodyWindow(PEEK_MAX_LINES + 1, 0)).toEqual({ start: 0, end: PEEK_MAX_LINES, above: 0, below: 1 });
    expect(peekBodyWindow(PEEK_MAX_LINES + 1, 150)).toEqual({ start: 140, end: PEEK_MAX_LINES + 1, above: 140, below: 0 });
  });

  it('opens both sides with Infinity', () => {
    expect(peekBodyWindow(1000, 300, { above: Infinity, below: Infinity })).toEqual({ start: 0, end: 1000, above: 0, below: 0 });
  });

  it('keeps an included range (where child cards hang from) drawn', () => {
    expect(peekBodyWindow(1000, 3, undefined, { lo: 700, hi: 700 })).toMatchObject({ start: 0, end: 701 });
    expect(peekBodyWindow(1000, 900, undefined, { lo: 10, hi: 10 })).toMatchObject({ start: 10, end: 1000 });
    expect(peekBodyWindow(1000, 300, undefined, { lo: 400, hi: 450 })).toMatchObject({ start: 290, end: 490 });
    expect(peekBodyWindow(1000, 300, undefined, { lo: -5, hi: 5000 })).toEqual({ start: 0, end: 1000, above: 0, below: 0 });
  });

  it('widens an included window with one band click, whichever edge the include pushed', () => {
    const inc = { lo: 700, hi: 700 };
    const base = peekBodyWindow(1000, 3, undefined, inc); // [0, 701)
    const below = peekBodyWindow(1000, 3, { above: 0, below: PEEK_EXPAND_STEP }, inc);
    expect(below.end).toBeGreaterThan(base.end);
    const baseUp = peekBodyWindow(1000, 900, undefined, { lo: 10, hi: 10 }); // [10, 1000)
    const above = peekBodyWindow(1000, 900, { above: PEEK_EXPAND_STEP, below: 0 }, { lo: 10, hi: 10 });
    expect(above.start).toBeLessThan(baseUp.start);
  });
});

describe('peekHeaderIndex / peekBodyWindowOf / peekBodyLineDrawn', () => {
  const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => contextRow(from + k));
  /** The shape sliceDeclBodyRows gives for an in-diff declaration: head-side rows only, line numbers jump. */
  const sliced = [contextRow(10), contextRow(11), contextRow(30), contextRow(31)];

  it('finds the first row at or past the head-side line (diff slices skip unchanged lines)', () => {
    expect(peekHeaderIndex(sliced, 11)).toBe(1);
    expect(peekHeaderIndex(sliced, 20)).toBe(2);
    expect(peekHeaderIndex(sliced, 1)).toBe(0);
  });

  it('is null when no row reaches the line, or there are no rows', () => {
    expect(peekHeaderIndex(sliced, 32)).toBeNull();
    expect(peekHeaderIndex([], 1)).toBeNull();
  });

  it('windows a link around its header line, honoring its expansion and child', () => {
    const body = rows(1, 1000);
    const link: PeekLink = { decl: decl({ resolved_line: 501, start_line: 1, end_line: 1000 }), fromLocalIndex: null };
    expect(peekBodyWindowOf(body, link)).toMatchObject({ start: 490, end: 690 });
    expect(peekBodyWindowOf(body, { ...link, bodyWindow: { above: 100, below: 0 } })).toMatchObject({ start: 390, end: 690 });
    expect(peekBodyWindowOf(body, link, { decl: link.decl, fromLocalIndex: 10 })).toMatchObject({ start: 10, end: 690 });
  });

  it('keeps the remembered include after the child is gone', () => {
    const body = rows(1, 1000);
    const link: PeekLink = { decl: decl({ resolved_line: 501, start_line: 1, end_line: 1000 }), fromLocalIndex: null, bodyInclude: { lo: 10, hi: 10 } };
    expect(peekBodyWindowOf(body, link)).toMatchObject({ start: 10, end: 690 });
  });

  it('tells whether a line is drawn: all of a fully covering window, else by index like the header', () => {
    const body = rows(1, 1000);
    const win = peekBodyWindow(1000, 500); // [490, 690)
    expect(peekBodyLineDrawn(body, win, 501)).toBe(true);
    expect(peekBodyLineDrawn(body, win, 100)).toBe(false);
    expect(peekBodyLineDrawn(body, win, 900)).toBe(false);
    expect(peekBodyLineDrawn(body, peekBodyWindow(1000, 500, { above: Infinity, below: Infinity }), 100)).toBe(true);
    expect(peekBodyLineDrawn(rows(1, 50), peekBodyWindow(50, null), 3)).toBe(true);
  });

  it('treats a line past every row as index 0, as the window treats a missing header', () => {
    const body = rows(1, 1000);
    expect(peekBodyLineDrawn(body, peekBodyWindow(1000, null), 5000)).toBe(true);
    expect(peekBodyLineDrawn(body, peekBodyWindow(1000, 500), 5000)).toBe(false);
  });
});

describe('peekHeaderSelector', () => {
  it('names the heading of one card of one chain, as a direct child of the card', () => {
    expect(peekHeaderSelector(12, 1)).toBe('[data-peek-row="12"] [data-depth="1"] > [data-peek-header]');
  });
});
