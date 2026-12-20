// The pure "cut a declaration's own lines out of its bigger source" rule
// behind a peek's body (docs/design.md §10 "ピーク") — factored out of
// `PeekPanel.tsx`'s own `useBodyRows` (2026-09-26, #131 段階 2b) so
// `lib/useSearch.ts` can slice the EXACT SAME rows a reader actually sees in
// an open peek card, straight out of the same react-query caches
// (`useFileDiff`/`useSource`) that card itself reads, without needing to
// mount a `PeekPanel` at all — a card and search can never disagree about
// what a peek's body contains, because there's only one place this slicing
// happens.

import type { DeclRef, DiffRow } from '../api/types';
import type { PeekLink, PeekBodyWindowExpand } from './peekChain';
import { peekHeaderLine } from './peekChain';

/** What a peek's body is cut FROM — either a slice of an in-diff file's own
 * `FileDiff.rows` (kept colored, added/removed/context), or a `source`
 * peek's plain worktree text (`decl.in_diff === false`, or the diff itself
 * is unusable — `too_large`/`binary`). Mirrors `PeekPanel.tsx`'s own
 * `useBodyRows` two branches exactly. */
export type DeclBodySource = { kind: 'diff'; rows: DiffRow[] } | { kind: 'source'; text: string };

/**
 * `decl.start_line`..`decl.end_line` (1-based, inclusive) sliced out of
 * `source` — the exact rule `PeekPanel.tsx`'s own `useBodyRows` applies to
 * build a peek's displayed body, extracted here so `lib/useSearch.ts`'s 段階
 * 2b peek-body search reads the identical rows a reader actually sees.
 * `null` when `source` itself isn't available yet (still loading, errored,
 * or `useBodyRows`'s own caller never even attempted to fetch it) — a
 * missing body simply contributes nothing to search, the same way
 * `PeekPanel.tsx` shows nothing (a `status` other than `'ready'`) instead of
 * guessing.
 *
 * `kind: 'diff'`: only rows with a right (head) line in `[start_line,
 * end_line]` qualify — a `removed` row (left-only) is never included, same
 * reasoning as `useBodyRows`'s own doc (this is a peek of the declaration as
 * it exists in the diff's HEAD text, not a full history of every edit inside
 * it).
 *
 * `kind: 'source'`: every line in range becomes its own synthetic all-context
 * row (`left: null`), stopping early if `text` itself has fewer lines than
 * `end_line` (a stale/mismatched `decl` — same defensive `n <= lines.length`
 * bound `useBodyRows` already has).
 */
export function sliceDeclBodyRows(decl: DeclRef, source: DeclBodySource | null): DiffRow[] | null {
  if (!source) return null;
  if (source.kind === 'diff') {
    return source.rows.filter((r) => r.right && r.right.number >= decl.start_line && r.right.number <= decl.end_line);
  }
  const lines = source.text.split('\n');
  const rows: DiffRow[] = [];
  for (let n = decl.start_line; n <= decl.end_line && n <= lines.length; n++) {
    rows.push({ left: null, right: { number: n, text: lines[n - 1] }, kind: 'context' });
  }
  return rows;
}

/**
 * {@link sliceDeclBodyRows}' `kind: 'diff'` rule as indexes into the whole file's `rows`: the
 * `i`-th entry is the file-wide row index of the card's `i`-th body row. A card's comments are
 * placed against the whole file's rows (docs/design.md §10 "カードの行へのコメント"), so a thread's
 * file-wide row has to be mapped back to the card's own `fromLocalIndex` space.
 */
export function sliceDeclBodyIndexes(decl: DeclRef, rows: readonly DiffRow[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i].right;
    if (r && r.number >= decl.start_line && r.number <= decl.end_line) out.push(i);
  }
  return out;
}

/**
 * The DOM selector for one body line of one open peek card (段階 2b "着地") —
 * shared by `SplitDiff.tsx`'s `'peekLine'` landing and `SearchBar.tsx`'s
 * `measureCurrentRowRect` so the two can never drift apart. Scoped to the
 * chain's own `{ type: 'peek' }` item (`data-peek-row`, the origin row), then
 * to the card at `depth` (`data-depth`, `PeekPanel.tsx`'s `.panel`), then to
 * that card's own `.body` (`data-peek-body`). Each body line sits inside its
 * own per-line wrapper `<div>` (which also hosts the nested child card, if
 * one was opened from that line), so the line is a GRANDchild of
 * `data-peek-body` — the `> * >` step is what keeps a same-numbered line of a
 * NESTED card (one more `.panel > .body > div` level down) from matching.
 */
export function peekLineSelector(originRow: number, depth: number, localIndex: number): string {
  return `[data-peek-row="${originRow}"] [data-depth="${depth}"] > [data-peek-body] > * > [data-peek-line-row="${localIndex}"]`;
}

/** Issue #1456 (docs/design.md §10 "ピークのヘッダーの追従"): the heading (`.header`, `data-peek-header`) of the
 * card at `depth` in the chain rooted at `originRow`, whose measured height a landing inside that card
 * clears. `>` keeps a nested card's heading from matching. */
export function peekHeaderSelector(originRow: number, depth: number): string {
  return `[data-peek-row="${originRow}"] [data-depth="${depth}"] > [data-peek-header]`;
}

