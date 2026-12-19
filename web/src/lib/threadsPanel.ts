// Pure helpers for the sidebar's Threads panel and the New mark (Issue #807,
// docs/design.md §16 "Threads 区画と New の印"): which comments and threads are
// New (other people's, published after the viewer's last submitted review), the
// panel's filter and counts, its order, an item's labels, where a jump lands, and
// the next / previous New thread. Framework-free like every other `lib/*.ts`.

import type { LineThread, Thread, ThreadComment } from '../api/types';
import type { T } from '../i18n';
import { quoteOf } from './comments';
import { relativeTime } from './relativeTime';

/** The attribute that marks a Threads panel item with its thread id (the key jump scrolls to it and
 * focuses it, Issue #818). */
export const THREAD_ITEM_ATTR = 'data-thread-item';

export type ThreadsFilter = 'new' | 'unresolved' | 'all';

/** Milliseconds of an ISO timestamp, `null` when absent or unparseable. */
function timeOf(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? null : t;
}

/** A New comment: someone else's, published (not pending), after `boundary` (the viewer's last
 * submitted review, `ThreadsInfo.last_review_at`). With no boundary nothing is New. Compared as
 * instants, not strings (GitHub's offsets may differ). */
export function isNewComment(c: ThreadComment, boundary: string | null): boolean {
  if (c.mine || c.pending) return false;
  const edge = timeOf(boundary);
  const at = timeOf(c.published_at);
  return edge !== null && at !== null && at > edge;
}

/** How many of the thread's comments are New. */
export function newCommentCount(t: Pick<Thread, 'comments'>, boundary: string | null): number {
  return t.comments.filter((c) => isNewComment(c, boundary)).length;
}

/** A thread with at least one New comment (resolved and outdated ones count too). */
export function isNewThread(t: Pick<Thread, 'comments'>, boundary: string | null): boolean {
  return t.comments.some((c) => isNewComment(c, boundary));
}

/** `New` when there is a boundary, else `Unresolved`. */
export function defaultThreadsFilter(boundary: string | null): ThreadsFilter {
  return boundary !== null ? 'new' : 'unresolved';
}

export function matchesThreadsFilter(t: Thread, filter: ThreadsFilter, boundary: string | null): boolean {
  if (filter === 'new') return isNewThread(t, boundary);
  if (filter === 'unresolved') return !t.resolved;
  return true;
}

export function filterThreads(threads: readonly Thread[], filter: ThreadsFilter, boundary: string | null): Thread[] {
  return threads.filter((t) => matchesThreadsFilter(t, filter, boundary));
}

export interface ThreadsCounts {
  new: number;
  unresolved: number;
  all: number;
}

export function threadsCounts(threads: readonly Thread[], boundary: string | null): ThreadsCounts {
  return {
    new: threads.filter((t) => isNewThread(t, boundary)).length,
    unresolved: threads.filter((t) => !t.resolved).length,
    all: threads.length,
  };
}

/** The panel's order: the diff's file order (`paths`, from `flattenFiles(buildFileTree(files))`),
 * then within a file the file-level threads (Issue #801, like the "File comments" section sits above
 * the hunks) in the order given, then line; a path the list lacks goes last, by path. */
export function sortThreads(threads: readonly Thread[], paths: readonly string[]): Thread[] {
  const rank = new Map(paths.map((p, i) => [p, i] as const));
  const keyed = threads.map((t, i) => ({ t, i, rank: rank.get(t.path) ?? Infinity, line: t.subject === 'file' ? -Infinity : (t.line ?? t.original_line) }));
  keyed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
    if (a.rank === Infinity && a.t.path !== b.t.path) return a.t.path < b.t.path ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.i - b.i;
  });
  return keyed.map((k) => k.t);
}

/** The line shown for a line thread: the range's end; an outdated one with no `line` shows
 * `original_line`. A file-level thread has no line, so it is not accepted here (type-level). */
export function threadLine(t: Pick<LineThread, 'line' | 'original_line'>): number {
  return t.line ?? t.original_line;
}

/** The item's `<file name>:<line>` (the base side reads `L12`), like `questionItemLabel`; just the
 * file name for a file-level thread (its `File` mark says what it is). */
