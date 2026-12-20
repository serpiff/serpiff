// Pure logic for M4 "Markdown" k3 stage b (#37, docs/design.md §19 "レンダー
// 差分" — the "コメント" subsection): where a comment lands within the
// rendered (block-level) split diff, and where an existing thread's popover
// belongs. Framework-free, like `lib/comments.ts` (which this reuses for the
// row-level questions it already answers over the file's raw `FileDiff.rows`
// — a unit never invents its own notion of "commentable", it just asks at
// whichever line its own range ends on). `components/DiffView/RenderedDiff.tsx`
// and `FileDiffSection.tsx` are the only callers; the DOM-measurement half of
// "where does a unit live on screen" (locating its element,
// `data-sourcepos`/`data-line`) stays in `RenderedDiff.tsx`, not here — this
// file only ever works with line numbers.

import type { DeclEntry, DiffRow, DiffSide, QuestionThread, RenderedBlock, RenderedRow, RenderedUnit, RowKind, Suggestion, LineThread } from '../api/types';
import type { CommentableSides } from './comments';
import { isPublishedOutdated, lineRowIndex } from './comments';
import type { FoldOverride } from './decls';
import { isFolded } from './decls';
import type { RangeLine } from './declRange';
import { FLAT_FLAT, rangeLineShape } from './declRange';
import { isHiddenByViewed } from './hideViewed';

/**
 * One unit's address within a file's rendered rows: `rowIndex` into
 * `RenderedRow[]`, `side` picks which of that row's two blocks the unit
 * belongs to (`'left'` = `row.base`, `'right'` = `row.head` — the same
 * meaning `DiffSide` already has everywhere else, e.g. a thread's own
 * `side`), `unitIndex` into that block's own `units`.
 */
export interface RenderedUnitRef {
  rowIndex: number;
  side: DiffSide;
  unitIndex: number;
}

/** A stable string key for a `RenderedUnitRef` — React list keys, and the
 * `Map`s below (a plain object identity isn't enough since a ref is
 * recomputed fresh on every placement pass). */
export function renderedUnitKey(ref: RenderedUnitRef): string {
  return `${ref.rowIndex}:${ref.side}:${ref.unitIndex}`;
}

/** Inverse of {@link renderedUnitKey} — `RenderedDiff.tsx` needs this to
 * recover a ref from `PlacedRenderedThreads.byUnit`'s own keys (e.g. to
 * find which unit an EDIT/REPLY draft's target thread lives on). */
export function parseRenderedUnitKey(key: string): RenderedUnitRef {
  const [rowIndexStr, side, unitIndexStr] = key.split(':');
  return { rowIndex: Number(rowIndexStr), side: side as DiffSide, unitIndex: Number(unitIndexStr) };
}

/** The block a `side` names on one `RenderedRow` — `null` when that row has
 * nothing on that side at all (an added-only/removed-only row's missing
 * side). */
export function renderedBlockOf(row: RenderedRow, side: DiffSide): RenderedBlock | null {
  return side === 'left' ? row.base : row.head;
}

/**
 * A mermaid code block's own per-line `units` (one per raw text line, same
 * as any other code block — see `RenderedUnit`'s own doc), collapsed into
 * ONE spanning the block's FULL line range (`start_line`..`end_line`,
 * fences included) — M4 "Markdown" #128, docs/design.md §19 "mermaid" d1:
 * "rendered モードでは mermaid ブロック全体を1単位にする". Rendered mode
 * shows one diagram for the whole block, not per-line text, so it needs
 * exactly one comment-attachable range too — and that range has to cover
 * the fence lines as well as the content (not just `first_line`..
 * `end_line - 1`, the content-only span `RenderedDiff.tsx`'s `CodeBlockPane`
 * actually renders `data-line` for), so an existing thread anchored on
 * EITHER fence line still gathers onto the diagram's one mark (d1: "ブロッ
 * クの行範囲のどの行に付いたものでも図の印1つにまとめて出す"). `commentLine`'s
 * own `maxLine` param (below) is what keeps a NEW comment off the fence
 * lines this pulls in, despite the wider unit range.
 *
 * A no-op for anything that isn't a non-empty mermaid code block: a
 * non-code block, a code block in another language, or an EMPTY mermaid
 * block (`units.length === 0`) — which renders as the ordinary code
 * display with no diagram and so keeps its (empty) per-line units, same as
 * d1's own "空の mermaid ブロックは d5 と同じくコード表示に戻す".
 */
export function collapseMermaidUnits(block: RenderedBlock): RenderedBlock {
  if (block.type !== 'code' || block.lang !== 'mermaid' || block.units.length === 0) return block;
  return { ...block, units: [{ start_line: block.start_line, end_line: block.end_line }] };
}

/**
 * {@link collapseMermaidUnits} applied to every base/head block of every
 * row. This is meant to be the ONE place the collapse happens — `RenderedDiff.tsx`
 * (which actually FETCHES `/api/sessions/{id}/rendered/{path}`,
 * `enabled: true`) and `FileDiffSection.tsx` (a read-only
 * `useRenderedDiff(..., false)` over the SAME query CACHE key,
 * `api/queries.ts`) both need to see the IDENTICAL collapsed shape: if
 * either one collapsed its own local copy instead, a thread anchored on a
 * mermaid block's fence line could resolve to TWO different units depending
 * on which component asked — `RenderedDiff.tsx`'s own collapsed one unit
 * (shown inline, on the diagram's mark) versus, over uncollapsed per-line
 * units, whichever ONE of those `placeRenderedThreads`/`findRenderedUnit`
 * happened to pick (which `FileDiffSection.tsx`'s `CommentsTail` has no
 * inline popover for at all, since only `RenderedDiff.tsx` renders those) —
 * so the thread would silently vanish instead of showing up either inline
 * or in the tail. `api/queries.ts`'s `useRenderedDiff` runs this in its own
 * `select`, so EVERY `useRenderedDiff` call gets identically collapsed rows
 * straight from the query cache, with no reader-side step left to forget.
 *
 * Returns the SAME array (and the same row objects within it) whenever
 * nothing needed collapsing (no mermaid blocks in this file at all) —
 * lets a `useMemo`/`useQuery`'s own `select` keyed on the result avoid
 * re-running its own downstream work for a file that never uses mermaid.
 */
export function collapseMermaidRows(rows: RenderedRow[]): RenderedRow[] {
  if (rows.length === 0) return rows;
  let changed = false;
  const next = rows.map((row) => {
    const base = row.base ? collapseMermaidUnits(row.base) : row.base;
    const head = row.head ? collapseMermaidUnits(row.head) : row.head;
    if (base === row.base && head === row.head) return row;
    changed = true;
    return { ...row, base, head };
  });
  return changed ? next : rows;
}

