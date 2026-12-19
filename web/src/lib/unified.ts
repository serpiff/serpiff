// Issue #229 (docs/design.md §2 "Unified 表示" "行の並べ方"): the pure pass
// that turns the Split display-item list into the one-column (Unified)
// layout. `SplitDiff.tsx` applies it LAST — after `insertPeeks`/
// `insertComments`/`applySinceViewed` — and only in Unified; Split never
// goes through here. Nothing is decided here (which rows show, where a gap
// or a since-viewed unit sits): items are only re-ordered and split per
// side. Framework-free, like `hunks.ts`/`sinceViewed.ts`.

import type { DiffRow, DiffSide, RenderedBlock, RenderedRow, RowKind } from '../api/types';
import type {
  CommentsDisplayItem,
  DisplayItem,
  SinceViewedRowItem,
  UnifiedDisplayItem,
  UnifiedLineItem,
  UnifiedSide,
} from './hunks';
import type { RenderedUnitRef } from './renderedComments';
import { hasRepoRelativeImage } from './markdownUrls';
import { parseRenderedUnitKey, renderedUnitKey } from './renderedComments';
import { planBlockMergeCached, type MergePlan } from './renderedMerge';

type LineItem = { type: 'row'; index: number } | SinceViewedRowItem;

/** One changed line of the current run, with the `peek`/`comments` items that
 * followed it in the Split list. */
interface RunEntry {
  item: LineItem;
  row: DiffRow;
  extras: DisplayItem[];
}

/** A `removed`/`added`/`modified` row — the rows a changed run is made of.
 * `context` and `whitespace` end a run (docs/design.md §2 "Unified 表示"). */
function isChangedKind(kind: RowKind): boolean {
  return kind === 'removed' || kind === 'added' || kind === 'modified';
}

/** Whether changed line `item` continues the run whose last line is `prev`
 * (docs/design.md §2 "Unified 表示" "行の並べ方"): only a directly adjacent
 * line of the same kind of list — the next `rows` index, or the next
 * `svIndex` of the same since-viewed unit — and never at a declaration's
 * first row (`boundaries`). A skipped index (a `hidden` range, a
 * since-viewed extra segment dropped by `applySinceViewed`) or a switch
 * between file rows and a since-viewed unit's rows starts a new run, so
 * changes that aren't next to each other on screen in Split never mix. */
function continuesRun(prev: LineItem, item: LineItem, boundaries: ReadonlySet<number>): boolean {
  if (prev.type === 'row' && item.type === 'row') {
    return item.index === prev.index + 1 && !boundaries.has(item.index);
  }
  if (prev.type === 'since-viewed-row' && item.type === 'since-viewed-row') {
    return item.key === prev.key && item.svIndex === prev.svIndex + 1;
  }
  return false;
}

function toLine(item: LineItem, side: UnifiedSide): UnifiedDisplayItem {
  if (item.type === 'row') return { type: 'uline', index: item.index, side };
  return { ...item, type: 'since-viewed-uline', side };
}

/** `item` cut down to one side's threads (and the NEW-draft editor, when it's
 * on that side), tagged with `part` so the two halves key apart
 * (`commentsItemKey`). `null` when that side has nothing — same "never an
 * empty comments item" rule as `insertComments`. */
