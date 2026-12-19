// Pure logic for M4 stage 4b review threads (docs/design.md §16 "スレッド"):
// which diff rows accept a "+", where a thread lands relative to the rows
// it was fetched against, which of its comments are still the viewer's own
// pending ones, and how its position label reads. Framework-free, like
// `hunks.ts`, so it's cheap to unit test without mounting anything; the
// components (`ThreadCard`/`CommentEditor`/`SplitDiff`/`FileDiffSection`)
// only render what these return.
//
// Stage 3 (docs/design.md §16 "行コメント") built this file around
// `PendingComment` — the viewer's own pending review only. Stage 4b widens
// it to `Thread` (every thread on the PR: published, someone else's,
// resolved or not) — `pendingOf` below is what recovers "just the viewer's
// own pending comments" from a `Thread[]` for the call sites (the Review
// button's count, `ReviewDialog`) that only ever cared about that subset.

import type { DeclEntry, DiffRow, DiffSide, FileThread, LineThread, Thread } from '../api/types';
import type { T } from '../i18n';
import { isFolded, unitAtRow } from './decls';
import type { FoldOverride } from './decls';
import { CONTEXT } from './hunks';
import { isHiddenByViewed } from './hideViewed';

/** Which side(s) of a row accept a "+" — mirrors GitHub's own split-view
 * rule (docs/design.md §16 "行コメント" "配置"; the live-API behaviour this
 * mirrors is docs/github-api.md 表 2's "削除行" row): RIGHT covers
 * added/context/modified lines, LEFT covers removed/modified lines
 * only (never a context line's LEFT half — GitHub's unified-diff heritage
 * doesn't have one to comment on). A `whitespace` row (docs/design.md §2
 * "インデントだけの変更", Issue #162) is commentable on BOTH sides, same as
 * `modified` — it's a real row in the underlying git diff (a hunk line,
 * counted as a change the same way `modified` is), so GitHub itself would
 * also accept a comment on it. */
export interface CommentableSides {
  left: boolean;
  right: boolean;
}

/**
 * Every row that accepts a comment on at least one side, keyed by row
 * index: `kind !== 'context'` rows and the `CONTEXT` rows around them —
 * git's own `-U3`, which is also GitHub's accepted range (docs/design.md
 * §16 "行コメント" "配置"). A STRICT SUBSET of what `hunks.ts`'s
 * `computeDisplayItems` keeps visible by default, not the same set: a
 * short run of context (`≤ CONTEXT * 2` rows) that isn't itself within
 * `CONTEXT` of any change still shows as plain rows there (not worth
 * folding into a gap for so little), but none of THOSE rows are
 * commentable — GitHub's own accepted range is what matters here, not
 * whatever this app additionally chooses to leave unfolded. Computed
 * independently of any fold/expand/hide state a caller happens to have:
 * whether the "+" shows is a property of the diff itself, not of what
 * else is currently expanded (an explicitly `Expand`ed gap row still
 * shows no "+" — GitHub wouldn't accept a comment there either).
 */
export function commentableRows(rows: DiffRow[]): Map<number, CommentableSides> {
  const n = rows.length;
  const visible = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    // A `context` pair split by the server (#1498) is context to git: no origin.
    if (rows[i].kind === 'context' || rows[i].split_context) continue;
    const lo = Math.max(0, i - CONTEXT);
    const hi = Math.min(n - 1, i + CONTEXT);
    visible.fill(1, lo, hi + 1);
  }
  const result = new Map<number, CommentableSides>();
  for (let i = 0; i < n; i++) {
    if (!visible[i]) continue;
    const row = rows[i];
    const left = (row.kind === 'removed' || row.kind === 'modified' || row.kind === 'whitespace') && row.left !== null;
    const right =
      (row.kind === 'added' || row.kind === 'context' || row.kind === 'modified' || row.kind === 'whitespace') && row.right !== null;
    if (left || right) result.set(i, { left, right });
  }
  return result;
}