const collapseMermaidRowsCache = new WeakMap<RenderedRow[], RenderedRow[]>();

/**
 * `collapseMermaidRows`, memoized per `rows` ARRAY identity (2026-09-25
 * review, #131) — `lib/useSearch.ts`'s own column-building loop calls this
 * once per file per keystroke, OUTSIDE `api/queries.ts`'s `useRenderedDiff`
 * (whose `select` option already gets this caching for free from TanStack
 * Query itself, per `collapseMermaidRows`'s own doc) — without a cache of
 * its own here, a file with a mermaid block would reallocate a fresh
 * collapsed `RenderedRow[]` (and so a fresh `RenderedBlock`, breaking
 * `lib/search.ts`'s own `cachedExtractHtmlText`'s per-block memoization) on
 * every single keystroke, even though `sfd.rendered.rows` itself is stable
 * for as long as the underlying `/diffs` response is. Correctness, not just
 * perf, depends on searching/placing threads against the SAME collapsed
 * object `RenderedDiff.tsx` renders from — see this function's own callers'
 * doc (`lib/useSearch.ts`'s `buildRenderedCommentMatches`) for why searching
 * the RAW (uncollapsed) rows instead was an actual bug, not just slower.
 */
export function collapseMermaidRowsCached(rows: RenderedRow[]): RenderedRow[] {
  const cached = collapseMermaidRowsCache.get(rows);
  if (cached) return cached;
  const collapsed = collapseMermaidRows(rows);
  collapseMermaidRowsCache.set(rows, collapsed);
  return collapsed;
}

/**
 * Which of `units` is innermost for `line` — the index into `units` with the
 * SMALLEST range containing `line`, ties broken by the LATER index
 * (document order: `units` is already in document order, and a nested list
 * item's `Unit` comes after its parent's — `core::markdown::block_units`'s
 * `descendants()`, a pre-order walk). `-1` when no unit in `units` contains
 * `line` at all. The one place both {@link findRenderedUnit} (across every
 * row) and {@link commentLine} (within one block, to keep its own
 * `unitIndex` — see that function's own doc on the invariant this keeps)
 * resolve "which unit does this line belong to", so the two can never
 * disagree.
 */
export function innermostUnitIndex(units: readonly RenderedUnit[], line: number): number {
  let best = -1;
  let bestSize = Infinity;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    if (line < unit.start_line || line > unit.end_line) continue;
    const size = unit.end_line - unit.start_line;
    // `<=`, not `<`: a same-size match seen LATER replaces the earlier one —
    // the tie-break this function's own doc promises.
    if (size <= bestSize) {
      bestSize = size;
      best = i;
    }
  }
  return best;
}

/** The raw row kinds that are a real change on `side` ({@link changedUnits}'s
 * own rule, shared with {@link headerAnchorRow} so the two can't disagree). */
function changedKindsOf(side: DiffSide): RowKind[] {
  return side === 'left' ? ['removed', 'modified', 'whitespace'] : ['added', 'modified', 'whitespace'];
}

/**
 * Which of a block's own `units` (by index) actually changed on `side` —
 * M4 "Markdown" k3 stage c review (#37, docs/design.md §19 "塗りは変わった
 * 単位だけ"): tinting the whole block (the old behavior) painted an entire
 * table/list/paragraph even when only ONE row/item within it actually
 * differed. A unit counts as changed when its own line range contains at
 * least one raw diff row (`lib/comments.ts`'s `lineRowIndex`, over
 * `FileDiff.rows`) whose `kind` is `removed`/`modified`/`whitespace`
 * (`side === 'left'`) or `added`/`modified`/`whitespace`
 * (`side === 'right'`) — `whitespace` (docs/design.md §2 "インデントだけの
 * 変更") is a real change on both sides, same as `modified`: Markdown
 * normalizes leading whitespace like every other path, so a pure reindent
 * there is a `whitespace` row too. The same two primitives {@link commentLine}/
 * {@link findRenderedUnit} above already build on, so this can't disagree
 * with where a comment itself would land. Reuses {@link innermostUnitIndex}
 * for each changed line, not just "does the unit's range CONTAIN a changed
 * line" — a parent list item's own range contains every descendant's too,
 * so checking containment directly would mark the parent right along with
 * the child that actually changed; only the INNERMOST unit a changed line
 * resolves to is ever added here. `rowFilter` (optional) narrows which raw
 * rows count (a decl's own segments — {@link headerAnchorRow}).
 */
export function changedUnits(
  block: RenderedBlock,
  side: DiffSide,
  diffRows: readonly DiffRow[],
  rowFilter?: (rowIndex: number) => boolean,
): Set<number> {
  const changed = new Set<number>();
  const kinds = changedKindsOf(side);
  for (let line = block.start_line; line <= block.end_line; line++) {
    const rowIndex = lineRowIndex(diffRows, side, line);
    if (rowIndex === null) continue;
    if (!kinds.includes(diffRows[rowIndex]!.kind)) continue;
    if (rowFilter && !rowFilter(rowIndex)) continue;
    const unitIndex = innermostUnitIndex(block.units, line);
    if (unitIndex !== -1) changed.add(unitIndex);
  }
  return changed;
}

