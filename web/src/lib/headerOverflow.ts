// Pure geometry for the header bar's own width handling (docs/design.md
// §7 "ヘッダーバーの幅（Issue #160）": the measuring mechanism, the "…"
// overflow menu, the Review label, and SessionSwitcher's own floor).
// The notices are NOT one of these steps: they always show as one "⚠ N"
// chip regardless of width (Issue #262), and since Issue #743 they are in the
// footer, not the header bar at all (§38). Framework-free, like
// `history.ts`/`hideViewed.ts` — the actual
// `ResizeObserver`/`MutationObserver`/`flushSync` wiring lives in
// `components/DiffView/HeaderBar.tsx`, the one place with a real
// `.headerBar` to measure.

/** Every header-bar button this module can move into the "…" overflow
 * menu. Everything else in the bar (SessionSwitcher,
 * progress, the review-request chip, the review-state icon, the Review button,
 * Refresh) is named `縮めないもの` in the design doc and never
 * appears here at all. */
export type HeaderButtonKey =
  | 'layout'
  | 'eye'
  | 'comments'
  | 'viewedPatterns'
  | 'openInDevelop'
  | 'settings'
  /** The `≣ 2/3` stacked-PR chip (Issue #1336, docs/design.md §74), right of SessionSwitcher: it is not a button
   * of the row's right half, but the last thing to move into the menu (as a row that opens its popover). */
  | 'stack';

/** Header order, left to right, of the buttons above — `[≣ 2/3]` (right of SessionSwitcher, only with a stacked
 * PR) then `[▥][⟳][◉][▤][✓][Develop][⚙]` (docs/design.md §7 "並び"; `⟳`
 * isn't in `HeaderButtonKey` at all, see that type's own doc — so the
 * Split/Unified toggle `layout` (Issue #229), which sits LEFT of Refresh,
 * comes first among those). Used to
 * lay out the "…" menu's own rows in the SAME order the header itself
 * uses (docs/design.md, "「…」メニュー": "ヘッダーでの並び順で出す"),
 * and to derive the toggle/non-toggle split its one separator sits on. */
export const HEADER_BUTTON_ORDER: readonly HeaderButtonKey[] = [
  'stack',
  'layout',
  'eye',
  'comments',
  'viewedPatterns',
  'openInDevelop',
  'settings',
];

/** The "toggle" half of the menu's own two groups (`layout` 目
 * コメント) —
 * the other half (the stack chip, Viewed patterns, Open in Develop, 歯車) is simply every OTHER key in
 * `HEADER_BUTTON_ORDER`. A separator sits between them only when both
 * groups actually have a row (`menuGroups` below). */
const TOGGLE_KEYS: ReadonlySet<HeaderButtonKey> = new Set([
  'layout',
  'eye',
  'comments',
]);

/** The order buttons move INTO the "…" menu as the header keeps
 * overflowing, right edge first (docs/design.md §7 "縮める順番" 2.):
 * gear → Open in Develop →
 * Viewed patterns → comments → eye → `layout` (the leftmost movable
 * button, left of Refresh — Issue #229) → the stack chip (only while it is
 * shown, §74; the last to move). Level 1 is the
 * repo label's own step, so the first `n` entries are what's moved at
 * overflow level `n + 1` — see
 * `movableButtonKeys`/`overflowLevelInfo` below. */
const MOVE_ORDER: readonly HeaderButtonKey[] = [
  'settings',
  'openInDevelop',
  'viewedPatterns',
  'comments',
  'eye',
  'layout',
  'stack',
];

/** `absent` are buttons the bar does not draw at all (not offered, e.g. over a remote connection, §94): nothing there to move.
 * `MOVE_ORDER`, minus `comments` when the session has no comments toggle
 * at all — a `local_branch` session has no comments button in the header
 * to begin with (`DiffView.tsx`'s own `info.kind.type === 'pull_request'`
 * gate), so there's nothing there to ever move — and minus `stack` while the chip isn't shown (the
 * session's PR is in no stacked PR, or it isn't read yet: nothing there to move, §74). */
