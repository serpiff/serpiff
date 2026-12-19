// Pure rules of the Reviewers panel and its request dialog (Issue #840, docs/design.md §43).
// No React or DOM; `components/Sidebar/ReviewersPanel.tsx` and `RequestReviewersDialog.tsx` use them.

import { ApiError } from '../api/client';
import type { T } from '../i18n';
import type { Key } from '../i18n/en';
import type { Reviewer, ReviewerCandidate, ReviewersBody, ReviewerState } from '../api/types';

/** The header's `✓N ✕N ●N` (§43 「区画」): Approved / Changes requested / awaiting, a zero left out
 * (no entry at all when every one is 0). Commented has no count. */
export interface ReviewersCount {
  state: 'approved' | 'changes_requested' | 'awaiting';
  mark: string;
  count: number;
  /** The aria-label's sentence (`{n}` is the count). */
  label: Key;
}

export function reviewersCounts(rows: readonly Reviewer[]): ReviewersCount[] {
  const n = (state: ReviewerState) => rows.filter((r) => r.state === state).length;
  const all: ReviewersCount[] = [
    { state: 'approved', mark: '✓', count: n('approved'), label: 'sidebar.reviewers.count.approved' },
    { state: 'changes_requested', mark: '✕', count: n('changes_requested'), label: 'sidebar.reviewers.count.changes_requested' },
    { state: 'awaiting', mark: '●', count: n('awaiting'), label: 'sidebar.reviewers.count.awaiting' },
  ];
  return all.filter((c) => c.count > 0);
}

/** A row's state mark and label key (§43 「行」). `commented` has no text mark: the panel draws the
 * ringed speech bubble `ReviewCommentedIcon`. */
export const REVIEWER_STATE: Record<ReviewerState, { mark: string | null; label: Key }> = {
  awaiting: { mark: '●', label: 'sidebar.reviewers.state.awaiting' },
  approved: { mark: '✓', label: 'common.reviewState.approved' },
  changes_requested: { mark: '✕', label: 'common.reviewState.changes_requested' },
  commented: { mark: null, label: 'common.reviewState.commented' },
};

/** The name a row (and its buttons' aria-labels) shows: the login (a Team's `org/slug`). A Team the
 * viewer cannot see has no login. */
export function reviewerName(r: Pick<Reviewer, 'kind' | 'login'>, t: T): string {
  return r.kind === 'hidden_team' && r.login === '' ? t('sidebar.reviewers.hiddenTeam') : r.login;
}

/** The identity of a row, for React keys and for "this row is running". Hidden Teams can repeat a
 * login (`""` for every invisible one), so the position is mixed in for them. */
export function reviewerRowKey(r: Pick<Reviewer, 'kind' | 'login'>, index: number): string {
  return r.kind === 'hidden_team' ? `hidden_team:${index}:${r.login}` : `${r.kind}:${r.login.toLowerCase()}`;
}

/** The `×` / `↻` the row carries (§43 「操作」), or null. Never for a Bot or a hidden Team, and no
 * re-request of oneself. The panel hides both when the viewer cannot request. */
export function reviewerAction(r: Reviewer): 'remove' | 're-request' | null {
  if (r.kind === 'bot' || r.kind === 'hidden_team') return null;
  if (r.state === 'awaiting') return 'remove';
  return r.is_viewer ? null : 're-request';
}

/** The `POST` / `DELETE` body for one row (a Team's login already is `org/slug`). */
export function reviewerBody(r: Pick<Reviewer, 'kind' | 'login'>): ReviewersBody {
  return r.kind === 'team' ? { users: [], teams: [r.login] } : { users: [r.login], teams: [] };
}

/** The body for a set of picked candidates. */
export function candidatesBody(picked: readonly ReviewerCandidate[]): ReviewersBody {
  return {
    users: picked.filter((c) => c.kind === 'user').map((c) => c.login),
    teams: picked.filter((c) => c.kind === 'team').map((c) => c.login),
  };
}

export function candidateKey(c: Pick<ReviewerCandidate, 'kind' | 'login'>): string {
  return `${c.kind}:${c.login.toLowerCase()}`;
}

/** The suggestions' note under a name (`Suggestions`, §43): why GitHub offered the person. */
export function suggestedReasonText(reason: ReviewerCandidate['suggested_reason'], t: T): string | null {
  switch (reason) {
    case 'author':
      return t('sidebar.reviewers.reasonAuthor');
    case 'commenter':
      return t('sidebar.reviewers.reasonCommenter');
    case 'both':
      return t('sidebar.reviewers.reasonBoth');
    default:
      return null;
  }
}

/** The candidates the dialog lists: the server already leaves out the author and the people and
 * Teams with a pending request, this keeps the dialog in step with the panel's own rows. */
export function visibleCandidates(
  items: readonly ReviewerCandidate[],
  authorLogin: string | null,
  rows: readonly Reviewer[],
): ReviewerCandidate[] {
  const author = authorLogin?.toLowerCase();
  const awaiting = new Set(rows.filter((r) => r.state === 'awaiting').map((r) => r.login.toLowerCase()));
  return items.filter((c) => {
    const login = c.login.toLowerCase();
    return !(c.kind === 'user' && login === author) && !awaiting.has(login);
  });
}

/** A failed POST / DELETE (§43 「サーバー」): 422 is GitHub's refusal, the rest a plain failure. */
export function reviewRequestErrorText(error: unknown, t: T): string {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof ApiError && error.status === 422
    ? t('sidebar.reviewers.refused', { message })
    : t('sidebar.reviewers.requestFailed', { message });
}

/** What the dialog says when GitHub left some of the picks out (§43 「依頼を足すダイアログ」). */
export function notAddedText(notAdded: readonly string[], t: T): string {
  return t('sidebar.reviewers.notAdded', { names: notAdded.join(t('common.listSeparator')) });
}
