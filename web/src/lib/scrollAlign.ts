// Framework-free scroll-alignment helpers shared by `SplitDiff.tsx` (raw
// mode) and `RenderedDiff.tsx` (M4 "Markdown" k3 stage c review fix B2) —
// extracted out of `SplitDiff.tsx` so both files can import them without
// tripping oxlint's `react(only-export-components)` (a `.tsx` component
// file exporting a plain function/constant breaks React Fast Refresh for
// that file). Nothing here is raw-mode-specific: both call sites hand it a
// scroll pane ref, a header height, and (for `alignUnderHeader`) a getter
// for whatever DOM element they're each trying to land on.

import type { RefObject } from 'react';

/** How far below the sticky header's own bottom edge a row's bottom edge
 * must extend before it counts as "genuinely visible below the chrome" —
 * `SplitDiff.tsx`'s own sticky "current declaration" strip computation, and
 * (M4 "Markdown" k3 stage c review fix B3) `RenderedDiff.tsx`'s rendered-
 * mode equivalent. A landing is only ever exact to within a pixel
 * (`alignUnderHeader` below stops nudging at `|delta| <= 1`, and the
 * browser may snap a fractional `scrollTop`), so without this slack a row
 * that just landed under the header could read as "the first one below the
 * chrome" a sub-pixel early, one frame after a jump lands right on the
 * boundary. */
export const STICKY_SLIVER_PX = 2;

/**
 * Height, in px, of `FileHeader.module.css`'s `.strip` — the sticky
 * "current declaration" bar that floats just below the file header whenever
 * the top-visible row's unit's own anchor row is scrolled out of view. Used
 * by both views' own scroll-to-declaration effects (docs/design.md §11,
 * "着地") to land a `'row'`/`'renderedRow'` anchor's target far enough down
 * to clear the strip, since a mid-declaration row's own anchor IS
 * off-screen right after landing there — exactly the condition that makes
 * the strip show. Moved here from `SplitDiff.tsx`
 * once `RenderedDiff.tsx` needed the exact same value for its own row-anchor
 * landing. Kept as its OWN constant rather than reusing `SplitDiff.tsx`'s
 * `FOLD_ROW_HEIGHT` even though the two values are identical: they size two
 * unrelated things (a folded row's own rendered height vs. a floating
 * overlay's height) that just happen to both be 22px today — see `.strip`'s
 * own `height: 22px` in FileHeader.module.css, which points back here.
 */
export const STRIP_HEIGHT_PX = 22;

/** How long {@link alignUnderHeader} keeps watching/correcting after a
 * landing, in ms — see its own doc comment for why "stop as soon as it
 * looks settled" isn't enough. */
const ALIGN_WATCH_MS = 300;

/** How many {@link alignUnderHeader} watches are currently active — a
 * module-level counter (not per-call state), since `DiffView.tsx`'s own
 * section-height-compensation effect (`lib/scrollCompensation.ts`) needs
 * to know "is ANY landing's own watch currently correcting scrollTop right
 * now", regardless of which of `SplitDiff.tsx`/`RenderedDiff.tsx` (or which
 * of several files, in principle) started it. Incremented when
 * `alignUnderHeader` starts, decremented exactly once when its own
 * `stopWatching` runs — every one of that function's three stop paths
 * (deadline, genuine user input, caller cleanup) funnels through
 * `stopWatching`, so this never double-decrements or leaks. See
 * {@link isAligning}. */
let activeAlignWatches = 0;

/**
 * Whether an {@link alignUnderHeader} watch is currently active anywhere —
 * docs/design.md §15: `DiffView.tsx`'s own section-height compensation
 * (`lib/scrollCompensation.ts`) skips applying its OWN, independently
 * derived delta while this is true, for the same reason it already skips
 * while `followingRef.current` is (that effect's own doc): a row/search
 * landing whose target sits inside a still-folded hunk gap grows that same
 * file's section as the SAME `expandGap` commit that's about to
 * `virtualizer.scrollToOffset()` to an ESTIMATED position for it — by the
 * time the resulting `ResizeObserver` batch fires, `scrollTop` already
 * reflects that estimate, so `scrollCompensation`'s own "was this section
 * entirely above scrollTop before it resized" check (deliberately checking
 * only the OLD height — see that function's own doc) can no longer tell
 * "the reader scrolled past this a while ago" apart from "this is the
 * exact section a landing just jumped INTO, this same batch". Without this
 * guard, `scrollCompensation` "corrects" for the very growth
 * `alignUnderHeader` is already watching and re-aligning for — a genuine
 * DOUBLE compensation, not just a redundant one, since both deltas land on
 * the same `scrollTop` — and the reader ends up shoved straight past the
 * landing target into whichever later file happened to sit that much
 * further down (2026-09-25/26 review, #131: the FIRST fix for this made
 * `scrollCompensation` check the NEW height too, which broke its actual
 * job — a file growing INTO view while the reader is scrolling up through
 * it, e.g. a placeholder settling or a gap opening just above the fold,
 * stopped being compensated at all, so reading further up would get shoved
 * back down by exactly that growth; this guard is the real fix, scoped to
 * only the moment a landing is actively correcting, not every resize of a
 * section anywhere near the fold). */
