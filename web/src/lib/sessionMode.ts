// Which mode a session is opened in (docs/design.md §59「Develop と Review のセッションを分ける」, Issue #1168):
// a Develop worktree's branch session is never shown in the Review mode, whichever entrance opens it.
// Also what R (`Open in Review`, Develop's header) and D (`Open in Develop`, Review's header) open for a row.

import type { QueryClient } from '@tanstack/react-query';

import { keys, readSessionForOpen } from '../api/queries';
import type { PrState, SessionInfo, SessionKind, SessionRecord } from '../api/types';
import { useAppStore } from '../store';

/** A Develop worktree's branch session (`develop = 1` and `kind = local_branch`): opened in Develop only. A
 * Develop PR session (moved by Issue #1131) is not one: it is listed in Review and opened there. */
export function isDevelopBranchSession(s: Pick<SessionRecord, 'develop' | 'kind'>): boolean {
  return s.develop && s.kind.type === 'local_branch';
}

/** Whether the Review mode's session list shows the session. */
export function isListedInReview(s: Pick<SessionRecord, 'develop' | 'kind'>): boolean {
  return !isDevelopBranchSession(s);
}

/** Opens the session where it belongs: Develop for a Develop branch session, else Review (switching to it).
 * A session missing from `sessions` (not read yet, just created) is opened in Review. */
export function openSessionInItsMode(id: number, sessions: readonly SessionRecord[] | undefined): void {
  const found = sessions?.find((s) => s.id === id);
  const { openSessionInDevelop, openSessionInReview } = useAppStore.getState();
  if (found !== undefined && isDevelopBranchSession(found)) openSessionInDevelop(id);
  else openSessionInReview(id);
}

/** Picks session `id` in the Review mode with `select`, except a Develop branch session, which opens in Develop
 * (any Review-side pick: a list row, the New session form's "open the existing session"). */
export function selectOrOpenInDevelop(id: number, sessions: readonly SessionRecord[] | undefined, select: (id: number) => void): void {
  const found = sessions?.find((s) => s.id === id);
  if (found !== undefined && isDevelopBranchSession(found)) openSessionInItsMode(id, sessions);
  else select(id);
}

/** How long an entrance waits for the session before it decides from the caches. */
export const OPEN_MODE_READ_MS = 3000;

/** The mode an entrance (`?session=`, a CLI / Orca open) opens session `id` in: Develop for a Develop branch
 * session, else Review. Decided by `GET /api/sessions/{id}` (put in the cache); when that fails or takes longer
 * than {@link OPEN_MODE_READ_MS}, by the cached list or the cached session, and with neither, Review. */
export async function readOpenMode(qc: QueryClient, id: number): Promise<'develop' | 'review'> {
  const read = await readOpenModeFromServer(qc, id);
  if (read !== null) return read;
  const cached: Pick<SessionRecord, 'develop' | 'kind'> | undefined =
    qc.getQueryData<SessionRecord[]>(keys.sessions())?.find((s) => s.id === id) ?? qc.getQueryData<SessionInfo>(keys.session(id));
  return cached !== undefined && isDevelopBranchSession(cached) ? 'develop' : 'review';
}

/** The server's answer alone: the mode `GET /api/sessions/{id}` gives, or `null` when it fails or takes longer than
 * {@link OPEN_MODE_READ_MS}. The windows of the app (§89) decide with this and, on `null`, with the same default, so that
 * two windows with different caches do not both apply (or both drop) one request. */
export async function readOpenModeFromServer(qc: QueryClient, id: number): Promise<'develop' | 'review' | null> {
  let timer: number | undefined;
  try {
    const info = await Promise.race([
      readSessionForOpen(qc, id),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, OPEN_MODE_READ_MS) as unknown as number;
      }),
    ]);
    if (info !== undefined) return isDevelopBranchSession(info) ? 'develop' : 'review';
  } catch {
    // No answer.
  } finally {
    clearTimeout(timer);
  }
  return null;
}

