// Applies `placePopover` (`popoverPlacement.ts`) to a real popover: every
// `Popover` (the notices' and chips' lists, the install/trust popovers nested
// in them, Settings and the "…" menu; 2026-09-29, docs/design.md §7
// "ポップオーバーは画面の外へ出さない", §49).

import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

import { naturalPanelHeight, placePopover } from './popoverPlacement';
import type { PopoverAlign, PopoverSide } from './popoverPlacement';

/** Fired on `window` (a `CustomEvent` whose `detail.panel` is the popover
 * that moved) whenever a popover placed by this hook actually moves (its
 * `left`/`top` changed). Every OTHER placed popover re-measures on it (the
 * one that fired it ignores its own): a nested popover's anchor lives inside its parent popover, and React
 * runs layout effects child-first, so a child measures BEFORE its parent
 * has moved — this is how it catches up. Only a real move fires it, so a
 * round of re-measuring that moves nothing ends the chain. */
export const POPOVER_PLACED_EVENT = 'serpiff:popover-placed';

interface Options {
  /** Called when the anchor is scrolled completely out of view inside an
   * element that scrolled (a nested popover's button leaving the list
   * popover's scrolling body) — the popover should close. */
  onAnchorScrolledOut?: () => void;
  /** Which edge of the anchor the panel lines up with; `start` when omitted (§49). */
  align?: PopoverAlign;
  /** Which side of the anchor it opens to; `below` when omitted (§49). */
  side?: PopoverSide;
}

/**
 * Measures `anchorRef` and `panelRef` and writes the panel's `left`/`top`/
 * `max-height` (the panel is CSS `position: fixed`) so it sits by the
 * anchor, inside the viewport. Written straight to the element's style
 * rather than through React state: it's pure layout, and a state update
 * from an effect would cost a second render every time.
 *
 * `position: fixed` rather than `absolute` under an anchor wrapper: the
 * nested popovers' anchors are buttons INSIDE the list popover's scrolling
 * body, and an absolutely positioned child would be clipped by that
 * `overflow`; fixed positioning escapes it (nothing between these popovers
 * and the viewport sets `transform`/`filter`/`contain`, which would make a
 * fixed element relative to that ancestor instead).
 *
 * Re-measures:
 * - after every render (layout effect, before paint);
 * - on `POPOVER_PLACED_EVENT` (another popover moved — see its doc),
 *   synchronously;
 * - on window resize and on any scroll (capture phase — scrolling the list
 *   body moves a nested popover's anchor), batched to one measure per
 *   animation frame;
 * - when the panel's own size changes, or the anchor's or its parent's
 *   (`ResizeObserver` — content changing; for the chips' list, the footer's
 *   right area, the anchor's parent, resizing moves the chip even with no
 *   re-render). The footer's popovers open upward (`placePopover`, §38).
 */
export function usePopoverPlacement(
  panelRef: RefObject<HTMLElement | null>,
  anchorRef: RefObject<HTMLElement | null>,
  /** The panel's scrolling body (under its fixed header) — read for the
   * panel's natural height, see `naturalPanelHeight`. */
  bodyRef: RefObject<HTMLElement | null>,
  { onAnchorScrolledOut, align = 'start', side = 'below' }: Options = {},
) {
  const lastRef = useRef<{ left: number; top: number } | null>(null);
  const onScrolledOutRef = useRef(onAnchorScrolledOut);
  useLayoutEffect(() => {
    onScrolledOutRef.current = onAnchorScrolledOut;
  });

  const measure = useCallback(() => {
    const panel = panelRef.current;
    const anchor = anchorRef.current;
    if (!panel || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const root = document.documentElement;
    const body = bodyRef.current;
    // The natural height WITHOUT touching `max-height` (see
    // `naturalPanelHeight`'s own doc: lifting it reset the body's scroll).
    const height = body
      ? naturalPanelHeight(panel.offsetHeight, body.clientHeight, body.scrollHeight)
      : panel.offsetHeight;
    const { left, top, maxHeight } = placePopover(
      { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
      { width: panel.offsetWidth, height },
      { width: root.clientWidth || window.innerWidth, height: root.clientHeight || window.innerHeight },
      { align, side },
    );
    // Written only when they change, so an ordinary re-measure (a scroll,
    // a re-render) leaves the element's style alone.
    const leftPx = `${left}px`;
    const topPx = `${top}px`;
    const maxHeightPx = `${maxHeight}px`;
    if (panel.style.left !== leftPx) panel.style.left = leftPx;
    if (panel.style.top !== topPx) panel.style.top = topPx;
    if (panel.style.maxHeight !== maxHeightPx) panel.style.maxHeight = maxHeightPx;
    const last = lastRef.current;
    if (!last || last.left !== left || last.top !== top) {
      lastRef.current = { left, top };
      window.dispatchEvent(new CustomEvent(POPOVER_PLACED_EVENT, { detail: { panel } }));
    }
  }, [panelRef, anchorRef, bodyRef, align, side]);

  useLayoutEffect(() => {
    measure();
  });

  useEffect(() => {
    let frame: number | null = null;
    const measureNextFrame = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    const onScroll = (e: Event) => {
      const anchor = anchorRef.current;
      const scroller = e.target;
      if (anchor && scroller instanceof Element && scroller !== anchor && scroller.contains(anchor)) {
        const a = anchor.getBoundingClientRect();
        const s = scroller.getBoundingClientRect();
        const onScrolledOut = onScrolledOutRef.current;
        if (onScrolledOut && (a.bottom <= s.top || a.top >= s.bottom)) {
          onScrolledOut();
          return;
        }
      }
      measureNextFrame();
    };
    const onPlaced = (e: Event) => {
      if ((e as CustomEvent<{ panel: HTMLElement }>).detail?.panel === panelRef.current) return;
      measure();
    };
    window.addEventListener('resize', measureNextFrame);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener(POPOVER_PLACED_EVENT, onPlaced);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => measure()) : null;
    if (ro) {
      if (panelRef.current) ro.observe(panelRef.current);
      const anchor = anchorRef.current;
      if (anchor) {
        ro.observe(anchor);
        if (anchor.parentElement) ro.observe(anchor.parentElement);
      }
    }
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener('resize', measureNextFrame);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener(POPOVER_PLACED_EVENT, onPlaced);
      ro?.disconnect();
    };
  }, [measure, panelRef, anchorRef]);
}