/**
 * The LAST line within `units[unitIndex]`'s own range whose diff row is
 * commentable on `side` (`lib/comments.ts`'s `commentableRows`, over the
 * file's raw `FileDiff.rows`) — `null` when none of the unit's lines are (a
 * unit entirely outside GitHub's ±3 context window, or a LEFT unit made only
 * of context lines, which `commentableRows` never marks LEFT-commentable at
 * all). The LAST line, not the first (docs/design.md §19, decision b2): in
 * the raw view a thread/draft card sits right after the row it's anchored
 * to, so anchoring a rendered popover to a unit's LAST line puts it right
 * after that unit's own text, the same relative position. This also
 * inherits GitHub's own rules for free, just by asking `commentableRows`
 * the ordinary row-level question at each candidate line: LEFT only on a
 * removed/modified line, both sides only within the accepted ±3 context.
 *
 * **Invariant this keeps** (M4 review fix, a4): `findRenderedUnit(rows,
 * side, commentLine(units, unitIndex, ...))` must resolve back to
 * `unitIndex` itself — otherwise a "+" hovered/shown on a PARENT list item
 * could open a draft that `findRenderedUnit` then resolves to a NESTED
 * CHILD item instead (since a line the parent's own range covers can
 * legitimately belong to a smaller child unit). `units`/`unitIndex`
 * (the whole block's units, not just the one candidate) are what let this
 * function skip any line `innermostUnitIndex` would resolve to a
 * DIFFERENT (necessarily smaller-or-tied, per that function's own
 * tie-break) unit than `unitIndex` — only a line that's genuinely,
 * uniquely `unitIndex`'s own is ever returned. `maxLine`/`minLine` keep
 * this invariant too (both only ever NARROW the scan, never widen it past
 * `unit.start_line`..`unit.end_line`).
 *
 * `maxLine`/`minLine` (M4 #128, docs/design.md §19 "mermaid" d1): a mermaid
 * block's own collapsed unit (`collapseMermaidUnits`, above) spans the
 * WHOLE block including its fence lines, so the scan below would otherwise
 * start at `unit.end_line` (the CLOSING fence line) and could walk all the
 * way down to `unit.start_line` (the OPENING fence line) — both perfectly
 * real, possibly-commentable diff lines, but never where a NEW mermaid
 * comment should land: "図に付けたコメントは、ブロックの最後の中身の行への
 * 1行コメントとして送る". `RenderedDiff.tsx` passes the block's own
 * first/last CONTENT line here for a mermaid block (`maxLine` the last,
 * `minLine` the first — computed from `first_line` and the block's own line
 * count, NOT `end_line - 1`: an UNCLOSED fence at EOF has no closing fence
 * line at all, so comrak's own `end_line` for it already IS the last
 * content line, and subtracting 1 from that would land one line short, or
 * even on the block's `start_line` for a one-line unclosed block). Each
 * bound is ignored (falls back to the unit's own `end_line`/`start_line`)
 * unless it actually narrows things — a plain `min`/`max`, not a hard
 * override — so passing either at or past the unit's own edge changes
 * nothing.
 */
export function commentLine(
  units: RenderedUnit[],
  unitIndex: number,
  side: DiffSide,
  diffRows: DiffRow[],
  commentable: Map<number, CommentableSides>,
  maxLine?: number,
  minLine?: number,
): number | null {
  const unit = units[unitIndex];
  if (!unit) return null;
  const start = maxLine !== undefined && maxLine < unit.end_line ? maxLine : unit.end_line;
  const end = minLine !== undefined && minLine > unit.start_line ? minLine : unit.start_line;
  for (let line = start; line >= end; line--) {
    if (innermostUnitIndex(units, line) !== unitIndex) continue;
    const rowIndex = lineRowIndex(diffRows, side, line);
    if (rowIndex === null) continue;
    const sides = commentable.get(rowIndex);
    if (sides && sides[side]) return line;
  }
  return null;
}

/**
 * The innermost unit on `side`, across every `RenderedRow`, whose range
 * contains `line` — `null` when no unit does (a table's delimiter row, a
 * blank line between blocks, or `line` simply isn't on this side of this
 * file's rendered blocks at all). Only one row's block can ever actually
 * contain a given line (blocks partition a side's lines), so this is really
 * "the innermost unit of THE row that contains `line`" — the scan across
 * every row (rather than looking the row up directly) is just how it finds
 * that row in the first place, using {@link innermostUnitIndex} per block —
 * see that function's own doc for the innermost/tie-break rule itself.
 * Shared by {@link placeRenderedThreads} (an existing thread's popover) and
 * {@link placeRenderedDraft} (a NEW draft's own placement) — "draft
 * placement works the same way" (docs/design.md §19, decision b2).
 */
export function findRenderedUnit(renderedRows: RenderedRow[], side: DiffSide, line: number): RenderedUnitRef | null {
  for (let rowIndex = 0; rowIndex < renderedRows.length; rowIndex++) {
    const block = renderedBlockOf(renderedRows[rowIndex]!, side);
    if (!block) continue;
    const unitIndex = innermostUnitIndex(block.units, line);
    if (unitIndex !== -1) return { rowIndex, side, unitIndex };
  }
  return null;
}

/**
 * The rendered row a jump to `line` should land on when
 * {@link findRenderedUnit} finds no unit for it (a table's delimiter row, a
 * code block's fence, a blank line between blocks) — docs/design.md §24
 * "ジャンプはカードが見える状態で着地する". Picks, in order: the row whose
 * `side` block's `start_line..end_line` (inclusive) contains `line`; else the
 * row of the last block ending before `line` (a blank line between blocks
 * lands on the one above); else the row of the first block on that side (a
 * blank line before everything); else row 0 when that side has no block at
 * all. `null` only when `renderedRows` is empty. Pure, so the effect that
 * lands and the tests agree on one answer.
 */
export function nearestRenderedRow(renderedRows: RenderedRow[], side: DiffSide, line: number): number | null {
  if (renderedRows.length === 0) return null;
  let before: { rowIndex: number; end: number } | null = null;
  let first: { rowIndex: number; start: number } | null = null;
  for (let rowIndex = 0; rowIndex < renderedRows.length; rowIndex++) {
    const block = renderedBlockOf(renderedRows[rowIndex]!, side);
    if (!block) continue;
    if (line >= block.start_line && line <= block.end_line) return rowIndex;
    if (block.end_line < line && (before === null || block.end_line >= before.end)) before = { rowIndex, end: block.end_line };
    if (first === null || block.start_line < first.start) first = { rowIndex, start: block.start_line };
  }
  return before?.rowIndex ?? first?.rowIndex ?? 0;
}

export interface PlacedRenderedThreads {
  /** `renderedUnitKey(ref) -> threads`, in the order `threads` gave them
   * (already server-sorted, same convention as `lib/comments.ts`'s
   * `PlacedThreads.inline`). */
  byUnit: Map<string, LineThread[]>;
  /** Everything that doesn't land on a unit: outdated, unplaced (head
   * mismatch), a line in no unit at all (a table delimiter row, a blank
   * line between blocks), or one created from the raw view/github.com
   * (falls out of the same "no unit contains this line" case — a raw-view
   * comment can land on a context line between two blocks that owns no
   * `Unit`). Rendered by `FileDiffSection.tsx`'s `CommentsTail`, same as
   * the raw view's own tail. */
  tail: LineThread[];
  /** Purely-published outdated threads (no pending comment of the viewer's
   * own) — the "Outdated" block, same split as `PlacedThreads.outdated`. */
  outdated: LineThread[];
}

/**
 * Splits `threads` (already filtered to one file) into what shows inline
 * (a unit's own popover) and what falls to the file's trailing "Outside the
 * diff" block — the rendered-mode counterpart of `lib/comments.ts`'s
 * `placeThreads`, same placeability gate (`headMatches && !outdated && line
 * !== null`) but then resolving a POSITION to a UNIT (`findRenderedUnit`)
 * rather than a raw diff ROW.
 *
 * `diffRows` isn't needed to find a unit (a unit's own range already says
 * everything), but IS used for the same defensive check `placeThreads`
 * itself makes: a thread whose line doesn't resolve to any row of this
 * file's raw diff at all (defensive — every real thread's line should)
 * goes to `tail` rather than crashing on `findRenderedUnit` returning
 * `null` for an entirely made-up line number.
 */
