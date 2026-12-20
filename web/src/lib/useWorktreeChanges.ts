// The Develop screen's worktree snapshot (docs/design.md §69 「作業ツリーの写し」「取り直し」): takes
// `POST /api/sessions/{id}/worktree-changes` for a worktree and range, and takes it again at the moments the spec names.
// The answer (a pair of SHAs and the numbers of the band) is what the diff's `DiffSourceProvider` reads from; the queries under
// it are keyed by the pair, so a snapshot that comes out the same pair reads nothing again.

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, apiPost } from '../api/client';
import type { WorktreeChanges, WorktreeChangesRange } from '../api/types';
import { useAppStore } from '../store';

/** `snapshot_unknown` (404): the server no longer remembers the pair (a restart, or more than 8 newer ones). */
export const SNAPSHOT_UNKNOWN = 'snapshot_unknown';

export interface UseWorktreeChangesArgs {
  /** The worktree's session; `null` for none. */
  sessionId: number | null;
  range: WorktreeChangesRange;
  /** What the band shows (§103): `Files` takes `Branch`'s snapshot, but a change of what is shown retakes it all the same (§69: a switch of range). */
  view?: string;
  /** The changes are on screen: nothing is taken while they are not (the chat shows). */
  enabled: boolean;
  /** Claude is answering in this worktree: no automatic retake meanwhile, and the end of it retakes (§69 「取り直し」). */
  busy: boolean;
  /** The pull request's head the session list says (`null` for none): a change of it retakes, busy or not. */
  prHeadSha: string | null;
}

export interface WorktreeChangesState {
  /** The last answer for this worktree and range (kept while the next one is being taken). */
  data: WorktreeChanges | null;
  /** The last failure for this worktree and range, until the next answer. */
  error: ApiError | Error | null;
  /** A snapshot is being taken. */
  loading: boolean;
  /** Takes it again now (the band's `Refresh`, `Retry`). */
  refresh: () => void;
}

/** Whether `error` is the server not remembering a snapshot. */
export function isSnapshotUnknown(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === SNAPSHOT_UNKNOWN;
}

export function useWorktreeChanges({ sessionId, range, view, enabled, busy, prHeadSha }: UseWorktreeChangesArgs): WorktreeChangesState {
  const qc = useQueryClient();
  const key = `${sessionId ?? ''}:${range}`;
  const mutation = useMutation({
    mutationFn: ({ id, range: r }: { id: number; range: WorktreeChangesRange }) =>
      apiPost<WorktreeChanges>(`/api/sessions/${id}/worktree-changes`, { range: r }),
  });
  const { mutate } = mutation;
  const [last, setLast] = useState<{ key: string; data: WorktreeChanges } | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: Error } | null>(null);

  // The tree of the last answer per worktree (compared to decide whether the file bodies are stale).
  const lastRef = useRef<{ sessionId: number; tree: string } | null>(null);

  const take = useCallback(() => {
    if (sessionId === null) return;
    mutate(
      { id: sessionId, range },
      {
        // Only the latest call's callbacks run (the mutation observer follows the latest).
        onSuccess: (data) => {
          // The file bodies (the full-file pane, peeks outside the diff) and token kinds are read from the worktree, not from the
          // snapshot's pair, and head does not move in Develop: a new tree drops them so they are read again.
          const before = lastRef.current;
          // No earlier answer here (the hook was away, or another worktree's was the last) also drops them: it cannot be told.
          if (before === null || before.sessionId !== sessionId || before.tree !== data.tree_sha) {
            void qc.invalidateQueries({ queryKey: ['session', sessionId, 'source'] });
            void qc.invalidateQueries({ queryKey: ['session', sessionId, 'tokenKind'] });
          }
          lastRef.current = { sessionId, tree: data.tree_sha };
          // Answers the images that asked for a retake: they read their URL again.
          const { requested, done } = useAppStore.getState().snapshotRetake;
          if (requested > done) useAppStore.getState().markSnapshotRetaken();
          setLast({ key, data });
          setFailure(null);
          // Queries that failed because the pair was forgotten read again now that it is known to the server.
          void qc.invalidateQueries({ predicate: (q) => q.state.status === 'error' && isSnapshotUnknown(q.state.error) });
        },
        onError: (error) => setFailure({ key, error }),
      },
    );
  }, [mutate, qc, sessionId, range, key]);

  const takeRef = useRef(take);
  const enabledRef = useRef(enabled);
  useEffect(() => {
    takeRef.current = take;
    enabledRef.current = enabled;
  });

  // Every reason to retake goes through here: the ones of one tick (a pull request target appearing changes the range and the
  // pull request head together; Claude's answer can end as a push lands) make one request, with the latest arguments.
  const queued = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const schedule = useCallback(() => {
    if (queued.current) return;
    queued.current = true;
    queueMicrotask(() => {
      queued.current = false;
      if (alive.current) takeRef.current();
    });
  }, []);

  // Chat -> changes, and another worktree or range while the changes show.
  useEffect(() => {
    if (enabled) schedule();
  }, [enabled, take, schedule, view]);

  // The end of Claude's answer retakes; its answering does not (it writes files dozens of times).
  const seenBusy = useRef<{ sessionId: number | null; busy: boolean }>({ sessionId, busy });
  useEffect(() => {
    const before = seenBusy.current;
    seenBusy.current = { sessionId, busy };
    if (enabledRef.current && before.sessionId === sessionId && before.busy && !busy) schedule();
  }, [sessionId, busy, schedule]);

  // A moved pull request head retakes even while Claude answers (a push is a break).
  const seenHead = useRef<{ sessionId: number | null; head: string | null }>({ sessionId, head: prHeadSha });
  useEffect(() => {
    const before = seenHead.current;
    seenHead.current = { sessionId, head: prHeadSha };
    if (enabledRef.current && before.sessionId === sessionId && before.head !== prHeadSha) schedule();
  }, [sessionId, prHeadSha, schedule]);

  // A diff, file or LSP query that the server answered `snapshot_unknown` retakes (at most once a second).
  const lastUnknown = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    return qc.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'error' || !isSnapshotUnknown(event.action.error)) return;
      const now = Date.now();
      if (now - lastUnknown.current < 1000) return;
      lastUnknown.current = now;
      schedule();
    });
  }, [enabled, qc, schedule]);

  // A snapshot's image that failed to load asks for a retake too (`lib/snapshotImageRetry.ts`).
  useEffect(() => {
    if (!enabled) return;
    return useAppStore.subscribe((state, before) => {
      if (state.snapshotRetake.requested !== before.snapshotRetake.requested) schedule();
    });
  }, [enabled, schedule]);

  return {
    data: last !== null && last.key === key ? last.data : null,
    error: failure !== null && failure.key === key ? failure.error : null,
    loading: mutation.isPending,
    refresh: schedule,
  };
}