function commentsPart(item: CommentsDisplayItem, part: 'left' | 'right'): CommentsDisplayItem | null {
  const threads = part === 'left' ? item.left : item.right;
  const suggestions = (part === 'left' ? item.leftSuggestions : item.rightSuggestions) ?? [];
  // Annotations are RIGHT-only (§29), so they ride with the RIGHT half.
  const annotations = part === 'right' ? (item.annotations ?? []) : [];
  const questions = (part === 'left' ? item.leftQuestions : item.rightQuestions) ?? [];
  const notes = (part === 'left' ? item.leftNotes : item.rightNotes) ?? [];
  const editor = item.editor?.side === part ? item.editor : null;
  if (threads.length === 0 && suggestions.length === 0 && questions.length === 0 && notes.length === 0 && annotations.length === 0 && editor === null) {
    return null;
  }
  return {
    ...item,
    left: part === 'left' ? item.left : [],
    right: part === 'right' ? item.right : [],
    leftSuggestions: part === 'left' ? item.leftSuggestions : [],
    rightSuggestions: part === 'right' ? item.rightSuggestions : [],
    leftQuestions: part === 'left' ? item.leftQuestions : [],
    rightQuestions: part === 'right' ? item.rightQuestions : [],
    leftNotes: part === 'left' ? item.leftNotes : [],
    rightNotes: part === 'right' ? item.rightNotes : [],
    annotations,
    editor,
    part,
  };
}

/**
 * Re-lays `items` (the Split list, `applySinceViewed`'s output) out as one
 * column (docs/design.md §2 "Unified 表示"):
 *
 * - Each maximal run of consecutive `removed`/`added`/`modified` lines (a
 *   `row` item, or a `since-viewed-row` item — whose own `row` is the
 *   `viewed_text`-vs-HEAD diff, so viewed is base and HEAD is head) becomes
 *   every base line (`side: 'left'`, `-`) in order, then every head line
 *   (`side: 'right'`, `+`) in order — GitHub's own order. A `modified` line
 *   yields one of each; a `removed` only the `-`, an `added` only the `+`.
 * - A `context`/`whitespace` line ends the run and becomes ONE item
 *   (`side: 'both'`) in place; so does every non-line item (`gap`, `folded`,
 *   `since-viewed-header`, …), passed through unchanged.
 * - The `peek`/`comments` items that followed a changed line move with it:
 *   on a line with both sides, a `comments` item is split into its LEFT half
 *   (right after the `-`) and RIGHT half (right after the `+`), and a `peek`
 *   (always opened from a head line) goes after the `+`, keeping the Split
 *   order (comments, then peek). On a one-sided line they all stay right
 *   after its single item, unchanged. After a `context`/`whitespace` line
 *   they stay as they are (one `comments` item, drawn LEFT then RIGHT).
 * - A run only ever holds lines that are adjacent in the file (see
 *   {@link continuesRun}), and is also cut at every row in `boundaries` —
 *   `SplitDiff.tsx`'s `unifiedBoundaries`: the `start` of EVERY segment of
 *   every declaration (not only its anchor row — a declaration with more
 *   than one segment must also cut at its second segment's first row),
 *   so two changed declarations that
 *   touch never interleave their `-`/`+` lines and each anchor row's
 *   `DeclControls`/sticky strip stays with its own declaration. The one
 *   place this differs from GitHub.
 */
export function unifyDisplayItems(
  items: DisplayItem[],
  rows: DiffRow[],
  boundaries: ReadonlySet<number> = new Set(),
): UnifiedDisplayItem[] {
  const result: UnifiedDisplayItem[] = [];
  let run: RunEntry[] = [];

  function flush() {
    for (const entry of run) {
      if (!entry.row.left) continue;
      result.push(toLine(entry.item, 'left'));
      if (!entry.row.right) {
        result.push(...entry.extras);
        continue;
      }
      for (const extra of entry.extras) {
        if (extra.type !== 'comments') continue;
        const left = commentsPart(extra, 'left');
        if (left) result.push(left);
      }
    }
    for (const entry of run) {
      if (!entry.row.right) continue;
      result.push(toLine(entry.item, 'right'));
      if (!entry.row.left) {
        result.push(...entry.extras);
        continue;
      }
      for (const extra of entry.extras) {
        if (extra.type === 'comments') {
          const right = commentsPart(extra, 'right');
          if (right) result.push(right);
        } else {
          result.push(extra);
        }
      }
    }
    run = [];
  }

  for (const item of items) {
    if (item.type === 'row' || item.type === 'since-viewed-row') {
      const row = item.type === 'row' ? rows[item.index] : item.row;
      if (row && isChangedKind(row.kind)) {
        const prev = run[run.length - 1];
        if (prev && !continuesRun(prev.item, item, boundaries)) flush();
        run.push({ item, row, extras: [] });
        continue;
      }
      flush();
      result.push(toLine(item, 'both'));
      continue;
    }
    if ((item.type === 'peek' || item.type === 'comments') && run.length > 0) {
      // Only ever reached right after a changed line (anything else flushed
      // the run), so this belongs to the run's last line.
      run[run.length - 1].extras.push(item);
      continue;
    }
    flush();
    result.push(item);
  }
  flush();
  return result;
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "同じ規則で 1 列にするもの"):
 * a bare row list — a peek card's body (`PeekPanel.tsx`), which has no
 * gaps, folds, threads or declaration boundaries of its own — laid out by
 * the very same rule as {@link unifyDisplayItems}: one `uline` per line,
 * `-` lines of a changed run before its `+` lines.
 */
