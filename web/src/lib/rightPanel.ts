// The right panel (docs/design.md §47 「置き場（右パネル）」): a column right of `.main`, all
// sessions. Its open state and width are saved (`store.ts`); this is the width arithmetic, pure,
// so the store, the split and the resizer share one definition and the branches have tests.

import { MIN_FULL_FILE_PANE_PX } from './fullFile';

/** The saved width until the reader drags the edge. */
export const DEFAULT_RIGHT_PANEL_WIDTH = 420;
/** The narrowest the panel gets, saved or cut. */
export const MIN_RIGHT_PANEL_WIDTH = 320;
/** The widest a saved width can be (a hand-edited value, a huge drag). */
export const MAX_RIGHT_PANEL_WIDTH = 960;
/** `.main` (the diff and the terminal) keeps at least this much, however wide the panel is asked
 * to be — the same floor the full-file pane leaves the diff (§36). */
export const MIN_RIGHT_PANEL_MAIN_PX = 360;

/** Clamp-on-set-and-restore, like `clampCommitGraphWidth`. */
export function clampRightPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_RIGHT_PANEL_WIDTH;
  return Math.round(Math.min(Math.max(width, MIN_RIGHT_PANEL_WIDTH), MAX_RIGHT_PANEL_WIDTH));
}

/** What `.main` must keep (`mainMinPx`): its own minimum, plus the full-file pane's minimum while
 * that pane is open (the pane sits in `.main`'s diff area and leaves the diff its 360px, §36). */
export function rightPanelMainMin(fullFileOpen: boolean): number {
  return MIN_RIGHT_PANEL_MAIN_PX + (fullFileOpen ? MIN_FULL_FILE_PANE_PX : 0);
}

/** The most the panel can be in a row `rowPx` wide, `.main` keeping `mainMinPx`. */
export function maxRightPanelWidth(rowPx: number, mainMinPx: number = MIN_RIGHT_PANEL_MAIN_PX): number {
  if (rowPx <= 0) return MAX_RIGHT_PANEL_WIDTH;
  return Math.min(MAX_RIGHT_PANEL_WIDTH, Math.max(MIN_RIGHT_PANEL_WIDTH, rowPx - mainMinPx));
}

/** The panel's width in px for a `saved` width in a row `rowPx` wide (`.main` plus the panel).
 * A narrow row cuts the panel (never `.main` below its minimum); the saved width itself is left
 * alone, so widening the window brings it back. A row too narrow for both gives the panel its
 * minimum. `rowPx <= 0` (not measured yet) gives the saved width as it is. */
export function rightPanelWidth(saved: number, rowPx: number, mainMinPx: number = MIN_RIGHT_PANEL_MAIN_PX): number {
  return Math.min(clampRightPanelWidth(saved), maxRightPanelWidth(rowPx, mainMinPx));
}

/** The width to save when the resizer asks for a panel `widthPx` wide in a row `rowPx` wide: the
 * most the row can hold, then the clamp. */
export function rightPanelWidthFor(widthPx: number, rowPx: number, mainMinPx: number = MIN_RIGHT_PANEL_MAIN_PX): number {
  return clampRightPanelWidth(Math.min(widthPx, maxRightPanelWidth(rowPx, mainMinPx)));
}

/** The right rail's tabs, top to bottom (§13「レールと 1 区画ずつの表示」, Issue #988): Claude, then
 * Suggestions (§24) and Questions (§41). */
export const RIGHT_PANEL_TABS = ['claude', 'suggestions', 'questions'] as const;
export type RightPanelTab = (typeof RIGHT_PANEL_TABS)[number];

export const DEFAULT_RIGHT_PANEL_TAB: RightPanelTab = 'claude';

export function isRightPanelTab(value: unknown): value is RightPanelTab {
  return typeof value === 'string' && (RIGHT_PANEL_TABS as readonly string[]).includes(value);
}

/** Whether this session shows no such tab (and no rail icon): Suggestions and Questions are not
 * asked in Commits (read-only, §28), as when they were left panels; Claude is always there. */
export function isRightTabHidden(tab: RightPanelTab, readOnly: boolean): boolean {
  return tab !== 'claude' && readOnly;
}

/** The tab to draw for the saved `tab` (§13「開いている区画がそのセッションで隠れるとき」): the saved
 * one, or Claude where this session hides it. The saved value is never rewritten. null stays
 * closed. */
export function effectiveRightPanelTab(tab: RightPanelTab | null, readOnly: boolean): RightPanelTab | null {
  if (tab === null) return null;
  return isRightTabHidden(tab, readOnly) ? DEFAULT_RIGHT_PANEL_TAB : tab;
}

/** The id of a tab's content, which its rail icon controls (`aria-controls`). */
export function rightPanelBodyId(tab: RightPanelTab): string {
  return `right-panel-${tab}`;
}
