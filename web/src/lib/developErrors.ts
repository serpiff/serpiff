// What a failed `POST develop` says (docs/design.md §59 「作成」「作成を裏で進める」): one mapping from the error to the line,
// shared by the New worktree dialog (which waits for `Open`) and the background creation's toast.

import { ApiError } from '../api/client';
import type { SessionRecord } from '../api/types';
import type { T } from '../i18n';
import { errorMarkText } from './errorMark';
import type { ErrorMark } from './errorMark';

/** The error of a `#<number>` input the server refused (§59 「`Branch` の判定」): a fork, a closed PR, no such PR. */
export function prErrorMark(err: ApiError, isPr: boolean): ErrorMark | null {
  if (err.code === 'fork_pull_request') return { key: 'develop.error.forkPullRequest' };
  if (err.code === 'pull_request_closed') return { key: 'develop.error.pullRequestClosed' };
  if (isPr && err.status === 404 && err.code === 'pull_request_not_found') return { key: 'develop.error.pullRequestNotFound' };
  return null;
}

/** Whether the session with an id is a Develop one, by the sessions list (an id not in it, or no list yet, is not). The one way
 * the web tells them apart where the server's `existing_session_id` does not (§59). */
export function isDevelopSessionIn(sessions: SessionRecord[] | undefined): (id: number) => boolean {
  return (id) => sessions?.find((x) => x.id === id)?.develop === true;
}

/** What `developCreateErrorMark` needs to word an error. */
export interface DevelopErrorContext {
  /** The input was `#<number>`. */
  isPr: boolean;
  /** The branch for `branch_exists`. */
  branch: string;
  /** The path for a `path_exists` that carries no `display_path` of its own. */
  path: string;
  /** Whether the session with this id is a Develop one (the sessions list's `develop`); absent or unknown counts as Review. */
  isDevelopSession?: (id: number) => boolean;
  t: T;
}

/** The line for a branch that has a session already (`existing_session_id`, the 409's or the answer's): the server does not say
 * whether it is in Review or Develop (a Develop row whose directory was removed stays), so the sessions list tells (§59). */
export function existingSessionErrorMark(id: number, isDevelopSession: ((id: number) => boolean) | undefined): ErrorMark {
  return { key: isDevelopSession?.(id) === true ? 'develop.error.sessionInDevelop' : 'develop.error.sessionInReview' };
}

/** The line for a failed creation (`POST develop`). */
export function developCreateErrorMark(err: unknown, ctx: DevelopErrorContext): ErrorMark {
  if (err instanceof ApiError) {
    // The server says where (`display_path`); a PR sent before its answer has no name here to build it from.
    if (err.code === 'path_exists') return { key: 'develop.error.pathExists', params: { path: err.displayPath ?? ctx.path } };
    // 409 with the other session's id (`existing_session_id`): the branch has a session already.
    if (err.status === 409 && err.existingSessionId !== undefined) return existingSessionErrorMark(err.existingSessionId, ctx.isDevelopSession);
    if (err.code === 'develop_root_conflict') return { key: 'develop.error.rootConflict' };
    if (err.code === 'managed_worktree') return { key: 'develop.error.managedWorktree' };
    if (err.code === 'unborn_head') return { key: 'develop.error.unbornHead' };
    if (err.code === 'detached_head') return { key: 'develop.error.detachedHead' };
    if (err.code === 'fetch_failed') return { key: 'develop.error.fetchFailed' };
    const pr = prErrorMark(err, ctx.isPr);
    if (pr !== null) return pr;
    if (err.code === 'branch_exists') return { key: 'develop.error.branchExists', params: { branch: ctx.branch } };
  }
  return { key: 'develop.error.createFailed', params: { message: err instanceof Error ? err.message : '' } };
}

/**
 * The reason a background creation failed, worded to follow `Couldn't create <name>: ` (docs/design.md §59 「作成を裏で進める」):
 * the dialog's own texts, except those that lead with their own sentence or point at the dialog (`branch_exists`, a
 * failure that has only git's / the server's message).
 */
export function developCreateFailureReason(err: unknown, ctx: DevelopErrorContext): string {
  const { t } = ctx;
  if (err instanceof ApiError) {
    if (err.code === 'branch_exists') return t('develop.create.reasonBranchExists', { branch: ctx.branch });
  }
  const mark = developCreateErrorMark(err, ctx);
  if ('key' in mark && mark.key === 'develop.error.createFailed') {
    const message = err instanceof Error ? err.message : '';
    return message === '' ? t('develop.create.reasonUnknown') : message;
  }
  return errorMarkText(t, mark);
}
