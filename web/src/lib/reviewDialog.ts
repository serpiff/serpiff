// Pure decision logic for `ReviewDialog` (docs/design.md §16 "レビュー送信"):
// which info lines to show, whether Submit is enabled, the textarea's
// placeholder, and the default kind — kept here, not inline in the
// component, so all four are unit-testable without mounting anything. The
// component only renders what these return.

import type { ReviewEvent, ReviewInfo } from '../api/types';
import type { T } from '../i18n';

export type InfoLineTone = 'ok' | 'warn' | 'danger' | 'info' | 'muted';

export interface InfoLine {
  tone: InfoLineTone;
  text: string;
}

/** This session's local Viewed progress, as the dialog's own "K of N files
 * viewed" line needs it — computed by the caller from `useFiles`, the same
 * source `DiffView`'s own header progress reads. */
export interface ReviewProgress {
  viewed: number;
  total: number;
}

/** The pending list's state as the info lines need it: still being read, the
 * read failed, or the number of comments it lists. */
export type PendingListState = 'loading' | 'failed' | number;

/** Whether the "You have a pending review on GitHub with N comments" line is
 * left out because the list says it: while the list is loading (so the line
 * doesn't flash up and vanish), or when the list's count is the same as the
 * review's. A failed read, an empty list, and a different count (the review
 * holds something the list can't show) keep it. */
export function pendingNoteHidden(list: PendingListState, commentCount: number): boolean {
  if (list === 'loading') return true;
  if (list === 'failed') return false;
  return list > 0 && list === commentCount;
}

/**
 * The dialog's info lines, top to bottom, per docs/design.md §16's
 * "案内行" order:
 *
 * 1. Still loading (`loading`): just a muted spinner line — nothing else is
 *    known yet.
 * 2. The `GET` itself failed (`error` set, or `info` still `null` once
 *    loading has finished): a single danger line with the message verbatim
 *    (a generic fallback if `error` is somehow empty) — Submit stays
 *    disabled by `canSubmit` below regardless, since `info` is `null`.
 * 3. Otherwise, `info` is loaded: head mismatch (danger, if any) → viewed
 *    progress (ok/warn) → a pending review on GitHub (info, if any) → an
 *    unsaved line comment (warn, if any — M4 段階 3b, docs/design.md §16
 *    "行コメント") → "own pull request" (muted, if true) → a just-failed
 *    `POST` (`submitError`, danger, if any) — the dialog stays open for
 *    this last one; it's appended, not a replacement for the lines above it.
 */
export function infoLines(params: {
  loading: boolean;
  error: string | null;
  info: ReviewInfo | null;
  progress: ReviewProgress;
  submitError: string | null;
  /** M4 段階 3b: where a comment editor (a fresh draft or an edit) with
   * non-empty text was open at the moment this dialog opened — e.g.
   * `"internal/store/memory.go L8"` — or `null`/omitted when there was
   * none. The caller (`ReviewDialog`) checks `store.ts`'s `commentDraft`
   * once, on open, not live (the warning shouldn't flicker as the reader
   * keeps typing while the dialog sits open). */
  unsavedCommentLocation?: string | null;
  /** Issue #767: the dialog's own "Pending comments" list, which already says
   * how many there are — `'loading'` (its read is in flight: the count-only
   * line below stays out of the way rather than flash), `'failed'`, or how many
   * comments it lists. See {@link pendingNoteHidden}. */
  pendingList?: PendingListState;
  t: T;
}): InfoLine[] {
  const { loading, error, info, progress, submitError, unsavedCommentLocation = null, pendingList = 'failed', t } = params;

  if (loading) {
    return [{ tone: 'muted', text: t('common.checkingPullRequest') }];
  }
  if (info === null) {
    return [{ tone: 'danger', text: error ?? t('review.loadFailed') }];
  }

  const lines: InfoLine[] = [];
  if (!info.head_matches) {
    lines.push({
      tone: 'danger',
      text: t('review.headMoved'),
    });
  }
  lines.push(
    progress.viewed === progress.total
      ? { tone: 'ok', text: t('review.allViewed', { n: progress.total }) }
      : { tone: 'warn', text: t('review.someViewed', { viewed: progress.viewed, total: progress.total }) },
  );
  if (info.pending && !pendingNoteHidden(pendingList, info.pending.comment_count)) {
    lines.push({
      tone: 'info',
      text: t('review.pendingNote', { n: info.pending.comment_count }),
    });
  }
  if (unsavedCommentLocation !== null) {
    lines.push({
      tone: 'warn',
      text: t('review.unsaved', { location: unsavedCommentLocation }),
    });
  }
  if (info.own_pull_request) {
    lines.push({
      tone: 'muted',
      text: t('review.own'),
    });
  }
  if (submitError !== null) {
    lines.push({ tone: 'danger', text: t('review.refused', { message: submitError }) });
  }
  return lines;
}

/**
 * Whether Submit is enabled: `info` loaded, the head still matches,
 * nothing in flight, and — for anything but Approve — a non-empty body
 * (Approve's is optional; GitHub itself rejects a body-less Comment/Request
 * changes, docs/design.md §16 "レビュー送信") UNLESS there's already a
 * pending line comment to submit alongside it (M4 段階 3b: "本文無しの
 * submit — pending にインラインコメントがあれば REQUEST_CHANGES も COMMENT
 * も本文無しで通る", docs/github-api.md 表 2 — GitHub itself relaxes the
 * body requirement in that case, so this app's own stricter rule relaxes
 * with it).
 */
export function canSubmit(params: {
  info: ReviewInfo | null;
  submitting: boolean;
  event: ReviewEvent;
  body: string;
}): boolean {
  const { info, submitting, event, body } = params;
  if (info === null || submitting) return false;
  if (!info.head_matches) return false;
  if (event === 'approve') return true;
  const hasPendingComments = (info.pending?.comment_count ?? 0) > 0;
  return hasPendingComments || body.trim().length > 0;
}

/** The textarea's placeholder for `event` — carries the optional/required
 * distinction instead of a separate info line (docs/design.md §16, the mock
 * decision: "任意 / 必須は別の行で出さずプレースホルダーに"). M4 段階 3b:
 * when there's a pending line comment to submit, Comment/Request changes'
 * own "required" wording softens to "optional — N line comments will be
 * submitted" — matching {@link canSubmit}'s own relaxed rule. `0` behaves
 * exactly as before line comments existed. */
export function placeholderFor(event: ReviewEvent, pendingCommentCount: number, t: T): string {
  const n = pendingCommentCount;
  switch (event) {
    case 'approve':
      return t('review.placeholder.approve');
    case 'comment':
      return n > 0 ? t('review.placeholder.commentOptional', { n }) : t('review.placeholder.commentRequired');
    case 'request_changes':
      return n > 0 ? t('review.placeholder.changesOptional', { n }) : t('review.placeholder.changesRequired');
  }
}

/** The kind the dialog opens with: always Comment — GitHub's own default,
 * and the one kind that is never disabled (Approve / Request changes are
 * refused on the reviewer's own pull request). A fixed default also means
 * the selection never jumps once `own_pull_request` arrives (an earlier
 * `'approve'` default visibly hopped to Comment on one's own PR, user
 * feedback 2026-09-21). Takes `info` so a later rule can still depend on it. */
export function defaultKind(_info: ReviewInfo | null): ReviewEvent {
  return 'comment';
}
