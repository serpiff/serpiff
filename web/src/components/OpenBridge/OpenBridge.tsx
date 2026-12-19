import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { ApiError, apiGet } from '../../api/client';
import { keys } from '../../api/queries';
import type { OpenResponse } from '../../api/types';
import type { AppMode } from '../../lib/appMode';
import { useCan } from '../../lib/useCan';
import { closeModals } from '../../lib/closeModals';
import { readOpenMode, readOpenModeFromServer } from '../../lib/sessionMode';
import { isRemoteForbidden } from '../../lib/remoteAccess';
import { focusSelf } from '../../lib/tauri';
import { takeFreshWindow, windowRoleReady } from '../../lib/windowRole';
import { useAppStore } from '../../store';
import { isApplied, markApplied } from './openSeq';

/** The window event the app dispatches whenever a CLI open request changes state (crates/app). */
export const OPEN_EVENT = 'serpiff:open';

/** How often `GET /api/open` is read again while the server says it is still processing a request
 * (docs/design.md §7「セッションを開く間の表示」): a missed event cannot leave the header's "Opening…" indicator up. */
export const OPEN_POLL_MS = 1000;

/** Reads `GET /api/open` into the store. A failure of any kind (404 under `serpiffd serve`, a
 * network error) is ignored; only a non-404 is logged. */
async function fetchOpen(qc: QueryClient, disposed: () => boolean, setPolling: (raw: boolean) => void): Promise<void> {
  // Not sent at all once the bridge is gone (StrictMode's first mount, an unmount).
  if (disposed()) return;
  // A window of the app learns whether it is fixed before it reads: until then it would apply a request of the other mode.
  await windowRoleReady();
  if (disposed()) return;
  try {
    const { opening, opening_modes, session_id, seq, mode, develop_pr } = await apiGet<OpenResponse>('/api/open');
    // Nothing is applied once the bridge is gone (StrictMode's first mount, an unmount): the
    // server keeps the request, so the next mount's read gets it, and it is not yet remembered.
    if (disposed()) return;
    // The server's own `opening` keeps the polling going (a missed event, §7), for any mode. The header shows the requests of
    // its own mode only (§89 「1 つのウィンドウにだけ出すもの」): the store gets the modes, `OpeningIndicator` picks the current one.
    // An older server that sends no `opening_modes` is both modes, so the indicator is up in either.
    setPolling(opening);
    const serverModes: readonly AppMode[] = opening ? (opening_modes ?? ['review', 'develop']) : [];
    // A window the menu just opened has not applied anything: the request the server still holds is an old one, not for it
    // (§89). Always counted as applied: `seq` is the last request that succeeded, and one being processed has none yet.
    if (takeFreshWindow() && seq !== null && !isApplied(seq)) markApplied(seq);
    const isNew = session_id !== null && seq !== null && !isApplied(seq);
    // Which mode a Review-side open lands in depends on the session (a Develop branch session is opened in
    // Develop, docs/design.md §59, Issue #1168): `GET /api/sessions/{id}` says, with the indicator raised meanwhile
    // (the session may be just made, and the server's modes are copied only after the read).
    let openMode: 'develop' | 'review' = 'review';
    if (isNew && mode !== 'develop') {
      // The request is a Review one: Review is up in the indicator while the session is read, and the modes of other
      // requests the server runs (a Develop one in parallel) stay.
      useAppStore.getState().setOpeningModes(serverModes.includes('review') ? serverModes : [...serverModes, 'review']);
      // Two windows (§89) decide from the server's answer alone, with the same default when it does not come, so that
      // their different caches cannot make both apply the request (or both drop it). Not airtight: an answer that comes
      // near the time limit (OPEN_MODE_READ_MS) can reach one window and not the other, and then both apply or both drop it.
      openMode =
        useAppStore.getState().fixedMode === null ? await readOpenMode(qc, session_id) : ((await readOpenModeFromServer(qc, session_id)) ?? 'review');
      if (disposed()) return;
    }
    const state = useAppStore.getState();
    // While two windows are open each applies only the requests of its own mode (§89 「CLI から開く要求」); a request
    // for the other one is dropped, and counted as applied so that this window does not apply it later (a reload, the
    // other window closing). 
    const fixed = state.fixedMode;
    const targetMode: 'develop' | 'review' | null = develop_pr || mode === 'develop' ? 'develop' : session_id !== null ? openMode : null;
    if (fixed !== null && seq !== null && !isApplied(seq) && targetMode !== null && targetMode !== fixed) {
      markApplied(seq);
      state.setOpeningModes(serverModes);
      return;
    }
    // The server's own state. A late answer is corrected by the next read.
    state.setOpeningModes(serverModes);
    // The Chrome extension's D that opens the Develop dialog of a pull request has no session
    // (`session_id` null; docs/design.md §37「Review と Develop のどちらで開くか」). Applied once per window
    // like any request; `requestDevelopFromPr` switches to Develop and opens the dialog. Judged before
    // `session_id` on the premise that the server never returns both at once. The Review selection and the
    // session list stay (no session is made); the repository list is read again, since a `repo_id` the web
    // does not know yet would make the dialog fall back to another repository (as `mode: develop` does).
    if (develop_pr && seq !== null && !isApplied(seq)) {
      markApplied(seq);
      closeModals();
      void qc.invalidateQueries({ queryKey: keys.repos() });
      state.requestDevelopFromPr(develop_pr.repo_id, develop_pr.number);
      if (fixed !== null) focusSelf();
      return;
    }
    // Each request is applied once per window: the server returns the last one on every read, and
    // re-applying would close the modals the user opened since.
    if (isNew && session_id !== null && seq !== null && !isApplied(seq)) {
      markApplied(seq);
      // A session the server just created is not in the list yet: without this the switcher would
      // vanish.
      void qc.invalidateQueries({ queryKey: keys.sessions() });
      closeModals();
      if (mode === 'develop') {
        // `serp worktree open` is the one entrance to the Develop mode (docs/design.md §62); the
        // Review mode's selection stays as it was. A session made just now may not be in the web's
        // lists yet, and the repository's `clone_session_id` may be stale: read them again (the
        // Develop screen waits for the reads before it judges the id, as for a creation).
        void qc.invalidateQueries({ queryKey: keys.repos() });
        void qc.invalidateQueries({ queryKey: keys.developStatus() });
        state.openSessionInDevelop(session_id);
        if (fixed !== null) focusSelf();
      } else {
        // Any other CLI / Orca / Chrome-extension open (or an older server, `mode` missing) is an
        // entrance to a review: the Review mode (docs/design.md §59).
        if (openMode === 'develop') {
          void qc.invalidateQueries({ queryKey: keys.repos() });
          void qc.invalidateQueries({ queryKey: keys.developStatus() });
          state.openSessionInDevelop(session_id);
          if (fixed !== null) focusSelf();
          return;
        }
        state.setAppMode('review');
        // Already shown: the selection (and with it the drafts and the view) stays.
        if (state.selectedSessionId !== session_id) {
          // Same selection as picking it in the switcher (records when, §7「一覧に無いセッションの選択」).
          // A session deleted since is dropped by the session list / `StaleSessionGuard` as there.
          state.setSelectedSessionId(session_id);
        }
        if (fixed !== null) focusSelf();
      }
    }
  } catch (e) {
    // 404 is `serpiffd serve` (no window): nothing to show, silently.
    if (!(e instanceof ApiError && (e.status === 404 || isRemoteForbidden(e)))) console.warn('GET /api/open failed', e);
  }
}

