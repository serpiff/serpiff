import { useCallback, useRef, useState } from 'react';

/**
 * Keeps an open rendered-diff comment popover inside its own file's
 * `.grid` (M4 "Markdown" k3 stage b, #37, docs/design.md §19, decision b4
 * "Popover") — extracted out of `RenderedDiff.tsx` (M4 review fix n7).
 *
 * The popover itself floats via `position: absolute` inside its own row
 * (`RenderedDiff.module.css`'s `.popover`), so it has no effect on
 * `.grid`'s own height on its own — opened near the end of a file, it can
 * extend past `.grid`'s bottom and slide under the NEXT file's sticky
 * header (later in the DOM, `z-index: 2` — this file's own popover only
 * ever gets `z-index: 1`, kept below that on purpose, so it still scrolls
 * under ITS OWN file's header). `recomputeGridPadding` measures how far the
 * open popover's own bottom edge extends past `.grid`'s NATURAL bottom
 * (subtracting whatever padding it already added, via `extraGridBottomPaddingRef`,
 * so re-measuring after already having grown the grid doesn't undercount —
 * the popover's own position never depends on the grid's padding, since it
 * floats via `top` inside its own row, but `.grid`'s own measured `bottom`
 * does once padding has been applied) and sets that as `.grid`'s own
 * `padding-bottom`.
 *
 * `registerPopoverEl`/`registerGridEl` are ref CALLBACKS (not a plain
 * `useRef` + a separate effect): React invokes a ref callback exactly when
 * the element mounts or unmounts, which is what lets a `ResizeObserver` get
 * attached/detached reliably regardless of when `RenderedDiff`'s own
 * loading/error early returns start (or stop) rendering `.grid`/the
 * popover at all — a plain `useEffect` reading a `useRef` after the fact
 * would only run once, and could miss both. `recomputeGridPadding` is also
 * exposed directly (M4 review fix b5) so a `RowItem` can call it from its
 * OWN layout effect when its open unit's box merely MOVES (switching units
 * within the same row, or the box settling after Shiki/fonts) without
 * necessarily changing size — the two `ResizeObserver`s alone (on the
 * popover, and on `.grid` itself, which also catches the grid simply
 * GROWING, e.g. a run expanding below the open popover) only fire on a
 * genuine size change, not a pure position one. The equality guard inside
 * `recomputeGridPadding` (`prev === next`) makes calling it redundantly,
 * from any of these three triggers, harmless — no update, no re-render.
 */
export function useRenderedPopoverGridPadding() {
  const gridElRef = useRef<HTMLDivElement | null>(null);
  const popoverElRef = useRef<HTMLDivElement | null>(null);
  const extraGridBottomPaddingRef = useRef(0);
  const [extraGridBottomPadding, setExtraGridBottomPadding] = useState(0);

  const recomputeGridPadding = useCallback(() => {
    const gridEl = gridElRef.current;
    const popoverEl = popoverElRef.current;
    if (!gridEl || !popoverEl) {
      extraGridBottomPaddingRef.current = 0;
      setExtraGridBottomPadding((prev) => (prev === 0 ? prev : 0));
      return;
    }
    const popoverBottom = popoverEl.getBoundingClientRect().bottom;
    const naturalGridBottom = gridEl.getBoundingClientRect().bottom - extraGridBottomPaddingRef.current;
    const overflow = popoverBottom - naturalGridBottom;
    const next = overflow > 0 ? Math.ceil(overflow) : 0;
    extraGridBottomPaddingRef.current = next;
    setExtraGridBottomPadding((prev) => (prev === next ? prev : next));
  }, []);

  const popoverResizeObserverRef = useRef<ResizeObserver | null>(null);
  const registerPopoverEl = useCallback(
    (el: HTMLDivElement | null) => {
      popoverElRef.current = el;
      popoverResizeObserverRef.current?.disconnect();
      popoverResizeObserverRef.current = null;
      if (el && typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(recomputeGridPadding);
        observer.observe(el);
        popoverResizeObserverRef.current = observer;
      }
      recomputeGridPadding(); // Handles both mount (measure now) and unmount (reset to 0).
    },
    [recomputeGridPadding],
  );

  const gridResizeObserverRef = useRef<ResizeObserver | null>(null);
  const registerGridEl = useCallback(
    (el: HTMLDivElement | null) => {
      gridElRef.current = el;
      gridResizeObserverRef.current?.disconnect();
      gridResizeObserverRef.current = null;
      if (el && typeof ResizeObserver !== 'undefined') {
        // M4 review fix b5: catches `.grid` simply GROWING (a run expanded
        // below the open popover moves its natural bottom down, which can
        // shrink — or eliminate — the overflow) without needing the
        // popover's OWN size to change at all.
        const observer = new ResizeObserver(recomputeGridPadding);
        observer.observe(el);
        gridResizeObserverRef.current = observer;
      }
    },
    [recomputeGridPadding],
  );

  return { registerPopoverEl, registerGridEl, popoverElRef, extraGridBottomPadding, recomputeGridPadding };
}
