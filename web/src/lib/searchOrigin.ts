// Pure geometry for the search bar's "origin" (docs/design.md §20 "検索":
// 最初の Enter/Shift+Enter は「バーを開いた時点の画面の上端」の行から次/前
// — this is that row): given each file
// section's own top/bottom edge and its mounted rows' top edges — all
// already measured against the scroll pane's own coordinate space (`top: 0`
// == the pane's own top, where its sticky file headers stick) — picks the
// first row at or below that edge. Framework-free so it's testable without
// a real DOM; the actual `getBoundingClientRect()` calls live in
// `components/Search/SearchBar.tsx`, the one caller that has a document to
// measure.

export interface SearchOriginRow {
  /** Index into `FileDiff.rows` (raw) or `RenderedRow[]` (rendered). */
  row: number;
  /** Top edge, in the same coordinate space as `SearchOriginFile.top`. */
  top: number;
}

export interface SearchOriginFile {
  path: string;
  /** This file's section's own top/bottom edge. */
  top: number;
  bottom: number;
  /** Every row this file currently has a DOM element for (only the
   * mounted/virtualized ones for a raw file; every row for rendered
   * Markdown, which isn't virtualized — see `SplitDiff.tsx`/
   * `RenderedDiff.tsx`), in on-screen (row) order. */
  rows: SearchOriginRow[];
}

/**
 * The `{ path, row }` right at or below `threshold` (the scroll pane's own
 * top edge, i.e. where a sticky file header sits) — the row right below the
 * pane's own sticky header (docs/design.md §20 "検索"'s "screen's top row").
 * `files` must already be in screen (tree) order.
 *
 * Picking the "current" FILE, in priority order:
 * 1. Whichever section's own box actually straddles `threshold`
 *    (`top <= threshold < bottom`) — the ordinary case.
 * 2. The threshold sits in the visual GAP between two cards (neither
 *    file's own box contains it, e.g. between one card's bottom margin and
 *    the next card's top) — the NEXT file (the first one whose
 *    `top` is past `threshold`), not whichever file's bottom just scrolled
 *    out — the reader's eye is on what's coming into view, not what just
 *    left.
 * 3. Nothing is "next" either (scrolled past the very last file, into the
 *    trailing spacer) — the LAST file whose `top` is at or before
 *    `threshold`.
 * 4. `files` is otherwise inconsistent (shouldn't happen) — the very first
 *    file.
 *
 * Picking the ROW within that file:
 * - The first mounted row (`rows` is already row-order) whose own `top` is
 *   at or after `threshold`.
 * - Every mounted row sits ABOVE `threshold` instead (the file is
 *   short and has already scrolled mostly past, its remaining mounted rows
 *   all trailing above the fold) — the LAST one (`rows`' own order is
 *   ascending by `top`, so this is the one nearest `threshold` from
 *   above), not the first (which could be far off-screen).
 * - The chosen file has NO mounted rows at all (collapsed, or
 *   simply nothing rendered there yet) — row `0`, rather than giving up —
 *   landing at a file's own top is always a reasonable "start of this
 *   file" fallback.
 *
 * Returns `null` only when there is no file to even choose from at all
 * (`files` is empty) — `lib/search.ts`'s `firstMatchIndexFromOrigin` treats
 * that the same as "start from either end".
 */
export function computeSearchOrigin(
  files: SearchOriginFile[],
  threshold: number,
): { path: string; row: number } | null {
  if (files.length === 0) return null;

  const straddling = files.find((f) => f.top <= threshold && f.bottom > threshold);
  let current = straddling;
  if (!current) {
    // Prefer the NEXT file (first one starting past the
    // threshold) over "whatever's last above it" — see this function's
    // own doc.
    current = files.find((f) => f.top > threshold);
  }
  if (!current) {
    for (let i = files.length - 1; i >= 0; i--) {
      if (files[i].top <= threshold) {
        current = files[i];
        break;
      }
    }
  }
  if (!current) current = files[0];

  if (current.rows.length === 0) return { path: current.path, row: 0 };
  const atOrAfter = current.rows.find((r) => r.top >= threshold);
  if (atOrAfter) return { path: current.path, row: atOrAfter.row };
  // Every mounted row is above the threshold — nearest is the LAST one
  // (`rows` sorted ascending by `top`).
  return { path: current.path, row: current.rows[current.rows.length - 1].row };
}

/**
 * Whether a row's own box is still at least PARTIALLY inside the pane's
 * visible range (`0`..`paneHeight`, same screen-space convention as
 * `computeSearchOrigin`'s own `threshold` — `0` is the pane's own top
 * edge, where a sticky file header sits) — docs/design.md §20 "検索"
 * "起点": whether "いま" (`store.searchCurrent`) counts as still on screen
 * right now, the trigger for restarting the NEXT Enter/Shift+Enter from
 * a freshly measured `computeSearchOrigin` instead of stepping from "いま".
 *
 * `row: null` counts the same as "not visible": there's nothing on screen
 * to keep stepping from either way. The caller (`SearchBar.tsx`'s
 * `measureCurrentRowRect`) is what decides when that is — a different
 * file's body not mounted, the row hidden inside a folded hunk gap/
 * declaration/rendered run (a search landing never lands on one of those to
 * begin with — 2026-09-25 review, #131 — so this only happens once the
 * reader folds/hides it back up AFTER landing, or scrolls the match away),
 * or — deliberately, `data-row-kind="row"` —
 * the row index merely COINCIDING with a folded gap's/declaration's own
 * placeholder, which carries the same index for `computeSearchOrigin`'s
 * sake but isn't the match's real content at all. This function itself
 * stays a plain geometry check, agnostic of which of those `null` means.
 *
 * Partial overlap is enough (matching `computeSearchOrigin`'s own
 * "straddling" test) — a match half-covered by the pane's own bottom edge
 * is still something the reader can see and read on from, unlike one
 * that's scrolled fully out.
 */
export function isRowOnScreen(row: { top: number; bottom: number } | null, paneHeight: number): boolean {
  if (!row) return false;
  return row.bottom > 0 && row.top < paneHeight;
}