/** The row index whose `left.number`/`right.number` (picking the side per
 * `side`) equals `line`, or `null` if no row matches — shared by
 * {@link placeThreads} (a thread's position) and the draft editor's own "is
 * my (path, side, line) still on screen" resolution (`SplitDiff.tsx`, after
 * a `head_updated` refresh hands it a new `rows`). `side === 'left'` only
 * ever matches a row with a `left` line (removed/modified/context — context
 * included, unlike `commentableRows`: a LEFT line number is still a real
 * line even where serpiff wouldn't offer a "+" for it, e.g. a context row
 * far from any change).
 */
export function lineRowIndex(rows: readonly DiffRow[], side: DiffSide, line: number): number | null {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const n = side === 'left' ? row.left?.number : row.right?.number;
    if (n === line) return i;
  }
  return null;
}

/** The line threads of `threads` (Issue #801): everything that places a
 * thread on a row, in a tail or in "Outdated" works on these only. */
export function lineThreadsOf(threads: readonly Thread[]): LineThread[] {
  return threads.filter((t): t is LineThread => t.subject === 'line');
}

/** The file threads of `threads` (Issue #801). */
export function fileThreadsOf(threads: readonly Thread[]): FileThread[] {
  return threads.filter((t): t is FileThread => t.subject === 'file');
}

export interface PlacedThreads {
  /** Row index -> the threads anchored there, in the order `threads` gave
   * them (already server-sorted, `(path, file first, line ?? original_line,
   * id)`, file threads in the order GitHub returned them — docs/design.md
   * §16 "行コメント" "読み取り" and "ファイル単位のコメント"). */
  inline: Map<number, LineThread[]>;
  /** Everything NOT placed inline and not purely-published outdated: an
   * outdated thread that still carries the viewer's own pending comment
   * (Submit sends it, so it stays a hands-on item in "Outside the diff"),
   * or unplaced because the session's diff doesn't match GitHub's current
   * head, or (defensively) a line this file's `rows` doesn't contain at
   * all. */
  tail: LineThread[];
  /** Purely-published outdated threads (docs/design.md §16 "outdated の
   * 公開済みスレッド（#42）"): the file's collapsed-by-default "Outdated"
   * block, kept apart from `tail` so history doesn't bury the hands-on
   * "Outside the diff" items. */
  outdated: LineThread[];
  /** The file's own threads (`subject: 'file'`, Issue #801), outdated ones
   * included: they sit in the "File comments" section under the file's
   * header, never on a row, and an outdated one is NOT moved to `outdated`
   * (it carries an "Outdated" mark in place instead — docs/design.md §16
   * "ファイル単位のコメント"). */
  file: FileThread[];
}

/** An outdated thread with none of the viewer's own pending comments —
 * goes to the "Outdated" block rather than `tail` (docs/design.md §16). */
export function isPublishedOutdated(thread: Thread): boolean {
  return thread.outdated && !thread.comments.some((c) => c.pending);
}

/**
 * Splits `threads` (already filtered to one file) into what shows inline,
 * next to the row it's anchored to, and what shows in the file's trailing
 * "Outside the diff" block — docs/design.md §16 "スレッド" (表示): inline
 * only when `headMatches` AND the thread isn't `outdated` AND it has a
 * `line` at all (a `null` line only ever happens for an outdated RIGHT-side
 * thread, which already routes to `tail` via the `outdated` check first,
 * but the `null` check stays as a defensive second gate — see `Thread.line`'s
 * own doc).
 */
export function placeThreads(threads: Thread[], rows: DiffRow[], headMatches: boolean): PlacedThreads {
  const inline = new Map<number, LineThread[]>();
  const tail: LineThread[] = [];
  const outdated: LineThread[] = [];
  const file: FileThread[] = [];
  for (const thread of threads) {
    if (thread.subject === 'file') {
      file.push(thread);
      continue;
    }
    if (isPublishedOutdated(thread)) {
      outdated.push(thread);
      continue;
    }
    const placeable = headMatches && !thread.outdated && thread.line !== null;
    const rowIndex = placeable ? lineRowIndex(rows, thread.side, thread.line as number) : null;
    if (rowIndex === null) {
      tail.push(thread);
      continue;
    }
    const existing = inline.get(rowIndex);
    if (existing) existing.push(thread);
    else inline.set(rowIndex, [thread]);
  }
  return { inline, tail, outdated, file };
}