/** Issue #229 (docs/design.md §2 "Unified 表示"): {@link peekLineSelector}'s
 * counterpart for the same body row's `-` line in the Unified layout
 * (`PeekPanel.tsx`'s `UnifiedPeekLine`, `data-peek-line-base`) — where a
 * LEFT match lands and is measured. Matches nothing in Split. */
export function peekLineBaseSelector(originRow: number, depth: number, localIndex: number): string {
  return `[data-peek-row="${originRow}"] [data-depth="${depth}"] > [data-peek-body] > * > [data-peek-line-base="${localIndex}"]`;
}

/** Issue #152 (docs/design.md §10 "巨大な宣言の窓"): a declaration with at most this many body
 * lines is drawn whole; a longer one is drawn as a window of this many. */
export const PEEK_MAX_LINES = 200;
/** How many lines of context the initial window starts above the header line. */
export const PEEK_CONTEXT_ABOVE = 10;
/** How many lines one click on a band widens the window by (the band's "all" opens the rest). */
export const PEEK_EXPAND_STEP = 200;

/** The part of a declaration's body that is drawn: `[start, end)` indexes into the whole slice
 * ({@link sliceDeclBodyRows}), plus how many lines are hidden above and below. */
export interface PeekBodyWindow {
  start: number;
  end: number;
  above: number;
  below: number;
}

/**
 * Where the header line sits in the sliced body: the index of the first row whose head-side
 * (`right`) line number is `>= line` — head-side because the declaration's range and
 * {@link peekHeaderLine} are, and `>=` because an in-diff slice can skip unchanged lines outside
 * the hunks. `null` when no row qualifies (empty body, or the line is past its end), which
 * {@link peekBodyWindow} treats as "start from the top".
 */
export function peekHeaderIndex(rows: readonly DiffRow[], line: number): number | null {
  const i = rows.findIndex((r) => r.right !== null && r.right.number >= line);
  return i < 0 ? null : i;
}

/**
 * The window of a peek body of `total` lines (docs/design.md §10 "巨大な宣言の窓"). At most
 * {@link PEEK_MAX_LINES} lines: all of it. Otherwise at most {@link PEEK_MAX_LINES} lines starting
 * {@link PEEK_CONTEXT_ABOVE} above `headerIndex` — moved down to 0 at the top of the body, and cut
 * short (not slid back) at the end, so the header line stays near the card's top; `headerIndex ===
 * null` starts at the top.
 * `expand` (the reader's clicks on the bands, kept on the `PeekLink`) then widens it: `above` /
 * `below` extra lines, `Infinity` for all of that side. Shared by `PeekPanel.tsx` and the search so
 * a card and its matches always agree on which lines exist.
 */
export function peekBodyWindow(
  total: number,
  headerIndex: number | null,
  expand?: PeekBodyWindowExpand,
  include?: { lo: number; hi: number } | null,
): PeekBodyWindow {
  if (total <= PEEK_MAX_LINES) return { start: 0, end: total, above: 0, below: 0 };
  // The window starts just above the header line even near the end of the body (a shorter
  // window then): sliding it back to the last PEEK_MAX_LINES lines would push the header line far
  // below the card's top, out of sight when the card opens (docs/design.md §10).
  const start0 = headerIndex === null ? 0 : Math.max(0, headerIndex - PEEK_CONTEXT_ABOVE);
  // `include` (where child cards hang from) joins the INITIAL window first, then the reader's
  // expansion widens that — so a band click always gains lines even when `include` pushed the edge.
  // A chain built from the Calls tree can name lines outside the initial window.
  let s0 = start0;
  let e0 = start0 + PEEK_MAX_LINES;
  if (include) {
    const lo = Math.max(0, include.lo);
    const hi = Math.min(total - 1, include.hi);
    if (lo <= hi) {
      s0 = Math.min(s0, lo);
      e0 = Math.max(e0, hi + 1);
    }
  }
  const start = Math.max(0, s0 - (expand?.above ?? 0));
  const end = Math.min(total, e0 + (expand?.below ?? 0));
  return { start, end, above: start, below: total - end };
}

/** Whether the head-side `line` of a declaration is drawn in `win`. A window covering the whole
 * body draws everything; otherwise the line's index is found like the header's ({@link
 * peekHeaderIndex}), and a line no row reaches counts as index 0, as {@link peekBodyWindow} treats a
 * missing header. The one test behind both the Ctrl+click "already visible" check and (via the
 * same window) the card itself. */
export function peekBodyLineDrawn(rows: readonly DiffRow[], win: PeekBodyWindow, line: number): boolean {
  if (win.above === 0 && win.below === 0) return true;
  const i = peekHeaderIndex(rows, line) ?? 0;
  return i >= win.start && i < win.end;
}

/** {@link peekBodyWindow} for a link's own sliced body: its header line ({@link peekHeaderLine}), the
 * range the reader has widened it to (`link.bodyWindow`), and the lines that must stay drawn: its
 * remembered `bodyInclude` plus the line its current child card (`child`, the next link of the
 * chain) hangs from. The ONE function the card, the Ctrl+click check and the search all go through. */
export function peekBodyWindowOf(rows: readonly DiffRow[], link: PeekLink, child?: PeekLink): PeekBodyWindow {
  let include = link.bodyInclude ?? null;
  const from = child?.fromLocalIndex;
  if (from != null) include = include ? { lo: Math.min(include.lo, from), hi: Math.max(include.hi, from) } : { lo: from, hi: from };
  return peekBodyWindow(rows.length, peekHeaderIndex(rows, peekHeaderLine(link)), link.bodyWindow, include);
}