/** What `Open in Review` does for the Develop row's session. */
export type ReviewTarget =
  | { action: 'open'; sessionId: number }
  | { action: 'create'; repoId: number; number: number }
  /** `title` of the disabled button. */
  | { action: 'disabled'; reason: 'none' | 'noPr' };

/** The PR session (`kind` `pull_request`, Review's or a Develop-moved one) of pull request `number` in the repository,
 * if the list has one. Shared by `Open in Review` (`reviewTargetFor`) and the stack rows (§74). */
export function findPullRequestSession(
  sessions: readonly SessionRecord[] | undefined,
  repoId: number,
  number: number,
): SessionRecord | undefined {
  return sessions?.find((s) => s.repo_id === repoId && s.kind.type === 'pull_request' && s.kind.number === number);
}

/** The row's session and its PR badge (`branch_pr`, `developRowPr`): a PR session opens itself; a branch
 * session opens the PR session of the badge's PR (creating it when missing); no badge, no target. */
export function reviewTargetFor(
  session: SessionRecord | null,
  badgeNumber: number | null,
  sessions: readonly SessionRecord[] | undefined,
): ReviewTarget {
  if (session === null) return { action: 'disabled', reason: 'none' };
  if (session.kind.type === 'pull_request') return { action: 'open', sessionId: session.id };
  if (badgeNumber === null) return { action: 'disabled', reason: 'noPr' };
  const existing = findPullRequestSession(sessions, session.repo_id, badgeNumber);
  if (existing !== undefined) return { action: 'open', sessionId: existing.id };
  return { action: 'create', repoId: session.repo_id, number: badgeNumber };
}

/** What `Open in Develop` does for a Review PR session (`develop = 0`). */
export type DevelopPrTarget =
  | { action: 'open'; sessionId: number }
  | { action: 'create'; number: number }
  | { action: 'disabled'; reason: 'fork' | 'closed' };

/** The branch a PR's head is on: `head_label`'s part after the `:` (GitHub's `owner:branch` for a fork) or
 * the whole label. */
export function prHeadBranch(headLabel: string | null): { branch: string; fork: boolean } | null {
  if (headLabel === null || headLabel === '') return null;
  const i = headLabel.indexOf(':');
  return i < 0 ? { branch: headLabel, fork: false } : { branch: headLabel.slice(i + 1), fork: true };
}

/** The Develop branch session of the same repository on the PR's head branch, else a creation from the
 * PR. A fork's PR has neither (disabled); neither has a PR that is not open and has no session yet. */
export function developPrTargetFor(
  pr: { repoId: number; number: number; headLabel: string | null; prState: PrState | null },
  sessions: readonly SessionRecord[] | undefined,
): DevelopPrTarget {
  const head = prHeadBranch(pr.headLabel);
  if (head?.fork) return { action: 'disabled', reason: 'fork' };
  if (head !== null) {
    const existing = sessions?.find(
      (s) => s.repo_id === pr.repoId && isDevelopBranchSession(s) && branchOf(s.kind) === head.branch,
    );
    if (existing !== undefined) return { action: 'open', sessionId: existing.id };
  }
  if (pr.prState === 'closed' || pr.prState === 'merged') return { action: 'disabled', reason: 'closed' };
  return { action: 'create', number: pr.number };
}

function branchOf(kind: SessionKind): string | null {
  return kind.type === 'local_branch' ? kind.name : null;
}

/** The `?session=<id>` entrance in the Review mode (`main.tsx`): the previous Review selection (restored from
 * storage) is dropped first, synchronously, so that `useOpenSession` sends no `?open=1` for it while the mode is
 * read (that could start a slot assignment); then the session opens where it belongs. */
export async function openRequestedSession(qc: QueryClient, id: number): Promise<void> {
  const store = useAppStore.getState();
  store.setSelectedSessionId(null);
  store.setOpeningModes(['review']);
  const mode = await readOpenMode(qc, id);
  const s = useAppStore.getState();
  s.setOpeningModes([]);
  if (mode === 'develop') s.openSessionInDevelop(id);
  else s.openSessionInReview(id);
}
