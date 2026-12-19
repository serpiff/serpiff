// The conflict mark of a Develop list row (Issue #1202, docs/design.md §59 "コンフリクトの印").

import type { SessionRecord } from '../api/types';

/** Whether a Develop list row's session shows the conflict mark: the stored `conflict_state` is
 * `conflicting` and was read for the current head of the PR (`pull_request`: `head_sha`; `local_branch`:
 * `branch_pr.head_sha`, with the PR open or draft). Not for a non-Develop session, a merged / closed PR, or no PR.
 * The caller leaves the mark out where the row shows no PR badge. */
export function developConflictMark(
  session: Pick<SessionRecord, 'kind' | 'develop' | 'pr_state' | 'head_sha' | 'conflict_state' | 'conflict_sha' | 'branch_pr'>,
): boolean {
  if (!session.develop) return false;
  if (session.conflict_state !== 'conflicting' || session.conflict_sha === null) return false;
  if (session.kind.type === 'pull_request') {
    if (session.pr_state === 'merged' || session.pr_state === 'closed') return false;
    return session.conflict_sha === session.head_sha;
  }
  const pr = session.branch_pr;
  if (pr === null || (pr.state !== 'open' && pr.state !== 'draft')) return false;
  return pr.head_sha !== null && session.conflict_sha === pr.head_sha;
}