export function isAligning(): boolean {
  return activeAlignWatches > 0;
}

/** Anything {@link alignUnderHeader}'s `getEl` can return — an `HTMLElement`
 * (every raw-mode caller, and `RenderedDiff.tsx`'s own code-line/whole-row
 * targets) or a `Range` (`RenderedDiff.tsx`'s own html-block match landing)
 * — see `getEl`'s own doc below. */
export interface RectSource {
  getBoundingClientRect(): DOMRect;
}

/**
 * Re-aligns `getEl()`'s DOM element so its top edge lands exactly at the
 * scroll pane's own top plus `headerHeight` (just below the sticky file
 * header) — used by a scroll-to-declaration effect to correct for a row's
 * guessed/estimated height settling to its real, measured size only AFTER
 * the initial jump already landed (raw mode: `estimateSize`'s flat guess,
 * corrected once the virtualizer's own `ResizeObserver` fires; rendered
 * mode: Shiki tokenizing/web fonts loading after the initial paint).
 * Nudges `scrollTop` directly rather than going back through any
 * index/offset math: once the DOM has actually rendered, the live
 * element's `getBoundingClientRect()` is ground truth.
 *
 * `getEl` (a GETTER, not a DOM id — M3 段階 4: the scroll target is
 * sometimes a plain row or a peek item in raw mode, neither of which
 * carries a stable id the way a declaration's anchor/folded row does) is
 * re-invoked on every pass, since the element it finds may not exist yet on
 * the first one (see below). Its return type is only ever asked for
 * `getBoundingClientRect()` (below), never anything more Element-specific —
 * docs/design.md §20 "検索" "着地" relies on exactly that:
 * a rendered-mode search landing's target is a specific MATCH inside a
 * block's text, not necessarily a whole element (an html block's match is
 * wherever `Range.getClientRects()` says it is — `Range` itself implements
 * `getBoundingClientRect()` too, so `RenderedDiff.tsx` can hand one
 * straight through here with no separate "wrap it in an element" step).
 *
 * M3 段階 4 (docs/design.md §11, "着地の補正"): watches every
 * `requestAnimationFrame` for {@link ALIGN_WATCH_MS}, re-nudging
 * `scrollTop` whenever `|delta| > 1`, rather than "stop the instant one
 * pass finds `|delta| <= 1`". That early stop was wrong in a specific,
 * reproducible way (raw mode): a wrapped row just ABOVE the target is still
 * sized at `estimateSize`'s flat guess (one line) on the very first pass,
 * so the target's DOM position already looks correct (`delta ≈ 0`) and the
 * loop declares victory — then that row's own `ResizeObserver` fires a
 * frame or two later, measures its REAL (multi-line) height, the
 * virtualizer reflows, and the target gets pushed down with nothing left
 * running to correct it. Simply watching for a fixed window regardless of
 * how any single frame looks catches that: whatever settles late still
 * gets nudged before the window closes.
 *
 * Three ways this stops before {@link ALIGN_WATCH_MS} elapses:
 * - The caller's cleanup (a `useLayoutEffect` returning this directly — a
 *   new landing target mid-watch cancels it rather than fighting the next
 *   one).
 * - The watch's own deadline running out (`ALIGN_WATCH_MS`).
 * - Genuine user input on the scroll pane — `wheel`, `touchstart`,
 *   `pointerdown`, or `keydown` (capture-phase, `{ passive: true }`) — so a
 *   reader who starts scrolling partway through the watch window
 *   immediately gets the pane back instead of it fighting their scroll for
 *   whatever's left of 300ms.
 *
 * A not-yet-mounted target (still outside the virtualizer's overscan
 * window in raw mode, or this frame landing before React committed) just
 * waits for the next frame.
 *
 * Returns a cleanup function that cancels any still-pending pass AND
 * removes the input listeners — the caller (a `useLayoutEffect`) returns
 * this directly, so a target change partway through an in-flight
 * correction cancels it rather than fighting the next one.
 *
 * `onStop` runs once when the watch ends, whichever of the three ways it does.
 *
 * Also counts itself in {@link isAligning} for exactly as long as it's
 * active (from this call until `stopWatching` actually runs) — see that
 * function's own doc for why `DiffView.tsx`'s independent scroll
 * compensation needs to know.
 */