export function placeRenderedThreads(
  threads: LineThread[],
  renderedRows: RenderedRow[],
  diffRows: DiffRow[],
  headMatches: boolean,
): PlacedRenderedThreads {
  const byUnit = new Map<string, LineThread[]>();
  const tail: LineThread[] = [];
  const outdated: LineThread[] = [];
  for (const thread of threads) {
    if (isPublishedOutdated(thread)) {
      outdated.push(thread);
      continue;
    }
    const placeable =
      headMatches && !thread.outdated && thread.line !== null && lineRowIndex(diffRows, thread.side, thread.line) !== null;
    const ref = placeable ? findRenderedUnit(renderedRows, thread.side, thread.line as number) : null;
    if (!ref) {
      tail.push(thread);
      continue;
    }
    const key = renderedUnitKey(ref);
    const existing = byUnit.get(key);
    if (existing) existing.push(thread);
    else byUnit.set(key, [thread]);
  }
  return { byUnit, tail, outdated };
}

/**
 * Claude's suggestions (Issue #347, docs/design.md §24 "画面") placed on the
 * rendered diff: `renderedUnitKey(ref) -> suggestions`, the same unit
 * resolution ({@link findRenderedUnit}) `placeRenderedThreads` uses, so a
 * suggestion shares its unit's mark and popover with the threads there. The
 * caller passes only what belongs on the diff (open and current,
 * `lib/suggestions.ts`'s `placeableSuggestions`). A suggestion on a line no
 * unit contains (a table delimiter row, a blank line between blocks) is left
 * out — it stays in the sidebar's list, never in a tail.
 */
export function placeRenderedSuggestions(
  suggestions: readonly Suggestion[],
  renderedRows: RenderedRow[],
  diffRows: readonly DiffRow[],
): Map<string, Suggestion[]> {
  const byUnit = new Map<string, Suggestion[]>();
  for (const s of suggestions) {
    if (lineRowIndex(diffRows, s.side, s.line) === null) continue;
    const ref = findRenderedUnit(renderedRows, s.side, s.line);
    if (!ref) continue;
    const key = renderedUnitKey(ref);
    const existing = byUnit.get(key);
    if (existing) existing.push(s);
    else byUnit.set(key, [s]);
  }
  return byUnit;
}

/**
 * Question threads (Issue #774, docs/design.md §41 "表示（web）") placed on the
 * rendered diff: the same unit resolution as {@link placeRenderedSuggestions},
 * at the range's END line. The caller passes only the current threads
 * (`lib/questions.ts`'s `placeableQuestions`). A thread on a line no unit
 * contains is left out — it stays in the sidebar's list, never in a tail.
 */
export function placeRenderedQuestions(
  threads: readonly QuestionThread[],
  renderedRows: RenderedRow[],
  diffRows: readonly DiffRow[],
): Map<string, QuestionThread[]> {
  const byUnit = new Map<string, QuestionThread[]>();
  for (const t of threads) {
    if (lineRowIndex(diffRows, t.side, t.line) === null) continue;
    const ref = findRenderedUnit(renderedRows, t.side, t.line);
    if (!ref) continue;
    const key = renderedUnitKey(ref);
    const existing = byUnit.get(key);
    if (existing) existing.push(t);
    else byUnit.set(key, [t]);
  }
  return byUnit;
}

/**
 * The `RenderedUnitRef` `placed.byUnit` (`placeRenderedThreads`'s own
 * output) has `threadId` anchored to, or `null` when it isn't placed inline
 * at all (tail-placed) — the rendered-mode counterpart of `lib/comments.ts`'s
 * `rowOfInlineThread`, same "resolved fresh from the already-computed
 * placement, never a stored row index" reasoning (docs/design.md §20
 * "検索" 段階 2a "b4").
 */
export function unitRefOfInlineThread(byUnit: Map<string, LineThread[]>, threadId: string): RenderedUnitRef | null {
  for (const [key, threads] of byUnit) {
    if (threads.some((t) => t.id === threadId)) return parseRenderedUnitKey(key);
  }
  return null;
}

/**
 * Groups `placed.byUnit` (`placeRenderedThreads`'s own key format) by ROW,
 * in the exact order `RenderedDiff.tsx` shows multiple marks on one row
 * (docs/design.md §20 "検索" 段階 2a "b2") — left pane (`side: 'left'`,
 * base) before right (`side: 'right'`, head), ascending `unitIndex` within a
 * side. `lib/search.ts`'s own `commentMatchesByRow` is the one caller (via
 * `lib/useSearch.ts`'s `buildRenderedCommentMatches`) — this is the ONE
 * place that row/side/unitIndex ordering decision lives, so the search
 * column can never disagree with what's actually on screen about it.
 */
export function renderedInlineThreadsByRow(byUnit: Map<string, LineThread[]>): Map<number, LineThread[]> {
  const refsByRow = new Map<number, RenderedUnitRef[]>();
  for (const key of byUnit.keys()) {
    const ref = parseRenderedUnitKey(key);
    const arr = refsByRow.get(ref.rowIndex) ?? [];
    arr.push(ref);
    refsByRow.set(ref.rowIndex, arr);
  }
  const out = new Map<number, LineThread[]>();
  for (const [row, refs] of refsByRow) {
    refs.sort((a, b) => (a.side === b.side ? a.unitIndex - b.unitIndex : a.side === 'left' ? -1 : 1));
    const threads: LineThread[] = [];
    for (const ref of refs) threads.push(...(byUnit.get(renderedUnitKey(ref)) ?? []));
    out.set(row, threads);
  }
  return out;
}

/**
 * A NEW draft's own placement (M4 review fix, a5) — the ONE function both
 * `RenderedDiff.tsx` (to force its target unit's popover open) and
 * `FileDiffSection.tsx` (to classify its `CommentsTail` treatment) call, so
 * the two can't disagree about where a draft belongs the way two
 * independently-written copies of this logic once could (they previously
 * used slightly different checks, which could show an orphaned draft in
 * BOTH the tail — disabled — and a forced-open popover — enabled — at once).
 *
 * - `'inline'` (with the unit `ref`): the line is commentable AND resolves
 *   to a rendered `Unit` — `RenderedDiff.tsx` shows the editor in that
 *   unit's own popover.
 * - `'not_rendered'`: the line is still commentable (a real, live diff
 *   line), but maps to no `Unit` at all (a table delimiter row, a blank
 *   line between blocks) — `FileDiffSection.tsx`'s tail shows it with
 *   Submit enabled and the "Not shown in the rendered view" hint.
 * - `'orphan'`: the line isn't commentable any more at all (a refresh moved
 *   or removed it) — the tail shows it with Submit disabled.
 */
