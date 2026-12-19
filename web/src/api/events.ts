// Push-follow SSE wiring: `useSessionEvents` subscribes to
// `GET /api/sessions/:id/events` and, on every `head_updated` message,
// re-reads that session's info; `useHeadReconcile` (`queries.ts`) then drops
// the cached files/diffs if the head moved (docs/design.md §3 "head の照合").
//
// `EventSource` reconnects on its own after a dropped connection (its
// default behavior); this hook only reflects `onopen`/`onerror` into a
// `status` a header indicator can render.

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import { invalidateCallMarks, invalidateSessionExceptThreads, invalidateViewedDependentQueries, keys, resetLspPickerAnswers, settingsQueryOptions } from './queries';
import { consentKey } from './consent';
import { getRequestToken } from './token';
import { useAppStore } from '../store';
import { sessionUpdatedScope } from '../lib/sessionUpdatedScope';
import type {
  Settings,
  HeadUpdatedEvent,
  SessionInfo,
  SessionRecord,
  SessionUpdatedEvent,
  SettingsUpdatedEvent,
  PolledEvent,
  QuestionsUpdatedEvent,
  SuggestionRunUpdatedEvent,
  SuggestionsUpdatedEvent,
} from './types';

/**
 * What a `session_updated` push invalidates (see the comment on its listener
 * in `useSessionEvents`): the session info, widened to everything but threads
 * by `sessionUpdatedScope`. Queries of the session that are in an error state
 * (a `clone_missing`, or a worktree not there yet when they ran) are read again
 * too, whichever scope, so the order of the relocation's responses and this
 * push does not matter (docs/design.md §1「clone の付け替え」). Threads are never
 * touched (§16「スレッド」).
 */
export function onSessionUpdated(queryClient: QueryClient, sessionId: number): void {
  const prev = queryClient.getQueryData<SessionInfo>(keys.session(sessionId));
  let reads: Promise<unknown>;
  if (sessionUpdatedScope(prev) === 'all') {
    // The widened scope is the GitHub Viewed import's (§16): the picker's call marks (§10) read Viewed
    // from the remembered definition / implementation answers, which an invalidate would leave in place.
    resetLspPickerAnswers(queryClient, sessionId);
    reads = invalidateSessionExceptThreads(queryClient, sessionId);
  } else {
    reads = Promise.all([
      queryClient.invalidateQueries({ queryKey: keys.session(sessionId), exact: true }),
      queryClient.invalidateQueries({
        predicate: ({ queryKey, state }) =>
          queryKey[0] === 'session' &&
          queryKey[1] === sessionId &&
          !(queryKey.length === 3 && queryKey[2] === 'threads') &&
          state.status === 'error',
      }),
    ]);
  }
  // Issue #433: the session list shows a merged / closed mark from `pr_state`,
  // and it is otherwise read only every 30 seconds. Read it again as soon as
  // the session info that came back says the state changed.
  void reads.then(() => {
    const next = queryClient.getQueryData<SessionInfo>(keys.session(sessionId));
    let listStale = prev !== undefined && next !== undefined && next.pr_state !== prev.pr_state;
    // The viewer's review-state badge is compared with the list's own row, not with the info from
    // before the push: a new session's is read after its creation response (docs/design.md §50),
    // and the info may have been read after the badge was written, or not be cached at all.
    if (!listStale && next !== undefined) {
      const row = queryClient
        .getQueryData<SessionRecord[]>(keys.sessions())
        ?.find((s) => s.id === sessionId);
      // Issue #1130: the Develop list's PR badge is `branch_pr`.
      listStale =
        row !== undefined &&
        (row.review_state !== next.review_state ||
          JSON.stringify(row.branch_pr) !== JSON.stringify(next.branch_pr) ||
          // Issue #1152: the list's Checks mark.
          // A moved head with the list's old head and old checks_sha still equal would keep an old mark.
          row.head_sha !== next.head_sha ||
          row.checks_state !== next.checks_state ||
          row.checks_sha !== next.checks_sha);
    }
    if (listStale) void queryClient.invalidateQueries({ queryKey: keys.sessions() });
    // The setup script starting or ending is noticed where the session info is read, whichever path
    // read it (`reconcileSetupRunning`, docs/design.md §39, Issue #779), not here.
  });
}

