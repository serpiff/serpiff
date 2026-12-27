// Pure rules for where the line behind a peek open / close ends up: it keeps its place on screen, or, when a
// close finds it off screen, goes under the sticky header (docs/design.md §10
// 「閉じたら、画面外の行をヘッダの直下に合わせる」, Issue #1366, #1481, #1686). `SplitDiff.tsx` records one
// {@link PeekAlignTarget} where it calls `setPeeks` and consumes it on the next `peeks` commit;
// everything that can be decided without the DOM lives here so it has a test.

import type { DeclEntry } from '../api/types';

import { anchorRow, unitAtRow } from './decls';
import type { PeekChain } from './peekChain';
import { STRIP_HEIGHT_PX } from './scrollAlign';

/** The line to keep in place or put under the header. `row` is the chain's origin row (the key of `peeks`). */
export type PeekAlignTarget =
  | { kind: 'row'; row: number; side: PeekAlignSide }
  | { kind: 'peekLine'; row: number; depth: number; localIndex: number; side: PeekAlignSide };

/** Which side of the clicked row to land on. In Unified a modified row is a `-` line (left) above its
 * `+` line (right); landing on the `+` line would hide the `-` line a left click came from. Split draws
 * one item per row, so there the sides agree. A close with no clicked side uses `'right'`. */
export type PeekAlignSide = 'left' | 'right';

/**
 * The line that opened level `index` of the chain rooted at `rootRow`: the main-diff row for level 0,
 * else the parent card's (depth `index - 1`) line `chain[index].fromLocalIndex`. Only the root level
 * has no `fromLocalIndex` today (Calls children carry one too, `callsTree.ts`); a deeper link without
 * one falls back to the root row (defensive). A close passes the outermost level it closed.
 */
export function peekLinkOrigin(chain: PeekChain, index: number, rootRow: number, side: PeekAlignSide = 'right'): PeekAlignTarget {
  if (index <= 0) return { kind: 'row', row: rootRow, side };
  const localIndex = chain[index]?.fromLocalIndex;
  if (localIndex == null) return { kind: 'row', row: rootRow, side };
  return { kind: 'peekLine', row: rootRow, depth: index - 1, localIndex, side };
}

/** The height of a card's heading when it cannot be measured (not drawn yet): 4px padding twice, the 20px
 * icon buttons, and the 1px bottom border (`PeekPanel.module.css`'s `.header`). The narrow screen's tap
 * areas are absolutely positioned and add nothing, so the same. A measured value wins. */
export const PEEK_HEADER_FALLBACK_PX = 29;

export interface PeekAlignContext {
  decls: DeclEntry[] | null;
  headerHeight: number;
  /** The measured height of the heading of the card a `'peekLine'` target is in (it sticks under the file
   * header and covers the line, Issue #1456); {@link PEEK_HEADER_FALLBACK_PX} when not drawn. */
  peekHeaderHeight: number;
  /** `lib/sinceViewed.ts`'s `buildRowDisplayIndex`: a row's head item (its `+` line in Unified). */
  rowDisplayIndex: ReadonlyMap<number, number>;
  /** A row's `-` line in Unified (empty in Split). */
  baseRowDisplayIndex: ReadonlyMap<number, number>;
  /** Where a row's first item is drawn (its `-` line in Unified). */
  firstRowDisplayIndex: ReadonlyMap<number, number>;
}

/** The display item a `row` target lands on: its `-` line for a left click in Unified, else the head
 * line (the same rule as the search landing on a left match). */
export function peekAlignRowIndex(row: number, side: PeekAlignSide, ctx: Pick<PeekAlignContext, 'rowDisplayIndex' | 'baseRowDisplayIndex'>): number | undefined {
  return (side === 'left' ? ctx.baseRowDisplayIndex.get(row) : undefined) ?? ctx.rowDisplayIndex.get(row);
}

/**
 * How far below the scroll pane's top the target goes: the header, plus what covers the line there.
 * A card line goes under its card's heading, which sticks right under the file header (§10 "ピークのヘッダーの追従"), so it gets `peekHeaderHeight`; no strip shows
 * then (the strip hides while a peek is at the top). A main-diff row gets `STRIP_HEIGHT_PX` when the
 * sticky "current declaration" strip will show over it (only when a strip actually appears): its
 * covering unit's anchor row is drawn on another item (a mid-declaration row has its anchor off-screen).
 */