/**
 * One of the viewer's own pending comments, recovered from a `Thread[]` —
 * a `ThreadComment` with `pending: true`, flattened together with its
 * thread's own position fields (a `ThreadComment` itself carries no
 * position; that lives on the `Thread` it belongs to, both for the opening
 * comment and every reply). Threads are walked in the order they're given
 * (already server-sorted) and each thread's `comments` are already
 * chronological, so the result needs no sort of its own.
 *
 * This is what the Review button's count (incl. replies — every pending
 * `ThreadComment`, not just opening ones) and `ReviewDialog`'s pending count
 * both read, replacing stage 3's `CommentsInfo.comments` (a flat list of
 * exactly this shape, fetched directly) now that stage 4b reads threads
 * instead.
 */
interface PendingThreadCommentBase {
  id: string;
  threadId: string;
  path: string;
  outdated: boolean;
  body: string;
}

export interface LinePendingThreadComment extends PendingThreadCommentBase {
  subject: 'line';
  side: DiffSide;
  line: number | null;
  start_line: number | null;
  original_line: number;
}

/** A pending comment on a file thread (Issue #801): no position. */
export interface FilePendingThreadComment extends PendingThreadCommentBase {
  subject: 'file';
  side: null;
  line: null;
  start_line: null;
  original_line: null;
}

export type PendingThreadComment = LinePendingThreadComment | FilePendingThreadComment;

export function pendingOf(threads: Thread[]): PendingThreadComment[] {
  const result: PendingThreadComment[] = [];
  for (const thread of threads) {
    for (const comment of thread.comments) {
      if (!comment.pending) continue;
      const base = { id: comment.id, threadId: thread.id, path: thread.path, outdated: thread.outdated, body: comment.body };
      if (thread.subject === 'file') {
        result.push({ ...base, subject: 'file', side: null, line: null, start_line: null, original_line: null });
      } else {
        result.push({
          ...base,
          subject: 'line',
          side: thread.side,
          line: thread.line,
          start_line: thread.start_line,
          original_line: thread.original_line,
        });
      }
    }
  }
  return result;
}

/** The fields {@link describeThreadPosition}/{@link describePendingPosition}
 * both need — a `Thread` and a `PendingThreadComment` (below) share exactly
 * this shape, so `positionLabel` works against either without either
 * function needing to know which one it was handed. */
type PositionFields =
  | { subject: 'file' }
  | {
      subject: 'line';
      side: DiffSide;
      line: number | null;
      start_line: number | null;
      original_line: number;
      outdated: boolean;
    };

/** The label a file thread / file comment shows where a line one shows `L7`
 * (docs/design.md §16 "ファイル単位のコメント"). */
export function filePositionLabel(t: T): string {
  return t('common.file');
}

function positionLabel(pos: PositionFields, headMatches: boolean, t: T): string {
  if (pos.subject === 'file') return filePositionLabel(t);
  const baseSuffix = pos.side === 'left' ? ' (base)' : '';

  if (headMatches && !pos.outdated && pos.line !== null) {
    const num = pos.start_line !== null ? `L${pos.start_line}–${pos.line}` : `L${pos.line}`;
    return `${num}${baseSuffix}`;
  }
  if (pos.outdated) {
    return t('diff.position.was', { pos: `L${pos.original_line}${baseSuffix}` });
  }
  // `!headMatches` and not outdated: GitHub still resolved a position
  // against ITS current head, but this session's diff is a different
  // (older) one — the LEFT side never moves regardless of new commits, so
  // only RIGHT gets the "at the new head" qualifier; LEFT just reads the
  // same as an ordinary inline position would.
  if (pos.side === 'left') {
    return `L${pos.line ?? pos.original_line}${baseSuffix}`;
  }
  const line = pos.line ?? pos.original_line;
  const num = pos.start_line !== null ? `L${pos.start_line}–${line}` : `L${line}`;
  return t('diff.position.atNewHead', { pos: num });
}

