// Pure logic for `ReviewDialog`'s "Pending comments" list (docs/design.md §16
// "レビュー送信" "送信前の pending のコメントの一覧", Issue #767): which
// comments it lists and in what order, the one-column diff excerpt each card
// shows, and the declaration its heading jumps to. Framework-free, like
// `comments.ts`; `PendingComments.tsx` only renders what these return.

import type { DeclEntry, DiffRow, FileDiff, LineThread, Thread, ThreadComment } from '../api/types';
import { lineRowIndex } from './comments';
import { unitAtRow } from './decls';
import type { UnifiedSide } from './hunks';
import type { InlineRange } from './inlineDiff';
import { rowInlineDiff } from './rowInlineDiff';
import { unifyRowLines } from './unified';

/** How many rows of context the excerpt shows above the commented line (or
 * range) — git's own `-U3`, the same as GitHub's accepted comment range. */
export const EXCERPT_CONTEXT_ROWS = 3;

/** The excerpt's line cap, context included: a longer range keeps its END (the
 * lines the comment was written about, which sit at the range's tail). */
export const EXCERPT_MAX_LINES = 10;

/** One pending comment of the viewer's own, with the thread it lives on. */
export interface PendingListItem {
  comment: ThreadComment;
  thread: Thread;
  /** Not the thread's opening comment — shown with a `Reply` mark. */
  reply: boolean;
}

/** A file thread sorts before every line (a line is 1 or more). */
function sortLine(thread: Thread): number {
  return thread.subject === 'file' ? 0 : (thread.line ?? thread.original_line);
}

/**
 * Every pending comment in `threads` (an opening comment and a reply alike —
 * both are published by the same submit), ordered by file (`fileOrder`, the
 * file TREE's order — `flattenFiles(buildFileTree(files))`, directories first,
 * as the sidebar and the diff column list them; a path it doesn't know goes last) and then by line
 * (`line`, or `original_line` for an outdated thread whose `line` is gone). A file comment
 * (`subject: 'file'`, Issue #801) comes first within its file, like its "File comments" section sits
 * above the hunks.
 * Within a thread the comments keep their chronological order (the sort is
 * stable).
 */
export function pendingListItems(threads: Thread[], fileOrder: readonly string[]): PendingListItem[] {
  const rank = new Map(fileOrder.map((path, i) => [path, i] as const));
  const items: PendingListItem[] = [];
  for (const thread of threads) {
    thread.comments.forEach((comment, i) => {
      if (comment.pending) items.push({ comment, thread, reply: i > 0 });
    });
  }
  const fileRank = (path: string) => rank.get(path) ?? fileOrder.length;
  return items.sort(
    (a, b) =>
      fileRank(a.thread.path) - fileRank(b.thread.path) ||
      sortLine(a.thread) - sortLine(b.thread),
  );
}

/** What decides whether a thread's position can be trusted against a loaded
 * diff: GitHub's head for the threads equals the session's (`headMatches`),
 * and the diff itself was computed for the session's current head
 * (`sessionHead`, like `FileDiffSection`'s own guard). */
export interface PositionContext {
  headMatches: boolean;
  sessionHead: string;
}

/** One line of an excerpt: Unified's single column — a base number, a head
 * number, a `-`/`+`/space and the text. */
export interface ExcerptLine {
  base: number | null;
  head: number | null;
  sign: '-' | '+' | ' ';
  text: string;
  kind: 'context' | 'removed' | 'added' | 'whitespace';
  /** The changed ranges of a `modified` pair's line (`lib/inlineDiff.ts`),
   * empty for any other line. */
  ranges: InlineRange[];
  /** `ranges` is a real inline diff: the line's body is neutral and only the
   * ranges are tinted (the number cells keep the `-`/`+` colour). */
  inline: boolean;
}

/** The diff rows `thread` covers — `[start, end]` row indices — or `null`
 * when the position can't be trusted to name rows of this diff: the thread is
 * outdated, the head isn't the one the thread and the diff were computed
 * against, the diff isn't a loaded text diff, or the line isn't in it. A range
 * whose start isn't found collapses to its end line. */
