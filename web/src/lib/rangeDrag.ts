import type { DiffRow, DiffSide } from '../api/types';
import { lineRowIndex } from './comments';
import type { CommentableSides } from './comments';
import { sameCardRef } from '../store';
import type { PeekCardRef } from '../store';

/**
 * docs/design.md §16 "スレッド" "複数行の作成": dragging a "+" to make a
 * multi-line comment range. The pure pieces (which row an end may land on,
 * how the two ends become a range, the auto-scroll speed) plus
 * `startRangeDrag`, the document-level pointer loop `SplitDiff.tsx` starts
 * from a "+"'s pointerdown. A row's DOM disappears with virtualization, so
 * nothing here relies on element events — the loop looks the row under the
 * pointer up itself (`rowAt`).
 */

/** A pointerdown–pointerup within this many px (both axes) is a plain click
 * on the "+", not a drag — same threshold `SplitDiff`'s `onRowMouseUp` uses
 * to tell a line click from a selection drag. */
export const DRAG_THRESHOLD_PX = 3;

/** How close to the scroll element's top/bottom edge (px) the pointer must
 * be for auto-scroll to start; the speed ramps up from 0 at this distance. */
export const AUTO_SCROLL_EDGE_PX = 48;
/** Auto-scroll speed (px per animation frame) with the pointer on — or
 * past — the edge itself. */
export const AUTO_SCROLL_MAX_SPEED_PX = 24;

/** Whether the pointer has moved far enough from where it went down for the
 * gesture to count as a drag. */
export function exceedsDragThreshold(dx: number, dy: number): boolean {
  return Math.abs(dx) > DRAG_THRESHOLD_PX || Math.abs(dy) > DRAG_THRESHOLD_PX;
}

/** Whether a "+" drag's end may land on `rowIndex`: only a commentable row
 * on the drag's own `side` — not a gap, a folded row, a row outside GitHub's
 * accepted range, or a row with no line on that side. */
export function canEndOnCommentable(
  commentable: ReadonlyMap<number, CommentableSides>,
  side: DiffSide,
  rowIndex: number,
): boolean {
  return commentable.get(rowIndex)?.[side] === true;
}

export function lineOn(row: DiffRow | undefined, side: DiffSide): number | null {
  return (side === 'left' ? row?.left?.number : row?.right?.number) ?? null;
}

/** The `{ start, end }` line range (`start <= end`, whichever direction the
 * pointer travelled) between the anchor row and the dragged end row on
 * `side`; `null` if either row has no line there. */