/**
 * A NEW (not-yet-submitted) draft's own header position — `L8`, `L8 (base)`,
 * or (once a multi-line range has been dragged out, raw view only —
 * `SplitDiff.tsx`'s `onPlusPointerDown`) `L24–25`/`L24–25 (base)`. M4 review
 * fix (a9): factored out of `SplitDiff.tsx`/`FileDiffSection.tsx`, which
 * each had their own copy of this exact formula (and `RenderedDiff.tsx`'s
 * own popover editor had a THIRD copy that forgot `startLine` entirely,
 * always showing `L7` for a draft that would actually submit `L5–7`) — one
 * function every caller shares instead.
 */
export function draftPositionLabel(side: DiffSide, line: number, startLine: number | null): string {
  const baseSuffix = side === 'left' ? ' (base)' : '';
  const num = startLine !== null ? `L${startLine}–${line}` : `L${line}`;
  return `${num}${baseSuffix}`;
}

/**
 * A thread's position label (e.g. `L7`, `L11 (base)`, `L23–24`, `was L9`,
 * `L7 at the new head`, `L24–25 at the new head` — docs/design.md §16
 * "行コメント" "配置" lists these exact forms), in either an inline card
 * (`headMatches` true, not outdated) or the tail block (outdated, or
 * `headMatches` false). Unlike stage 3's `describeComment`, this returns no
 * chip — a thread's card shows a `Pending` chip per COMMENT (only the
 * viewer's own pending ones), not once per thread, and stage 3's `reply`
 * chip is gone entirely now that a reply lives inside its thread's own card
 * rather than getting its own (docs/design.md §16, "スレッド").
 */
export function describeThreadPosition(thread: Thread, headMatches: boolean, t: T): string {
  return positionLabel(thread, headMatches, t);
}

/** Same label as {@link describeThreadPosition}, for a
 * {@link PendingThreadComment} (the viewer's own comment being EDITED —
 * `CommentEditor`'s header when `draft.commentId` names one) rather than
 * the thread it lives on directly — used instead of looking the thread back
 * up just to hand it to `describeThreadPosition`, since `pendingOf` already
 * carries every field `positionLabel` needs. */
export function describePendingPosition(pending: PendingThreadComment, headMatches: boolean, t: T): string {
  return positionLabel(pending, headMatches, t);
}

/**
 * The row `placed.inline` (`placeThreads`'s own output) has `threadId`
 * anchored to, or `null` when that thread isn't placed inline at all (tail-
 * placed, or simply not on the PR at all) — docs/design.md §20 "検索" 段階
 * 2a "b4": a search landing on an inline comment (`SplitDiff.tsx`'s own
 * `selection.anchor?.kind === 'thread'` branch) needs the thread's row to
 * unfold/expand whatever's hiding it and to find the `{ type: 'comments' }`
 * display item to scroll to — resolved FRESH from `SplitDiff.tsx`'s own
 * already-computed `placedThreads`, never from a row index recorded at
 * search time, so this can never disagree with what `insertComments`
 * actually rendered.
 */
export function rowOfInlineThread(inline: Map<number, LineThread[]>, threadId: string): number | null {
  for (const [row, threads] of inline) {
    if (threads.some((t) => t.id === threadId)) return row;
  }
  return null;
}

/**
 * Whether row `rowIndex` is currently invisible because of DECLARATION
 * folding (a collapsed unit's own `collapsed` field) or the `hideViewed`
 * toggle — the two mechanisms a thread's row can disappear into
 * (docs/design.md §16, "スレッド": a thread on such a row is hidden WITH
 * its region, same as the row itself, rather than forced open or moved
 * anywhere). Deliberately NOT the same question as "is this row folded into
 * a plain hunk GAP" (`hunks.ts`'s own `gap` items) — a thread's row stays
 * pinned out of THAT (`SplitDiff.tsx`'s `pinnedRows`), since a gap is just
 * "nothing interesting here", not a reviewer's own fold/hide choice.
 *
 * `SplitDiff.tsx` and `FileDiffSection.tsx` both call this — the ONE
 * shared, pure check that keeps their two independent placement
 * decisions (one inline, one in the tail) from ever disagreeing. It
 * deliberately ignores `SplitDiff.tsx`'s own transient "look inside a
 * folded unit" override (`declFolds`, private local state there, not
 * available to `FileDiffSection` at all): using only the SERVER-known
 * `collapsed` field is what lets both components compute the exact same
 * answer independently, at the cost of a narrow, rare imprecision (a
 * manually-expanded-but-still-`collapsed` unit's row reads as "folded"
 * here even while genuinely on screen) that a shared, deterministic
 * answer is worth more than.
 */