export type RenderedDraftPlacement = { kind: 'inline'; ref: RenderedUnitRef } | { kind: 'not_rendered' } | { kind: 'orphan' };

export function placeRenderedDraft(
  side: DiffSide,
  line: number,
  renderedRows: RenderedRow[],
  diffRows: DiffRow[],
  commentable: Map<number, CommentableSides>,
): RenderedDraftPlacement {
  const rowIndex = lineRowIndex(diffRows, side, line);
  const isCommentable = rowIndex !== null && commentable.get(rowIndex)?.[side] === true;
  if (!isCommentable) return { kind: 'orphan' };
  const ref = findRenderedUnit(renderedRows, side, line);
  return ref ? { kind: 'inline', ref } : { kind: 'not_rendered' };
}

/**
 * One decl's own anchor: the `RenderedRow` whose block contains its heading
 * line — M4 "Markdown" k3 stage c (#37, docs/design.md §19 "宣言").
 * {@link declAnchorRows} only ever returns `section` decls; the file-level
 * `header` decl (front matter/anything before the first heading) is
 * returned in the same shape by {@link headerAnchorRow}, to place its badge
 * + checkbox (#650). It is foldable like a section only when
 * {@link renderedDeclLayout} says so (#1044), and then its range does not
 * start at this row.
 */
export interface DeclAnchor {
  decl: DeclEntry;
  rowIndex: number;
}

/**
 * {@link declAnchorRows}'s full result: every `section` decl split into
 * ones that got a real row to anchor to (`anchors`) and ones that didn't
 * (`orphans`) — the rendered-mode counterpart of `SplitDiff.tsx`'s own
 * `emptySegmentUnits` (docs/design.md §7: "`segments: []` の単位は
 * ファイル末尾に出す"), just with two MORE ways to end up there than raw
 * mode has (see `declAnchorRows`'s own doc, review fix B6) since a
 * rendered row is resolved through `findRenderedUnit` rather than being
 * the segment's row index directly.
 */
export interface DeclAnchorResult {
  anchors: DeclAnchor[];
  orphans: DeclEntry[];
}

/**
 * Every `section` decl's own {@link DeclAnchor} (sorted by `rowIndex`
 * ascending), plus every one that couldn't get one (`orphans` — rendered as
 * trailing folded rows after the file's last row, same as raw's own
 * `segments: []` fallback). `decl.segments[0].start` is the heading's own
 * row index into the file's raw `FileDiff.rows` (`core::decls::align`'s own
 * doc); that row's line number on the decl's OWN side (head —
 * added/modified/unchanged — or base for a `deleted` section) is what
 * {@link findRenderedUnit} resolves to a rendered unit. A decl becomes an
 * orphan instead of an anchor when:
 *  - it has no segments at all — nothing to look a row index up in; as of
 *    #166 the real API never sends a `section` decl like this any more (a
 *    `deleted`/renamed-away one with no rows of its own is dropped from
 *    the unit list server-side), so this branch is defensive only;
 *  - its heading line doesn't resolve to any rendered unit at all
 *    (defensive — shouldn't happen for a real decl);
 *  - (review fix B6) the resolved unit's OWN `start_line` isn't the
 *    heading's line — `findRenderedUnit` finds the INNERMOST unit whose
 *    RANGE merely *contains* the line, which for a heading that a
 *    modified-block pairing folded into a larger body unit (rather than
 *    keeping it as its own one-line unit) can land on that body unit
 *    instead of the heading itself; a checkbox/fold anchored there would
 *    be checking/folding the wrong content, so this is treated the same
 *    as "no anchor" rather than accepted as a near-enough one;
 *  - (review fix B6) some EARLIER decl in `decls` already claimed the same
 *    `rowIndex` — two sections whose head/base content was diffed as one
 *    PAIRED (`modified`) row both resolve to that same physical row (e.g.
 *    a renamed heading: the deleted old-key decl's and the added new-key
 *    decl's `segments[0].start` can be the identical shared row). Only the
 *    first keeps the row; `decls` lists changed sections in head/document
 *    order before any deleted-and-unmatched ones (same order the API
 *    already returns them in), so this naturally prefers the CURRENT
 *    (added/modified) decl over a stale deleted one when the two collide.
 */
export function declAnchorRows(decls: DeclEntry[], diffRows: DiffRow[], renderedRows: RenderedRow[]): DeclAnchorResult {
  const anchors: DeclAnchor[] = [];
  const orphans: DeclEntry[] = [];
  const usedRows = new Set<number>();
  for (const decl of decls) {
    if (decl.kind !== 'section') continue; // The file-level header/preamble never gets one at all.
    if (decl.segments.length === 0) {
      orphans.push(decl);
      continue;
    }
    const row = diffRows[decl.segments[0]!.start];
    if (!row) {
      orphans.push(decl);
      continue;
    }
    let side: DiffSide | null = null;
    let line: number | null = null;
    if (decl.status === 'deleted') {
      if (row.left) {
        side = 'left';
        line = row.left.number;
      }
    } else if (row.right) {
      side = 'right';
      line = row.right.number;
    } else if (row.left) {
      side = 'left';
      line = row.left.number;
    }
    if (side === null || line === null) {
      orphans.push(decl);
      continue;
    }
    const ref = findRenderedUnit(renderedRows, side, line);
    const unit = ref ? renderedBlockOf(renderedRows[ref.rowIndex]!, ref.side)?.units[ref.unitIndex] : undefined;
    if (!ref || !unit || unit.start_line !== line || usedRows.has(ref.rowIndex)) {
      orphans.push(decl);
      continue;
    }
    usedRows.add(ref.rowIndex);
    anchors.push({ decl, rowIndex: ref.rowIndex });
  }
  anchors.sort((a, b) => a.rowIndex - b.rowIndex);
  return { anchors, orphans };
}

