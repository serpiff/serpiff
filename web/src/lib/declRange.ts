import type { DeclEntry, RowRange } from '../api/types';
import type { UnifiedDisplayItem } from './hunks';

/**
 * docs/design.md §7 「範囲線」(Issue #165): the shape of ONE display item's
 * slice of a declaration unit's range line — the thermometer drawn down the
 * right edge of every row of a unit. Rows are virtualized and placed
 * individually, so each row draws only its own slice; the slices join into
 * one line because adjacent rows both run to their own top/bottom edge.
 *
 * - `top`: `'anchor'` — the unit's real first row (the anchor row, or the
 *   `from viewed` heading row): the line starts 2px below the Viewed
 *   checkbox; `'cap'` — a rounded start 2px below the row's top (the unit's
 *   start is hidden in the hunk gap just above); `'flat'` — the line runs in from above.
 * - `bottom`: `'ball'` — the unit's real last row (or its end is hidden in
 *   the gap just below): the line ends in the 8px ball; `'flat'` — the line
 *   runs on to the row's bottom edge.
 */
export interface RangeLine {
  top: 'anchor' | 'cap' | 'flat';
  bottom: 'ball' | 'flat';
}

// One constant per shape, so `Row`'s `memo` sees a stable prop.
const ANCHOR_FLAT: RangeLine = { top: 'anchor', bottom: 'flat' };
const CAP_FLAT: RangeLine = { top: 'cap', bottom: 'flat' };
const CAP_BALL: RangeLine = { top: 'cap', bottom: 'ball' };
export const FLAT_FLAT: RangeLine = { top: 'flat', bottom: 'flat' };
const FLAT_BALL: RangeLine = { top: 'flat', bottom: 'ball' };
// `anchor/ball` never draws (see `computeRangeLines`), so it has no constant.

/** The shape of one slice, or `null` for `anchor/ball` (nothing to draw). */
export function rangeLineShape(top: RangeLine['top'], bottom: RangeLine['bottom']): RangeLine | null {
  if (top === 'anchor') return bottom === 'flat' ? ANCHOR_FLAT : null;
  if (top === 'cap') return bottom === 'flat' ? CAP_FLAT : CAP_BALL;
  return bottom === 'flat' ? FLAT_FLAT : FLAT_BALL;
}

/** What a group of items shares: one segment of a unit, or one unit's
 * `from viewed` display (heading + since-viewed rows). */
type Group = { kind: 'seg'; seg: RowRange } | { kind: 'sv' };

/**
 * Which display items draw a range line, and how their ends are shaped.
 * Keyed by the item's index in `items` (= the virtualizer index). Items not
 * in the map draw nothing: folded rows, comments/peeks, gaps the unit does
 * not run through (a gap draws a flat slice only when the same unit
 * continues on both sides, #1134), units without a checkbox (`unchanged`,
 * or any unit when `readOnly`), rows of a one-row unit or of a unit with
 * `segments: []`, a lone `from viewed` heading, a lone anchor row whose unit continues inside a gap (no room
 * under the checkbox for the ball), and every segment after the first of a
 * multi-segment unit (#1498): the line is drawn on segment 0 only, because the
 * checkbox sits on segment 0's anchor row and the line shows how far it covers
 * (#1134). A one-row segment 0 draws nothing even when later segments have
 * rows. Later segments' rows still fold with the unit.
 *
 * Each unit segment (or `from viewed` display — heading, then its
 * `since-viewed-row`/`-uline` items) is a "group" of items. A group's items
 * are cut into "pieces": maximal runs of adjacent items; anything between two
 * of them (gap, thread card, editor, peek …) ends a piece, though a gap
 * the unit runs through gets a flat slice of its own. Then:
 * - the group's real start is its first item for the segment's first row
 *   (`firstRowDisplayIndex`'s rule; the heading for `from viewed`). That
 *   item is `anchor` (`cap` for a later segment) and the line runs on from
 *   it; group items BEFORE it (a Unified `-` line sorted ahead of the
 *   anchor's `+` line) draw nothing. When the start is not visible, the piece
 *   just after a gap that swallows it starts `cap`; every other piece
 *   starts `flat`.
 * - the group's real end is its LAST item, when the group holds the
 *   segment's last row (always for `from viewed`): `ball` there. Otherwise a
 *   piece followed by a gap that swallows the end gets `ball`. Every other
 *   piece ends `flat`.
 * Unified reorders lines within a changed run (`-` before `+`, a card after
 * its own line) so pieces are judged by position in the item list, never by
 * row order.
 */
