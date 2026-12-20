// Pure helpers for the Conversation sidebar panel (`components/Sidebar/
// ConversationPanel.tsx`) — M4 段階 5, #41, docs/design.md §16
// "Conversation". Framework-free like every other `lib/*.ts` helper here,
// kept separate from the component so the label/tone/visibility rules are
// unit-testable on their own (this repo's vitest config only ever picks up
// `src/**/*.test.ts`, never a `.tsx` — see `store.test.ts`'s own note on
// why there's no component-test layer to lean on instead).

import { ApiError } from '../api/client';
import type { ConversationItem, ConversationReviewState, SessionKind, Thread } from '../api/types';
import type { T } from '../i18n';

/** Whether the sidebar even renders the Conversation panel at all —
 * PR sessions only (docs/design.md §16 "Conversation": "対象は PR セッション
 * のみ。`local_branch` では区画ごと出さない"). A plain wrapper around the
 * `kind.type` check every other PR-only feature in this app already makes
 * (`DiffView.tsx`'s `isPullRequestSession`, `HeaderBar.tsx`'s
 * `hasCommentsToggle`, …), pulled out here purely so it has the same
 * "hidden for local_branch" behavior tested as a plain function instead of
 * needing a rendered `SidebarPanels`. */
export function isConversationPanelVisible(kind: SessionKind): boolean {
  return kind.type === 'pull_request';
}

/** The short word a review's state shows as (docs/design.md §16
 * "Conversation", "区画": "レビューは状態を色つきの短い語で示す"). */
export function conversationReviewStateLabel(state: ConversationReviewState, t: T): string {
  switch (state) {
    case 'approved':
      return t('common.reviewState.approved');
    case 'changes_requested':
      return t('common.reviewState.changes_requested');
    case 'commented':
      return t('common.reviewState.commented');
    case 'dismissed':
      return t('common.reviewState.dismissed');
  }
}

/** Which color family a review's state label uses — `ReviewDialog`'s own
 * `--ok`/`--removed` for the two "this changed the PR's fate" states,
 * `default` (plain `--text`) for the two that didn't (docs/design.md §16
 * "Conversation": "Approved は `--ok` 系、Changes requested は `--removed`
 * 系、Commented / Dismissed は既定色"). */
export type ConversationReviewTone = 'ok' | 'removed' | 'default';

export function conversationReviewStateTone(state: ConversationReviewState): ConversationReviewTone {
  switch (state) {
    case 'approved':
      return 'ok';
    case 'changes_requested':
      return 'removed';
    case 'commented':
    case 'dismissed':
      return 'default';
  }
}

/** Whether a body (the PR description, or a review's own `body`) counts as
 * empty for display purposes — whitespace-only counts as empty, same as
 * the server's own `assemble_conversation` treats a `COMMENTED` review's
 * body (docs/design.md §16 "Conversation": "本文が空（空白のみ）の…"). Used
 * for the description's "No description provided." fallback; a review's
 * body (`APPROVED`/`CHANGES_REQUESTED`/`DISMISSED` and, since #1019, a
 * `COMMENTED` review too can reach here empty) simply renders no body line
 * at all when this is true, rather than its own placeholder text. */
export function isEmptyConversationBody(body: string): boolean {
  return body.trim() === '';
}

/** The attribute `CommentEditor`'s textarea carries, so the pop-out's Esc can tell it from the rest. */
export const COMMENT_EDITOR_ATTR = 'data-comment-editor';

/** Whether a key event's target is a thread reply / edit textarea (`CommentEditor`): its own Esc
 * closes the draft, so the Conversation pop-out leaves that Esc to it (Issue #1019). */
export function isCommentEditorTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.hasAttribute(COMMENT_EDITOR_ATTR);
}

/** One card of the Conversation list: the item and, for a review, the threads it started. */
export interface ConversationEntry {
  item: ConversationItem;
  threads: Thread[];
}

