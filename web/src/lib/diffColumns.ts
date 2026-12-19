// Fixed column geometry for the split-diff grid.
//
// This module used to compute content-dependent widths (`textCh`/`totalCh`,
// derived from each file's longest line) so a non-wrapping, horizontally
// scrollable diff still looked visually 50/50. Now that long lines wrap
// instead of overflowing (see SplitDiff.module.css's `.text`), the two text
// columns are just equal flexible tracks — nothing left to compute from a
// file's rows, so this is a constant, not a function of `DiffRow[]`.

/** Digits a line-number gutter makes room for (up to 99999 lines). */
export const NUM_CH = 5;

/** Horizontal padding inside a line-number cell (`.num`'s `padding: 0 8px`
 * in SplitDiff.module.css), in px — the grid track has to be this much
 * wider than the digits, or the padding eats into the digits' room: with a
 * bare `5ch` track, `5ch − 16px` left about three digits' worth, and
 * four-digit line numbers (any file past line 999) spilled out of the cell. */
export const NUM_PAD_PX = 16;

/** The line-number track: the digits plus the cell's own padding. */
export const NUM_TRACK = `calc(${NUM_CH}ch + ${NUM_PAD_PX}px)`;

/** Issue #489 (docs/design.md §2 "色覚への配慮" "記号"): the `+` / `-` sign
 * column that follows each line-number track — one mono character plus the
 * cell's own padding (`.sign`'s `padding: 0 4px` in SplitDiff.module.css). */
export const SIGN_TRACK = 'calc(1ch + 8px)';

/**
 * `grid-template-columns` for every diff row: fixed-width gutters, and two
 * *equal* flexible text tracks.
 *
 * `minmax(0, 1fr)` (not bare `1fr`) is essential: a grid track's automatic
 * minimum size is otherwise `auto`, i.e. sized to fit its content's
 * *min-content* width — for text, that's as wide as its longest
 * unbreakable run of characters. Without the explicit `0` floor, a long
 * token could still force the column (and so the row, and the pane) wider
 * than the viewport, reopening the exact horizontal-overflow problem
 * wrapping is meant to fix. `minmax(0, 1fr)` lets the track shrink all the
 * way down, so `.text`'s `overflow-wrap`/`word-break` (SplitDiff.module.css)
 * actually get to wrap instead of the track just growing around them.
 */
export const ROW_COLUMNS = `${NUM_TRACK} minmax(0, 1fr) ${NUM_TRACK} minmax(0, 1fr)`;

/** {@link ROW_COLUMNS} with a sign track after each number track. */
export const ROW_COLUMNS_SIGNS = `${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr) ${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr)`;

/**
 * Width, in px, of the declaration gutter column (M2) — a slim strip
 * prepended to every row (and to the hunk-gap row, which spans every
 * column), holding an anchor row's ▾
 * fold toggle and otherwise empty. A fixed px value (not `ch`, like the
 * line-number gutters) since it holds a single icon glyph, not digits that
 * need to size with the font.
 */
export const DECL_GUTTER_PX = 16;

/**
 * `grid-template-columns` for a diff row: the row's columns with the
 * declaration gutter prepended. Kept as one function (rather than
 * separately-imported constants) so call sites can switch on the `signs`
 * boolean they already have instead of duplicating that branch
 * themselves. `signs` adds the sign
 * columns (#489, the `showDiffSigns` setting).
 */
export function rowColumns(signs: boolean): string {
  const base = signs ? ROW_COLUMNS_SIGNS : ROW_COLUMNS;
  return `${DECL_GUTTER_PX}px ${base}`;
}

/** Width, in px, of each of the rendered Split row's two comment-mark lanes
 * (`RenderedDiff.module.css`'s `.row`: base's lane and head's lane). */
export const RENDERED_MARK_LANE_PX = 24;

/** Width, in px, of the rendered row's shared status lane (`.statusLane`, #1151):
 * 1px border + A/M/D badge 22px + `!` 12px + Viewed checkbox 22px + 3px spare
 * on the right (keeps the checkbox 8px from the lane's right edge). */
export const RENDERED_STATUS_LANE_PX = 60;

