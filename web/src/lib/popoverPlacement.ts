// Where a header popover goes so it never leaves the window (2026-09-29,
// docs/design.md §7 "ポップオーバーは画面の外へ出さない", §49): the notices' and
// chips' popovers, the nested install/trust ones, Settings and the "…" menu
// (all `Popover`s). Pure geometry, so the rules are testable without a DOM;
// `usePopoverPlacement.ts` measures and applies it.

/** The margin kept between a popover and the viewport's edges, in px. */
export const POPOVER_VIEWPORT_MARGIN_PX = 16;

/** The gap between the anchor and the popover. */
export const POPOVER_ANCHOR_GAP_PX = 4;

/** Below this much room under the anchor, a popover opens ABOVE it instead
 * — when there's more room up there. */
export const POPOVER_MIN_ROOM_BELOW_PX = 160;

/**
 * A popover's natural (uncapped) height, for `placePopover`'s open-above
 * case, read WITHOUT lifting its current `max-height`: the panel's own
 * height, minus what its scrolling body shows, plus everything that body
 * holds. (Lifting the cap to measure made the body stop overflowing for a
 * moment, and the browser reset its scroll position to 0 — on every
 * re-measure, i.e. every scroll.)
 */
export function naturalPanelHeight(panelOffsetHeight: number, bodyClientHeight: number, bodyScrollHeight: number): number {
  return panelOffsetHeight - bodyClientHeight + bodyScrollHeight;
}

export interface PopoverPlacement {
  /** Viewport px (`position: fixed`). */
  left: number;
  top: number;
  /** The popover's `max-height`: the room on the side it opens to, down to
   * (or up to) the viewport's margin. Its body scrolls past that; its
   * header stays. */
  maxHeight: number;
  /** Opened above the anchor rather than below. */
  above: boolean;
}

/** Which edge of the anchor the popover lines up with: `start` its left edge, `end` its right edge
 * (docs/design.md §49). */
export type PopoverAlign = 'start' | 'end';

/** Where the popover opens against the anchor: `below` (the default; or above when there is no room), or `right`
 * of it, its bottom lined up with the anchor's bottom (a button at the bottom of the left rail; docs/design.md §49). */
export type PopoverSide = 'below' | 'right';

export interface PlacementOptions {
  margin?: number;
  gap?: number;
  minRoomBelow?: number;
  align?: PopoverAlign;
  side?: PopoverSide;
}

/**
 * `side: 'right'`: `left = anchor.right + gap`; with no room for the panel's width there (its right edge would pass
 * `viewport.width - margin`) it opens to the LEFT of the anchor instead when that fits, else it keeps the right side
 * and is moved left to the margin like the others. Vertically its bottom is lined up with the anchor's bottom (never
 * lower than the viewport's bottom edge) and it grows upward: its top is never above `margin`, and `maxHeight` is the
 * room up to there, so a panel taller than that scrolls.
 */
function placeBeside(
  anchor: { left: number; right: number; top: number; bottom: number },
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  margin: number,
  gap: number,
): PopoverPlacement {
  let left = anchor.right + gap;
  if (left + panel.width > viewport.width - margin) {
    const leftSide = anchor.left - gap - panel.width;
    left = leftSide >= margin ? leftSide : Math.max(margin, viewport.width - margin - panel.width);
  }
  const bottom = Math.min(anchor.bottom, viewport.height);
  const maxHeight = Math.max(0, bottom - margin);
  const top = bottom - Math.min(panel.height, maxHeight);
  return { left, top, maxHeight, above: false };
}

/**
 * Left-aligned against `anchor` (right-aligned for `align: 'end'`:
 * `left = anchor.right - panel.width`), then kept inside the viewport:
 * - horizontally, a popover whose right edge would pass
 *   `viewport.width - margin` moves left until it doesn't — but its left
 *   edge never goes left of `margin` (a popover wider than the room left
 *   keeps its left edge at the margin and its own CSS width cap does the
 *   rest);
 * - vertically, it opens below the anchor, with a `maxHeight` reaching down
 *   to `viewport.height - margin` (never negative) — unless that leaves
 *   less than `minRoomBelow` AND there's more room above, in which case it
 *   opens above instead: its bottom `gap` above the anchor, its `maxHeight`
 *   reaching up to `margin`. `panelHeight` is the popover's natural (uncapped)
 *   height, needed to put its top in the right place when it opens above.
 */
export function placePopover(
  anchor: { left: number; right: number; top: number; bottom: number },
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  {
    margin = POPOVER_VIEWPORT_MARGIN_PX,
    gap = POPOVER_ANCHOR_GAP_PX,
    minRoomBelow = POPOVER_MIN_ROOM_BELOW_PX,
    align = 'start',
    side = 'below',
  }: PlacementOptions = {},
): PopoverPlacement {
  if (side === 'right') return placeBeside(anchor, panel, viewport, margin, gap);
  let left = align === 'end' ? anchor.right - panel.width : anchor.left;
  if (left + panel.width > viewport.width - margin) left = viewport.width - margin - panel.width;
  if (left < margin) left = margin;

  const roomBelow = Math.max(0, viewport.height - margin - (anchor.bottom + gap));
  const roomAbove = Math.max(0, anchor.top - gap - margin);
  if (roomBelow < minRoomBelow && roomAbove > roomBelow) {
    const height = Math.min(panel.height, roomAbove);
    return { left, top: anchor.top - gap - height, maxHeight: roomAbove, above: true };
  }
  return { left, top: anchor.bottom + gap, maxHeight: roomBelow, above: false };
}
