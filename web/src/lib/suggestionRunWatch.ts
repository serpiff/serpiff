// Detecting a finished Suggestions run from two successive `GET /api/sessions`
// results (Issue #380, docs/design.md §24 「ほかのセッションの実行の状態」).
// The decision lives in a diff of the list, not in the SSE event, so a lost
// event (or one sent while no connection was up) is caught by the next
// poll/refocus fetch instead.

import type { SessionRecord, SessionSuggestionRun } from '../api/types';
import type { T } from '../i18n';

/** A run seen finishing: `done` or `failed` (`canceled` is the reader's own
 * doing, so it is never announced). */
export interface FinishedRun {
  sessionId: number;
  runId: number;
  status: 'done' | 'failed';
  comments: number;
}

/** What the store keeps per session the reader has not looked at yet. */
export interface UnseenRun {
  runId: number;
  status: 'done' | 'failed';
  comments: number;
}

/** The part of a list this module compares: each session's latest run. */
export type RunSnapshot = ReadonlyMap<number, SessionSuggestionRun | null>;

export function runSnapshot(sessions: readonly SessionRecord[]): RunSnapshot {
  return new Map(sessions.map((s) => [s.id, s.suggestion_run ?? null]));
}

/**
 * The runs that finished between `prev` and `sessions`. `prev === null` is the
 * first list ever read: it only becomes the baseline, nothing is announced.
 * After that a run counts as finished when it shows as `done`/`failed` and
 * either the previous list had it `running`, or the previous list did not have
 * this run at all (a different `id`, or a session that just appeared) — a run
 * short enough to start and end between two reads.
 */
export function detectFinishedRuns(prev: RunSnapshot | null, sessions: readonly SessionRecord[]): FinishedRun[] {
  if (prev === null) return [];
  const finished: FinishedRun[] = [];
  for (const s of sessions) {
    const run = s.suggestion_run;
    if (!run || (run.status !== 'done' && run.status !== 'failed')) continue;
    const before = prev.get(s.id);
    const seenBefore = before !== undefined && before !== null && before.id === run.id;
    if (seenBefore && before.status !== 'running') continue;
    finished.push({ sessionId: s.id, runId: run.id, status: run.status, comments: run.comments });
  }
  return finished;
}

/** `N suggestions` / `No suggestions` / `Failed` — a row of the `✦ N` list. */
export function finishedRunLabel(run: Pick<UnseenRun, 'status' | 'comments'>, t: T): string {
  if (run.status === 'failed') return t('common.failed');
  return run.comments === 0 ? t('diff.suggestionsChip.runNone') : t('diff.suggestionsChip.runCount', { n: run.comments });
}

/** The toast for a run that finished in the session being viewed. */
export function finishedRunToast(run: Pick<UnseenRun, 'status' | 'comments'>, t: T): { text: string; tone: 'info' | 'danger' } {
  if (run.status === 'failed') return { text: t('diff.suggestionsChip.toastFailed'), tone: 'danger' };
  return {
    text: run.comments === 0 ? t('diff.suggestionsChip.toastNone') : t('diff.suggestionsChip.toastCount', { n: run.comments }),
    tone: 'info',
  };
}

/** One row of the footer's `✦ N` list: a session that is not being viewed and
 * either has a run going that the reader has not seen, or a finished one they
 * have not opened. */
export type ChipRow =
  | { kind: 'running'; session: SessionRecord; runId: number }
  | { kind: 'finished'; session: SessionRecord; run: UnseenRun };

/**
 * The `✦ N` rows (docs/design.md §24 「ほかのセッションの実行の状態」), running
 * ones first, each group in the list's order. The viewed session is never
 * counted. A running run counts unless `seenRunning` holds its id (the reader
 * opened that session while it ran); a session with a run going shows as
 * running even if an older finished run is still unseen.
 */
export function chipRows(
  sessions: readonly SessionRecord[],
  selectedSessionId: number | null,
  unseen: Readonly<Record<number, UnseenRun>>,
  seenRunning: Readonly<Record<number, number>>,
): ChipRow[] {
  const running: ChipRow[] = [];
  const finished: ChipRow[] = [];
  for (const session of sessions) {
    if (session.id === selectedSessionId) continue;
    const run = session.suggestion_run;
    if (run?.status === 'running') {
      if (seenRunning[session.id] !== run.id) running.push({ kind: 'running', session, runId: run.id });
      continue;
    }
    const u = unseen[session.id];
    if (u) finished.push({ kind: 'finished', session, run: u });
  }
  return [...running, ...finished];
}
