import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { clearViewedPatternsPending, repoSettingsQueryOptions, useSession, viewedPatternsMatchesQueryOptions } from '../../api/queries';
import { currentT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { waitsForSessionLoad } from '../../lib/sessionUpdatedScope';
import { markFailureText, markedToastText } from '../../lib/viewedPatterns';
import { useWindowRoleKnown } from '../../lib/useWindowRoleKnown';
import { useAppStore } from '../../store';
import { markByPatternNow } from './run';

/**
 * The creation-time run of the Viewed patterns (Issue #773, docs/design.md §40 「作成時の自動実行」).
 * Renders nothing; `App.tsx` mounts it once. When the open session's info says the run is pending
 * (`viewed_patterns_pending`) and the session is not still being loaded, it reads the matches,
 * then shows the confirmation (confirmation on), or marks them at once with a toast (confirmation
 * off), or does nothing visible when there is nothing to mark. While `waitsForSessionLoad` holds (the GitHub import, or no worktree yet) it does
 * not start, does not enter `started`, and keeps the mark; it starts when the info says otherwise
 * (§40: a session made from a PR is imported after the syncer's debounce, and the `session_updated`
 * after it drops the whole list, so a list read before would show files GitHub already has viewed,
 * Issue #1231). The pending mark is cleared in every case: here for the last two, and for the
 * confirmation when its dialog goes (Mark, Cancel, Esc, or a switch to another session — the
 * dialog is shown once, §40).
 *
 * A session runs at most once for as long as this stays mounted (`started`): the session info
 * being read again (the mark is still set until `pending/clear` lands), a re-render or React
 * StrictMode's second effect pass do not start it a second time. The exception is a run that finds
 * the session no longer the open one before it shows anything: it leaves `started` and keeps the
 * mark, so it runs again when the session comes back.
 */
export function ViewedPatternsAutoRun() {
  const sessionId = useAppStore((s) => s.selectedSessionId);
  const qc = useQueryClient();
  // With two windows only the Review one runs it, so there is one confirmation / one toast (§89 「1 つのウィンドウにだけ出すもの」).
  // The app starts once it knows which window this is. The pending mark stays for the Review window.
  const roleKnown = useWindowRoleKnown();
  const inDevelopWindow = useAppStore((s) => s.fixedMode === 'develop');
  const info = useSession(sessionId ?? undefined).data;
  const started = useRef(new Set<number>());
  // Not from outside (§94): the patterns' reads and marks are not served there, so the run is never started.
  const canRun = useCan('viewedPatternsAutoRun');
  const pending = canRun && info?.viewed_patterns_pending === true;
  const infoId = info?.id;
  const repoId = info?.repo_id;
  const waiting = info !== undefined && waitsForSessionLoad(info);

  useEffect(() => {
    if (!roleKnown || inDevelopWindow || !pending || waiting || infoId === undefined || repoId === undefined) return;
    if (started.current.has(infoId)) return;
    started.current.add(infoId);
    void run(qc, repoId, infoId, started.current);
  }, [roleKnown, inDevelopWindow, pending, waiting, infoId, repoId, qc]);

  // The confirmation of a creation-time run is resolved once it is gone, whichever way it went.
  useEffect(
    () =>
      useAppStore.subscribe((state, prev) => {
        const was = prev.viewedPatternsDialog;
        if (was?.autoRun && state.viewedPatternsDialog === null) {
          void clearViewedPatternsPending(qc, was.sessionId).catch(() => {});
        }
      }),
    [qc],
  );

  return null;
}

async function run(qc: QueryClient, repoId: number, sessionId: number, started: Set<number>): Promise<void> {
  const { pushToast, setViewedPatternsDialog } = useAppStore.getState();
  const stillOpen = () => useAppStore.getState().selectedSessionId === sessionId;
  try {
    const settings = await qc.fetchQuery({ ...repoSettingsQueryOptions(repoId), staleTime: 0 });
    const matches = await qc.fetchQuery(viewedPatternsMatchesQueryOptions(sessionId));
    if (matches.to_mark.length === 0) {
      await clearViewedPatternsPending(qc, sessionId);
    } else if (!stillOpen()) {
      // Nothing was shown or written: run again when the session is back.
      started.delete(sessionId);
    } else if (settings.viewed_patterns_confirm) {
      // The mark is cleared when the dialog goes (above). The dialog shows the list read above.
      setViewedPatternsDialog({ kind: 'confirm', sessionId, autoRun: true });
    } else {
      const n = await markByPatternNow(qc, sessionId, matches);
      // Marked, so done either way; the toast is for the session being looked at.
      if (n > 0 && stillOpen()) pushToast(markedToastText(n, currentT()));
      await clearViewedPatternsPending(qc, sessionId);
    }
  } catch (err) {
    // A failed run is not retried (the mark is cleared) — the menu runs it again by hand.
    // Like the success toast, only for the session being looked at.
    if (stillOpen()) pushToast(markFailureText(err, 'toast', currentT()), 'danger');
    await clearViewedPatternsPending(qc, sessionId).catch(() => {});
  }
}
