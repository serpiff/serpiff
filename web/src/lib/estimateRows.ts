// Pure helper for `FileDiffSection`'s "Loading diff…" placeholder: before a
// file's diff has even been fetched, the only signal about its eventual
// size is its `FileEntry` (`added`/`removed` line counts from the files
// list, already on hand). Sizing the placeholder close to the real diff's
// height keeps the pane's scroll position from jumping around as diffs
// load in (docs/design.md §2, "遅延取得") — part of the "delay when
// clicking a file low in the tree" fix.

import type { FileEntry } from '../api/types';
import { isSvgPath } from './paths';

/** Which layout the estimate is for — `store.ts`'s `DiffLayout`, restated
 * here so this framework-free module doesn't import the store. */
export type EstimateLayout = 'split' | 'unified';

/** Rows an estimate is clamped to, on both ends: at least a handful (a
 * tiny placeholder still needs to be tall enough to read "Loading diff…"
 * comfortably and to be worth reserving space for at all), at most 400 (an
 * enormous diff's placeholder shouldn't itself dominate the pane while
 * loading — the real, virtualized diff handles that size fine once it's
 * actually in). */
const MIN_ESTIMATED_ROWS = 3;
const MAX_ESTIMATED_ROWS = 400;

/** #108 ("差分で画像ファイルを画像として表示する"): the row-equivalent height
 * reserved for an image entry's "Loading diff…" placeholder — plain
 * `MIN_ESTIMATED_ROWS` (a few dozen px) is right for a genuinely-tiny diff,
 * but `ImageDiff`'s own 2-up body (mode buttons + two framed images with a
 * caption/meta line each) settles closer to ~280px once it mounts, so
 * reusing the bare minimum here would still produce a visible jump for
 * every image file, exactly what this whole placeholder-sizing scheme
 * (docs/design.md §2, "遅延取得") exists to avoid. Not an attempt to match
 * `ImageDiff`'s real height exactly (a landscape screenshot vs. a tall
 * portrait one settle to very different heights) — just close enough that
 * the swap-in doesn't visibly shove the rest of the pane. */
const IMAGE_ESTIMATED_ROWS = 14;

/** Rough number of *changed* lines a single hunk covers, for guessing how
 * many hunks (and so how many blocks of surrounding context) a file's diff
 * is split into — not derived from anything, just a plausible round
 * number. */
const CHANGED_LINES_PER_HUNK = 15;

/** Context rows [`computeDisplayItems`](./hunks.ts) keeps visible around
 * each hunk (`CONTEXT * 2`, before folding trims further) — used here only
 * as a rough per-hunk overhead, not to reproduce that logic exactly. */
const CONTEXT_ROWS_PER_HUNK = 6;

/**
 * Estimates how many rows `SplitDiff` will end up rendering for `entry`,
 * from its files-list summary alone (`added`/`removed` counts) — this is a
 * rough guess, not a simulation of `diff_bytes`/`computeDisplayItems`; it's
 * only ever used to size a loading placeholder, never to decide anything
 * that needs to be exact.
 *
 * - A RASTER image entry (`entry.image` non-null and not SVG, #108) always
 *   renders `ImageDiff` instead of a row grid once loaded (there's no raw-
 *   diff alternative for it the way there is for Markdown/SVG) —
 *   `IMAGE_ESTIMATED_ROWS` above, regardless of `added`/`removed` (always
 *   0 for it anyway: a raster image is always `binary` too, see the next
 *   bullet). Checked first, ahead of the binary/oversized case below,
 *   which would otherwise also match.
 *   An SVG entry (`entry.image` non-null AND `isSvgPath`) is deliberately
 *   NOT matched by this bullet: `svgRendered` (`store.ts`) defaults to
 *   `false` (raw line diff), and this function has no access to that
 *   app-wide setting anyway — falling through to the ordinary line-count
 *   estimate below is the better guess for the common case, same
 *   "rough guess, not a simulation" tradeoff every other bullet here
 *   already makes.
 * - A binary or oversized diff renders a single status line, not rows at
 *   all (see `FileDiffBody`) — and, having no line counts at all
 *   (`added`/`removed` are both 0 for either, per `FileEntry`'s own doc),
 *   isn't distinguishable from a "no content change" entry (e.g. a rename
 *   with no edits) using only what's in `entry` anyway. All three get the
 *   same minimal estimate.
 * - Otherwise, `max(added, removed)` is the number of rows that are
 *   genuinely changed content (a `Modified` row already counts as one of
 *   each — see `FileEntry.added`'s own doc — so this, not the sum, is the
 *   count of distinct changed *lines*), plus half of the smaller side
 *   again as a rough correction for the two sides not lining up 1:1 within
 *   a hunk (a pure insert/deletion needs none of this; a hunk that's a
 *   roughly even mix of both needs close to the smaller side's worth
 *   again) — a heuristic, not a derivation.
 * - Issue #229 (docs/design.md §2 "Unified 表示"): in the one-column
 *   (`'unified'`) layout every changed line is its own row — a modified line
 *   is a `-` row AND a `+` row — so the changed rows are `added + removed`
 *   instead of the Split guess above.
 * - Plus a flat `CONTEXT_ROWS_PER_HUNK` per estimated hunk (`added +
 *   removed` divided into `CHANGED_LINES_PER_HUNK`-sized chunks, at least
 *   one), for the unchanged context `computeDisplayItems` keeps around each
 *   one.
 */
export function estimateDisplayedRows(entry: FileEntry, layout: EstimateLayout = 'split'): number {
  if (entry.image && !isSvgPath(entry.path)) {
    return IMAGE_ESTIMATED_ROWS;
  }
  if (entry.too_large || (entry.added === 0 && entry.removed === 0)) {
    return MIN_ESTIMATED_ROWS;
  }

  const { added, removed } = entry;
  const changed = layout === 'unified' ? added + removed : Math.max(added, removed) + Math.min(added, removed) * 0.5;
  const hunks = Math.max(1, Math.round((added + removed) / CHANGED_LINES_PER_HUNK));
  const rows = Math.round(changed + CONTEXT_ROWS_PER_HUNK * hunks);

  return Math.min(MAX_ESTIMATED_ROWS, Math.max(MIN_ESTIMATED_ROWS, rows));
}