export function unifyRowLines(rows: DiffRow[]): UnifiedLineItem[] {
  const items: DisplayItem[] = rows.map((_, index) => ({ type: 'row', index }));
  // Only `row` items go in, so only `uline` items come out.
  return unifyDisplayItems(items, rows).filter((item): item is UnifiedLineItem => item.type === 'uline');
}

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "行の見た目"): whether a
 * search match on side `matchSide` of a row is drawn on that row's Unified
 * line `lineSide` — a `left` match on the `-` line, a `right` match on the
 * `+` line, and on a `context`/`whitespace` row's single line (`'both'`, the
 * head text) the `both` and `right` matches. A `whitespace` row's `left`
 * matches (its base text, whose indentation differs) have no line to show
 * on — the one line is the head's. (`base`/`head` are rendered-mode sides,
 * never drawn by a raw line.)
 */
export function unifiedMatchShown(matchSide: 'left' | 'right' | 'both' | 'base' | 'head', lineSide: UnifiedSide): boolean {
  if (lineSide === 'left') return matchSide === 'left';
  if (lineSide === 'right') return matchSide === 'right';
  return matchSide === 'both' || matchSide === 'right';
}

/** The small side chip on a Unified thread card or draft editor — see
 * {@link unifiedSideMarks}. */
export type UnifiedSideMark = 'base' | 'head';

/**
 * Issue #229 (docs/design.md §2 "Unified 表示" "スレッドと「+」"): the side
 * chip for a group of cards drawn in one column. `sided` says the cards'
 * position alone doesn't tell their side — they sit under a `context`/
 * `whitespace` row's one line (the row's `kind`), or in the file's tail
 * block — and `hasLeft` whether a LEFT card (a thread, or the NEW draft's
 * editor) is among them. LEFT cards then always say `base`; RIGHT cards say
 * `head` only next to a LEFT one (alone, the head side is what a reader
 * assumes). Under a `-`/`+` line (`sided` false) the line itself tells the
 * side, so neither gets a chip.
 */
export function unifiedSideMarks(
  sided: boolean,
  hasLeft: boolean,
): { left: UnifiedSideMark | undefined; right: UnifiedSideMark | undefined } {
  if (!sided) return { left: undefined, right: undefined };
  return { left: 'base', right: hasLeft ? 'head' : undefined };
}

/** Whether a row of `kind` is drawn as ONE Unified line (`side: 'both'`) —
 * the rows whose threads need {@link unifiedSideMarks}'s chips. */
export function isOneLineKind(kind: RowKind | undefined): boolean {
  return kind === 'context' || kind === 'whitespace';
}

/**
 * Issue #229 review m4: which search matches a `since_viewed` unit's
 * Unified line draws — none on its base (`viewed_text`) line, whose text
 * the file's own matches were never computed against; on a head line every
 * `right`/`both` match, whatever the line's side (the same set Split's
 * `SinceViewedRow` draws on its RIGHT cell).
 */
