// What moving a Review session to the Develop mode answers when it is refused (docs/design.md §59
// 「Review のセッションを Develop へ移す」): the server's `code`, worded here in the user's language.

import { ApiError } from '../api/client';
import type { DevelopMovePlan, DevelopResponse } from '../api/types';
import type { T } from '../i18n';
import { useAppStore } from '../store';
import { developNoteText } from './developNotes';
import type { ErrorMark } from './errorMark';

/** A refusal or a failed move: the line to show, and the session that already has the worktree (`existing_session_id`), if
 * the server named one. */
export interface MoveFailure {
  mark: ErrorMark;
  existingSessionId?: number;
  /** What that session is: the one that has the worktree (a Develop session, opened in the Develop mode), or the
   * branch's own session (`branch_session_exists`; may be a Review one). */
  existingIs?: 'worktree' | 'branch';
}

interface Facts {
  code?: string;
  message: string;
  /** The worktree the answer is about (`branch_in_slot`'s slot), `~`-shortened. */
  displayPath?: string;
  existingSessionId?: number;
}

/** The line for each code the dialog knows; the server's own message (inside `develop.move.failed`) for the others.
 * `path` is where a new worktree would be made (for `path_exists`). */
function failure(f: Facts, path: string): MoveFailure {
  const withSession = (mark: ErrorMark): MoveFailure =>
    f.existingSessionId === undefined
      ? { mark }
      : {
          mark,
          existingSessionId: f.existingSessionId,
          existingIs: f.code === 'branch_session_exists' ? 'branch' : 'worktree',
        };
  switch (f.code) {
    case 'fork_pr':
      return withSession({ key: 'develop.move.error.forkPr' });
    case 'pr_not_open':
      return withSession({ key: 'develop.move.error.prNotOpen' });
    case 'worktree_dirty':
      return withSession({ key: 'develop.move.error.worktreeDirty' });
    case 'head_moved':
      return withSession({ key: 'develop.move.error.headMoved' });
    case 'branch_in_slot':
      return withSession({ key: 'develop.move.error.branchInSlot', params: { path: f.displayPath ?? '' } });
    case 'session_already_exists':
      return withSession({ key: 'develop.move.error.sessionExists' });
    case 'branch_session_exists':
      return withSession({ key: 'develop.move.error.branchSessionExists' });
    case 'path_exists':
      return withSession({ key: 'develop.error.pathExists', params: { path } });
    case 'develop_root_conflict':
      return withSession({ key: 'develop.error.rootConflict' });
    case 'detached_head':
      return withSession({ key: 'develop.error.detachedHead' });
    default:
      return withSession({ key: 'develop.move.failed', params: { message: f.message } });
  }
}

/** The plan's `refusal`. */
export function refusalFailure(refusal: NonNullable<DevelopMovePlan['refusal']>, path: string): MoveFailure {
  return failure(
    {
      code: refusal.code,
      message: refusal.message,
      displayPath: refusal.display_path,
      existingSessionId: refusal.existing_session_id,
    },
    path,
  );
}

/** A failed `POST`. */
export function errorFailure(err: unknown, path: string): MoveFailure {
  if (err instanceof ApiError) {
    return failure(
      { code: err.code, message: err.message, displayPath: err.displayPath, existingSessionId: err.existingSessionId },
      path,
    );
  }
  return { mark: { key: 'develop.move.failed', params: { message: err instanceof Error ? err.message : '' } } };
}

/** The session was moved: tells the notes (as toasts) and opens it in the Develop mode. Outside the components, so it
 * still happens when the one that asked is gone by then (the header bar of another session, say). */
export function announceMoved(t: T, response: DevelopResponse): void {
  const { pushToast, openSessionInDevelop } = useAppStore.getState();
  for (const note of response.notes) pushToast(developNoteText(t, note), 'info');
  openSessionInDevelop(response.id);
}