export function movableButtonKeys(hasComments: boolean, hasStack = false, absent: readonly HeaderButtonKey[] = []): HeaderButtonKey[] {
  return MOVE_ORDER.filter((key) => (key !== 'comments' || hasComments) && (key !== 'stack' || hasStack) && !absent.includes(key));
}

/** How many "move one button to the menu" steps exist before that step is
 * exhausted (5 without a comments toggle, 6 with one; one more while the stack chip is shown) — the ceiling on
 * the "buttons" portion of `overflowLevelInfo`'s own level. The level that
 * moves the LAST button is this + 1 (level 1 is the repo label's step). */
export function maxButtonMoveLevel(hasComments: boolean, hasStack = false, absent: readonly HeaderButtonKey[] = []): number {
  return movableButtonKeys(hasComments, hasStack, absent).length;
}

/** The highest overflow `level` this module defines at all: the repo label
 * hidden, PLUS every button moved, PLUS the Review label hidden, PLUS
 * SessionSwitcher's floor dropped (docs/design.md §7 "縮める順番"
 * 1./2./3./4.). */
export function maxOverflowLevel(hasComments: boolean, hasStack = false, absent: readonly HeaderButtonKey[] = []): number {
  return maxButtonMoveLevel(hasComments, hasStack, absent) + 3;
}

/** What one overflow `level` actually means for the header bar to render —
 * the single integer `HeaderBar.tsx`'s settle loop steps up
 * (`settleOverflowLevel`, below) turned back into the three things this
 * module changes about the bar, in the SAME order docs/design.md §7
 * "縮める順番" lists its own steps:
 *
 *  0: everything shown, including the repo-name label (when there is one).
 *  1: the repo-name label is hidden outright (`repoLabelHidden`) — it is
 *     shown only while its full text fits, never half-ellipsized.
 *  2..`maxButtonMoveLevel(hasComments, hasStack) + 1`: one more button moves into
 *     the "…" menu (`movedButtons`, right edge first — see `MOVE_ORDER`).
 *  `maxButtonMoveLevel(hasComments, hasStack) + 2`: every movable button is in the
 *     menu, and the Review button's "Review" text label also disappears
 *     (`reviewLabelHidden`) — the count, when there is one, is unaffected
 *     (docs/design.md §16 "件数（段階 4b で変更）": only the label goes).
 *  `maxButtonMoveLevel(hasComments, hasStack) + 3` (= `maxOverflowLevel`):
 *     SessionSwitcher's own `min-width` floor also drops
 *     (`sessionSwitcherNarrow`).
 */
export interface OverflowLevelInfo {
  repoLabelHidden: boolean;
  /** Buttons currently in the "…" menu, in `MOVE_ORDER` (right-edge-first,
   * i.e. the order they were moved in — NOT header order; `menuGroups`
   * below re-orders them for display). Empty means nothing has moved yet; the
   * "…" button is shown regardless (docs/design.md §7), for Setup… and Keyboard shortcuts, the menu's own rows. */
  movedButtons: HeaderButtonKey[];
  reviewLabelHidden: boolean;
  sessionSwitcherNarrow: boolean;
}

export function overflowLevelInfo(level: number, hasComments: boolean, hasStack = false, absent: readonly HeaderButtonKey[] = []): OverflowLevelInfo {
  const maxButtons = maxButtonMoveLevel(hasComments, hasStack, absent);
  const movedButtons = movableButtonKeys(hasComments, hasStack, absent).slice(0, Math.max(0, Math.min(level - 1, maxButtons)));
  return {
    repoLabelHidden: level >= 1,
    movedButtons,
    reviewLabelHidden: level > maxButtons + 1,
    sessionSwitcherNarrow: level > maxButtons + 2,
  };
}