export function sinceViewedUnifiedMatchShown(matchSide: 'left' | 'right' | 'both' | 'base' | 'head', lineSide: UnifiedSide): boolean {
  if (lineSide === 'left') return false;
  return matchSide === 'right' || matchSide === 'both';
}

/**
 * Issue #229 review m5: which number cell of a Unified line the NEW draft's
 * range tint (`.numRange`) covers — the base number for a LEFT range, the
 * head number for a RIGHT one, on every line that HAS that number: a `-`
 * line only ever for LEFT, a `+` line only for RIGHT, a context/whitespace
 * line (`'both'`, both numbers) for either. `null` outside the range.
 */
export function unifiedRangeCell(
  lineSide: UnifiedSide,
  rangeSide: 'left' | 'right' | undefined,
  inRange: boolean,
): 'base' | 'head' | null {
  if (!inRange || rangeSide === undefined) return null;
  if (rangeSide === 'left') return lineSide === 'right' ? null : 'base';
  return lineSide === 'left' ? null : 'head';
}

/** The colour a Unified line is painted — `rowStyle.ts`'s
 * `unifiedRowClassName` maps it to a class: a `-` line `removed`, a `+` line
 * `added`, a context/whitespace line its own kind (docs/design.md §2
 * "Unified 表示" "行の見た目"). */
export function unifiedLineTone(kind: RowKind, side: UnifiedSide): RowKind {
  if (side === 'left') return 'removed';
  if (side === 'right') return 'added';
  return kind;
}

/** The declaration gutter's tone for one Unified line — the line's own
 * colour edge to edge (`rowStyle.ts`'s `unifiedGutterBgClass`); `null` is
 * the gutter's plain (context) background. A `whitespace` line's gutter
 * matches its base number cell (removed), like Split's gutter matches the
 * left number. */
export function unifiedGutterTone(kind: RowKind, side: UnifiedSide): 'removed' | 'added' | null {
  if (side === 'left') return 'removed';
  if (side === 'right') return 'added';
  return kind === 'whitespace' ? 'removed' : null;
}

/** {@link unifiedSideMarks} for one `comments` item under row kind `kind` —
 * `sided` when the row is drawn as one line, and a LEFT thread OR a LEFT
 * NEW draft counts as "a LEFT card". */
export function commentsSideMarks(
  kind: RowKind | undefined,
  item: Pick<CommentsDisplayItem, 'left' | 'editor' | 'leftSuggestions' | 'leftQuestions' | 'leftNotes'>,
): { left: UnifiedSideMark | undefined; right: UnifiedSideMark | undefined } {
  return unifiedSideMarks(
    isOneLineKind(kind),
    item.left.length > 0 ||
      (item.leftSuggestions?.length ?? 0) > 0 ||
      (item.leftQuestions?.length ?? 0) > 0 ||
      (item.leftNotes?.length ?? 0) > 0 ||
      item.editor?.side === 'left',
  );
}

/**
 * Issue #229 review n1: the order of the file tail's cards in the Unified
 * layout — every LEFT thread, then the NEW draft's editor if it's on LEFT,
 * then every RIGHT thread, then the editor if it's on RIGHT (the same LEFT →
 * RIGHT order as under a context line). `draftSide` is `null` when the tail
 * shows no editor.
 */
export function unifiedTailOrder<T extends { side: 'left' | 'right' }>(
  threads: readonly T[],
  draftSide: 'left' | 'right' | null,
): ({ kind: 'thread'; thread: T } | { kind: 'draft' })[] {
  const out: ({ kind: 'thread'; thread: T } | { kind: 'draft' })[] = [];
  for (const side of ['left', 'right'] as const) {
    for (const thread of threads) if (thread.side === side) out.push({ kind: 'thread', thread });
    if (draftSide === side) out.push({ kind: 'draft' });
  }
  return out;
}