export function peekAlignClearance(target: PeekAlignTarget, ctx: PeekAlignContext): number {
  const { decls, headerHeight } = ctx;
  if (target.kind === 'peekLine') return headerHeight + ctx.peekHeaderHeight;
  if (!decls) return headerHeight;
  const unit = unitAtRow(decls, target.row);
  if (!unit) return headerHeight;
  const anchor = anchorRow(unit);
  const anchorIndex = anchor !== null ? ctx.firstRowDisplayIndex.get(anchor) : undefined;
  return anchorIndex !== peekAlignRowIndex(target.row, target.side, ctx) ? headerHeight + STRIP_HEIGHT_PX : headerHeight;
}

/** A vertical extent in viewport coordinates (`getBoundingClientRect()`'s `top` / `bottom`). */
export interface VerticalRect {
  top: number;
  bottom: number;
}

/**
 * Whether the line a close would align is off screen, so it is aligned (§10 「閉じたら、画面外の行を
 * ヘッダの直下に合わせる」): its whole rect must lie within the pane's visible range, from the pane's top
 * plus `clearance` (what the sticky header and the like cover) to the pane's bottom. A line only partly
 * hidden counts as off screen; so does one that is not in the DOM (`row` is `null`, e.g. virtualized away).
 * 1px of slack on each edge: `alignUnderHeader` / `alignOnce` stop nudging at `|delta| <= 1`
 * (`scrollAlign.ts`), so a line aligned earlier can rest up to 1px (or a fractional px) off the exact edge
 * and must still read as on screen when it is closed from.
 */
export function isPeekAlignTargetOffscreen(row: VerticalRect | null, pane: VerticalRect, clearance: number): boolean {
  if (!row) return true;
  return row.top < pane.top + clearance - 1 || row.bottom > pane.bottom + 1;
}

/**
 * The offset below the pane's top to keep a line at across a `peeks` change, measured just before it
 * (#1686), or `null` when there is nothing to keep. An open keeps any drawn line. A close keeps only a
 * line in view: judged afterwards, a shifted card window can have pushed a visible line off screen, and it
 * would jump to the header.
 *
 * `section` is the whole diff the line is in. An open keeps nothing once that is entirely above the pane
 * (the reader moved to a later file while the definition answer was pending): the watch would suspend
 * `scrollCompensation`, which is what cancels the card's height there.
 */
export function peekAlignHold(mode: 'open' | 'close', row: VerticalRect | null, pane: VerticalRect, clearance: number, section?: VerticalRect): number | null {
  if (!row || (mode === 'close' && isPeekAlignTargetOffscreen(row, pane, clearance))) return null;
  if (mode === 'open' && section && section.bottom <= pane.top) return null;
  return row.top - pane.top;
}

/** How long after the reader toggled a card header's Viewed checkbox a cascade close still counts as
 * caused by it: covers click → `setFileState` mutation → query refresh → `PeekChainWatcher`'s effect,
 * which can take a network round trip. */
export const TICK_CASCADE_WINDOW_MS = 3000;

/** A card header's Viewed toggle, noted by `SplitDiff` when it happens (`PeekPanel`'s
 * `onBeforeViewedToggle`). */
export interface TickMark {
  row: number;
  at: number;
}

/**
 * Whether a cascade close of the chain at `row` (`PeekChainWatcher`) follows the reader's own tick of a
 * card header's Viewed in that chain, and so aligns (docs/design.md §10). The watcher also fires for a
 * `v` key, a file-level Viewed, or a same declaration ticked in another file's chain; those keep the
 * old behaviour (no alignment), so several `SplitDiff`s sharing a pane never fight over `scrollTop`.
 */
export function cascadeFollowsTick(mark: TickMark | null, row: number, now: number): boolean {
  return mark !== null && mark.row === row && now - mark.at <= TICK_CASCADE_WINDOW_MS;
}

/**
 * Whether the reader acted on the scroll pane after `since` (when the Viewed toggle a cascade close
 * follows happened, §10: the cascade waits for the write). Strictly later: the toggle's own `pointerdown`
 * comes first and shares its millisecond at worst.
 */
export function movedSince(since: number | undefined, lastInputAt: number): boolean {
  return since !== undefined && lastInputAt > since;
}