export function computeRangeLines(
  items: readonly UnifiedDisplayItem[],
  decls: readonly DeclEntry[] | null | undefined,
  readOnly = false,
): Map<number, RangeLine> {
  const out = new Map<number, RangeLine>();
  const byRow = new Map<number, Group>();
  if (readOnly) return out; // No unit shows a checkbox (§28): no line.
  for (const entry of decls ?? []) {
    if (entry.status === 'unchanged') continue; // No checkbox (`DeclControls`' `inScope`): no line.
    const seg = entry.segments[0]; // Segment 0 only (#1498).
    if (!seg || seg.end - seg.start < 2) continue; // `segments: []` and one-row segment 0: no room for a line.
    const g: Group = { kind: 'seg', seg };
    for (let r = seg.start; r < seg.end; r++) byRow.set(r, g);
  }

  // Group -> its item indices (ascending). `from viewed` groups are keyed by
  // the unit key.
  const groups = new Map<Group | string, number[]>();
  const svGroup: Group = { kind: 'sv' };
  const add = (key: Group | string, i: number) => {
    const list = groups.get(key);
    if (list) list.push(i);
    else groups.set(key, [i]);
  };
  items.forEach((item, i) => {
    if (item.type === 'row' || item.type === 'uline') {
      const g = byRow.get(item.index);
      if (g) add(g, i);
    } else if (
      item.type === 'since-viewed-header' ||
      item.type === 'since-viewed-row' ||
      item.type === 'since-viewed-uline'
    ) {
      // Issue #1510: a file without declaration units (key `""`) has no checkbox of its own on the heading: no line.
      if (item.key !== '') add(item.key, i);
    }
  });

  for (const [key, indices] of groups) {
    const g: Group = typeof key === 'string' ? svGroup : key;
    const rowAt = (i: number): number | null => {
      const it = items[i];
      return it.type === 'row' || it.type === 'uline' ? it.index : null;
    };
    let startAt = -1;
    let hasEnd = false;
    if (g.kind === 'sv') {
      if (indices.length < 2) continue; // A heading alone (or rows without one): no line.
      if (items[indices[0]].type !== 'since-viewed-header') continue;
      startAt = indices[0];
      hasEnd = true;
    } else {
      for (const i of indices) {
        const row = rowAt(i);
        if (startAt < 0 && row === g.seg.start) startAt = i;
        if (row === g.seg.end - 1) hasEnd = true;
      }
    }

    let p = 0;
    while (p < indices.length) {
      let q = p;
      while (q + 1 < indices.length && indices[q + 1] === indices[q] + 1) q++;
      const first = indices[p];
      const last = indices[q];
      p = q + 1;
      if (startAt >= 0 && last < startAt) continue; // Ahead of the real start: nothing.

      // Adjacent gap items (a Markdown gap split at headings) hide one
      // continuous range, so look through the whole chain on each side. A
      // thread card / editor / peek sitting beside a gap does not hide rows
      // either, so the chain looks through those too (the gap's neighbours
      // are still the nearest rows).
      const passable = (i: number) => items[i].type === 'gap' || items[i].type === 'comments' || items[i].type === 'peek';
      let gapBefore: UnifiedDisplayItem | undefined;
      for (let j = first - 1; j >= 0 && passable(j); j--) if (items[j].type === 'gap') gapBefore = items[j];
      let gapAfter: UnifiedDisplayItem | undefined;
      let chainEnd = last + 1; // First item after the chain.
      for (; chainEnd < items.length && passable(chainEnd); chainEnd++) if (items[chainEnd].type === 'gap') gapAfter = items[chainEnd];
      let top: RangeLine['top'];
      if (startAt >= first && startAt <= last) top = 'anchor';
      else if (startAt >= 0) top = 'flat';
      else top = g.kind === 'seg' && gapBefore?.type === 'gap' && g.seg.start >= gapBefore.start ? 'cap' : 'flat';
      const isEnd = hasEnd && last === indices[indices.length - 1];
      const swallowed = g.kind === 'seg' && !hasEnd && gapAfter?.type === 'gap' && g.seg.end - 1 < gapAfter.end;
      const bottom: RangeLine['bottom'] = isEnd || swallowed ? 'ball' : 'flat';

      // The unit continues past the gap(s) just below (its next piece in this
      // group starts right after the chain): the line runs flat through the
      // gap rows instead of breaking (#1134). The card/peek items in the
      // chain still cut it, so only the gaps get a slice. Nothing else needs
      // checking (a `from viewed` unit's own gaps, Issue #1200, are passed the
      // same way): a next piece means the unit's end is not hidden, so
      // `bottom` is already flat. Units never overlap, so no other unit's
      // heading (`GapRow`'s `DeclControls`) sits in a gap this passes.
      if (gapAfter && q + 1 < indices.length && indices[q + 1] === chainEnd) {
        for (let i = last + 1; i < chainEnd; i++) if (items[i].type === 'gap') out.set(i, FLAT_FLAT);
      }

      const from = startAt >= first && startAt <= last ? startAt : first;
      for (let i = from; i <= last; i++) {
        const line = rangeLineShape(i === from ? top : 'flat', i === last ? bottom : 'flat');
        if (line) out.set(i, line);
      }
    }
  }
  return out;
}