export function threadItemLabel(t: Thread): string {
  const name = t.path.slice(t.path.lastIndexOf('/') + 1);
  if (t.subject === 'file') return name;
  return `${name}:${t.side === 'left' ? 'L' : ''}${threadLine(t)}`;
}

/** A thread on a path the diff does not have: there is nowhere in the diff to go, so the panel
 * opens the card itself (Issue #818, §16 "ジャンプ"). GitHub moves a thread to the new path when it
 * sees a rename, so in practice this is a file the PR added and later deleted (docs/github-api.md
 * §15); a renamed file's old path is still not moved to the new one here. `files` is the paths of `useFiles`; `null` while they have
 * not loaded, when nothing is known to be missing. */
export function isThreadOffDiff(t: Pick<Thread, 'path'>, files: ReadonlySet<string> | null): boolean {
  return files !== null && !files.has(t.path);
}

/** The item's `title`. */
export function threadItemTitle(t: Thread, offDiff: boolean, tr: T): string {
  if (offDiff) return tr('sidebar.threads.itemNotInDiff');
  if (t.subject === 'file') return tr('common.goTo', { target: t.path });
  return tr('common.goTo', { target: `${t.path}:${threadLine(t)}` });
}

export interface ThreadItemPreview {
  /** `<login>: "<start of the body>"`, of the last comment. */
  text: string;
  /** Relative time: `published_at` when the last comment is New, else `created_at`. */
  time: string;
}

/** The item's second line, from the thread's last comment. */
export function threadItemPreview(t: Pick<Thread, 'comments'>, boundary: string | null, tr: T, now: Date = new Date()): ThreadItemPreview {
  const last = t.comments[t.comments.length - 1];
  if (!last) return { text: '', time: '' };
  const at = isNewComment(last, boundary) && last.published_at ? last.published_at : last.created_at;
  return { text: `${last.author.login}: ${quoteOf(last.body)}`, time: relativeTime(at, tr, now) };
}

/** Where a jump lands: the first New comment, else the first comment. */
export function jumpTargetComment(t: Pick<Thread, 'comments'>, boundary: string | null): ThreadComment | null {
  return t.comments.find((c) => isNewComment(c, boundary)) ?? t.comments[0] ?? null;
}

/** Whether the thread's card has a reply or edit editor open (`commentDraft`): such a card stays
 * open, so the draft does not disappear (like the diff's forced card). */
export function threadHasEditor(t: Pick<Thread, 'id' | 'comments'>, draft: { commentId: string | null; replyToThreadId: string | null } | null): boolean {
  if (!draft) return false;
  if (draft.replyToThreadId === t.id) return true;
  return draft.commentId !== null && t.comments.some((c) => c.id === draft.commentId);
}

/** The next (`dir` 1) or previous (-1) New thread of `sorted` (the panel's order) from the thread
 * `fromId`, wrapping at the ends. With no start (or one not in the list), the first / last. `null`
 * when no thread is New. */
export function adjacentNewThread(sorted: readonly Thread[], boundary: string | null, fromId: string | null, dir: 1 | -1): Thread | null {
  const news = sorted.filter((t) => isNewThread(t, boundary));
  if (news.length === 0) return null;
  const from = fromId === null ? -1 : sorted.findIndex((t) => t.id === fromId);
  if (from < 0) return dir === 1 ? news[0]! : news[news.length - 1]!;
  if (dir === 1) return sorted.slice(from + 1).find((t) => isNewThread(t, boundary)) ?? news[0]!;
  return sorted.slice(0, from).reverse().find((t) => isNewThread(t, boundary)) ?? news[news.length - 1]!;
}

/** The note for a filter with no thread. */
export function threadsEmptyText(filter: ThreadsFilter, boundary: string | null, tr: T, now: Date = new Date()): string {
  if (filter === 'new') {
    return boundary === null
      ? tr('sidebar.threads.emptyNoReview')
      : tr('sidebar.threads.emptyNoNew', { time: relativeTime(boundary, tr, now) });
  }
  return filter === 'unresolved' ? tr('sidebar.threads.emptyUnresolved') : tr('sidebar.threads.emptyAll');
}
