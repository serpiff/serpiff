// Pure rules for re-reading other people's comments on a timer (Issue #44, docs/design.md §16
// "他人のコメントの自動取得"). No React or DOM; the hooks are `useThreadsPolling` and
// `useConversation`'s `poll` in `api/queries.ts`.

import { MAX_TIMER_MS, isPollStopError } from './checks';

/** The timer's period in ms, or `false` for "do not poll": no data yet (the first read failed or
 * is running), a `poll_interval_secs` that is missing / NaN / 0 or less (stories and tests have
 * responses without it), or the last error being a 401 / 403 that is not a rate limit (the
 * server's `code: "rate_limited"`; waiting will not fix it). Network errors, 5xx and a rate-limit 403 keep polling. Capped at the timer
 * limit (2^31 - 1 ms). */
export function commentPollInterval(data: { poll_interval_secs?: number } | undefined, error?: unknown): number | false {
  if (!data) return false;
  const secs = data.poll_interval_secs;
  if (typeof secs !== 'number' || !(secs > 0)) return false;
  if (isPollStopError(error)) return false;
  return Math.min(secs * 1000, MAX_TIMER_MS);
}

export interface ThreadsPollWrite {
  /** `head_sha` of the polled response. */
  responseHead: string;
  /** The session's tracked `head_sha` now. */
  sessionHead: string;
  /** The session's `remote_head` now (non-null = following is held). */
  remoteHead: string | null;
  /** The threads cache's `dataUpdateCount` (+1 on every write, even within one millisecond) when
   * the poll started, and now. */
  startedUpdateCount: number;
  currentUpdateCount: number;
  /** The threads query's `fetchStatus` now. */
  fetchStatus: 'fetching' | 'paused' | 'idle';
}

/** Whether a polled threads response may be written to the cache: it is for the head the session
 * tracks (else every thread's `line` would move to the new head's values, §16 "行コメント"), the
 * session is not held, and nothing else wrote or is fetching meanwhile (else an older list would
 * overwrite one's own just-posted reply). Otherwise it is thrown away. */
export function shouldWriteThreadsPoll(w: ThreadsPollWrite): boolean {
  return (
    w.remoteHead === null && w.responseHead === w.sessionHead && w.startedUpdateCount === w.currentUpdateCount && w.fetchStatus !== 'fetching'
  );
}

/** Whether a cached PR-side read is older than its `poll_interval_secs` (0, missing or no data: never stale). The Develop
 * screen reads such a query again when a panel opens or a worktree is chosen again (§68 「取り直し」). */
export function isStaleForPoll(dataUpdatedAt: number, data: { poll_interval_secs?: number } | undefined, now: number): boolean {
  const secs = data?.poll_interval_secs;
  if (typeof secs !== 'number' || !(secs > 0)) return false;
  return now - dataUpdatedAt > secs * 1000;
}
