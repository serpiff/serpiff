import { isRemoteForbidden } from '../lib/remoteAccess';
import { ApiError } from './client';

/** The app's default query retry (`main.tsx`): once, except for answers that do not change by asking again — a missing clone
 * (docs/design.md §1「clone が見つからないとき」) and a worktree snapshot the server no longer remembers (§69; the screen
 * takes it again at once, so waiting a retry only delays that). */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && (error.code === 'clone_missing' || error.code === 'snapshot_unknown' || isRemoteForbidden(error))) return false;
  return failureCount < 1;
}
