import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MutableRefObject, PointerEvent as ReactPointerEvent } from 'react';

import type { DiffRow, DiffSide } from '../api/types';
import type { PeekCardRef } from '../store';
import { sameCardRef, useAppStore } from '../store';
import { lineRowIndex } from './comments';
import type { CommentableSides } from './comments';
import {
  canEndOnCommentable,
  dragRangeLines,
  lineOn,
  pressAnchorLine,
  startRangeDrag,
  TAP_SLOP_PX,
  tapSelection,
} from './rangeDrag';
import type { RangeDragResult } from './rangeDrag';

/** What the main diff and a peek card each tell the gestures (docs/design.md §16 "複数行の作成" "行番号の選択", §10 "範囲と Suggest change"). */
export interface RangeGesturesOptions {
  path: string;
  /** Set for a peek card: the selection it makes belongs to that card. */
  card?: PeekCardRef;
  narrow: boolean;
  /** The narrow screen's single number column is drawn (docs/design.md §92, whatever the pointer): a Shift press on a context line's number may widen a LEFT selection (§107, Issue #1589). */
  oneNumber?: boolean;
  /** The rows the row indices below refer to, and which of them take a comment (read at each move, so a refresh mid-drag is seen). */
  rowsRef: MutableRefObject<readonly DiffRow[]>;
  commentableRef: MutableRefObject<ReadonlyMap<number, CommentableSides>>;
  /** The scroll pane, the element whose edge stops the auto-scroll, and the height of what sticks over the pane's top. */
  scrollEl: () => HTMLElement | null;
  gridEl: () => HTMLElement | null;
  topInset: () => number;
  /** The row of this place under the point, `null` for anything else (`rowIndexAtPoint` / `peekRowIndexAtPoint`). */
  rowAt: (x: number, y: number, side: DiffSide) => number | null;
  /** What a finished "+" drag makes of its range (the draft of this place). */
  onPlusRange: (side: DiffSide, range: { start: number; end: number }) => void;
}

/**
 * The pointer gestures that make a line range, shared by the main diff (`SplitDiff`) and a peek card (`PeekPanel`): the
 * "+" drag, the line-number press (a click selects, a drag or Shift+click widens) and the narrow screen's tap. Only how a
 * row is found, and what a finished "+" drag does to the draft, differ per place — they come in `opts`. Held in refs, so
 * the handlers stay one function for the life of the component.
 */