/**
 * Where the front matter (`DeclKind::Header`, everything before the first
 * heading) shows its status badge + Viewed checkbox in the rendered view —
 * docs/design.md §19 "見出しの行（宣言）だけにチェックボックス" (#650). The
 * range's first row is usually an unchanged block folded away, so instead
 * of the range start this picks the FIRST rendered row (ascending) that
 * holds a changed unit: a unit, on either its base or head block, that
 * {@link changedUnits} would paint because of a raw row inside the header's
 * `segments` (`changedUnits`'s own `rowFilter`, so the kind rule and the
 * innermost-unit resolution are literally the same code). Rows whose
 * changed raw lines resolve to no unit (a blank line, a table delimiter)
 * are simply passed over, and a change visible only on the base side still
 * counts.
 *
 * The result is a pure "where to draw the controls" answer: it is NOT part
 * of {@link declAnchorRows}/{@link declRanges}. Whether the header also
 * folds is decided by {@link renderedDeclLayout} (#1044). Rows in
 * `takenRows` (a section's anchor row, passed by the caller) are skipped;
 * `null` for an `unchanged` header, no header, or when no other row
 * qualifies — nothing is drawn then, and the header is never made an
 * orphan.
 *
 * The anchor may land after the first section's anchor row (a header
 * addition paired with the next section's deletion); it then sits inside
 * that section's {@link DeclRange} and is hidden along with it by that
 * section's fold / `hideViewed`, and the header gets no range of its own.
 */
export function headerAnchorRow(
  decls: DeclEntry[],
  diffRows: DiffRow[],
  renderedRows: RenderedRow[],
  takenRows: ReadonlySet<number>,
): DeclAnchor | null {
  const decl = decls.find((d) => d.kind === 'header');
  if (!decl || decl.status === 'unchanged') return null;
  const inSegments = new Set<number>();
  for (const seg of decl.segments) for (let i = seg.start; i < seg.end; i++) inSegments.add(i);
  // Cheap pre-filter: the min/max changed line per side, so a block outside
  // that span is skipped without the per-line scan.
  const span: Record<DiffSide, { min: number; max: number }> = {
    left: { min: Infinity, max: -Infinity },
    right: { min: Infinity, max: -Infinity },
  };
  for (const i of inSegments) {
    const row = diffRows[i];
    if (!row) continue;
    for (const side of ['left', 'right'] as const) {
      const line = (side === 'left' ? row.left : row.right)?.number;
      if (line !== undefined && changedKindsOf(side).includes(row.kind)) {
        span[side].min = Math.min(span[side].min, line);
        span[side].max = Math.max(span[side].max, line);
      }
    }
  }
  if (span.left.min > span.left.max && span.right.min > span.right.max) return null;
  const filter = (i: number) => inSegments.has(i);
  for (let rowIndex = 0; rowIndex < renderedRows.length; rowIndex++) {
    if (takenRows.has(rowIndex)) continue;
    for (const side of ['right', 'left'] as const) {
      const block = renderedBlockOf(renderedRows[rowIndex]!, side);
      if (!block) continue;
      if (block.end_line < span[side].min || block.start_line > span[side].max) continue;
      if (changedUnits(block, side, diffRows, filter).size > 0) return { decl, rowIndex };
    }
  }
  return null;
}

/** One decl's own fold/hide RANGE of `RenderedRow` indices — from its
 * anchor row up to (not including) the NEXT anchor's row, or the end of
 * the file for the last one (docs/design.md §19: "次の宣言の見出し行ま
 * で"). `crates/lang`'s Markdown `Section`s never nest (every heading,
 * whatever its level, starts its own flat `Section` ending at the very
 * next heading — that module's own doc) so this boundary is already
 * correct with no extra per-level grouping needed.
 *
 * For a `section` `start` is its anchor row. For the `header` (#1044, only
 * from {@link renderedDeclLayout}) `start` is 0 and the anchor row
 * ({@link headerAnchorRow}) lies somewhere inside `[start, end)`. */
export interface DeclRange {
  decl: DeclEntry;
  start: number;
  end: number;
}

/** Builds every anchor's own {@link DeclRange} from {@link declAnchorRows}'s
 * (already sorted) output. */
export function declRanges(anchors: DeclAnchor[], totalRows: number): DeclRange[] {
  return anchors.map((a, i) => ({ decl: a.decl, start: a.rowIndex, end: anchors[i + 1]?.rowIndex ?? totalRows }));
}

/** {@link renderedDeclLayout}'s result. */
export interface RenderedDeclLayout {
  /** Every `section` decl's anchor ({@link declAnchorRows}). */
  anchors: DeclAnchor[];
  /** Every `section` decl with no anchor row ({@link declAnchorRows}). */
  orphans: DeclEntry[];
  /** The header's badge + checkbox row ({@link headerAnchorRow}; its
   * `takenRows` are the sections' anchor rows), or null. */
  headerAnchor: DeclAnchor | null;
  /** Whether the header has a fold range (the first entry of `ranges`). */
  headerFoldable: boolean;
  /** The header's range (when `headerFoldable`) first, then every section's
   * {@link declRanges}: sorted by `start`, never overlapping. */
  ranges: DeclRange[];
}

/**
 * The one place that decides every declaration's anchor and fold range of a
 * rendered file, so `RenderedDiff.tsx`, `lib/useSearch.ts` and the
 * comment-placement predicates all agree (docs/design.md §19, #1044). The
 * header (front matter / everything before the first heading) is foldable
 * like a section only when it has an anchor row and that row comes before
 * the first section's anchor row: its range is rendered rows
 * `[0, first section's anchor row)`, or the whole file when there is no
 * section. An `unchanged` header (no anchor row) or an anchor after the
 * first section's anchor gets no range.
 */
export function renderedDeclLayout(decls: DeclEntry[], diffRows: DiffRow[], renderedRows: RenderedRow[]): RenderedDeclLayout {
  const { anchors, orphans } = declAnchorRows(decls, diffRows, renderedRows);
  const headerAnchor = headerAnchorRow(decls, diffRows, renderedRows, new Set(anchors.map((a) => a.rowIndex)));
  const sectionRanges = declRanges(anchors, renderedRows.length);
  const headerEnd = anchors[0]?.rowIndex ?? renderedRows.length;
  const headerFoldable = headerAnchor !== null && headerAnchor.rowIndex < headerEnd;
  const ranges = headerFoldable ? [{ decl: headerAnchor.decl, start: 0, end: headerEnd }, ...sectionRanges] : sectionRanges;
  return { anchors, orphans, headerAnchor, headerFoldable, ranges };
}

/**
 * Whether rendered row `rowIndex` is currently invisible because of
 * declaration folding or `hideViewed` — the rendered-mode counterpart of
 * `lib/comments.ts`'s `isRowFoldedOrHidden` (review fix B1), NOT a reuse of
 * that function itself: it works over raw `FileDiff.rows`/`unitAtRow`
 * (segment ranges of raw row indices), which does not apply here, where a
 * decl's range is a range of RENDERED row indices ({@link renderedDeclLayout}).
 * A row outside every range (including the preamble when it has none)
 * reads as "not folded/hidden".
 *
 * Like raw's version, this uses only the SERVER `collapsed` (`isFolded(d,
 * undefined)`), never a reader's own local ▾/▸ override (the store's
 * `declFolds`; no caller passes it) — the same trade-off raw's own doc
 * explains: a shared, deterministic answer both `RenderedDiff.tsx` (inline)
 * and `FileDiffSection.tsx` (tail) compute independently and always agree
 * on, so a draft's destination never moves with a manual ▾/▸, is worth more
 * than the narrow, rare imprecision of reading "folded" for a unit the
 * reader has manually, temporarily expanded.
 */