/**
 * Mirrors the server's CLI open requests (docs/design.md §7「セッションを開く間の表示」, §30
 * 「`--open`」): reads `GET /api/open` at mount (the page loads after the token is captured, so
 * this is "at startup"), whenever the app dispatches `serpiff:open`, and every second while the
 * server says it is still `opening`. `opening_modes` goes to the store for the header's `OpeningIndicator` (the window stays usable meanwhile); a
 * `session_id` switches sessions in place, and a `develop_pr` (the Chrome extension's D) opens the Develop dialog of that pull request, once per request (`seq`). Renders nothing. The reads are sent one at a time (requests that pile up meanwhile become one more read).
 */
export function OpenBridge() {
  const qc = useQueryClient();
  // The server's `opening` itself (whatever the mode): every window keeps reading while a request is processed, so a
  // missed `serpiff:open` cannot leave the indicator up in the window it is shown in.
  const [polling, setPolling] = useState(false);
  const enqueueRef = useRef<(() => void) | null>(null);
  // Not from outside (§94): the CLI's open requests are the Mac's, and the route is not served. Not on the Review-only page either (§107): the request is the app window's.
  const canOpen = useCan('openBridge');

  useEffect(() => {
    if (!canOpen) return;
    let disposed = false;
    // One read at a time. A request that arrives while one is out only sets `again`, so at most one
    // more read follows however many events or polls came in meanwhile.
    let running = false;
    let again = false;
    const enqueue = () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      void (async () => {
        do {
          again = false;
          await fetchOpen(qc, () => disposed, setPolling);
        } while (again && !disposed);
        running = false;
      })();
    };
    enqueueRef.current = enqueue;
    enqueue();
    window.addEventListener(OPEN_EVENT, enqueue);
    return () => {
      disposed = true;
      enqueueRef.current = null;
      window.removeEventListener(OPEN_EVENT, enqueue);
    };
  }, [qc, canOpen]);

  useEffect(() => {
    if (!polling || !canOpen) return;
    const id = setInterval(() => enqueueRef.current?.(), OPEN_POLL_MS);
    return () => clearInterval(id);
  }, [polling, canOpen]);

  return null;
}
