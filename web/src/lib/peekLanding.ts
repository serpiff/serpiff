// Where a requested peek (`store.ts`'s `peekRequest`, docs/design.md §12) lands the
// scroll in its anchor's `SplitDiff` — split out of `SplitDiff.tsx`'s peek-request
// effect as a pure function (like `sinceViewed.ts`'s `buildRowDisplayIndex`) so the
// choice has a test that doesn't need to mount the component.

export interface PeekLandingInput {
  /** The row index of the requested line (`peekRequest.anchor.line`) in `rows`, or `-1`. */
  callRowIndex: number;
  /** That row's `rowDisplayIndex` entry (its `+` item in Unified), `undefined` if not displayed. */
  callDisplayIndex: number | undefined;
  /** The anchor declaration's anchor row (`anchorRow(entry)`), `null` when it has no rows in this diff. */
  anchorRow: number | null;
  /** `lib/sinceViewed.ts`'s `buildRowDisplayIndex`'s `firstRowDisplayIndex`: where a row's first item is drawn (its `-` line in Unified when first). */
  firstRowDisplayIndex: ReadonlyMap<number, number>;
  headerHeight: number;
  stripHeight: number;
}

export interface PeekLanding {
  /** The row the peek attaches to; `null`: nothing in this diff to attach to (the request is dropped). */
  targetRow: number | null;
  /** The `displayItems` index to scroll to, `undefined` while that row isn't mounted yet. */
  displayIndex: number | undefined;
  clearance: number;
}

/**
 * The requested line found in the diff lands on that line, with `stripHeight` of extra
 * clearance (the sticky strip shows once the anchor is scrolled off, so the line
 * must clear it). Two cases land on the declaration's anchor instead, drawn at
 * `firstRowDisplayIndex` (its `-` line in Unified, when that comes first) and with only
 * the header's clearance, since the strip is hidden when the anchor is what is in view:
 * the line isn't in this diff (a deleted-only line, say), or the line IS the anchor row
 * (Issue #55: an incoming peek asks for the name line, which is the first line of a Go
 * func without a doc comment) — landing on its `+` line alone would hide the `-` anchor
 * line above it under the strip.
 */
export function choosePeekLanding(input: PeekLandingInput): PeekLanding {
  const { callRowIndex, callDisplayIndex, anchorRow, firstRowDisplayIndex, headerHeight, stripHeight } = input;
  const foundCallSite = callRowIndex !== -1 && callDisplayIndex !== undefined;
  const onAnchorRow = foundCallSite && callRowIndex === anchorRow;
  const targetRow = foundCallSite ? callRowIndex : anchorRow;
  if (targetRow === null) return { targetRow: null, displayIndex: undefined, clearance: headerHeight };
  if (foundCallSite && !onAnchorRow) {
    return { targetRow, displayIndex: callDisplayIndex, clearance: headerHeight + stripHeight };
  }
  return { targetRow, displayIndex: firstRowDisplayIndex.get(targetRow), clearance: headerHeight };
}