/** Splits `moved` (the "…" menu's current contents, in ANY order — in
 * practice `OverflowLevelInfo.movedButtons`, in `MOVE_ORDER`) into the
 * menu's own two display groups, each re-ordered to `HEADER_BUTTON_ORDER`
 * (docs/design.md §7 "「…」メニュー": "ヘッダーでの並び順で出す…トグルと
 * それ以外の境に区切り線"). The caller only draws a separator between them
 * when BOTH come back non-empty. */
export function menuGroups(moved: readonly HeaderButtonKey[]): {
  toggles: HeaderButtonKey[];
  others: HeaderButtonKey[];
} {
  const movedSet = new Set(moved);
  const toggles = HEADER_BUTTON_ORDER.filter((key) => TOGGLE_KEYS.has(key) && movedSet.has(key));
  const others = HEADER_BUTTON_ORDER.filter((key) => !TOGGLE_KEYS.has(key) && movedSet.has(key));
  return { toggles, others };
}

/**
 * Settles the header bar's own overflow level FROM SCRATCH — no memory of
 * any earlier level, no assumption about which direction the bar is
 * moving. Starting at 0, this asks `measureAtLevel(level)` to actually
 * APPLY that candidate level (render it) and report whether `.headerBar`
 * still overflows at that width, stepping up one level at a time until it
 * fits or `maxLevel` is reached. `measureAtLevel` is called once for
 * EVERY level from 0 up to (and including) the level this function
 * returns, so the caller's side effect always ends up applied for exactly
 * the level actually reported back.
 *
 * A 2026-09-27 review of stage 1's first cut found it kept a per-level
 * "width this level was entered at" memory instead (`stepOverflowLevel`,
 * removed) and only ever moved ONE level per measurement pass — which had
 * two real bugs: (1) a resize that should free up SEVERAL levels at once
 * (maximizing the window, closing the sidebar) only ever stepped down by
 * one, because changing the level doesn't itself resize `.headerBar`, so
 * nothing re-triggered a second pass; and (2) the CONTENT shrinking at an
 * UNCHANGED width (the review-request chip disappearing, a session switch,
 * the session title getting shorter) never stepped down at all, since the remembered
 * "entered at this width" comparison only reacts to the bar's own width
 * changing, not to how much room its CONTENT needs at that same width.
 *
 * Always restarting from 0 sidesteps both: the result is a pure function
 * of the bar's CURRENT content and width alone, with nothing remembered
 * between calls — a multi-level change in either direction resolves in
 * exactly one `settleOverflowLevel` call (however many levels it steps
 * through internally to get there), and since there is no per-level
 * memory left to go stale or disagree with the current measurement, there
 * is nothing left to oscillate either. The caller (`HeaderBar.tsx`) is
 * still responsible for triggering a fresh call on every actual DOM
 * change (a resize of the bar or any of its children, a child added or
 * removed) — this function only decides, GIVEN one such call, where the
 * level ends up.
 */
export function settleOverflowLevel(maxLevel: number, measureAtLevel: (level: number) => boolean): number {
  let level = 0;
  let overflowing = measureAtLevel(level);
  while (overflowing && level < maxLevel) {
    level += 1;
    overflowing = measureAtLevel(level);
  }
  return level;
}

/** Subpixel rounding slack for {@link headerBarOverflows} — the geometry it
 * compares (`getBoundingClientRect()`, `getComputedStyle`) can each be off
 * from the "true" layout value by a fraction of a pixel, so a difference
 * smaller than this reads as "fits", not "overflowing". */
export const OVERFLOW_EPSILON_PX = 0.5;

/** Just the numbers {@link headerBarOverflows} needs — kept separate from
 * any actual `Element` so the overflow math itself is testable with plain
 * stubbed numbers, no DOM required (same pattern as
 * `lib/searchBarAnchor.ts`'s own `AnchorRect`/`HeaderBarRect`). All in the
 * same coordinate space `getBoundingClientRect()` uses (viewport pixels). */
