// Pure geometry for the search bar's floating position (docs/design.md §20
// "検索" "見せ方", #793): the bar's top-right corner sits
// {@link BAR_RIGHT_MARGIN_PX} inside `HeaderBar.tsx`'s `.headerBar` right
// edge, vertically centered on the header bar. The bar's own width isn't
// computed here — it's content-sized in CSS (`SearchBar.module.css`'s `.bar`,
// `width: max-content`); this module only hands back a `maxWidth` upper bound
// for narrow windows. Framework-free so it's testable without a DOM — the
// actual `getBoundingClientRect()` calls live in `SearchBar.tsx`'s
// `useBarAnchor`.

/** The bar's own fixed height (`SearchBar.module.css`'s `.bar`) — needed to
 * work out the vertical-centering offset. */
export const BAR_HEIGHT_PX = 36;

/** How far inside `.headerBar`'s right edge the bar's right edge sits.
 * Equal to `.headerBar`'s own `padding: 8px 14px` (`DiffView.module.css`),
 * so the bar lines up with the right-aligned buttons' outer edge. */
export const BAR_RIGHT_MARGIN_PX = 14;

/** How far short of `.headerBar`'s left edge the bar's left edge may reach in
 * a narrow window. Equal to `.headerBar`'s left padding (14px), so at its
 * widest the bar lines up with the left-aligned content. It simply covers
 * whatever it passes over; its `z-index` already clears them all. */
export const BAR_LEFT_MARGIN_PX = 14;

/** The input box's own fixed flex-basis (`SearchBar.module.css`'s
 * `.inputBox`). Mirrored here only so comments have a name to reference;
 * nothing in this module reads it. */
export const BAR_INPUT_WIDTH_PX = 240;

/** The corners `computeSearchBarAnchor` reads off the bar's containing block
 * (`.headerRoot`) — narrowed so a test can build one without a DOM. */
export interface AnchorRect {
  top: number;
  right: number;
}

/** What `computeSearchBarAnchor` reads off `HeaderBar.tsx`'s `.headerBar`. */
export interface HeaderBarRect {
  top: number;
  left: number;
  right: number;
  height: number;
}

/** `top`/`right`/`maxWidth`, all in px, for the bar's `style` (its containing
 * block `.headerRoot` is `position: relative`, the bar `position: absolute`).
 * No plain `width`: the bar is `width: max-content`; `maxWidth` is only an
 * upper bound for when the content wants more room than the header has. */
export interface SearchBarAnchor {
  top: number;
  right: number;
  maxWidth: number;
}

/**
 * `root` is the bar's containing block (`.headerRoot`), `headerBar` is
 * `.headerBar`; both measured with `getBoundingClientRect()` in the same
 * (viewport) coordinate space.
 *
 * - `right`: gap between `root`'s right edge and the bar's right edge, so the
 *   bar's right edge lands {@link BAR_RIGHT_MARGIN_PX} inside `headerBar`'s.
 * - `top`: `headerBar`'s vertical center (in `root` space) minus half the
 *   bar's height.
 * - `maxWidth`: from `headerBar.left + BAR_LEFT_MARGIN_PX` to the bar's right
 *   edge. A ceiling on the `max-content` width, not the width itself: in a
 *   wide window the content settles under it, and only a narrow window presses
 *   against it (the input box shrinks first, then `.count` truncates with an
 *   ellipsis). No floor: the bar's min-content is already far wider than any
 *   floor that could matter.
 */
export function computeSearchBarAnchor(root: AnchorRect, headerBar: HeaderBarRect): SearchBarAnchor {
  const barRight = headerBar.right - BAR_RIGHT_MARGIN_PX;
  const right = root.right - barRight;
  const top = headerBar.top - root.top + headerBar.height / 2 - BAR_HEIGHT_PX / 2;
  const maxWidth = barRight - (headerBar.left + BAR_LEFT_MARGIN_PX);
  return { top, right, maxWidth };
}