/**
 * The virtualizer's first height guess for a `comments` item (`SplitDiff`'s
 * `estimateSize`): each side's cards (and the NEW draft's editor on its
 * side) stack; Split puts the two sides next to each other (the taller
 * wins), Unified one under the other (their sum — Issue #229).
 */
export function estimateCommentsHeight(
  item: Pick<
    CommentsDisplayItem,
    'left' | 'right' | 'editor' | 'leftSuggestions' | 'rightSuggestions' | 'leftQuestions' | 'rightQuestions' | 'leftNotes' | 'rightNotes' | 'annotations'
  >,
  unified: boolean,
  cardHeight: number,
  editorHeight: number,
  questionHeight: number = cardHeight,
): number {
  // A note's card is a thread card's size.
  const left =
    (item.left.length + (item.leftSuggestions?.length ?? 0) + (item.leftNotes?.length ?? 0)) * cardHeight +
    (item.leftQuestions?.length ?? 0) * questionHeight +
    (item.editor?.side === 'left' ? editorHeight : 0);
  const right =
    (item.right.length + (item.rightSuggestions?.length ?? 0) + (item.rightNotes?.length ?? 0) + (item.annotations?.length ?? 0)) * cardHeight +
    (item.rightQuestions?.length ?? 0) * questionHeight +
    (item.editor?.side === 'right' ? editorHeight : 0);
  return unified ? left + right : Math.max(left, right);
}

// ---------------------------------------------------------------------------
// The rendered (Markdown) diff in one column — docs/design.md §2 "Unified
// 表示" "描画差分（rendered、#230）". `RenderedDiff.tsx` keeps one grid row per
// `RenderedRow` (so every row index — run folding, search, popover keys —
// stays the same as in Split) and only decides here which of the row's two
// blocks it draws, one under the other.

/** `html` with every `data-sourcepos="…"` attribute removed — the one part
 * of a block's HTML that differs between two copies of the same Markdown
 * sitting at different lines. */
function htmlWithoutSourcepos(html: string): string {
  return html.replace(/\sdata-sourcepos="[^"]*"/g, '');
}

/**
 * Whether `base` and `head` are really the same block — same type, same
 * number of units, and the same content (a `code` block's `text`, an `html`
 * block's HTML apart from `data-sourcepos`). An `unchanged` row is NOT
 * enough: `pair_blocks` calls a pair unchanged whenever every line of its
 * range is a context line, which still lets the blocks differ — a
 * reference-link definition removed elsewhere (base draws a link, head the
 * literal `[x]`), or an in-repo relative image replaced in place
 * (`hasRepoRelativeImage` — resolved per side, so such a block is never the
 * same). (Split/merged blocks are `modified` since #249.) Only a
 * really-same pair is drawn once in the one-column layout
 * ({@link unifiedRenderedSides}).
 *
 * Search relies on this too: a really-same pair has the same text on both
 * sides (the text comes from the same HTML / code), so `searchRenderedRows`
 * (`lib/search.ts`) reports its matches as `'both'` — drawn on the head
 * block — and a `'base'` match only ever sits on a base block that IS drawn.
 */
export function renderedBlocksSame(base: RenderedBlock, head: RenderedBlock): boolean {
  if (base.units.length !== head.units.length) return false;
  if (base.type === 'code' && head.type === 'code') return base.text === head.text && base.lang === head.lang;
  if (base.type === 'html' && head.type === 'html') {
    // An in-repo relative image resolves per side (base at `baseSha`, head
    // at `headSha`), so the same HTML can still show a replaced image.
    if (hasRepoRelativeImage(base.html) || hasRepoRelativeImage(head.html)) return false;
    return htmlWithoutSourcepos(base.html) === htmlWithoutSourcepos(head.html);
  }
  return false;
}

/** Whether the one-column layout draws `row` as its head block alone: an
 * `unchanged` row whose two blocks are {@link renderedBlocksSame}. */