export type SessionEventsStatus = 'connecting' | 'open' | 'error' | 'closed' | 'idle';

/** Parses SSE `data` as JSON, or returns `null` if it isn't well-formed —
 * shared by `parseHeadUpdatedEvent`/`parseSessionUpdatedEvent` so neither
 * has to repeat the `try/catch`. */
function parseJson(data: string): unknown | null {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

/** Parses one SSE `head_updated` message's `data` field into a
 * `HeadUpdatedEvent`, or `null` if it isn't well-formed JSON matching that
 * shape — defensive against a future server change or a stray payload,
 * rather than throwing out of an `EventSource` listener. */
export function parseHeadUpdatedEvent(data: string): HeadUpdatedEvent | null {
  const parsed = parseJson(data);
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (
    p.type === 'head_updated' &&
    typeof p.session_id === 'number' &&
    typeof p.old_head === 'string' &&
    typeof p.new_head === 'string'
  ) {
    return p as unknown as HeadUpdatedEvent;
  }
  return null;
}

/** Parses one SSE `session_updated` message's `data` field into a
 * `SessionUpdatedEvent`, or `null` if malformed — same convention as
 * `parseHeadUpdatedEvent`. */
export function parseSessionUpdatedEvent(data: string): SessionUpdatedEvent | null {
  const parsed = parseJson(data);
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (p.type === 'session_updated' && typeof p.session_id === 'number') {
    return p as unknown as SessionUpdatedEvent;
  }
  return null;
}

/** Parses one SSE `polled` message's `data` field into a `PolledEvent`, or
 * `null` if malformed — same convention as `parseSessionUpdatedEvent`. */
export function parsePolledEvent(data: string): PolledEvent | null {
  const parsed = parseJson(data);
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (p.type === 'polled' && typeof p.session_id === 'number' && typeof p.at === 'string') {
    return p as unknown as PolledEvent;
  }
  return null;
}

/** Parses one SSE `settings_updated` message's `data` field into a
 * `SettingsUpdatedEvent`, or `null` if malformed — same convention as
 * `parseHeadUpdatedEvent`. */
export function parseSettingsUpdatedEvent(data: string): SettingsUpdatedEvent | null {
  const parsed = parseJson(data);
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  return (parsed as Record<string, unknown>).type === 'settings_updated' ? { type: 'settings_updated' } : null;
}

/** Parses one SSE `lsp_updates_updated` message's `data` field (Issue #1033, docs/design.md §8): no payload
 * besides the type; `true` when it is that event, `false` if malformed. */
export function parseLspUpdatesUpdatedEvent(data: string): boolean {
  const parsed = parseJson(data);
  return typeof parsed === 'object' && parsed !== null && (parsed as Record<string, unknown>).type === 'lsp_updates_updated';
}

/** Parses one SSE `suggestions_updated` message's `data` field (Issue #347,
 * docs/design.md §24) into a `SuggestionsUpdatedEvent`, or `null` if
 * malformed — same convention as `parseHeadUpdatedEvent`. */
export function parseSuggestionsUpdatedEvent(data: string): SuggestionsUpdatedEvent | null {
  const parsed = parseJson(data);
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (p.type === 'suggestions_updated' && typeof p.session_id === 'number') {
    return p as unknown as SuggestionsUpdatedEvent;
  }
  return null;
}

/** Parses one SSE `questions_updated` message's `data` field (Issue #774,
 * docs/design.md §41) into a `QuestionsUpdatedEvent`, or `null` if malformed
 * — same convention as `parseSuggestionsUpdatedEvent`. */
export function parseQuestionsUpdatedEvent(data: string): QuestionsUpdatedEvent | null {
  const parsed = parseJson(data);
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (p.type === 'questions_updated' && typeof p.session_id === 'number') {
    return p as unknown as QuestionsUpdatedEvent;
  }
  return null;
}

/** Parses one SSE `suggestion_run_updated` message's `data` field (Issue
 * #380) into a `SuggestionRunUpdatedEvent`, or `null` if malformed — same
 * convention as `parseHeadUpdatedEvent`. */
export function parseSuggestionRunUpdatedEvent(data: string): SuggestionRunUpdatedEvent | null {
  const parsed = parseJson(data);
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const p = parsed as Record<string, unknown>;
  if (p.type === 'suggestion_run_updated' && typeof p.session_id === 'number') {
    return p as unknown as SuggestionRunUpdatedEvent;
  }
  return null;
}

/** The state of the live subscription, readable outside React (the Review-only page's `prepareHide` asks whether serpiff answers, docs/design.md §107). */
let liveStatus: SessionEventsStatus = 'idle';
export function sessionEventsStatus(): SessionEventsStatus {
  return liveStatus;
}

interface SessionEventsResult {
  /** Live `EventSource` connection state, for a header indicator.
   * `'idle'` while `sessionId` is `null` (nothing to connect to);
   * `'closed'` if the browser gave up on the connection for good (as
   * opposed to `'error'`, a drop it's still retrying). */
  status: SessionEventsStatus;
}

/**
 * Reads the settings again and drops the caches that depend on `auto_view_generated` if it moved
 * (docs/design.md §23 「設定の保存」, Issue #852). With no previous value to compare (never read,
 * or the cache was cleared) it drops them when `invalidateIfUnknown`, and leaves them be
 * otherwise: the first `open` reads the file list and the diffs for the first time too, so there is
 * nothing to drop. A failed read drops them whichever, since what changed is unknown.
 */
function refreshSettings(queryClient: QueryClient, { invalidateIfUnknown }: { invalidateIfUnknown: boolean }): void {
  const previous = queryClient.getQueryData<Settings>(keys.settings());
  // `fetchQuery` joins a fetch already in flight for the same key, which
  // may have been sent before the change and would answer with the old
  // value; cancel it so this read is always a new one.
  void queryClient
    .cancelQueries({ queryKey: keys.settings() })
    .then(() => queryClient.fetchQuery({ ...settingsQueryOptions(), staleTime: 0 }))
    .then((next) => {
      if (previous === undefined ? invalidateIfUnknown : previous.auto_view_generated !== next.auto_view_generated) {
        void invalidateViewedDependentQueries(queryClient);
      }
    })
    // Could not tell what changed: drop the caches to be safe.
    .catch(() => {
      void invalidateViewedDependentQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: keys.settings() });
    });
}

