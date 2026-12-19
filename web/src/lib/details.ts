// Pure helpers of the Details panel (Issue #1055, docs/design.md §54): the wording of a failed change, the
// `not_added` line (§43's, shared), a label's colour and a milestone's due date.

import { ApiError } from '../api/client';
import type { DetailsDevelopmentIssue, DetailsInfo, DetailsMilestone, LockReason, ProjectColor } from '../api/types';
import type { T } from '../i18n';
import { notAddedText } from './reviewers';

export { notAddedText };

/** A failed change (§54 「変更」): 422 is GitHub's refusal, the rest a plain failure. */
export function detailsErrorText(error: unknown, t: T): string {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof ApiError && error.status === 422
    ? t('sidebar.details.refused', { message })
    : t('sidebar.details.updateFailed', { message });
}

/** A label's CSS colour: `color` is six hex digits without the `#`; anything else falls back to grey. */
export function labelColor(color: string): string {
  return /^[0-9a-fA-F]{6}$/.test(color) ? `#${color}` : '#888888';
}

/** The date part of a milestone's `due_on` (`2026-12-01T00:00:00Z` -> `2026-12-01`), taken as written so the
 * viewer's time zone cannot move the day. */
export function dueDate(milestone: Pick<DetailsMilestone, 'due_on'>): string | null {
  return milestone.due_on ? milestone.due_on.slice(0, 10) : null;
}

/** The tooltip of a milestone: its due date, if any. */
export function milestoneTitle(milestone: DetailsMilestone, t: T): string | undefined {
  const date = dueDate(milestone);
  return date ? t('sidebar.details.due', { date }) : undefined;
}

/** Whether `login` is already an assignee (GitHub logins are case-insensitive). */
export function isAssigned(details: Pick<DetailsInfo, 'assignees'> | undefined, login: string): boolean {
  const l = login.toLowerCase();
  return details?.assignees.some((a) => a.login.toLowerCase() === l) ?? false;
}

/** The command that adds the scopes the Details sections need to the `gh` login: one command for both, since
 * every `refresh` asks for a browser sign-in (§55, §56「token のスコープ」). */
export const DETAILS_SCOPE_COMMAND = 'gh auth refresh -s project,notifications';

/** A 403 `code: "project_scope"` (§55): the write needs the token's project scope. Other 401 / 403 are not it. */
export function isProjectScopeError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 403 && error.code === 'project_scope';
}

/** A 403 `code: "notifications_scope"` (§56): changing the subscription needs the token's notifications scope. */
export function isNotificationsScopeError(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 403 && error.code === 'notifications_scope';
}

/** Where the token of a scope error comes from: `env` is `GITHUB_TOKEN`, anything else the `gh` login. */
export function scopeTokenSource(error: ApiError): 'gh' | 'env' {
  return error.tokenSource === 'env' ? 'env' : 'gh';
}

/** The CSS variable of a GitHub option colour name (§55; the two with no token of their own are in `index.css`). */
export function projectColorVar(color: ProjectColor | string): string {
  switch (color) {
    case 'BLUE':
      return 'var(--info)';
    case 'GREEN':
      return 'var(--ok)';
    case 'YELLOW':
      return 'var(--changed)';
    case 'ORANGE':
      return 'var(--project-orange)';
    case 'RED':
      return 'var(--danger)';
    case 'PINK':
      return 'var(--project-pink)';
    case 'PURPLE':
      return 'var(--merged)';
    default:
      return 'var(--text-faint)'; // GRAY and anything GitHub adds later
  }
}

/** The CSS variable of a Development row's icon (§56): open green, closed-as-completed purple, not planned and
 * duplicate grey. A closed Issue with no reason (an old Issue, a reason GitHub adds later) is purple, like GitHub. */
export function developmentIssueColor(issue: Pick<DetailsDevelopmentIssue, 'state' | 'state_reason'>): string {
  if (issue.state === 'open') return 'var(--ok)';
  return issue.state_reason === 'not_planned' || issue.state_reason === 'duplicate' ? 'var(--text-faint)' : 'var(--merged)';
}

/** The Development row's icon: open, closed as completed (also a closed Issue with no reason, like the colour),
 * or skipped (not planned, duplicate). */
export function developmentIssueIcon(issue: Pick<DetailsDevelopmentIssue, 'state' | 'state_reason'>): 'open' | 'completed' | 'skipped' {
  if (issue.state === 'open') return 'open';
  return issue.state_reason === 'not_planned' || issue.state_reason === 'duplicate' ? 'skipped' : 'completed';
}

/** A Development row's label: `#N title`, with `<owner>/<repo>` in front when the Issue is in another repository than the pull request's (`prRepo`, from the server; case does not matter). */
export function developmentIssueLabel(issue: DetailsDevelopmentIssue, prRepo: string): string {
  const same = issue.repo.toLowerCase() === prRepo.toLowerCase();
  return `${same ? '' : issue.repo}#${issue.number} ${issue.title}`;
}

export const LOCK_REASONS: readonly LockReason[] = ['off_topic', 'too_heated', 'resolved', 'spam'];

/** GitHub's own swatches for a new label's colour (§54 「ラベルを作る」), six hex digits without `#`. */
export const LABEL_SWATCHES = [
  'b60205', 'd93f0b', 'fbca04', '0e8a16', '006b75', '1d76db', '0052cc', '5319e7',
  'e99695', 'f9d0c4', 'fef2c0', 'c2e0c6', 'bfdadc', 'c5def5', 'bfd4f2', 'd4c5f9',
] as const;

/** A random swatch, never `previous` (so labels made one after another do not share a colour). Reads `Math.random`
 * at call time, so a test can replace it. */
export function nextLabelColor(previous?: string): string {
  const pool = LABEL_SWATCHES.filter((c) => c !== previous);
  return pool[Math.min(pool.length - 1, Math.floor(Math.random() * pool.length))];
}