/**
 * Issue #972 (docs/design.md §19 "列の構成・宣言の Viewed" "列"):
 * `grid-template-columns` for a rendered Split row — base's mark lane | base
 * pane | head's mark lane | head pane | the status lane — placing the center
 * line (the head mark lane's left edge) where {@link rowColumns} puts raw's,
 * the head side's line-number gutter's left edge: `W/2 + g/2`, `g` being
 * {@link DECL_GUTTER_PX}.
 * Equal `1fr` panes would put it at `W/2 - 24` (the status lane on the right
 * and the declaration gutter on the left of raw aren't mirrored), so the
 * center line moved 24-32px each time raw and rendered were toggled. The base
 * pane takes `50% - lane + g/2` and the head pane the rest; Unified has no
 * center line and keeps its own `.rowUnified` columns.
 */
export function renderedRowColumns(): string {
  const g = DECL_GUTTER_PX;
  const lane = `${RENDERED_MARK_LANE_PX}px`;
  return `${lane} calc(50% - ${RENDERED_MARK_LANE_PX}px + ${g / 2}px) ${lane} minmax(0, 1fr) ${RENDERED_STATUS_LANE_PX}px`;
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "行の見た目"): the one-column
 * layout's `grid-template-columns` — `[gutter] base-number head-number
 * [sign?] text`, the two number tracks side by side (GitHub's own Unified)
 * and ONE flexible text track, `minmax(0, 1fr)` for the same wrapping reason
 * as {@link ROW_COLUMNS}. The gutter is the same {@link DECL_GUTTER_PX}
 * strip, so every item that spans columns by line (`1 / -1`, `2 / -1`)
 * works in either layout unchanged.
 */
export const UNIFIED_ROW_COLUMNS = `${NUM_TRACK} ${NUM_TRACK} minmax(0, 1fr)`;

/** {@link UNIFIED_ROW_COLUMNS} with the sign track before the text. */
export const UNIFIED_ROW_COLUMNS_SIGNS = `${NUM_TRACK} ${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr)`;

/** The narrow screen's Unified (docs/design.md §92): ONE line-number track, the new side's number for a `+` or context line and
 * the old side's for a `-` line, so the text keeps the width the second number would have taken. The track is the same
 * {@link NUM_TRACK}: five digits and the cell's padding, so a file past line 999 still fits (narrower would clip them, and the
 * 8px saved is little next to a 390px screen). */
export const UNIFIED_ROW_COLUMNS_ONE_NUMBER = `${NUM_TRACK} minmax(0, 1fr)`;

/** {@link UNIFIED_ROW_COLUMNS_ONE_NUMBER} with the sign track before the text. */
export const UNIFIED_ROW_COLUMNS_ONE_NUMBER_SIGNS = `${NUM_TRACK} ${SIGN_TRACK} minmax(0, 1fr)`;

/** {@link rowColumns}' Unified counterpart. `oneNumber` is the narrow screen's single line-number track. */
export function unifiedRowColumns(signs: boolean, oneNumber = false): string {
  const base = oneNumber
    ? signs
      ? UNIFIED_ROW_COLUMNS_ONE_NUMBER_SIGNS
      : UNIFIED_ROW_COLUMNS_ONE_NUMBER
    : signs
      ? UNIFIED_ROW_COLUMNS_SIGNS
      : UNIFIED_ROW_COLUMNS;
  return `${DECL_GUTTER_PX}px ${base}`;
}

/**
 * `grid-column` for one SIDE's bundle of cards within a `{ type: 'comments' }`
 * item's `.half` wrapper (`Comment.module.css`'s own `.bundle`) —
 * grid-template-columns'd to `rowColumns(signs)` (the exact same
 * template the row above it uses) rather than a plain `1fr 1fr`: that's
 * what makes the seam between the two bundles line up with the row's own
 * num/text seam, gutter included. `rowColumns` is `[gutter] numLeft
 * [signLeft?] textLeft numRight [signRight?] textRight` — LEFT swallows
 * everything up to (and including) the gutter; RIGHT is the head side's own
 * tracks (number, sign if shown, text). Called once per side that has
 * something to show (#93). Shared by the diff's comment bundles and a peek
 * card's (docs/design.md §10 "カードの行へのコメント").
 */
export function commentHalfSpan(side: 'left' | 'right', signs: boolean): string {
  // Issue #489: each side has one more track (its sign column) while signs show.
  const half = signs ? 3 : 2;
  if (side === 'left') return `1 / span ${half + 1}`;
  return `${2 + half} / span ${half}`;
}
