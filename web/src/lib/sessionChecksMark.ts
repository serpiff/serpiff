// The Checks mark of a session list row (Issue #1152, docs/design.md §29 "セッション一覧の印").

import type { SessionRecord } from '../api/types';

export type SessionChecksMark = 'failing' | 'pending' | 'success';

/** The state the row's Checks mark shows, or `null` for no mark: only an open (or not yet read) PR
 * session whose result was read for the current head, and only the three strong states (neutral
 * and not-read stay quiet). Merged / closed PRs, `local_branch` rows get none (a Develop-mode PR session is still a row of this list). */
export function sessionChecksMark(
  session: Pick<SessionRecord, 'kind' | 'pr_state' | 'head_sha' | 'checks_state' | 'checks_sha'>,
): SessionChecksMark | null {
  if (session.kind.type !== 'pull_request') return null;
  if (session.pr_state === 'merged' || session.pr_state === 'closed') return null;
  if (session.checks_sha === null || session.checks_sha !== session.head_sha) return null;
  const s = session.checks_state;
  return s === 'failing' || s === 'pending' || s === 'success' ? s : null;
}

/** The Checks mark of a Develop list row's session (Issue #1152, docs/design.md §29 "Develop の一覧"), or
 * `null` for no mark. An adopted pull request's session is the same as Review's ([`sessionChecksMark`]); a
 * branch's: the stored result is for the commit of its PR's head (`branch_pr.head_sha`, not the branch's own
 * `head_sha`) and the PR is open or draft. Only the three strong states show. The caller leaves the mark
 * out where the row shows no PR badge. */
export function developChecksMark(
  session: Pick<SessionRecord, 'kind' | 'pr_state' | 'head_sha' | 'checks_state' | 'checks_sha' | 'branch_pr'>,
): SessionChecksMark | null {
  if (session.kind.type === 'pull_request') return sessionChecksMark(session);
  const pr = session.branch_pr;
  if (pr === null || (pr.state !== 'open' && pr.state !== 'draft')) return null;
  if (pr.head_sha === null || session.checks_sha !== pr.head_sha) return null;
  const s = session.checks_state;
  return s === 'failing' || s === 'pending' || s === 'success' ? s : null;
}