export function useRangeGestures(opts: RangeGesturesOptions) {
  const optsRef = useRef(opts);
  useLayoutEffect(() => {
    optsRef.current = opts;
  });
  // What repaints while a drag runs: the side and the two row indices (the loop itself is `startRangeDrag`).
  const [drag, setDrag] = useState<{ side: DiffSide; anchorRow: number; endRow: number; plus: boolean } | null>(null);
  const dragDisposeRef = useRef<(() => void) | null>(null);
  // The narrow screen's tap waits on document listeners until its pointer lifts.
  const tapCleanupRef = useRef<(() => void) | null>(null);
  // Set by a "+" press that turned out to be a drag so the `click` the browser still dispatches on release doesn't also open a single-line draft.
  const suppressClickRef = useRef(false);
  useEffect(
    () => () => {
      dragDisposeRef.current?.();
      tapCleanupRef.current?.();
    },
    [],
  );

  /** Whether the place the press was made in is still the one the gestures are for (another file, another card: the press is void). */
  const samePlace = useCallback((path: string, card: PeekCardRef | undefined) => optsRef.current.path === path && sameCardRef(optsRef.current.card, card), []);

  const finishPlusDrag = useCallback((side: DiffSide, anchorRow: number, rowsAtStart: readonly DiffRow[], placeAtStart: { path: string; card?: PeekCardRef }, result: RangeDragResult) => {
    dragDisposeRef.current = null;
    setDrag(null);
    if (result.kind === 'click') return; // The button's own `click` opens the single-line draft.
    suppressClickRef.current = true;
    setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    const o = optsRef.current;
    // A refresh swapped the rows mid-drag: the indices no longer mean the same lines, so it counts as cancelled.
    if (result.kind === 'cancelled' || o.rowsRef.current !== rowsAtStart || !samePlace(placeAtStart.path, placeAtStart.card)) return;
    const range = dragRangeLines(o.rowsRef.current, side, anchorRow, result.endRow);
    if (range) o.onPlusRange(side, range);
  }, [samePlace]);

  const onPlusPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number) => {
      // Ctrl + press is a right click on macOS, and Ctrl/Cmd are the peek modifiers (a modified press is never a drag).
      if (e.button !== 0 || !e.isPrimary || e.ctrlKey || e.metaKey || dragDisposeRef.current) return;
      const o = optsRef.current;
      const rowsAtStart = o.rowsRef.current;
      const placeAtStart = { path: o.path, card: o.card };
      dragDisposeRef.current = startRangeDrag({
        anchorRow: rowIndex,
        startX: e.clientX,
        startY: e.clientY,
        canEnd: (i) => canEndOnCommentable(optsRef.current.commentableRef.current, side, i),
        scrollEl: o.scrollEl(),
        gridEl: o.gridEl(),
        topInset: o.topInset(),
        rowAt: (x, y) => optsRef.current.rowAt(x, y, side),
        onEndChange: (endRow) => {
          // The drag has begun: the old selection is gone (#374).
          useAppStore.getState().clearLineSelection();
          setDrag({ side, anchorRow: rowIndex, endRow, plus: true });
        },
        onEscape: () => setDrag(null),
        onFinish: (result) => finishPlusDrag(side, rowIndex, rowsAtStart, placeAtStart, result),
      });
    },
    [finishPlusDrag],
  );

  // A release of a line-number press: a click selects the line (Shift: widens the selection), a drag selects what it covers.
  const finishNumDrag = useCallback(
    (side: DiffSide, anchorLine: number, pressedLine: number, rowsAtStart: readonly DiffRow[], placeAtStart: { path: string; card?: PeekCardRef }, result: RangeDragResult) => {
      dragDisposeRef.current = null;
      setDrag(null);
      if (result.kind === 'cancelled') return;
      const o = optsRef.current;
      // The rows were swapped, or the press is of another place now: it is void (a click as much as a drag).
      if (o.rowsRef.current !== rowsAtStart || !samePlace(placeAtStart.path, placeAtStart.card)) return;
      const store = useAppStore.getState();
      const place = o.card ? { card: o.card } : {};
      if (result.kind === 'click') {
        store.setLineSelection({ path: o.path, side, anchorLine, endLine: pressedLine, ...place });
        return;
      }
      const endLine = lineOn(rowsAtStart[result.endRow], side);
      if (endLine !== null) store.setLineSelection({ path: o.path, side, anchorLine, endLine, ...place });
    },
    [samePlace],
  );

  const onNumPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>, pressedSide: DiffSide, rowIndex: number, standsForBase = false) => {
      if (e.button !== 0 || !e.isPrimary || e.ctrlKey || e.metaKey || dragDisposeRef.current) return;
      // The "+" inside the cell is its own thing (`onPlusPointerDown`).
      if ((e.target as HTMLElement).closest('button')) return;
      const o = optsRef.current;
      const rowsAtStart = o.rowsRef.current;
      const pressedRow = rowsAtStart[rowIndex];
      let side = pressedSide;
      // The single number column (§92) wires a context line's number to the RIGHT side only. With the mouse, a Shift press on it
      // while the selection is on the LEFT side of this file / card widens that LEFT range, as pressing the base number does on the
      // desktop's two columns (§107, Issue #1589). Only the cell of a `both` line (`standsForBase`), never a since-viewed line's head number. The finger's tap (`o.narrow`) is not changed.
      const sel = useAppStore.getState().lineSelection;
      if (
        o.oneNumber &&
        !o.narrow &&
        standsForBase &&
        side === 'right' &&
        e.shiftKey &&
        pressedRow?.left != null &&
        sel !== null &&
        sel.side === 'left' &&
        sel.path === o.path &&
        sameCardRef(sel.card, o.card)
      ) {
        side = 'left';
      }
      const pressedLine = lineOn(pressedRow, side);
      if (pressedLine === null) return;
      if (o.narrow) {
        tapCleanupRef.current?.();
        // The narrow screen (docs/design.md §92): no drag (it would fight the finger's scroll). A touch that lifts where it went
        // down is a tap, which selects / widens / lets go (`tapSelection`); a scroll ends in a `pointercancel` or moves far.
        const { pointerId, clientX: x0, clientY: y0 } = e;
        const tapPlace = { path: o.path, card: o.card };
        const stop = () => {
          document.removeEventListener('pointerup', up, true);
          document.removeEventListener('pointercancel', stop, true);
          tapCleanupRef.current = null;
        };
        const up = (ev: PointerEvent) => {
          if (ev.pointerId !== pointerId) return;
          stop();
          if (Math.abs(ev.clientX - x0) > TAP_SLOP_PX || Math.abs(ev.clientY - y0) > TAP_SLOP_PX) return;
          if (optsRef.current.rowsRef.current !== rowsAtStart || !samePlace(tapPlace.path, tapPlace.card)) return;
          const store = useAppStore.getState();
          const next = tapSelection(store.lineSelection, optsRef.current.path, side, pressedLine, optsRef.current.card);
          if (next === null) store.clearLineSelection();
          else store.setLineSelection(next);
        };
        document.addEventListener('pointerup', up, true);
        document.addEventListener('pointercancel', stop, true);
        tapCleanupRef.current = stop;
        return;
      }
      const placeAtStart = { path: o.path, card: o.card };
      const anchorLine = pressAnchorLine(useAppStore.getState().lineSelection, o.path, side, pressedLine, e.shiftKey, o.card);
      // Shift+press starts the tint from the kept anchor, not the pressed row.
      const anchorRow = anchorLine === pressedLine ? rowIndex : (lineRowIndex(rowsAtStart, side, anchorLine) ?? rowIndex);
      dragDisposeRef.current = startRangeDrag({
        anchorRow: rowIndex,
        startX: e.clientX,
        startY: e.clientY,
        canEnd: (i) => lineOn(optsRef.current.rowsRef.current[i], side) !== null,
        cursor: '',
        scrollEl: o.scrollEl(),
        gridEl: o.gridEl(),
        topInset: o.topInset(),
        rowAt: (x, y) => optsRef.current.rowAt(x, y, side),
        onEndChange: (endRow) => setDrag({ side, anchorRow, endRow, plus: false }),
        onEscape: () => setDrag(null),
        onFinish: (result) => finishNumDrag(side, anchorLine, pressedLine, rowsAtStart, placeAtStart, result),
      });
    },
    [finishNumDrag, samePlace],
  );

  // A function, not the ref itself: what the hook returns is read while rendering.
  const clickSuppressed = useCallback(() => suppressClickRef.current, []);
  return { drag, onPlusPointerDown, onNumPointerDown, clickSuppressed };
}

/**
 * The narrow screen's selection bar takes 44px from the pane when it appears: a selection end line that fell below the
 * new edge is scrolled up by what is hidden (docs/design.md §92). `endEl` finds the row of the end line (the main diff's
 * or the card's), `resetKey` changes with the end line.
 */
export function useKeepSelectionEndAboveBar(barShown: boolean, resetKey: unknown, endEl: () => HTMLElement | null, pane: () => HTMLElement | null): void {
  const endRef = useRef(endEl);
  const paneRef = useRef(pane);
  useLayoutEffect(() => {
    endRef.current = endEl;
    paneRef.current = pane;
  });
  useEffect(() => {
    if (!barShown) return;
    const frame = requestAnimationFrame(() => {
      const p = paneRef.current();
      const el = endRef.current();
      if (!p || !el) return;
      const hidden = el.getBoundingClientRect().bottom - p.getBoundingClientRect().bottom;
      if (hidden > 0) p.scrollTop += hidden + 4;
    });
    return () => cancelAnimationFrame(frame);
  }, [barShown, resetKey]);
}
