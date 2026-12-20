// A reply / edit draft whose target is gone (docs/design.md §16 "送り先が消えた下書き", Issue #1580): the editor has no thread card
// to sit in, yet its text keeps blocking every other draft (`keepDraft`), so it is drawn somewhere else. Pure judgements only;
// the places that draw it (`FileDiffSection`, `DiffView`, `ConversationPanel`) call these.

import type { DiffSide, Thread } from '../api/types';

/** What the draft was for: `reply` to a thread, or `edit` of a comment. */
export type LostDraftKind = 'reply' | 'edit';

/** The part of a draft the judgement reads. */
export interface DraftTarget {
  replyToThreadId: string | null;
  commentId: string | null;
}

/**
 * Whether the draft's thread (a reply) or comment (an edit) is missing from `threads` — the data of the last SUCCESSFUL read of the
 * threads (`useThreads().data`, which a refetch in flight or a failed one leaves as it was). `undefined` (not read yet, or no threads
 * for this screen) judges nothing, and a new comment is never lost (it has no target). Not gated by fetching or errors on purpose: once
 * the target is known to be gone, a refetch must not take the editor away again.
 */
export function lostDraftKind(draft: DraftTarget | null | undefined, threads: readonly Thread[] | undefined): LostDraftKind | null {
  if (!draft || !threads) return null;
  if (draft.replyToThreadId !== null) return threads.some((t) => t.id === draft.replyToThreadId) ? null : 'reply';
  if (draft.commentId !== null) {
    const id = draft.commentId;
    return threads.some((t) => t.comments.some((c) => c.id === id)) ? null : 'edit';
  }
  return null;
}

/** What a store draft is rewritten to when its thread has moved (`rehomeCommentDraft`). */
export interface DraftHome {
  path: string;
  /** Only for a line draft whose thread is a line thread. */
  side?: DiffSide;
  line?: number;
}

/**
 * Where the draft of a reply / edit has to be written to follow its thread: GitHub moves a thread to the new path when a push renames
 * its file, while the draft keeps the path it was started with, and everything that matches a draft by `path` (the file's rows, the
 * search, the card tabs, the review dialog) would miss it. `null` when the thread is not there or the draft is already where it is.
 * A line draft takes the thread's side and line as well (`line ?? original_line`, as `openReplyDraft` opens it).
 */
export function draftHomeOf(
  draft: DraftTarget & { path: string; subject: 'line' | 'file' },
  threads: readonly Thread[] | undefined,
): DraftHome | null {
  if (!threads) return null;
  const target =
    draft.replyToThreadId !== null
      ? threads.find((t) => t.id === draft.replyToThreadId)
      : draft.commentId !== null
        ? threads.find((t) => t.comments.some((c) => c.id === draft.commentId))
        : undefined;
  if (!target || target.path === draft.path) return null;
  if (draft.subject === 'line' && target.subject === 'line') {
    const line = target.line ?? target.original_line;
    if (line !== null) return { path: target.path, side: target.side, line };
  }
  return { path: target.path };
}

/**
 * Which draft, if any, the end of the whole diff has to draw (the file of the draft is not in the diff: it was removed, or the
 * diff has no file at all). `threads` / `filePaths` are `undefined` / `null` until read: nothing is known then. The kind picks the note:
 * the thread / comment is gone too (`reply` / `edit`), else the file only (`file`: a new draft, or a reply / edit whose thread is still
 * there). A thread still there whose card the Threads panel draws (`panelDrawn`) is that card's: it holds the editor.
 */
export function endOfDiffDraft(args: {
  draftPath: string | null;
  draft: DraftTarget;
  threads: readonly Thread[] | undefined;
  filePaths: ReadonlySet<string> | null;
  panelDrawn: (threadId: string) => boolean;
}): LostDraftKind | 'file' | null {
  const { draftPath, draft, threads, filePaths, panelDrawn } = args;
  if (draftPath === null || filePaths === null || filePaths.has(draftPath)) return null;
  const lost = lostDraftKind(draft, threads);
  if (lost !== null) return lost;
  const thread =
    draft.replyToThreadId !== null
      ? threads?.find((t) => t.id === draft.replyToThreadId)
      : draft.commentId !== null
        ? threads?.find((t) => t.comments.some((c) => c.id === draft.commentId))
        : undefined;
  return thread !== undefined && panelDrawn(thread.id) ? null : 'file';
}
