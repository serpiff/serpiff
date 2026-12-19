// What the stacked pull request's rows do (Issue #1336, docs/design.md §74 「移る」): shared by the Review header and the Develop
// header, which each own their state and their `useStack`. The row actions are pure; the moves themselves (the store, the creation) are the
// callers', apart from the seed of the cache they share (`seedStackForMove`).

import type { QueryClient } from '@tanstack/react-query';

import { keys } from '../api/queries';
import type { PrStack, PrStackEntry, SessionRecord, StackInfo } from '../api/types';
import type { T } from '../i18n';
import type { StackRowAction } from '../components/DiffView/StackPopover';
import { developPrTargetFor, findPullRequestSession } from './sessionMode';

/** The stack of the session's pull request `number`, or `null` while there is nothing to show for it: no PR target, no read
 * yet, the PR is in no stack, or the answer in the cache (it is per session) is of another pull request than the one the
 * session has now (a branch session's PR was replaced by another and the re-read is not back). The entry the answer calls the
 * current one tells which PR it was read for; when that entry is not in `entries` (a stack of more than 100) it is trusted. */
export function stackOfPr(info: StackInfo | undefined, number: number | null): PrStack | null {
  const stack = info?.stack ?? null;
  if (stack === null || number === null) return null;
  const current = stack.entries.find((e) => e.position === stack.position);
  return current !== undefined && current.number !== number ? null : stack;
}

/** A row in Review: the session on screen is `current`; a pull request that has its session in the list is `open`, any
 * other `create` (merged and closed ones too, draft as open). */
export function reviewStackRowAction(
  entry: PrStackEntry,
  stack: PrStack,
  repoId: number,
  sessions: readonly SessionRecord[] | undefined,
): StackRowAction {
  if (entry.position === stack.position) return { kind: 'current' };
  return findPullRequestSession(sessions, repoId, entry.number) === undefined ? { kind: 'create' } : { kind: 'open' };
}

/** What a stack row does in Develop (`developPrTargetFor` with the entry's `head_ref`: a stack cannot cross forks, so the branch
 * name alone says which worktree; a draft is open). */
export function developStackRowTarget(entry: PrStackEntry, repoId: number, sessions: readonly SessionRecord[] | undefined) {
  return developPrTargetFor(
    { repoId, number: entry.number, headLabel: entry.head_ref, prState: entry.state === 'draft' ? 'open' : entry.state },
    sessions,
  );
}

/** A row in Develop: `current`, `open` (the PR's branch has a Develop session), `create` (the New worktree dialog on the PR),
 * or `disabled` with the reason as the row's `title` (a merged or closed pull request with no worktree). */
export function developStackRowAction(
  entry: PrStackEntry,
  stack: PrStack,
  repoId: number,
  sessions: readonly SessionRecord[] | undefined,
  t: T,
): StackRowAction {
  if (entry.position === stack.position) return { kind: 'current' };
  const target = developStackRowTarget(entry, repoId, sessions);
  if (target.action === 'disabled') return { kind: 'disabled', reason: t(target.reason === 'fork' ? 'diff.header.openInDevelopFork' : 'diff.header.openInDevelopClosed') };
  return { kind: target.action };
}

/** Seeds the stack cache of session `toId` from the answer of the session the move starts from (§74 「移る」), so the chip of the
 * session being opened does not vanish until its first read is back: the same answer with `position` moved to the pressed
 * entry's. Only when `toId` has no answer of its own, and only when the answer is consistent: both the shown position and the
 * pressed entry are in `entries` (a stack of more than 100 is not). The read that follows replaces it. */
export function seedStackForMove(qc: QueryClient, fromId: number, toId: number, entry: PrStackEntry): void {
  if (qc.getQueryData(keys.stack(toId)) !== undefined) return;
  const info = qc.getQueryData<StackInfo>(keys.stack(fromId));
  const stack = info?.stack ?? null;
  if (info === undefined || stack === null) return;
  const there = stack.entries.some((e) => e.position === stack.position);
  const target = stack.entries.find((e) => e.position === entry.position && e.number === entry.number);
  if (!there || target === undefined) return;
  qc.setQueryData<StackInfo>(keys.stack(toId), { ...info, stack: { ...stack, position: target.position } });
}