export function threadRowSpan(
  thread: LineThread,
  ctx: PositionContext,
  diff: FileDiff | undefined,
): { start: number; end: number } | null {
  if (!ctx.headMatches || thread.outdated || thread.line === null) return null;
  if (!diff || diff.binary || diff.too_large || diff.head_sha !== ctx.sessionHead) return null;
  const end = lineRowIndex(diff.rows, thread.side, thread.line);
  if (end === null) return null;
  const found = thread.start_line !== null ? lineRowIndex(diff.rows, thread.side, thread.start_line) : null;
  return { start: found !== null && found <= end ? found : end, end };
}

/** One Unified line of `row` (`lib/unified.ts`'s `unifyRowLines` decides which
 * rows give which side, and in what order). */
function excerptLine(row: DiffRow, side: UnifiedSide): ExcerptLine | null {
  const { left, right } = row;
  if (side === 'both') {
    const kind = row.kind === 'whitespace' ? 'whitespace' : 'context';
    return { base: left?.number ?? null, head: right?.number ?? null, sign: ' ', text: (right ?? left)?.text ?? '', kind, ranges: [], inline: false };
  }
  const diff = rowInlineDiff(row);
  if (side === 'left') {
    return left ? { base: left.number, head: null, sign: '-', text: left.text, kind: 'removed', ranges: diff?.left ?? [], inline: diff !== null } : null;
  }
  return right ? { base: null, head: right.number, sign: '+', text: right.text, kind: 'added', ranges: diff?.right ?? [], inline: diff !== null } : null;
}

/**
 * The diff excerpt of a pending comment: the commented line (or the whole
 * range) and the {@link EXCERPT_CONTEXT_ROWS} rows before it, laid out like the
 * Unified diff (a changed run's `-` lines, then its `+` lines). A range keeps
 * the context too, so the whole excerpt is cut to {@link EXCERPT_MAX_LINES}
 * lines after the layout, ending on the commented line (the lines after it fill
 * what is short). `null` when no excerpt
 * should be shown ({@link threadRowSpan}); the card then has just the position
 * text and body.
 */
export function threadExcerpt(thread: LineThread, ctx: PositionContext, diff: FileDiff | undefined): ExcerptLine[] | null {
  const span = threadRowSpan(thread, ctx, diff);
  if (!span || !diff) return null;
  const from = Math.max(0, span.start - EXCERPT_CONTEXT_ROWS);
  const rows = diff.rows.slice(from, span.end + 1);
  const placed = unifyRowLines(rows).flatMap((item) => {
    const line = excerptLine(rows[item.index]!, item.side);
    return line ? [{ line, row: item.index, side: item.side }] : [];
  });
  // The cut ends on the commented line: the end row's line on the thread's side
  // (a context / whitespace row has one line for both). A LEFT comment's `-`
  // line is followed by its run's `+` lines, which would push it out of a plain
  // "last 10" cut.
  const last = placed.findIndex((p) => p.row === span.end - from && (p.side === thread.side || p.side === 'both'));
  const k = last === -1 ? placed.length - 1 : last;
  const start = Math.max(0, k + 1 - EXCERPT_MAX_LINES);
  return placed.slice(start, Math.max(k + 1, start + EXCERPT_MAX_LINES)).map((p) => p.line);
}

/** The declaration key whose rows contain the thread's commented line, or
 * `null` (no declarations in this file, or the line can't be placed — the
 * caller then jumps to the file). `DeclEntry.segments` are ROW indices shared
 * by both sides, so a LEFT-side comment needs no separate base-side rule. */
export function threadDeclKey(
  thread: LineThread,
  ctx: PositionContext,
  diff: FileDiff | undefined,
  decls: DeclEntry[] | null | undefined,
): string | null {
  const span = threadRowSpan(thread, ctx, diff);
  if (!span || !decls) return null;
  return unitAtRow(decls, span.end)?.key ?? null;
}