/**
 * Review n1 (docs/design.md §6 "トグル"): a single, SYNCHRONOUS correction —
 * `alignUnderHeader`'s own first correction only ever happens on the FIRST
 * `requestAnimationFrame` after it's called (see `pass()`'s own body below),
 * which is one frame too late for a caller whose height change is large
 * enough that the one-frame-stale position is visibly wrong (a
 * `since_viewed` unit's `from viewed`/`from base` toggle can swap dozens of rows
 * for a handful, or the reverse). A caller that needs the very first
 * correction to land in the SAME commit calls this once, synchronously,
 * typically from a `useLayoutEffect` before paint, then follows up with
 * `alignUnderHeader` for the same target to keep correcting through any
 * LATER reflow (mirrors what `alignUnderHeader`'s own `pass()` does every
 * frame). Kept as a separate export rather than folding into
 * `alignUnderHeader` itself so every EXISTING caller's timing — jump
 * landings, the peek-close anchor — stays exactly as it was; nothing about
 * either needed the extra frame trimmed off before now.
 */
export function alignOnce(scrollEl: HTMLDivElement, el: RectSource, headerHeight: number): void {
  const desiredTop = scrollEl.getBoundingClientRect().top + headerHeight;
  const delta = el.getBoundingClientRect().top - desiredTop;
  if (Math.abs(delta) > 1) scrollEl.scrollTop += delta;
}

export function alignUnderHeader(
  scrollElRef: RefObject<HTMLDivElement | null>,
  getEl: () => RectSource | null,
  headerHeight: number | ((el: RectSource) => number),
  onStop?: () => void,
): () => void {
  let cancelled = false;
  let frame: number | null = null;
  const deadline = performance.now() + ALIGN_WATCH_MS;

  // `isAligning()`'s own counter — incremented for as long as THIS watch is
  // active, decremented exactly once (guarded by `counted` below) no matter
  // which of `stopWatching`'s three call sites ends up running it, or how
  // many of them do (`stopWatching` itself is already safe to call more
  // than once — see its own body — and the counter has to match that).
  activeAlignWatches++;
  let counted = true;

  // Everything that tears this watch down — the deadline elapsing, genuine
  // user input on the pane, or the caller's own cleanup — funnels through
  // here, so ALL three stop conditions remove the four capture listeners,
  // not just the last one.
  const stopWatching = () => {
    cancelled = true;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    removeInputListeners?.();
    removeInputListeners = undefined;
    if (counted) {
      counted = false;
      activeAlignWatches--;
      onStop?.();
    }
  };

  function pass() {
    frame = null;
    if (cancelled) return;
    if (performance.now() >= deadline) {
      stopWatching();
      return;
    }
    const scrollEl = scrollElRef.current;
    const el = getEl();
    if (!scrollEl || !el) {
      // Not mounted yet (still outside the virtualizer's overscan window in
      // raw mode, or this frame landed before React committed) — nothing to
      // measure against yet; try again next frame rather than giving up.
      frame = requestAnimationFrame(pass);
      return;
    }
    // NOT `virtualizer.measure()` (raw mode) here: that throws away every
    // cached row measurement, and TanStack Virtual then "adjusts" the
    // scroll position for each row it re-measures above the viewport
    // (estimate → real size) — with a held `n` that showed as the pane
    // snapping back to the file's top every second or so. Mounted rows
    // measure themselves through the virtualizer's own ResizeObserver; this
    // loop only needs to wait a frame for that and re-check where the
    // target actually is.
    // A function `headerHeight` is asked afresh on every pass, with the
    // element this pass found (`RenderedDiff.tsx`'s landings decide the
    // strip clearance from where that element sits — docs/design.md §20
    // "着地"; the element may not exist on the first pass, so the decision
    // can't be made up front).
    const clearance = typeof headerHeight === 'function' ? headerHeight(el) : headerHeight;
    const desiredTop = scrollEl.getBoundingClientRect().top + clearance;
    const delta = el.getBoundingClientRect().top - desiredTop;
    if (Math.abs(delta) > 1) scrollEl.scrollTop += delta;
    // Keeps watching for the rest of the window even once a pass lands
    // within 1px — see this function's own doc comment for exactly why an
    // early "looks settled" stop missed a late reflow.
    frame = requestAnimationFrame(pass);
  }
  frame = requestAnimationFrame(pass);

  const paneEl = scrollElRef.current;
  let removeInputListeners: (() => void) | undefined;
  if (paneEl) {
    const onUserInput = () => stopWatching();
    const listenerOptions = { capture: true, passive: true } as const;
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const type of events) paneEl.addEventListener(type, onUserInput, listenerOptions);
    removeInputListeners = () => {
      for (const type of events) paneEl.removeEventListener(type, onUserInput, listenerOptions);
    };
  }

  return stopWatching;
}