/** The items the Conversation panel shows, each review with the threads it started
 * (docs/design.md §16 "Conversation" "行コメントとスレッド（#1019）").
 *
 * A thread belongs to the review that sent its first comment (`comments[0].review_id`, the
 * `PRR_…` node id); the threads under one review keep `GET /threads` order. A `COMMENTED` review
 * with an empty body (the shape GitHub gives a review of only line comments or replies, and which
 * the server now keeps) shows only when it started at least one thread — a reply-only review has
 * nothing of its own to show, and while `threads` is not loaded (`null`/`undefined`) none of them
 * show, so the list does not flash them. Everything else (other states, a `COMMENTED` review with
 * a body, comments) always shows. The heading count is `conversationEntries(...).length`. */
export function conversationEntries(
  items: readonly ConversationItem[],
  threads: readonly Thread[] | null | undefined,
): ConversationEntry[] {
  const byReview = new Map<string, Thread[]>();
  for (const thread of threads ?? []) {
    const reviewId = thread.comments[0]?.review_id;
    if (!reviewId) continue;
    const list = byReview.get(reviewId);
    if (list) list.push(thread);
    else byReview.set(reviewId, [thread]);
  }
  const entries: ConversationEntry[] = [];
  for (const item of items) {
    if (item.type !== 'review') {
      entries.push({ item, threads: [] });
      continue;
    }
    const own = byReview.get(item.id) ?? [];
    if (item.state === 'commented' && isEmptyConversationBody(item.body) && own.length === 0) continue;
    entries.push({ item, threads: own });
  }
  return entries;
}

/** The `path:line` above a thread under a review. Unlike the Threads panel's `threadItemLabel`
 * (the file name only, no range) this is the full path, and a range reads `start–end` (as
 * `describeThreadPosition` writes it). A base-side line takes the `L` ahead of it that
 * `threadItemLabel` uses, the one place a bare number needs saying which side it is on
 * (`describeThreadPosition` says `(base)` after `L12` instead, but the line number here has no `L`
 * to hang it on). A file-level thread is the path alone. */
export function conversationThreadLabel(t: Thread): string {
  if (t.subject === 'file') return t.path;
  const line = t.line ?? t.original_line;
  // An outdated thread (no `line`) shows its original line alone, as the diff's `positionLabel` does.
  const start = t.line !== null && t.start_line !== null ? `${t.start_line}–` : '';
  return `${t.path}:${t.side === 'left' ? 'L' : ''}${start}${line}`;
}

/** The thread's default fold in the Conversation panel: one with a reply (two comments or more)
 * or a resolved one starts folded, a lone comment starts open. */
export function defaultConversationThreadFolded(thread: Pick<Thread, 'comments' | 'resolved'>): boolean {
  return thread.comments.length >= 2 || thread.resolved;
}

// -- 投稿欄 (M4 段階 5 段階 3, docs/design.md §16 "Conversation" "投稿欄") ----

/** Whether the composer's Submit button is enabled — blank (or
 * whitespace-only) text never submits, and neither does a second click
 * while the previous POST is still in flight (`sending`). Same shape as
 * `CommentEditor.tsx`'s own inline `canSubmit`, pulled out here so it's
 * unit-testable without mounting the composer. */
export function canSubmitConversationComment(body: string, sending: boolean): boolean {
  return !sending && body.trim().length > 0;
}

/** Whether a textarea keydown should submit the composer — ⌘+Enter on any
 * platform, Ctrl+Enter on any platform (docs/design.md §16 "投稿欄": "⌘/Ctrl
 * +Enter で送信"), same as `CommentEditor.tsx`'s own inline check — EXCEPT
 * while an IME is composing: some IMEs commit a conversion with Enter, and
 * that Enter can carry a stray `ctrlKey`/`metaKey` (or, on some
 * Safari/mobile IMEs, `isComposing` has already gone back to `false` by
 * the time `keydown` fires but `keyCode` still reports the IME-only `229`)
 * — either signal must block the submit, not just open a candidate window
 * on top of an unwanted post. Same two-signal check as
 * `lib/searchBar.ts`'s own `isImeEnter`. Takes the plain fields it needs
 * rather than a whole `KeyboardEvent`, so a test can call it without
 * `jsdom`. */
