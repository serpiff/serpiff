import { describe, expect, it } from 'vitest';

import {
  DECL_GUTTER_PX,
  NUM_CH,
  NUM_PAD_PX,
  NUM_TRACK,
  ROW_COLUMNS,
  ROW_COLUMNS_SIGNS,
  renderedRowColumns,
  rowColumns,
  SIGN_TRACK,
  UNIFIED_ROW_COLUMNS,
  UNIFIED_ROW_COLUMNS_SIGNS,
  UNIFIED_ROW_COLUMNS_ONE_NUMBER,
  UNIFIED_ROW_COLUMNS_ONE_NUMBER_SIGNS,
  unifiedRowColumns,
} from './diffColumns';

describe('ROW_COLUMNS', () => {
  it('has fixed-width gutters and two equal minmax(0, 1fr) text tracks', () => {
    expect(NUM_TRACK).toBe(`calc(${NUM_CH}ch + ${NUM_PAD_PX}px)`);
    expect(ROW_COLUMNS).toBe(`${NUM_TRACK} minmax(0, 1fr) ${NUM_TRACK} minmax(0, 1fr)`);

    const textTracks = ROW_COLUMNS.match(/minmax\([^)]*\)/g) ?? [];
    expect(textTracks).toHaveLength(2);
    // Both text tracks must be identical: it's this equality (same minimum,
    // same `1fr` weight) that keeps the split 50/50 regardless of pane
    // width, not any per-file content measurement.
    expect(textTracks[0]).toBe(textTracks[1]);
    expect(textTracks[0]).toBe('minmax(0, 1fr)');
  });

  it('floors each text track at 0, not a bare 1fr, so long unbroken text cannot widen it', () => {
    // A bare `1fr` track defaults to an `auto` minimum (sized to fit its
    // content's min-content width, e.g. a long unbroken token). This is a
    // regression guard specifically for that mistake: a template with
    // plain `1fr` columns (no `minmax(0, ...)` floor) would still equal
    // the previous test's literal string check accidentally passing if
    // that check were ever loosened, so assert the explicit exclusion too.
    const bareOneFr = `${NUM_TRACK} 1fr ${NUM_TRACK} 1fr`;
    expect(ROW_COLUMNS).not.toBe(bareOneFr);
    expect(ROW_COLUMNS.match(/minmax\(0, 1fr\)/g)).toHaveLength(2);
  });
});

describe('rowColumns', () => {
  it('prepends the declaration gutter column', () => {
    expect(rowColumns(false)).toBe(`${DECL_GUTTER_PX}px ${ROW_COLUMNS}`);
    expect(rowColumns(false).endsWith(ROW_COLUMNS)).toBe(true);
  });
});

describe('sign columns (Issue #489)', () => {
  it('Split puts a sign track after each number track, keeping the two equal text tracks', () => {
    expect(ROW_COLUMNS_SIGNS).toBe(`${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr) ${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr)`);
    expect(rowColumns(true)).toBe(`${DECL_GUTTER_PX}px ${ROW_COLUMNS_SIGNS}`);
  });

  it('Unified puts the sign track between the head number and the text', () => {
    expect(UNIFIED_ROW_COLUMNS_SIGNS).toBe(`${NUM_TRACK} ${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr)`);
    expect(unifiedRowColumns(true)).toBe(`${DECL_GUTTER_PX}px ${UNIFIED_ROW_COLUMNS_SIGNS}`);
  });
});

describe('unifiedRowColumns (Issue #229)', () => {
  it('has the two number tracks side by side and one minmax(0, 1fr) text track', () => {
    expect(UNIFIED_ROW_COLUMNS).toBe(`${NUM_TRACK} ${NUM_TRACK} minmax(0, 1fr)`);
  });

  it('prepends the same declaration gutter as Split', () => {
    expect(unifiedRowColumns(false)).toBe(`${DECL_GUTTER_PX}px ${UNIFIED_ROW_COLUMNS}`);
  });
});

describe('unifiedRowColumns on the narrow screen (docs/design.md §92)', () => {
  it('has ONE number track, then the text; the desktop columns are unchanged', () => {
    expect(UNIFIED_ROW_COLUMNS_ONE_NUMBER).toBe(`${NUM_TRACK} minmax(0, 1fr)`);
    expect(UNIFIED_ROW_COLUMNS_ONE_NUMBER_SIGNS).toBe(`${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr)`);
    expect(unifiedRowColumns(false, true)).toBe(`${DECL_GUTTER_PX}px ${UNIFIED_ROW_COLUMNS_ONE_NUMBER}`);
    expect(unifiedRowColumns(true, true)).toBe(`${DECL_GUTTER_PX}px ${UNIFIED_ROW_COLUMNS_ONE_NUMBER_SIGNS}`);
    expect(unifiedRowColumns(false)).toBe(`${DECL_GUTTER_PX}px ${UNIFIED_ROW_COLUMNS}`);
    expect(unifiedRowColumns(true, false)).toBe(`${DECL_GUTTER_PX}px ${UNIFIED_ROW_COLUMNS_SIGNS}`);
  });
});

describe('renderedRowColumns (Issue #972)', () => {
  it('shifts the center line right by half the declaration gutter', () => {
    expect(renderedRowColumns()).toBe(`24px calc(50% - 24px + ${DECL_GUTTER_PX / 2}px) 24px minmax(0, 1fr) 60px`);
  });
});

describe('center line matches raw (Issue #972)', () => {
  const CH = 8; // a stand-in px width for `1ch`

  /** Resolves a track list to px widths: `Npx`, `calc(Nch + Npx)`,
   * `calc(50% - Npx + Npx)` and `minmax(0, 1fr)` (the flexible tracks
   * share what the fixed ones leave equally). */
  function resolve(columns: string, width: number): number[] {
    const tokens = columns.match(/calc\([^)]*\)|minmax\([^)]*\)|\S+/g) ?? [];
    const sizes = tokens.map((t) => {
      if (t.startsWith('minmax')) return null;
      const calc = t.match(/^calc\((.*)\)$/);
      if (!calc) return parseFloat(t);
      return calc[1]
        .replace(/\s+/g, '')
        .split(/(?=[+-])/)
        .reduce((sum, term) => {
          const sign = term.startsWith('-') ? -1 : 1;
          const v = parseFloat(term.replace(/^[+-]/, ''));
          if (term.endsWith('ch')) return sum + sign * v * CH;
          if (term.endsWith('%')) return sum + sign * (v / 100) * width;
          return sum + sign * v;
        }, 0);
    });
    const fixed = sizes.reduce<number>((a, b) => a + (b ?? 0), 0);
    const flexible = sizes.filter((s) => s === null).length;
    return sizes.map((s) => s ?? (width - fixed) / flexible);
  }
  const leftEdge = (widths: number[], index: number) => widths.slice(0, index).reduce((a, b) => a + b, 0);

  it.each([800, 1200])('width %i: head number gutter (raw) == head mark lane (rendered)', (width) => {
    for (const signs of [true, false]) {
      const raw = resolve(rowColumns(signs), width);
      // gutter num [sign?] text | num ...: the head number is after the base text.
      const headNum = 1 + (signs ? 3 : 2);
      const rendered = resolve(renderedRowColumns(), width);
      expect(leftEdge(rendered, 2)).toBeCloseTo(leftEdge(raw, headNum), 6);
    }
  });
});
