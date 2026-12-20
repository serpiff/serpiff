// Whether the sidebar sits beside the diff or floats over it as a card (docs/design.md §13
// 「並べる・重ねる」, Issue #195). Pure, so the rule is unit-testable apart from the store and the
// DOM that use it (`store.ts`'s `selectSidebarForm`, `SidebarResizer`, `App`, `PartySnake`).

/** The narrowest the diff column may get while the sidebar is docked, by layout (docs/design.md
 * §13「並べる・重ねる」): Split is two columns, Unified one, so half. The header bar is the window's
 * full width, so this is only about the diff being readable (the window itself is no narrower than
 * 800px, §17). */
export const MIN_DIFF_COLUMN_WIDTH_SPLIT = 800;
export const MIN_DIFF_COLUMN_WIDTH_UNIFIED = 400;

/** The width of one rail (docs/design.md §13「レールと 1 区画ずつの表示」, Issue #988). The left and
 * the right rail are always beside the diff, so both come off the room the diff column has, and
 * both are counted whether or not their panel is open. */
export const RAIL_WIDTH = 40;
/** The two rails together: what the dock rule, the resizer limits and Party Snake's position take
 * off the window besides the panels and the graph column. */
export const RAILS_WIDTH = 2 * RAIL_WIDTH;

/** The window width below which the narrow-screen Review mode is shown (docs/design.md §92, Issue
 * #1439). The app's window is never narrower than 800px (§13, §17), so the desktop is untouched. */
export const NARROW_MAX_WIDTH = 800;

/** Whether a window `width` wide gets the narrow-screen layout (§92). */
export function isNarrowWidth(width: number): boolean {
  return width < NARROW_MAX_WIDTH;
}

export type DiffLayoutKind = 'split' | 'unified';

export function minDiffColumnWidth(layout: DiffLayoutKind): number {
  return layout === 'unified' ? MIN_DIFF_COLUMN_WIDTH_UNIFIED : MIN_DIFF_COLUMN_WIDTH_SPLIT;
}

/**
 * The layout the diff is drawn in (docs/design.md §13「幅が足りない Split は一時的に Unified にする」,
 * Issue #988). The saved `input.diffLayout` unless it is Split while the sidebar is shown
 * (`closed` false) and cannot dock at Split's minimum: then Unified, for as long as that holds.
 * `canDockSplit` is the answer to use instead of computing it (the one held during a column drag).
 */
export function shownDiffLayout(
  input: SidebarLayoutInput,
  closed: boolean,
  canDockSplit: boolean = canDockSidebar({ ...input, diffLayout: 'split' }),
): DiffLayoutKind {
  // The narrow screen draws Unified only (§92), the same temporary state as below: the saved layout is left alone.
  if (input.narrow) return 'unified';
  if (input.diffLayout === 'unified') return 'unified';
  if (closed) return 'split';
  return canDockSplit ? 'split' : 'unified';
}

/** The sidebar's shape right now: beside the diff, over it, or not shown. */
export type SidebarForm = 'docked' | 'card' | 'closed';

export interface SidebarLayoutInput {
  windowWidth: number;
  /** The narrow screen (docs/design.md §92, `selectIsNarrow`: a browser under `NARROW_MAX_WIDTH`, never the app). */
  narrow: boolean;
  sidebarWidth: number;
  /** The Commits screen has the graph column (§28) between the sidebar and the diff. */
  view: 'changes' | 'commits';
  commitGraphWidth: number;
  /** Split or Unified (`diffLayout`): the diff column's minimum depends on it. */
  diffLayout: DiffLayoutKind;
  /** The right panel's width while it is open (§47), 0 while closed; its rail is `RAILS_WIDTH`'s,
   * not this. Unlike the full-file pane it is a column outside the diff area, so it comes off the
   * room the diff column has. */
  rightPanelWidth: number;
}

/** The width of the Commits graph column (§28) beside the diff: 0 on Changes. The one value both
 * the dock rule and Party Snake's position use. */
export function graphColumnWidth(view: 'changes' | 'commits', commitGraphWidth: number): number {
  return view === 'commits' ? commitGraphWidth : 0;
}

/** Whether the sidebar leaves the diff column at least `minDiffColumnWidth(diffLayout)`. */
export function canDockSidebar(input: SidebarLayoutInput): boolean {
  return (
    input.windowWidth - RAILS_WIDTH - input.sidebarWidth - graphColumnWidth(input.view, input.commitGraphWidth) - input.rightPanelWidth >=
    minDiffColumnWidth(input.diffLayout)
  );
}

/**
 * The shape of the open panel to draw (the rail is beside the diff in every shape). `closed` is
 * "no panel is open" (`sidebarPanel` is null), the one state of "open" whatever the width: closed
 * stays closed; open is docked where the window leaves room for it, and a card over the diff where
 * it does not. `canDock` is the answer to use instead of computing it: the one held while a column
 * resizer is dragged.
 */
export function sidebarForm(
  input: SidebarLayoutInput,
  closed: boolean,
  canDock: boolean = canDockSidebar(input),
): SidebarForm {
  if (closed) return 'closed';
  return canDock ? 'docked' : 'card';
}

/** The sidebar resizer's upper limit while docked: the diff column keeps `minDiff`
 * (`minDiffColumnWidth`). Never below `min` (the resizer's own lower limit). */
export function maxDockedSidebarWidth(
  windowWidth: number,
  view: 'changes' | 'commits',
  commitGraphWidth: number,
  minDiff: number,
  min: number,
  rightPanel = 0,
): number {
  const graph = graphColumnWidth(view, commitGraphWidth);
  return Math.max(min, windowWidth - RAILS_WIDTH - minDiff - graph - rightPanel);
}

/** The graph column resizer's upper limit: while the sidebar is docked, the diff column keeps
 * `minDiff`; otherwise the column's own `max`. Never below `min`, and never above `max`. */
export function maxGraphWidth(
  windowWidth: number,
  sidebarWidth: number,
  docked: boolean,
  minDiff: number,
  min: number,
  max: number,
  rightPanel = 0,
): number {
  if (!docked) return max;
  return Math.min(max, Math.max(min, windowWidth - RAILS_WIDTH - minDiff - sidebarWidth - rightPanel));
}