export function isRowFoldedOrHidden(
  decls: DeclEntry[] | null,
  hideViewed: boolean,
  rowIndex: number,
): boolean {
  if (!decls) return false;
  const unit = unitAtRow(decls, rowIndex);
  if (!unit) return false;
  return isHiddenByViewed(unit, hideViewed) || isFolded(unit, undefined);
}

/**
 * `isRowFoldedOrHidden` for a draft handed back from a peek card (docs/design.md §10 "カードが見えなくなったときの書きかけ"),
 * which must never be left on a row that is not drawn: it also reads what the reviewer's own temporary fold (`declFolds`,
 * the same `isFolded` `computeDisplayItems`' folded ranges come from) and an active "from viewed" display (which draws
 * no base-side comment, `lib/sinceViewed.ts`'s `applySinceViewed`) take off the screen. `sinceViewedActive` is the keys
 * of the units shown as "from viewed" (`activeSinceViewedKeys`; `''` is a file without declarations).
 * `SplitDiff` (inline) and `FileDiffSection` (tail) both ask this one function, so a handed-back draft is drawn in exactly
 * one of them. An ordinary draft keeps the plain predicate: its placement does not follow a manual fold.
 */
export function isRowGoneForReleasedDraft(
  decls: DeclEntry[] | null,
  hideViewed: boolean,
  declFolds: ReadonlyMap<string, FoldOverride> | undefined,
  sinceViewedActive: ReadonlySet<string>,
  rowIndex: number,
  side: DiffSide,
): boolean {
  if (!decls) return side === 'left' && sinceViewedActive.has('');
  const unit = unitAtRow(decls, rowIndex);
  if (!unit) return false;
  if (isHiddenByViewed(unit, hideViewed) || isFolded(unit, declFolds?.get(unit.key))) return true;
  return side === 'left' && sinceViewedActive.has(unit.key);
}

/**
 * The keys of the units drawn as "from viewed" (docs/design.md §6): a unit with something to show (`available`: the keys
 * the since-viewed response has), that is `since_viewed`, not switched back to "from base" (`vsBase`) and not folded. A
 * file without declarations is one unit, key `''`, when `fileUnit` says it has something to show. What `SplitDiff` builds
 * its `activeSinceViewedUnits` from, for the rows of a handed-back draft.
 */
export function activeSinceViewedKeys(
  decls: DeclEntry[] | null,
  available: ReadonlySet<string>,
  declFolds: ReadonlyMap<string, FoldOverride> | undefined,
  vsBase: (key: string) => boolean,
  fileUnit: boolean,
): Set<string> {
  const keys = new Set<string>();
  if (decls) {
    for (const d of decls) {
      if (!d.since_viewed || d.segments.length === 0 || !available.has(d.key) || vsBase(d.key) || isFolded(d, declFolds?.get(d.key))) continue;
      keys.add(d.key);
    }
  } else if (fileUnit && available.has('') && !vsBase('')) {
    keys.add('');
  }
  return keys;
}

/** The folded summary's `author: "first ~60 chars"` — the opening comment's
 * first line, quoted and ellipsized (docs/design.md §16 "スレッド"; also the Threads panel's second line, "Threads 区画と New の印"). */
export function quoteOf(body: string): string {
  const firstLine = body.split('\n', 1)[0] ?? '';
  const truncated = firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
  return `"${truncated}"`;
}