export interface HeaderBarOverflowGeometry {
  /** `.headerBar`'s own `getBoundingClientRect().right` — the border box's
   * right edge. */
  barRight: number;
  /** `.headerBar`'s own computed `border-right-width`. */
  borderRightWidth: number;
  /** `.headerBar`'s own computed `padding-right`. */
  paddingRight: number;
  /** The rightmost VISIBLE (not `display: none`) direct child's own
   * `getBoundingClientRect().right` — `null` when the bar has no visible
   * children at all (nothing to overflow). */
  lastVisibleChildRight: number | null;
}

/**
 * A 2026-09-27 review, from the real app (macOS WKWebView): `settle`'s
 * original overflow check, `bar.scrollWidth > bar.clientWidth`, let `?`
 * reach the bar's own right EDGE (no padding left at all) before "…" ever
 * appeared — WebKit's `scrollWidth` doesn't include the flex container's
 * OWN end padding, so that comparison only ever fires once content passes
 * the padding box's outer edge (the border), not once it merely eats into
 * the padding itself.
 *
 * This checks the thing docs/design.md §7 "段の決め方" actually cares
 * about instead, directly, engine-independently: is there still at least
 * `padding-right`'s worth of room to the right of the rightmost visible
 * child? Equivalently, would that child's own right edge, plus the
 * padding it still owes, land past the bar's own content-box edge
 * (`barRight - borderRightWidth`)? SessionSwitcher's own root has
 * `flex-grow`, so in a wide bar at level 0 it simply grows to fill
 * whatever's left, and the rightmost child's edge lands EXACTLY on that
 * boundary — `OVERFLOW_EPSILON_PX` is what keeps that exact-fit case
 * (and any other rounding noise from real subpixel layout) reading as
 * "fits", not "overflowing", while a flex item that's already hit its own
 * `min-width` and can't shrink any further still correctly overflows once
 * the bar keeps narrowing past that point (its right edge keeps growing
 * past the boundary with nothing left to absorb it).
 */
export function headerBarOverflows(geometry: HeaderBarOverflowGeometry): boolean {
  if (geometry.lastVisibleChildRight === null) return false;
  return (
    geometry.lastVisibleChildRight + geometry.paddingRight >
    geometry.barRight - geometry.borderRightWidth + OVERFLOW_EPSILON_PX
  );
}

/** Tolerance for {@link repoLabelTruncated}, in px. A cut of under 1px
 * still draws the ellipsis (a real app measured 132.100 of text in a
 * 132.031 = 132 + 2/64 box), so this must be far below
 * {@link OVERFLOW_EPSILON_PX}. The label's box width is in LayoutUnit
 * (1/64px) steps while a `Range` width is a float; a label that exactly
 * fits has a box width of the text rounded UP to 1/64 (Chromium: rect
 * 132.109375 = 132 + 7/64 vs range 132.100). Even if it were rounded to the
 * nearest 1/64 and came out below the text, the gap is at most 1/128 ≈
 * 0.0078px, so 0.01 (more than 1/128, less than 1/64) never hides a label
 * that fits by mistake; only a cut under 0.01px goes unnoticed. */
export const LABEL_TRUNCATION_EPSILON_PX = 0.01;

/**
 * Whether the repo-name label to SessionSwitcher's left is cut off (its
 * text no longer fits, so `text-overflow: ellipsis` is showing). Level 0
 * counts this as overflow alongside {@link headerBarOverflows}, so the
 * label is hidden outright rather than shown half-ellipsized (docs/design.md
 * §7 "縮める順番" 1.).
 *
 * Takes fractional widths: `contentWidth` is the text's natural width
 * (`Range.selectNodeContents(label).getBoundingClientRect().width`) and
 * `boxWidth` the label's content-box width. `scrollWidth`/`clientWidth` are
 * rounded to integers, so they miss a cut of under 1px that WebKit still
 * draws an ellipsis for (2026-09-29, real app). A hidden (`display: none`)
 * label measures 0 / 0 and is never cut off.
 */
export function repoLabelTruncated(contentWidth: number, boxWidth: number): boolean {
  return contentWidth - boxWidth > LABEL_TRUNCATION_EPSILON_PX;
}
