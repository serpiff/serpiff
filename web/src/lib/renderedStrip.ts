// Framework-free decision of `RenderedDiff.tsx`'s sticky "current
// declaration" strip (the rule itself: docs/design.md §7 "sticky 帯", and
// how rendered decides it: §19 "ヘッダーの「現在の宣言」帯"), shared by the strip's own effect and by the rendered landings' clearance
// (docs/design.md §20 "着地"; `'thread'` / `'renderedRow'`). Lives in
// `lib/` for the same reason as `scrollAlign.ts`:
// a plain function exported from the `.tsx` component file would trip
// oxlint's `react(only-export-components)`.
//
// Rendered rows vary in height, so unlike raw (which compares row numbers)
// whether the strip will cover a landing can only be answered by running
// the strip's own test — the first row below the header and whether its
// declaration's anchor is visible — against where things will sit after the
// landing (Issue #605). The functions here take plain numbers (client-space
// y coordinates), the two `read*` helpers collect them from the DOM.

import { STICKY_SLIVER_PX, STRIP_HEIGHT_PX, type RectSource } from './scrollAlign';

/** One `[data-row-kind]` element of the rendered grid, in DOM order.
 * `rowIndex` is the `RenderedDiff` row index for `kind === 'row'`, null for
 * the synthetic `declFolded`/gap rows. */
export interface StripRow {
  top: number;
  bottom: number;
  kind: string | null;
  rowIndex: number | null;
}

/** What the strip test needs besides the rows: which declaration covers a
 * row (null = none, e.g. a preamble with no range) and where that declaration's
 * anchor element's bottom edge is (null = no such element). */
export interface StripLookup {
  keyOfRow(rowIndex: number): string | null;
  anchorBottom(key: string): number | null;
}

/**
 * The declaration key the strip shows given a `headerBottom` (client y of
 * the sticky header's bottom edge plus {@link STICKY_SLIVER_PX}), or null.
 * Decided by the FIRST row whose bottom edge is below `headerBottom`: a
 * plain row covered by a declaration shows that declaration's key unless its
 * anchor is below the header (still on screen, or not reached yet: a
 * duplicate or premature strip); a row
 * with no covering declaration (a preamble with no range) or a
 * `declFolded`/gap row (its own label
 * already is the information) shows nothing.
 */
export function stickyStripKey(rows: Iterable<StripRow>, lookup: StripLookup, headerBottom: number): string | null {
  for (const row of rows) {
    if (row.bottom <= headerBottom) continue; // Fully scrolled past — keep looking.
    if (row.kind !== 'row' || row.rowIndex === null) return null;
    const key = lookup.keyOfRow(row.rowIndex);
    if (key === null) return null;
    const anchorBottom = lookup.anchorBottom(key);
    return anchorBottom !== null && anchorBottom > headerBottom ? null : key;
  }
  return null;
}

/**
 * Whether the landing clearance must include `STRIP_HEIGHT_PX`: i.e.
 * whether the strip would show if the pane were scrolled so the target's top
 * edge sits exactly `headerHeight` below the pane's top. The scroll amount is
 * `targetTop - (paneTop + headerHeight)`; scrolling by it moves every row and
 * anchor up by that much, which is the same as moving the header line down
 * by it, so the strip test runs on the CURRENT geometry with a shifted
 * `headerBottom`. Independent of the current scroll position (only the
 * relative geometry matters), so it can be asked on every
 * `alignUnderHeader` pass without flickering.
 *
 * Two deliberate simplifications. (1) The pane stopping at its scroll limits
 * (`scrollTop` < 0 or > `scrollHeight - clientHeight`) is not modelled. A
 * landing that can't reach the target position sits lower than assumed; that
 * can go either way (an unneeded strip gap, or — when this says "no" — a
 * previous section's row becoming the first one below the header so the
 * strip shows over the target after all), but only at the very end of the
 * last file, so it is left alone. (2) If lowering the target by
 * the strip height then changes the answer (the shifted layout wouldn't have
 * shown the strip after all), this still says "yes", like raw's #250: lean
 * to "not covered by the strip".
 */
export function landingNeedsStrip(
  rows: Iterable<StripRow>,
  lookup: StripLookup,
  paneTop: number,
  headerHeight: number,
  targetTop: number,
): boolean {
  const scrollBy = targetTop - (paneTop + headerHeight);
  return stickyStripKey(rows, lookup, paneTop + headerHeight + STICKY_SLIVER_PX + scrollBy) !== null;
}

/** Yields every `[data-row-kind]` element under `gridEl` as a
 * {@link StripRow}, in DOM order — lazily, so a consumer that stops early
 * (the strip test decides on the first row below the header) measures no
 * further rows. */
export function* readStripRows(gridEl: HTMLElement): Generator<StripRow> {
  for (const el of gridEl.querySelectorAll<HTMLElement>('[data-row-kind]')) {
    const rect = el.getBoundingClientRect();
    const kind = el.dataset.rowKind ?? null;
    yield {
      top: rect.top,
      bottom: rect.bottom,
      kind,
      rowIndex: kind === 'row' ? Number(el.dataset.rowIndex) : null,
    };
  }
}

/** A declaration key's anchor element's bottom edge (`[data-decl-anchor-key]`), or null when it isn't in the DOM. */
export function readAnchorBottom(gridEl: HTMLElement, key: string): number | null {
  const el = gridEl.querySelector<HTMLElement>(`[data-decl-anchor-key="${CSS.escape(key)}"]`);
  return el ? el.getBoundingClientRect().bottom : null;
}

/** {@link StripLookup} over a `rangeByRow`-shaped array (row index → the
 * range of the declaration covering it, undefined when none does, e.g. a
 * preamble with no range) and the
 * live anchor elements under `gridEl`. */
export function stripLookupOf(
  gridEl: HTMLElement,
  rangeByRow: ArrayLike<{ decl: { key: string } } | undefined>,
): StripLookup {
  return {
    keyOfRow: (rowIndex) => rangeByRow[rowIndex]?.decl.key ?? null,
    anchorBottom: (key) => readAnchorBottom(gridEl, key),
  };
}

/**
 * The `headerHeight` argument for `alignUnderHeader` on a rendered landing
 * (`'thread'` / `'renderedRow'`): called per pass with the landing target,
 * it is `headerHeight` plus `STRIP_HEIGHT_PX` when {@link landingNeedsStrip}
 * says the sticky strip would otherwise cover the target, else plain
 * `headerHeight` (always plain when `hasRanges` is false: no strip at
 * all). docs/design.md §20 "着地" (Issue #605).
 */
export function landingClearanceOf(
  gridEl: HTMLElement,
  scrollEl: HTMLElement,
  rangeByRow: ArrayLike<{ decl: { key: string } } | undefined>,
  hasRanges: boolean,
  headerHeight: number,
): (el: RectSource) => number {
  if (!hasRanges) return () => headerHeight;
  return (el) => {
    const needs = landingNeedsStrip(
      readStripRows(gridEl),
      stripLookupOf(gridEl, rangeByRow),
      scrollEl.getBoundingClientRect().top,
      headerHeight,
      el.getBoundingClientRect().top,
    );
    return needs ? headerHeight + STRIP_HEIGHT_PX : headerHeight;
  };
}