function drawnOnce(row: Pick<RenderedRow, 'base' | 'head' | 'status'>): boolean {
  return row.status === 'unchanged' && row.base !== null && row.head !== null && renderedBlocksSame(row.base, row.head);
}

/** Which of `row`'s blocks the one-column rendered layout draws: a
 * really-same `unchanged` pair once (its head block), every other row each
 * block it has (`modified`, or an `unchanged` pair whose blocks still differ:
 * base, then head right under it; `added`: head; `removed`: base). */
export function unifiedRenderedSides(row: Pick<RenderedRow, 'base' | 'head' | 'status'>): { base: boolean; head: boolean } {
  return { base: row.base !== null && !drawnOnce(row), head: row.head !== null };
}

/** The side of `row` drawn first (topmost) in the one-column layout — the
 * section's A/M/D badge and Viewed checkbox center on its first line, and a
 * heading row's fold ▾ sits in it, the same way raw's Unified layout puts
 * `DeclControls` on whichever line of the anchor row comes first. */
export function unifiedRenderedFirstSide(row: Pick<RenderedRow, 'base' | 'head' | 'status'>): DiffSide {
  return unifiedRenderedSides(row).base ? 'left' : 'right';
}

/**
 * Issue #229 d5/d6 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに
 * 合成する"): how a row drawn as two blocks merges into ONE table or list
 * in the one-column layout (`lib/renderedMerge.ts`'s `planBlockMerge`), or
 * `null` when it's drawn as two blocks (or once).
 */
export function unifiedBlockMerge(row: RenderedRow, diffRows: readonly DiffRow[]): MergePlan | null {
  const sides = unifiedRenderedSides(row);
  return sides.base && sides.head ? planBlockMergeCached(row, diffRows) : null;
}

/** Where unit `ref` is drawn in the one-column layout: itself, unless it's
 * a base unit drawn as a head one — on the base block of a row drawn once
 * (see {@link unifiedRenderedSides}: the head block's unit at the same
 * index, the two blocks being the same unit for unit), or a table row a
 * merged table / list draws once ({@link unifiedBlockMerge}: its head twin). */
export function unifiedRenderedUnitRef(ref: RenderedUnitRef, rows: readonly RenderedRow[], diffRows: readonly DiffRow[]): RenderedUnitRef {
  if (ref.side !== 'left') return ref;
  const row = rows[ref.rowIndex];
  if (!row) return ref;
  if (drawnOnce(row)) return { rowIndex: ref.rowIndex, side: 'right', unitIndex: ref.unitIndex };
  const twin = unifiedBlockMerge(row, diffRows)?.baseTwin.get(ref.unitIndex);
  return twin === undefined ? ref : { rowIndex: ref.rowIndex, side: 'right', unitIndex: twin };
}

/**
 * `placeRenderedThreads(...).byUnit` re-keyed for the one-column layout: a
 * base-side unit drawn as a head one ({@link unifiedRenderedUnitRef}) joins its head-side twin
 * ({@link unifiedRenderedUnitRef}), so its threads share that unit's one
 * mark and popover. Within a joined unit the LEFT threads come first — the
 * same LEFT → RIGHT order raw's Unified layout uses under a context line.
 * Everything else keeps its key and thread order.
 */
export function unifyRenderedByUnit<T extends { side: DiffSide }>(
  byUnit: ReadonlyMap<string, T[]>,
  rows: readonly RenderedRow[],
  diffRows: readonly DiffRow[],
): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const [key, threads] of byUnit) {
    const target = renderedUnitKey(unifiedRenderedUnitRef(parseRenderedUnitKey(key), rows, diffRows));
    const prev = out.get(target);
    out.set(target, prev ? [...prev, ...threads] : [...threads]);
  }
  for (const [key, threads] of out) {
    if (threads.some((t) => t.side === 'left') && threads.some((t) => t.side !== 'left')) {
      out.set(key, [...threads.filter((t) => t.side === 'left'), ...threads.filter((t) => t.side !== 'left')]);
    }
  }
  return out;
}