export function renderedRowFoldedOrHidden(
  decls: DeclEntry[] | null,
  diffRows: DiffRow[],
  renderedRows: RenderedRow[],
  hideViewed: boolean,
  rowIndex: number,
  /** For a draft handed back from a peek card (§10): the reviewer's own temporary folds count too. */
  declFolds?: ReadonlyMap<string, FoldOverride>,
): boolean {
  if (!decls) return false;
  const { ranges } = renderedDeclLayout(decls, diffRows, renderedRows);
  const range = ranges.find((r) => rowIndex >= r.start && rowIndex < r.end);
  if (!range) return false;
  return isHiddenByViewed(range.decl, hideViewed) || isFolded(range.decl, declFolds?.get(range.decl.key));
}

/**
 * The decl (if any) covering rendered row `rowIndex` — the
 * rendered-mode counterpart of `lib/decls.ts`'s `unitAtRow`, and used the
 * same way: a search landing (`SearchBar.tsx`'s `landOn`)
 * puts the CURSOR on whichever declaration covers a search result's row,
 * same as a raw landing does (docs/design.md §20 "検索" "着地": "カーソルは
 * その行を覆う宣言に乗せ"). Unlike `renderedRowFoldedOrHidden`,
 * this is not gated on `hideViewed` or folds — a search landing places the
 * cursor on the covering declaration.
 * Pass rows already run through `collapseMermaidRows` (as every other
 * reader does): the layout reads `units`, so un-collapsed rows can answer
 * differently.
 */
export function coveringDeclAtRenderedRow(
  decls: DeclEntry[] | null,
  diffRows: DiffRow[],
  renderedRows: RenderedRow[],
  rowIndex: number,
): DeclEntry | null {
  if (!decls) return null;
  const { ranges } = renderedDeclLayout(decls, diffRows, renderedRows);
  const range = ranges.find((r) => rowIndex >= r.start && rowIndex < r.end);
  return range?.decl ?? null;
}

// -- the rendered display-item list (moved here 2026-09-25 review, #131) ---
//
// `RenderedDiff.tsx`'s own flattened "what row/run/decl-fold shows here"
// list — originally private to that component, moved here (unchanged) so
// `lib/useSearch.ts` can call the exact same function to decide whether a
// rendered-mode match's row is CURRENTLY DISPLAYED (docs/design.md §20
// "検索" "範囲": s2/s3 — a folded section or a collapsed run is skipped, not
// opened in place) without duplicating this logic or importing from a `.tsx`
// component file. `RenderedDiff.tsx` still owns rendering it; this module
// only owns deciding it — same split `hunks.ts`'s `computeDisplayItems`
// already keeps for the raw view.

/** One item in the rendered list: a single (non-unchanged, or pinned) row,
 * a maximal run of consecutive `unchanged`, unpinned rows collapsed behind
 * a summary line (docs/design.md §19 "レンダー差分" — "変更の無いブロック
 * は畳む"), or (stage c, #37, #1044) a `section` or preamble (`header`) decl's own
 * row RANGE collapsed behind ITS summary line once Viewed. `'run'`'s own `key` is the FIRST row
 * index it covers — `rows.length` more from there gives every row index
 * the run spans (`isRunExpanded`/the expand button below use this). A
 * `'declFolded'` range never splits or merges with a `'run'` the way a run
 * can grow across an ordinary unchanged stretch — it's a fixed
 * span ({@link renderedDeclLayout}'s `ranges`), unaffected by anything
 * pinned inside it (M4 "Markdown" k3 stage c: "unconditionally hidden with
 * it", same as `hideComments`/raw's own decl fold). */
export type RenderedDisplayItem =
  | { type: 'row'; row: RenderedRow; key: number }
  | { type: 'run'; rows: RenderedRow[]; key: number }
  | { type: 'declFolded'; decl: DeclEntry; hiddenCount: number; key: number };

/**
 * M4 "Markdown" k3 stage b (#37, docs/design.md §19, decision b3): a row
 * that holds a thread (while not `hideComments`) or the current draft's
 * target must never fold into a run's summary — same "split the run around
 * it" rule the raw view's own `pinnedRows` applies to a thread/peek/anchor
 * row, just for this coarser run-of-whole-rows folding. Stage c layers a
 * `section` or preamble decl's own fold/hide RANGE (`rangeByRow`, one lookup
 * per row index, built from {@link renderedDeclLayout}'s `ranges`) on top, checked FIRST: a row inside
 * a HIDDEN or FOLDED decl range is skipped (hidden) or replaced by one
 * `'declFolded'` summary (folded) regardless of pinning — landing on a
 * row's own decl range never re-splits it the way an ordinary unchanged run
 * would, matching raw's own "a thread in a folded/hidden section is hidden
 * with it" (Issue #37, 2026-09-23 追記). A row inside an EXPANDED, visible
 * decl range falls straight through to the same per-row/run handling as any
 * other row — unchanged runs are still free to form (or span across) a
 * decl's own boundary, same as raw's hunk-gap folding does against its own
 * decl folding.
 */
export function buildRenderedDisplayItems(
  rows: RenderedRow[],
  pinned: Set<number>,
  rangeByRow: (DeclRange | undefined)[],
  declFolds: Map<string, FoldOverride>,
  hideViewed: boolean,
): RenderedDisplayItem[] {
  const items: RenderedDisplayItem[] = [];
  let i = 0;
  let runStart = -1;
  let run: RenderedRow[] = [];
  const flushRun = () => {
    if (run.length > 0) items.push({ type: 'run', rows: run, key: runStart });
    run = [];
    runStart = -1;
  };
  while (i < rows.length) {
    const range = rangeByRow[i];
    if (range) {
      if (isHiddenByViewed(range.decl, hideViewed)) {
        flushRun();
        i = range.end;
        continue;
      }
      if (isFolded(range.decl, declFolds.get(range.decl.key))) {
        flushRun();
        items.push({ type: 'declFolded', decl: range.decl, hiddenCount: range.end - range.start, key: range.start });
        i = range.end;
        continue;
      }
    }
    if (rows[i]!.status !== 'unchanged' || pinned.has(i)) {
      flushRun();
      items.push({ type: 'row', row: rows[i]!, key: i });
      i++;
      continue;
    }
    if (run.length === 0) runStart = i;
    run.push(rows[i]!);
    i++;
  }
  flushRun();
  return items;
}

