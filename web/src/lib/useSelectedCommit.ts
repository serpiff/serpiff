import { useEffect } from 'react';

import { useCommits } from '../api/queries';
import type { Sha } from '../api/types';
import { useAppStore } from '../store';
import { resolveSelectedCommit } from './commitSelection';

/**
 * The commit the Commits view shows for `sessionId` (docs/design.md §28):
 * the one remembered for the session while it is still in the commit list,
 * else the newest — on first entering Commits, and when a push (force-push)
 * removed the selected commit. The newest is chosen silently (no toast) and
 * written to the store, so `selectedCommits` always names a listed commit
 * once the list is known. `active` false (Changes) shows nothing and does
 * not touch the store. `null` until the list has loaded and nothing was
 * remembered.
 *
 * The list is under `['session', id]`, so `head_updated` reads it again and
 * this follows the push.
 */
export function useSelectedCommit(sessionId: number | null, active: boolean): Sha | null {
  const commitsQuery = useCommits(sessionId ?? undefined, active);
  const remembered = useAppStore((s) => (sessionId !== null ? s.selectedCommits[sessionId] : undefined));
  const selectCommit = useAppStore((s) => s.selectCommit);
  const list = commitsQuery.data?.commits;
  const resolved = list ? resolveSelectedCommit(list, remembered) : null;

  useEffect(() => {
    if (!active || sessionId === null || resolved === null || resolved === remembered) return;
    selectCommit(sessionId, resolved);
  }, [active, sessionId, resolved, remembered, selectCommit]);

  if (!active) return null;
  // Until the list is known, keep showing what was remembered.
  return resolved ?? remembered ?? null;
}