export function dragRangeLines(
  rows: readonly DiffRow[],
  side: DiffSide,
  anchorRow: number,
  endRow: number,
): { start: number; end: number } | null {
  const a = lineOn(rows[anchorRow], side);
  const b = lineOn(rows[endRow], side);
  if (a === null || b === null) return null;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/** The row indices to tint (`.numRange`) while dragging: every row between
 * the two ends (inclusive) that has a line on `side`. `null` for a single
 * row — a one-line range shows no tint, same as a single-line draft. */
export function dragRowIndices(
  rows: readonly DiffRow[],
  side: DiffSide,
  anchorRow: number,
  endRow: number,
): Set<number> | null {
  if (anchorRow === endRow) return null;
  const set = new Set<number>();
  for (let i = Math.min(anchorRow, endRow); i <= Math.max(anchorRow, endRow); i++) {
    if (lineOn(rows[i], side) !== null) set.add(i);
  }
  return set;
}

/** One row's piece of the vertical line drawn along a "+" drag's range, in
 * the dragged side's number cell: the pressed row (`start`) draws from the
 * "+" down (`down`) or up, the dragged end row (`end`) up to / down from its
 * middle, the rows between (`mid`) the full height. */
export interface DragLine {
  side: DiffSide;
  part: 'start' | 'mid' | 'end';
  /** The pointer is below the pressed row. */
  down: boolean;
}

/** `rowIndex`'s piece of the drag line, `null` outside the range between the
 * pressed row and the end row (and for a one-row range: no line yet). Every
 * row between counts, also those with no number on the side, so the line
 * stays unbroken. */
export function dragLineFor(rowIndex: number, anchorRow: number, endRow: number, side: DiffSide): DragLine | null {
  if (anchorRow === endRow) return null;
  if (rowIndex < Math.min(anchorRow, endRow) || rowIndex > Math.max(anchorRow, endRow)) return null;
  const part = rowIndex === anchorRow ? 'start' : rowIndex === endRow ? 'end' : 'mid';
  return { side, part, down: endRow > anchorRow };
}

/** How many px to scroll this frame for a pointer at `y`, given the scroll
 * element's on-screen top/bottom: negative near (or past) the top edge,
 * positive near (or past) the bottom, `0` in the middle. */
export function autoScrollDelta(
  y: number,
  top: number,
  bottom: number,
  edge = AUTO_SCROLL_EDGE_PX,
  maxSpeed = AUTO_SCROLL_MAX_SPEED_PX,
): number {
  const up = top + edge - y;
  if (up > 0) return -Math.ceil(maxSpeed * Math.min(1, up / edge));
  const down = y - (bottom - edge);
  if (down > 0) return Math.ceil(maxSpeed * Math.min(1, down / edge));
  return 0;
}

/** Stops `delta` (from {@link autoScrollDelta}) once the grid's own edge is
 * inside the pane: nothing of THIS file lies further up/down, so scrolling on
 * would only run through the neighbouring files' rows. `topInset` is the
 * sticky file header's height: the grid's first row counts as in view only
 * once it is below the header. */
export function limitAutoScroll(
  delta: number,
  grid: { top: number; bottom: number },
  pane: { top: number; bottom: number },
  topInset = 0,
): number {
  if (delta < 0 && grid.top >= pane.top + topInset) return 0;
  if (delta > 0 && grid.bottom <= pane.bottom) return 0;
  return delta;
}

/** The row index a `[data-row],[data-row-base]` element stands for, for a
 * drag on `side` inside `grid` — `null` when it is another file's row (the
 * scroll pane is shared), not a plain `row` (a gap, a folded row, a
 * since-viewed line), or, in Unified, a line of the OTHER side
 * (`data-uline-side`: a modified row's `-` and `+` lines share one row index,
 * so the index alone would pull a right-side end onto the `-` line). */
export function rowIndexFromRowElement(el: Element | null, grid: Element | null, side: DiffSide): number | null {
  const rowEl = el instanceof HTMLElement ? el : null;
  if (!rowEl || rowEl.closest('[data-diff-grid]') !== grid) return null;
  const kind = rowEl.dataset.rowKind;
  if (kind !== undefined && kind !== 'row') return null;
  const lineSide = rowEl.dataset.ulineSide;
  if (lineSide !== undefined && lineSide !== 'both' && lineSide !== side) return null;
  const n = Number(rowEl.dataset.row ?? rowEl.dataset.rowBase);
  return Number.isInteger(n) ? n : null;
}

/** The row of `grid` under the point: every element stacked there is looked
 * at in order (a sticky file header or a tooltip over the row doesn't hide
 * it), and the first one inside a row decides. */
export function rowIndexAtPoint(x: number, y: number, grid: Element | null, side: DiffSide): number | null {
  for (const el of document.elementsFromPoint(x, y)) {
    const rowEl = el.closest('[data-row],[data-row-base]');
    if (rowEl && rowEl.closest('[data-diff-grid]') === grid) return rowIndexFromRowElement(rowEl, grid, side);
  }
  return null;
}

/** The row index a peek card's line element stands for, for a drag on `side` inside the card's body `body`
 * (`data-peek-body`) — `null` when the line belongs to another card (a nested one hangs inside the wrapper of its own
 * line, so its lines are NOT direct wrappers of this body) or, in Unified, is a line of the OTHER side
 * (`data-uline-side`, as `rowIndexFromRowElement`). The same wrapper depth `lib/peekBody.ts`'s `peekLineSelector` uses:
 * body > per-line wrapper > line. */
export function rowIndexFromPeekLine(el: Element | null, body: Element | null, side: DiffSide): number | null {
  const lineEl = el instanceof HTMLElement ? el : null;
  if (!lineEl || body === null || lineEl.parentElement?.parentElement !== body) return null;
  const lineSide = lineEl.dataset.ulineSide;
  if (lineSide !== undefined && lineSide !== 'both' && lineSide !== side) return null;
  const n = Number(lineEl.dataset.peekLineRow ?? lineEl.dataset.peekLineBase);
  return Number.isInteger(n) ? n : null;
}

/** The line of the card whose body is `body` under the point (`rowIndexAtPoint`'s counterpart): the first line element
 * stacked there decides, so a nested card's line, or the main diff's row under a card that was dragged past, is no end
 * (the drag stays on its previous one), and neither is a comment bundle or a window band (no line in them). */
export function peekRowIndexAtPoint(x: number, y: number, body: Element | null, side: DiffSide): number | null {
  for (const el of document.elementsFromPoint(x, y)) {
    const lineEl = el.closest('[data-peek-line-row],[data-peek-line-base]');
    if (lineEl) return rowIndexFromPeekLine(lineEl, body, side);
  }
  return null;
}

/** What a finished (non-click, non-cancelled) drag does to the draft state.
 * `draft` is the store's draft AT RELEASE — not what it was when the drag
 * began (a head refresh or another action may have changed it meanwhile). */
export type DragOutcome =
  | { type: 'setRange'; range: { start: number; end: number } }
  | { type: 'open'; line: number; startLine?: number };

export function dragOutcome(
  draft: DraftTarget | null,
  path: string,
  side: DiffSide,
  range: { start: number; end: number },
): DragOutcome {
  // A range that came back to one line goes the single "+" click's way
  // (`openCommentDraft`: keeps an open draft's text, refocuses it).
  if (range.start === range.end) return { type: 'open', line: range.end };
  // Re-making the range of the NEW draft already open here keeps its text.
  if (isSameNewDraft(draft, path, side)) return { type: 'setRange', range };
  return { type: 'open', line: range.end, startLine: range.start };
}

type DraftTarget = { path: string; side: DiffSide; commentId: string | null; replyToThreadId: string | null };

function isSameNewDraft(draft: DraftTarget | null, path: string, side: DiffSide): boolean {
  return draft !== null && draft.commentId === null && draft.replyToThreadId === null && draft.path === path && draft.side === side;
}

/** Whether, after `openCommentDraft(path, side, line)`, the store's draft is
 * the NEW draft at that very line — i.e. the "+" really opened (or re-hit)
 * its target. `false` when the call only refocused something else (a draft
 * with text elsewhere, an EDIT or a REPLY): then nothing was made and a
 * line-number selection must stay. */
export function draftTookTarget(
  draftAfter: { path: string; side: DiffSide; line: number; commentId: string | null; replyToThreadId: string | null } | null,
  path: string,
  side: DiffSide,
  line: number,
): boolean {
  return (
    draftAfter !== null &&
    draftAfter.commentId === null &&
    draftAfter.replyToThreadId === null &&
    draftAfter.path === path &&
    draftAfter.side === side &&
    draftAfter.line === line
  );
}

/** docs/design.md §16 "スレッド" "複数行の作成" "行番号の選択": the one
 * selection the line numbers make (`store.lineSelection`). Held by line
 * number, not row index, so a `head_updated` refresh can't change what it
 * means. `anchorLine` is the first line chosen, `endLine` the LAST one chosen
 * (the Shift+clicked line / where a drag let go) — either can be the lower. */
export interface LineSelection {
  path: string;
  side: DiffSide;
  anchorLine: number;
  endLine: number;
  /** Set when the lines were chosen in a peek card (docs/design.md §10 "範囲と Suggest change"): the selection is still the
   * one app-wide, but it belongs to that card — the main diff's lines of the same file and another card's are other places. */
  card?: PeekCardRef;
}

/** The anchor line of a press on `line`: with Shift held and a selection on
 * the same file and side, that selection's anchor (the Shift+click / Shift+
 * drag widens it); otherwise the pressed line itself (a fresh selection —
 * also what a Shift+click on the other side or file makes). */
export function pressAnchorLine(
  current: LineSelection | null,
  path: string,
  side: DiffSide,
  line: number,
  shift: boolean,
  card?: PeekCardRef,
): number {
  return shift && current !== null && current.path === path && current.side === side && sameCardRef(current.card, card) ? current.anchorLine : line;
}

/** How far (px) a finger may move between touching a line number and lifting it for that to still be a tap (docs/design.md §92). A
 * scroll is far more, and the browser cancels the pointer then anyway. */
export const TAP_SLOP_PX = 10;

/**
 * The narrow screen's line-number tap (docs/design.md §92): the selection after a tap on `line` of `side` in `path`, `null` for none.
 * Without a selection, or with one on another file or side, the line alone is selected. With one on the same file and side, a tap
 * on a line inside its range lets go of it, and a tap outside widens it from its anchor (what Shift+click does on the desktop).
 */
export function tapSelection(current: LineSelection | null, path: string, side: DiffSide, line: number, card?: PeekCardRef): LineSelection | null {
  const place = card ? { card } : {};
  if (current === null || current.path !== path || current.side !== side || !sameCardRef(current.card, card)) {
    return { path, side, anchorLine: line, endLine: line, ...place };
  }
  const lo = Math.min(current.anchorLine, current.endLine);
  const hi = Math.max(current.anchorLine, current.endLine);
  if (line >= lo && line <= hi) return null;
  return { path, side, anchorLine: current.anchorLine, endLine: line, ...place };
}

/** The row indices of `rows` a selection tints (`.numRange`): every row with
 * a line on the selection's side between its two ends, inclusive. */
export function selectionRowIndices(rows: readonly DiffRow[], sel: LineSelection): Set<number> {
  const lo = Math.min(sel.anchorLine, sel.endLine);
  const hi = Math.max(sel.anchorLine, sel.endLine);
  const set = new Set<number>();
  rows.forEach((row, i) => {
    const n = lineOn(row, sel.side);
    if (n !== null && n >= lo && n <= hi) set.add(i);
  });
  return set;
}

/** The row index of the selection's `endLine` (where its "+" is kept
 * visible), `null` when `rows` has no such line. */
export function selectionEndRow(rows: readonly DiffRow[], sel: LineSelection): number | null {
  return lineRowIndex(rows, sel.side, sel.endLine);
}

/** The `{ start, end }` (`start <= end`) a selection makes into a comment
 * range. The end is the last-chosen line and must be commentable (else
 * `null`: no range). When the anchor line is outside GitHub's accepted range
 * the anchor end shrinks inward, toward the end line, to the nearest
 * commentable row on the same side. */
export function shrinkSelectionToCommentable(
  rows: readonly DiffRow[],
  commentable: ReadonlyMap<number, CommentableSides>,
  side: DiffSide,
  anchorLine: number,
  endLine: number,
): { start: number; end: number } | null {
  const byLine = new Map<number, number>();
  rows.forEach((row, i) => {
    const n = lineOn(row, side);
    if (n !== null) byLine.set(n, i);
  });
  const ok = (n: number) => {
    const idx = byLine.get(n);
    return idx !== undefined && commentable.get(idx)?.[side] === true;
  };
  if (!ok(endLine)) return null;
  const step = anchorLine <= endLine ? 1 : -1;
  for (let n = anchorLine; n !== endLine; n += step) {
    if (ok(n)) return { start: Math.min(n, endLine), end: Math.max(n, endLine) };
  }
  return { start: endLine, end: endLine };
}

/** What clicking the "+" at `(path, side, line)` does while `selection`
 * exists: when it is the selection's own end line, the range anchor–end
 * (`shrinkSelectionToCommentable`) — `setRange` for the NEW draft already
 * open on this file and side (even down to one line: the way back to a
 * single line with its text kept), else `open`. `null` for any other "+":
 * a plain single-line comment. */
export function selectionOutcome(
  selection: LineSelection | null,
  draft: DraftTarget | null,
  path: string,
  side: DiffSide,
  line: number,
  rows: readonly DiffRow[],
  commentable: ReadonlyMap<number, CommentableSides>,
  card?: PeekCardRef,
): DragOutcome | null {
  if (!selection || selection.path !== path || selection.side !== side || selection.endLine !== line || !sameCardRef(selection.card, card)) return null;
  const range = shrinkSelectionToCommentable(rows, commentable, side, selection.anchorLine, selection.endLine);
  if (!range) return null;
  // Only a selection that was ONE line itself goes back to setRange (the way
  // to take a range with text down to one line); a many-line selection that
  // shrank to one line is a plain single click (`open`: keeps an open
  // draft's text, refocuses it).
  const oneLine = range.start === range.end;
  if (isSameNewDraft(draft, path, side) && (!oneLine || selection.anchorLine === selection.endLine)) return { type: 'setRange', range };
  if (oneLine) return { type: 'open', line: range.end };
  return { type: 'open', line: range.end, startLine: range.start };
}

export type RangeDragResult =
  /** Released within the threshold: a plain click (the button's own
   * `click` event, which follows, does the opening). */
  | { kind: 'click' }
  | { kind: 'range'; endRow: number }
  /** Esc, a pointercancel, a release we never saw (blur / context menu / the
   * button already up): change nothing. */
  | { kind: 'cancelled' };

export interface RangeDragOptions {
  anchorRow: number;
  startX: number;
  startY: number;
  /** Whether the dragged end may land on this row (read at each move, so a
   * refresh mid-drag is seen): a commentable row for a "+" drag, any row with
   * a line on the side for a line-number drag. */
  canEnd: (rowIndex: number) => boolean;
  /** The body cursor while dragging (default `ns-resize`; `''` leaves the
   * normal one, as a line-number drag does). */
  cursor?: string;
  /** The scroll element — its edges drive auto-scroll, and its extent clamps
   * the pointer so dragging outside it still finds a row. `null` skips both
   * (a test). */
  scrollEl: HTMLElement | null;
  /** This file's grid: auto-scroll stops once its edge is inside the pane. */
  gridEl: HTMLElement | null;
  /** Height of the sticky file header over the pane's top (px). */
  topInset?: number;
  /** The row index of the diff row at the point, `null` for anything else. */
  rowAt: (x: number, y: number) => number | null;
  /** The dragged end moved (also called once with `anchorRow` when the
   * pointer first passes the threshold). */
  onEndChange: (endRow: number) => void;
  /** Esc was pressed mid-gesture — drop the tint now; `onFinish` still
   * follows at the release (so the click that ends the press can be eaten). */
  onEscape?: () => void;
  onFinish: (result: RangeDragResult) => void;
}

/** Starts the document-level drag loop for a "+" (or line number) pointerdown; returns the
 * function that tears it down (idempotent; `onFinish` is not called by it). */
export function startRangeDrag(opts: RangeDragOptions): () => void {
  const { anchorRow, startX, startY, canEnd, cursor = 'ns-resize', scrollEl, gridEl, topInset = 0, rowAt, onEndChange, onEscape, onFinish } = opts;
  let x = startX;
  let y = startY;
  let dragging = false;
  let cancelled = false;
  let done = false;
  let end = anchorRow;
  let raf = 0;
  let prevUserSelect = '';
  let prevCursor = '';

  const refresh = () => {
    let cx = x;
    let cy = y;
    if (scrollEl) {
      // Past the pane's edge (the pointer keeps auto-scrolling from there)
      // the row lookup follows the pointer's projection onto the pane.
      const r = scrollEl.getBoundingClientRect();
      cx = Math.min(Math.max(x, r.left + 1), r.right - 1);
      cy = Math.min(Math.max(y, r.top + 1), r.bottom - 1);
    }
    const hit = rowAt(cx, cy);
    const next = hit !== null && canEnd(hit) ? hit : end;
    if (next !== end) {
      end = next;
      onEndChange(end);
    }
  };

  // Keeps scrolling while the pointer rests near an edge (no pointermove
  // arrives then), re-resolving the end under the pointer after each step —
  // the rows scrolled in are new DOM.
  const tick = () => {
    raf = 0;
    if (!dragging || cancelled || !scrollEl) return;
    const r = scrollEl.getBoundingClientRect();
    let delta = autoScrollDelta(y, r.top, r.bottom);
    if (delta !== 0 && gridEl) delta = limitAutoScroll(delta, gridEl.getBoundingClientRect(), r, topInset);
    if (delta !== 0) {
      scrollEl.scrollTop += delta;
      refresh();
    }
    raf = requestAnimationFrame(tick);
  };

  const cancelFrame = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
  const dispose = () => {
    done = true;
    cancelFrame();
    if (dragging) {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
    }
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', abort, true);
    document.removeEventListener('contextmenu', abort, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', abort);
  };
  // No release is coming (or it doesn't count): tear down and report it.
  function abort() {
    if (done) return;
    dispose();
    onFinish({ kind: 'cancelled' });
  }
  function onMove(e: PointerEvent) {
    // The button went up somewhere we weren't told about (outside the
    // window, over a native menu): the drag is over.
    if (e.buttons === 0) {
      abort();
      return;
    }
    x = e.clientX;
    y = e.clientY;
    if (cancelled) return;
    if (!dragging) {
      if (!exceedsDragThreshold(x - startX, y - startY)) return;
      dragging = true;
      // The default action of the press would start a text selection; the
      // cursor stays put wherever the pointer wanders (the "+" is gone).
      prevUserSelect = document.body.style.userSelect;
      prevCursor = document.body.style.cursor;
      document.body.style.userSelect = 'none';
      document.body.style.cursor = cursor;
      window.getSelection()?.removeAllRanges();
      onEndChange(end);
      if (scrollEl && !raf) raf = requestAnimationFrame(tick);
    }
    refresh();
  }
  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    cancelled = true;
    cancelFrame();
    onEscape?.();
  }
  function onUp(e: PointerEvent) {
    x = e.clientX;
    y = e.clientY;
    if (dragging && !cancelled) refresh();
    dispose();
    if (cancelled) onFinish({ kind: 'cancelled' });
    else if (!dragging) onFinish({ kind: 'click' });
    else onFinish({ kind: 'range', endRow: end });
  }

  document.addEventListener('pointermove', onMove, true);
  document.addEventListener('pointerup', onUp, true);
  document.addEventListener('pointercancel', abort, true);
  document.addEventListener('contextmenu', abort, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('blur', abort);
  return dispose;
}