/** Subscribes to `GET /api/sessions/:id/events` for as long as `sessionId`
 * is non-null; closes the connection on unmount or when `sessionId`
 * changes (a fresh subscription is opened for the new id, if any). */
export function useSessionEvents(sessionId: number | null): SessionEventsResult {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<SessionEventsStatus>('idle');

  useEffect(() => {
    if (sessionId === null) {
      return;
    }

    const publish = (next: SessionEventsStatus) => {
      liveStatus = next;
      setStatus(next);
    };
    publish('connecting');
    // `EventSource` can't set a custom header, so the startup token
    // (docs/design.md §17 "起動トークン") rides along as a query param
    // here instead — `client.ts`'s ordinary `fetch` calls use the
    // `X-Serpiff-Token` header. `getToken()` is `null` for a plain
    // `serpiffd serve`, so this is a no-op URL then.
    const token = getRequestToken();
    const url = `/api/sessions/${sessionId}/events${token !== null ? `?token=${encodeURIComponent(token)}` : ''}`;
    const source = new EventSource(url);
    // The first `open` of this subscription has no earlier connection to have missed anything
    // from, so it does not drop caches for want of a previous settings value (see `refreshSettings`).
    let firstOpen = true;

    // Every `open` (the first one too) re-reads the suggestions: events sent
    // while no subscription was up are lost — during a reconnect, and also
    // while another session was being viewed (this hook only subscribes to
    // the viewed one). A run that ended in that gap would leave "Running…"
    // up from the cached response, since `useSuggestions` has
    // `staleTime: Infinity` (Issues #347, #379).
    source.addEventListener('open', () => {
      publish('open');
      // A pushed time from before this (re)connection may outlive a server restart; the session
      // info read below is the truth again (null until the first poll after a restart).
      useAppStore.getState().forgetPolled(sessionId);
      void queryClient.invalidateQueries({ queryKey: keys.suggestions(sessionId) });
      // And the questions (Issue #774): a turn that ended in the gap would
      // leave "Answering…" up, `useQuestions` being `staleTime: Infinity` too.
      void queryClient.invalidateQueries({ queryKey: keys.questions(sessionId) });
      // Same gap for `suggestion_run_updated` (Issue #380): a run of any
      // session may have ended while no connection was up.
      void queryClient.invalidateQueries({ queryKey: keys.sessions() });
      // A `head_updated` sent while no connection was up is lost too (docs/
      // design.md §3 "head の照合"): re-read the session info, whose head is
      // compared with the one last seen.
      // Default `cancelRefetch`: while the cache holds data (coming back
      // within gcTime, a reconnect) a GET already in flight, possibly sent
      // before this subscription and answering with a head from before a
      // missed push, is cancelled and one that starts after it is issued.
      // Costs one extra info GET (local, it only stamps `last_opened_at`).
      // With no data yet (the first load) TanStack joins the GET in flight
      // instead, so this is not guaranteed there (the 見送り in
      // docs/design.md §3).
      void queryClient.invalidateQueries({ queryKey: keys.session(sessionId), exact: true });
      // And what a `settings_updated` sent in the gap would have read (Issue #852,
      // docs/design.md §23 「設定の保存」, §44 「言語の決め方」): the settings (the viewed caches
      // follow `auto_view_generated`) and the language. A push sent while no
      // connection was up is lost, and the other paths (window focus, the app's window events, the
      // response of a PUT) do not reliably fill the gap. The settings are read to compare
      // `auto_view_generated` with the previous value and decide whether to drop the viewed caches.
      refreshSettings(queryClient, { invalidateIfUnknown: !firstOpen });
      firstOpen = false;
      void queryClient.invalidateQueries({ queryKey: keys.language() });
      // And a `lsp_updates_updated` sent in the gap (Issue #1033, docs/design.md §8): a check or an
      // update that finished while no connection was up.
      void queryClient.invalidateQueries({ queryKey: keys.lspUpdates() });
    });
    source.addEventListener('error', () => {
      // `readyState === CLOSED` means the browser has given up (no more
      // automatic reconnect attempts) — distinct from a drop it's still
      // retrying, which leaves `readyState` at `CONNECTING`.
      const closed = source.readyState === EventSource.CLOSED;
      publish(closed ? 'closed' : 'error');
      // A refusal (403 `consent_required`: an `EventSource` cannot read the status) closes the
      // stream for good. Read the consent state again; if it is required the gate puts the
      // consent screen back (docs/design.md §22 「止め方」).
      if (closed) void queryClient.invalidateQueries({ queryKey: consentKey });
    });
    source.addEventListener('head_updated', (raw) => {
      const event = parseHeadUpdatedEvent((raw as MessageEvent<string>).data);
      if (!event) return;
      // Only the session info: `useHeadReconcile` sees the new head in it and
      // drops the rest, announcing it once (docs/design.md §3 "head の照合").
      void queryClient.invalidateQueries({ queryKey: keys.session(event.session_id), exact: true });
    });
    // `session_updated` (a `github_sync` change, a retitled PR, a worktree
    // recreated by a refresh, ...) usually does not mean files/diffs went
    // stale, so it invalidates the session info and little else; what widens
    // it (leaving `import`, a worktree that was `missing`) and what is read
    // again regardless (queries left in an error state; never threads) is
    // decided by `onSessionUpdated` — see its doc.
    source.addEventListener('session_updated', (raw) => {
      const event = parseSessionUpdatedEvent((raw as MessageEvent<string>).data);
      if (!event) return;
      onSessionUpdated(queryClient, event.session_id);
    });

    // `polled` (docs/design.md §38): the time of the last sync.
    source.addEventListener('polled', (raw) => {
      const event = parsePolledEvent((raw as MessageEvent<string>).data);
      if (!event) return;
      // Only the footer's "Synced …" reads it, from the store: the session query is left alone.
      useAppStore.getState().notePolled(event.session_id, event.at);
    });

    // `suggestions_updated` (Issue #347, docs/design.md §24): a run started or
    // ended, or a suggestion changed state — only the
    // suggestions are re-read (nothing else about the session moved).
    source.addEventListener('suggestions_updated', (raw) => {
      const event = parseSuggestionsUpdatedEvent((raw as MessageEvent<string>).data);
      if (!event) return;
      void queryClient.invalidateQueries({ queryKey: keys.suggestions(event.session_id) });
    });

    // `questions_updated` (Issue #774, docs/design.md §41): a turn started or
    // ended, or a thread was deleted — only the questions are re-read.
    source.addEventListener('questions_updated', (raw) => {
      const event = parseQuestionsUpdatedEvent((raw as MessageEvent<string>).data);
      if (!event) return;
      void queryClient.invalidateQueries({ queryKey: keys.questions(event.session_id) });
    });

    // `suggestion_run_updated` (Issue #380, docs/design.md §24 「ほかの
    // セッションの実行の状態」): a run of ANY session started, ended or was
    // canceled (the server sends it to every connection, whatever
    // `sessionId` this one is for). Only the session list is re-read; what
    // finished is decided by `useSuggestionRunWatch` from the list's
    // before/after, not from this event.
    source.addEventListener('suggestion_run_updated', (raw) => {
      if (!parseSuggestionRunUpdatedEvent((raw as MessageEvent<string>).data)) return;
      void queryClient.invalidateQueries({ queryKey: keys.sessions() });
    });

    // `settings_updated` (docs/design.md §23 "設定の保存"): a server-wide
    // setting really changed. `auto_viewed` (so `viewed`, the decls'
    // `viewed`, `since-viewed`'s `decls`) depends on `auto_view_generated`
    // only — so the files and every diff (`diff`/`diffs`/`rendered`/
    // `since-viewed`) are refetched only when THAT value moved (a change of
    // `suggestion_ai_heading` alone leaves them be) — nothing else (session
    // info, threads, conversation…). The settings themselves are always
    // refetched, and compared with what was cached. The event carries no
    // session id, and every session's cache is affected, so all of them are
    // dropped. Threads are left alone, same as the `session_updated` widen
    // above — they don't depend on Viewed.
    source.addEventListener('settings_updated', (raw) => {
      if (!parseSettingsUpdatedEvent((raw as MessageEvent<string>).data)) return;
      // The UI language is a setting too (docs/design.md §44 「言語の決め方」).
      void queryClient.invalidateQueries({ queryKey: keys.language() });
      refreshSettings(queryClient, { invalidateIfUnknown: true });
      // docs/design.md §72: a setting such as `max_servers` can make a language server startable, so the
      // call marks are read again, `unavailable` ones included.
      void invalidateCallMarks(queryClient, sessionId, true);
    });

    // `lsp_updates_updated` (Issue #1033, docs/design.md §8 「入っている言語サーバーの更新」): a check
    // started or ended, or an update succeeded. No payload; read `GET /api/lsp/updates` again.
    source.addEventListener('lsp_updates_updated', (raw) => {
      if (!parseLspUpdatesUpdatedEvent((raw as MessageEvent<string>).data)) return;
      void queryClient.invalidateQueries({ queryKey: keys.lspUpdates() });
    });

    return () => {
      source.close();
      liveStatus = 'idle';
    };
  }, [sessionId, queryClient]);

  // Derived rather than an explicit `setStatus('idle')` in the effect above:
  // `sessionId === null` already fully determines this case at render time,
  // so there's nothing to synchronize with an external system for it.
  return { status: sessionId === null ? 'idle' : status };
}
