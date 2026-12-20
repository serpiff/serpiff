// The one always-mounted watcher behind Issue #380 (docs/design.md §24
// 「ほかのセッションの実行の状態」): compares each `GET /api/sessions` result
// with the previous one (`detectFinishedRuns`), and for a run that finished
// either toasts (the session is being viewed) or remembers it as unseen (it is
// not — `store.suggestionRunUnseen`, behind the `✦ N` chip and the list's row
// marks). `App` mounts it once, outside `DiffView`, so it also runs while no
// session is open.

import { useEffect, useRef } from 'react';

import { useSessions } from '../api/queries';
import { useAppStore } from '../store';
import { currentT } from '../i18n';
import { detectFinishedRuns, finishedRunToast, runSnapshot } from './suggestionRunWatch';
import type { RunSnapshot } from './suggestionRunWatch';

export function useSuggestionRunWatch(): void {
  const sessions = useSessions().data;
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  // `null` until the first list arrives: that one is only the baseline.
  const prevRef = useRef<RunSnapshot | null>(null);

  useEffect(() => {
    if (!sessions) return;
    const { selectedSessionId, pushToast, markSuggestionRunUnseen, pruneSuggestionRunUnseen } = useAppStore.getState();
    const finished = detectFinishedRuns(prevRef.current, sessions);
    prevRef.current = runSnapshot(sessions);
    pruneSuggestionRunUnseen(new Set(sessions.map((s) => s.id)));
    // A new run that shows as running takes the place of an older, still
    // unseen result (else it would come back if the new run is canceled).
    const { suggestionRunUnseen, clearSuggestionRunUnseen } = useAppStore.getState();
    for (const s of sessions) {
      const run = s.suggestion_run;
      const old = suggestionRunUnseen[s.id];
      if (run?.status === 'running' && old && old.runId !== run.id) clearSuggestionRunUnseen(s.id);
    }
    for (const run of finished) {
      if (run.sessionId === selectedSessionId) {
        const toast = finishedRunToast(run, currentT());
        pushToast(toast.text, toast.tone);
      } else {
        markSuggestionRunUnseen(run.sessionId, { runId: run.runId, status: run.status, comments: run.comments });
      }
    }
  }, [sessions]);

  // "Seen" runs (`store.suggestionRunSeenRunning`): the run going in the
  // session being viewed is recorded (this is where the list is read — the
  // store cannot), so leaving that session does not count it in `✦ N`; a
  // record whose run is over (or replaced, or its session gone) is dropped —
  // see `pruneSuggestionRunSeenRunning` for why an older/absent run in the
  // list keeps it.
  useEffect(() => {
    if (!sessions) return;
    const { markSuggestionRunSeenRunning, pruneSuggestionRunSeenRunning } = useAppStore.getState();
    const latest = new Map<number, { id: number; status: string } | null>();
    for (const s of sessions) latest.set(s.id, s.suggestion_run ?? null);
    const viewedRun = selectedSessionId === null ? undefined : latest.get(selectedSessionId);
    if (selectedSessionId !== null && viewedRun?.status === 'running') {
      markSuggestionRunSeenRunning(selectedSessionId, viewedRun.id);
    }
    pruneSuggestionRunSeenRunning(latest);
  }, [sessions, selectedSessionId]);
}