export function isConversationSubmitKeydown(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): boolean {
  if (e.isComposing === true || e.keyCode === 229) return false;
  return (e.ctrlKey || e.metaKey) && e.key === 'Enter';
}

/** The failure line shown under the composer when the POST fails
 * (docs/design.md §16 "投稿欄") — `err` is the mutation's raw `onError`
 * value, so this one function decides both the message and the wording: a
 * 422 `ApiError` is `crates/server/src/error.rs`'s mapping for
 * `Error::Github { status: 422 }` — GitHub itself refusing the comment —
 * so that gets "GitHub refused the comment: <message>" verbatim, same
 * convention as `lib/reviewDialog.ts`'s "GitHub refused the review: …"
 * line. Everything else (network, `401`, a `5xx`, …) isn't a GitHub
 * refusal in that sense, so it gets "Failed to post the comment:
 * <message>" instead. No toast either way, same reason as a failed review
 * submit: the composer (with the typed text still in it) is right there
 * to retry from. */
export function conversationPostErrorMessage(err: unknown, t: T): string {
  const message = err instanceof Error ? err.message : t('common.submissionFailed');
  return err instanceof ApiError && err.status === 422
    ? t('common.githubRefusedComment', { message })
    : t('sidebar.conversation.postFailed', { message });
}

/** The line shown under the edit box when updating your own item fails (Issue #43):
 * a 422 is GitHub refusing the edit, anything else is "Failed to update the comment/review: …". */
export function conversationEditErrorMessage(err: unknown, itemType: 'comment' | 'review', t: T): string {
  const message = err instanceof Error ? err.message : t('common.submissionFailed');
  return err instanceof ApiError && err.status === 422
    ? t('sidebar.conversation.editRefused', { message })
    : t(itemType === 'review' ? 'sidebar.conversation.updateReviewFailed' : 'sidebar.conversation.updateCommentFailed', { message });
}

/** The line shown under an item's header when deleting your own comment fails (Issue #232):
 * a 422 is GitHub refusing the delete, anything else is "Failed to delete the comment: …". */
export function conversationDeleteErrorMessage(err: unknown, t: T): string {
  const message = err instanceof Error ? err.message : t('common.requestFailed');
  return err instanceof ApiError && err.status === 422
    ? t('sidebar.conversation.deleteRefused', { message })
    : t('sidebar.conversation.deleteFailed', { message });
}

// -- ポップアウト (M4 段階 5 追補, docs/design.md §16 "Conversation"
// "ポップアウト") --------------------------------------------------------

/** Whether `ConversationDialog` should actually be showing, given the
 * store's own `conversationDialogOpen` flag and whether the session
 * currently selected is even a PR one. The pop-out button that sets
 * `conversationDialogOpen` only ever exists on a PR session's header
 * (`SidebarPanels.tsx`), but this is checked again here as a second line
 * of defense — a stale `true` left over from a PR session must never
 * render a dialog with nothing behind it once the reader has switched to
 * a `local_branch` session (or one whose `SessionInfo` hasn't loaded yet —
 * `isPullRequest` reads conservatively `false` until it has, same as
 * `SidebarPanels.tsx`'s own panel-visibility check). */
export function isConversationDialogVisible(open: boolean, isPullRequest: boolean): boolean {
  return open && isPullRequest;
}

/** Whether `items` (a `useConversation` read, fresh off the cache) already
 * contains the just-posted comment `id` (the POST's own response) — what
 * the scroll-to-comment effect (`ConversationPanel.tsx`) waits for before
 * it scrolls at all. Pulled out as its own function purely so the "does
 * this list have it yet" check reads plainly at the effect's own call
 * site and is unit-testable without mounting anything; the actual
 * scrolling itself needs real DOM geometry, which has no pure-function
 * form. */
export function hasConversationItem(items: ConversationItem[], id: string): boolean {
  return items.some((item) => item.id === id);
}
