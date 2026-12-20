import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { keys, usePrActionsRead, useSessions } from '../../api/queries';
import { useCan } from '../../lib/useCan';
import { dropStalePrActionFailure } from '../../lib/detailsWrites';
import { detailsPrActions, pullRequestSessionState } from '../../lib/prActions';
import type { HeaderPrState, PrAction } from '../../lib/prActions';

/** A line of the pull request actions: `slot` is its place (the draft switch, then Close / Reopen), so a line keeps its
 * element (and the focus) when the action in it changes (Close to Reopen, Ready for review to Convert to draft). */
export interface PrActionRow {
  slot: 'switch' | 'close';
  action: PrAction;
}

export const SLOT: Record<PrAction, PrActionRow['slot']> = { draft: 'switch', ready: 'switch', close: 'close', reopen: 'close' };

/**
 * The lines the Details panel shows for the pull request actions (Issue #1167, docs/design.md §68 「draft ⇄ ready for
 * review」); empty for none. The state comes from the session list (`branch_pr.state` of a branch session, `pr_state` and
 * `pr_draft` of a `pull_request` one); the permissions come from `usePrActionsRead` (`GET merge`: `can_update`,
 * `can_close`, `can_reopen`): a line is left out without its permission, like Lock conversation, and until the read is back.
 * The permissions change with the state (`can_reopen` is false while open), so a read of another state than the list's
 * leaves nothing out (the dialog checks the permission it reads itself), and the read is made again when the list's state
 * changes (Review's `session_updated` does not reach this key).
 */
export function usePrActionRows(sessionId: number): PrActionRow[] {
  const qc = useQueryClient();
  const session = useSessions().data?.find((s) => s.id === sessionId);
  const isPullRequest = session?.kind.type === 'pull_request';
  const listState: HeaderPrState | undefined =
    session === undefined ? undefined : isPullRequest ? pullRequestSessionState(session) : (session.branch_pr?.state ?? undefined);
  const hasPullRequest = session !== undefined && (isPullRequest || session.branch_pr != null);
  // The actions are not offered from outside (§94), and their permissions' read (`GET merge`) is not served: not asked.
  const canPrActions = useCan('prActions');
  const read = usePrActionsRead(sessionId, canPrActions && hasPullRequest && listState !== 'merged');

  // The list's state moved (closed outside, reopened, made a draft): read again, not at the first mount (which reads by itself).
  const normalized = listState === undefined ? undefined : (listState ?? 'open');
  const seen = useRef<{ id: number; state: string | undefined } | null>(null);
  useEffect(() => {
    const prev = seen.current;
    seen.current = { id: sessionId, state: normalized };
    const moved = prev !== null && prev.id === sessionId && prev.state !== undefined && normalized !== undefined && prev.state !== normalized;
    // The section drops a stale failure itself, but it is not mounted while there are no rows (merged, read pending).
    if (moved) dropStalePrActionFailure(sessionId, detailsPrActions(normalized));
    if (moved && normalized !== 'merged') {
      void qc.invalidateQueries({ queryKey: keys.prActions(sessionId), exact: true });
    }
  }, [qc, sessionId, normalized]);

  if (!canPrActions || !hasPullRequest || listState === undefined || read.data === undefined) return [];
  const data = read.data;
  // A read of another state than the list's has other permissions: leave nothing out until it catches up.
  const listOpen = listState === 'open' || listState === 'draft' || listState === null;
  const fresh = (data.state === 'open') === listOpen;
  const allowed = (action: PrAction) =>
    !fresh || (action === 'close' ? data.can_close : action === 'reopen' ? data.can_reopen : data.can_update);
  return detailsPrActions(listState)
    .filter(allowed)
    .map((action) => ({ slot: SLOT[action], action }));
}