/**
 * docs/design.md §19 「範囲線」 (#651): the rendered view's counterpart of
 * `declRange.ts`'s `computeRangeLines` — which rendered rows draw a slice of
 * their section's range line, and how its ends are shaped. Keyed by rendered
 * ROW index. The display list is the input: a row (or a row of an expanded
 * run) is a plain line-bearing item. A collapsed `run` inside a section
 * draws a flat slice of its own, so the line runs through it (#1134); a run
 * that hides the section's start or end ends the line there instead. A
 * thread card / draft is a `.popover` inside its row, so it never cuts the
 * line, and a `declFolded` summary / hidden section holds no row at all.
 *
 * Per section, adjacent visible rows inside `[start, end)` form a piece:
 * - top: `anchor` when the piece holds the anchor row; `cap` when the
 *   collapsed run just above swallows the section's start; else `flat`.
 * - bottom: `ball` when the piece holds the last row (`end - 1`) or the
 *   collapsed run just below swallows it; else `flat`.
 * `anchor` + `ball` (nothing between the checkbox and the ball) draws
 * nothing, as does a one-row section. Only `section` ranges are drawn: the
 * header's range ({@link renderedDeclLayout}) never gets a line, since its
 * anchor row can sit mid-range (docs/design.md §19, #1044).
 */
export function computeRenderedRangeLines(
  items: readonly RenderedDisplayItem[],
  allRanges: readonly DeclRange[],
  expandedRows: Set<number>,
  readOnly = false,
): Map<number, RangeLine> {
  // Only sections that show a Viewed checkbox get a line (#1134): not an
  // `unchanged` section, and nothing at all in a read-only diff.
  const ranges = readOnly ? [] : allRanges.filter((r) => r.decl.kind === 'section' && r.decl.status !== 'unchanged');
  // Flatten to a sequence of visible rows and collapsed-run gaps.
  type Entry = { gap: false; index: number } | { gap: true; from: number; to: number } | null;
  const seq: Entry[] = [];
  for (const item of items) {
    if (item.type === 'row') seq.push({ gap: false, index: item.key });
    else if (item.type === 'run') {
      if (isRunExpanded(item, expandedRows)) {
        for (let j = 0; j < item.rows.length; j++) seq.push({ gap: false, index: item.key + j });
      } else {
        seq.push({ gap: true, from: item.key, to: item.key + item.rows.length });
      }
    } else {
      seq.push(null); // declFolded: never part of a piece.
    }
  }
  const out = new Map<number, RangeLine>();
  // One pass over `seq`: `ranges` is sorted by start and disjoint, so a
  // pointer follows the rows. A piece is closed by a range change, a
  // collapsed run or a declFolded entry.
  let ri = 0;
  let pieceRange: DeclRange | null = null;
  let pieceFrom = 0;
  const close = (last: number) => {
    const range = pieceRange;
    if (!range) return;
    pieceRange = null;
    const first = seq[pieceFrom] as { gap: false; index: number };
    const lastEntry = seq[last] as { gap: false; index: number };
    const before = seq[pieceFrom - 1];
    const after = seq[last + 1];
    const lastRow = range.end - 1;
    let top: RangeLine['top'];
    if (first.index === range.start) top = 'anchor';
    else if (before?.gap && before.from <= range.start && range.start < before.to) top = 'cap';
    else top = 'flat';
    let bottom: RangeLine['bottom'];
    if (lastEntry.index === lastRow) bottom = 'ball';
    else if (after?.gap && after.from <= lastRow && lastRow < after.to) bottom = 'ball';
    else bottom = 'flat';
    for (let k = pieceFrom; k <= last; k++) {
      const e = seq[k] as { gap: false; index: number };
      const line = rangeLineShape(k === pieceFrom ? top : 'flat', k === last ? bottom : 'flat');
      if (line) out.set(e.index, line);
    }
  };
  for (let k = 0; k < seq.length; k++) {
    const e = seq[k];
    if (!e || e.gap) {
      close(k - 1);
      continue;
    }
    while (ri < ranges.length && ranges[ri]!.end <= e.index) ri++;
    const r = ri < ranges.length && ranges[ri]!.start <= e.index ? ranges[ri]! : null;
    if (r !== pieceRange) {
      close(k - 1);
      if (r) {
        pieceRange = r;
        pieceFrom = k;
      }
    }
  }
  close(seq.length - 1);
  // A collapsed run between two visible rows of the SAME section keeps the
  // line unbroken (#1134): the run's own row draws a flat/flat slice. (The
  // pieces on either side already end/start flat.) A run that swallows the
  // section's start or end is not bridged — the neighbouring piece closes
  // with a ball / cap as before.
  const rangeOf = (index: number) => ranges.find((r) => r.start <= index && index < r.end);
  for (let k = 1; k < seq.length - 1; k++) {
    const e = seq[k];
    const before = seq[k - 1];
    const after = seq[k + 1];
    if (!e || !e.gap || !before || before.gap || !after || after.gap) continue;
    const r = rangeOf(before.index);
    if (r && r === rangeOf(after.index)) out.set(e.from, FLAT_FLAT);
  }
  return out;
}

/** A run counts as expanded only when EVERY row it currently spans is in
 * `expandedRows` — tracking expansion by ROW INDEX (added for every row of
 * a run when its "▸" is clicked) rather than by the run's own start-index
 * KEY means a run that later SPLITS (a row in the middle gets pinned by a
 * new thread/draft) keeps each of its two halves expanded too, since every
 * row either half still spans was already added. A key-based version would
 * lose exactly this: the second half's new key would never have been
 * recorded, so it would silently re-collapse. */
export function isRunExpanded(item: { key: number; rows: RenderedRow[] }, expandedRows: Set<number>): boolean {
  for (let j = 0; j < item.rows.length; j++) {
    if (!expandedRows.has(item.key + j)) return false;
  }
  return true;
}

/**
 * Whether a MANUALLY opened rendered popover should close because nothing is
 * left in it (Issue #347: Deny on the last suggestion of a unit, or deleting
 * its last thread). Not while a forced popover holds an editor, and not while
 * a suggestion mutation is in flight: an Accept makes the suggestion vanish
 * (SSE re-read) before its new Pending thread has arrived, and judging then
 * would close the popover depending on which read is faster. The mutations'
 * pending state lasts until both re-reads are in.
 */
export function shouldCloseEmptyPopover(state: {
  manualOpen: boolean;
  forced: boolean;
  hasContent: boolean;
  suggestionMutating: boolean;
}): boolean {
  return state.manualOpen && !state.forced && !state.hasContent && !state.suggestionMutating;
}
