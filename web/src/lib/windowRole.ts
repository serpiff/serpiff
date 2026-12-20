// This window's place among the app's windows (docs/design.md §89 「web が自分の立場を知る」): the app has a Review
// window and a Develop window at most, and while both are open each is fixed to its mode (`fixedMode` in the store).
// Started once at page load, inside the app only.

import type { QueryClient } from '@tanstack/react-query';

import { keys } from '../api/queries';
import type { AppMode } from './appMode';
import { closeModals } from './closeModals';
import { forwardedTarget, parseForwardedAction } from './otherWindow';
import { isApp, listenOwnEvent } from './tauri';
import { useAppStore } from '../store';

/** What `window_role` and `serpiff:windows-changed` carry. */
interface WindowRole {
  label?: unknown;
  fixed_mode?: unknown;
  fresh?: unknown;
  can_open_new_window?: unknown;
  can_set_dock_badge?: unknown;
  pending?: unknown;
}

/** The mode in `?mode=review|develop` (what the app puts on a window it opens), or `null`. Read before
 * `captureSessionFromUrl` removes it; a `session` next to it means the browser's `?session=&mode=develop` (§62), not a window's mode. */
export function readWindowModeFromUrl(search: string = location.search): AppMode | null {
  const params = new URLSearchParams(search);
  if (params.has('session')) return null;
  const mode = params.get('mode');
  return mode === 'review' || mode === 'develop' ? mode : null;
}

/** Where the window keeps its mode for a reload (`sessionStorage` is the window's own and survives a reload; the shared
 * `localStorage` holds the other window's mode as well). */
export const WINDOW_MODE_KEY = 'serpiff-window-mode';

export function readStoredWindowMode(): AppMode | null {
  try {
    const v = sessionStorage.getItem(WINDOW_MODE_KEY);
    return v === 'review' || v === 'develop' ? v : null;
  } catch {
    return null;
  }
}

function storeWindowMode(mode: AppMode): void {
  try {
    sessionStorage.setItem(WINDOW_MODE_KEY, mode);
  } catch {
    // The next load starts from the address's or the shared mode, and the app's answer corrects it.
  }
}

/** The mode this page starts in: the address's `?mode=` (a window the app just made), else the one this window stored
 * before a reload; `null` when neither says (a browser, a first load of the only window). The caller applies it before the
 * first render so that no effect runs for the wrong mode. */
export function startingWindowMode(): AppMode | null {
  return readWindowModeFromUrl() ?? readStoredWindowMode();
}

/** How long a read waits for the app's answer about the role before it counts the window as not fixed. */
export const ROLE_WAIT_MS = 3000;

let pendingRole: Promise<void> | null = null;
/** Resolves once the app has said whether this window is fixed, the question failed, or {@link ROLE_WAIT_MS} passed: the open
 * request waits for it, so a window not yet known to be fixed does not apply a request of the other mode. At once outside the app. */
export async function windowRoleReady(): Promise<void> {
  if (pendingRole === null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pendingRole,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ROLE_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let fresh = false;
// The first read has taken `fresh` (or nothing was to be taken): an answer that comes later than that is ignored.
let freshSettled = false;
/** Whether the window was opened from the menu and has not read the server's last open request yet (the role's `fresh`);
 * true once, for the first read (§89 「CLI から開く要求」). */
export function takeFreshWindow(): boolean {
  const v = fresh;
  fresh = false;
  freshSettled = true;
  return v;
}

/** Forgets what the module remembers of the page's first reads (tests only: the module outlives a test). */
export function resetFreshForTest(): void {
  fresh = false;
  freshSettled = false;
}

/** What the app says about a second window (§109); anything but `true` is "cannot", so an older app does not show the button. */
function roleCanOpenNewWindow(role: unknown): boolean {
  return (role as WindowRole | null)?.can_open_new_window === true;
}

function roleCanSetDockBadge(role: unknown): boolean {
  return (role as WindowRole | null)?.can_set_dock_badge === true;
}

function roleMode(role: unknown): AppMode | null {
  const mode = (role as WindowRole | null)?.fixed_mode;
  return mode === 'review' || mode === 'develop' ? mode : null;
}

/** Runs the action the other window handed over (`serpiff:open-in-window`) — only when it goes to this window's own mode:
 * with the roles out of step for a moment the two windows must not hand it back and forth. A session it just made is not
 * in this window's lists yet: they are read again before the action (as `OpenBridge` does for a request from outside), and
 * the modals are closed as it does (not for `setAppMode`, which only brings the window forward). */
export function runForwarded(qc: QueryClient, payload: unknown): void {
  const forwarded = parseForwardedAction(payload);
  if (forwarded === null) return;
  const fixed = useAppStore.getState().fixedMode;
  if (fixed !== null && forwardedTarget(forwarded) !== fixed) {
    console.warn('an action for the other window arrived here; dropped', forwarded.action);
    return;
  }
  void qc.invalidateQueries({ queryKey: keys.sessions() });
  void qc.invalidateQueries({ queryKey: keys.repos() });
  void qc.invalidateQueries({ queryKey: keys.developStatus() });
  if (forwarded.action !== 'setAppMode') closeModals();
  const store = useAppStore.getState() as unknown as Record<string, (...args: unknown[]) => void>;
  store[forwarded.action]!(...forwarded.args);
}

/** Asks the app for this window's role, follows its changes, tells it each mode this window is in, and runs what the other
 * window hands over. Does nothing outside the app (a browser, Storybook). Returns the cleanup. */
export function startWindowRole(qc: QueryClient): () => void {
  if (!isApp()) return () => {};
  let stopped = false;
  const cleanups: Array<() => void> = [];

  const reportMode = (mode: AppMode) => {
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('report_mode', { mode }))
      .catch((err: unknown) => console.error('reporting the mode failed', err));
  };
  // Reported only while the window is not fixed (the app knows the mode of a fixed one, and a page that restarted with the
  // other window's stored mode must not overwrite it), and not before the app's answer says whether it is.
  let roleKnown = false;
  let reported: AppMode | null = null;
  const reportIfNeeded = () => {
    const state = useAppStore.getState();
    if (!roleKnown || state.fixedMode !== null || state.appMode === reported) return;
    reported = state.appMode;
    reportMode(reported);
  };
  storeWindowMode(useAppStore.getState().appMode);
  cleanups.push(
    useAppStore.subscribe((state, prev) => {
      if (state.appMode !== prev.appMode) storeWindowMode(state.appMode);
      reportIfNeeded();
    }),
  );

  // An event heard before the answer is newer than the answer (as in `listenUpdaterState`).
  let heard = false;
  pendingRole = (async () => {
    const listen = async (event: string, handler: (payload: unknown) => void) => {
      try {
        const off = await listenOwnEvent<unknown>(event, (e) => handler(e.payload));
        if (stopped) off();
        else cleanups.push(off);
      } catch (err) {
        console.error(`listening for ${event} failed`, err);
      }
    };
    await listen('serpiff:windows-changed', (payload) => {
      heard = true;
      useAppStore.getState().setCanOpenNewWindow(roleCanOpenNewWindow(payload));
      useAppStore.getState().setCanSetDockBadge(roleCanSetDockBadge(payload));
      useAppStore.getState().setFixedMode(roleMode(payload));
      // Out of a fixed state (the other window closed): the mode this window is in was not reported meanwhile.
      reportIfNeeded();
    });
    await listen('serpiff:open-in-window', (payload) => runForwarded(qc, payload));
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      // The mode is for a window the app has no report of yet (its menu text, title and CLI target follow it).
      const role = await invoke<WindowRole>('window_role', { mode: useAppStore.getState().appMode });
      // `fresh` is taken from the answer whatever was heard: the app tells it once (`take_role`). `fixed_mode` of an older
      // answer than an event is dropped.
      if (!heard) {
        useAppStore.getState().setCanOpenNewWindow(roleCanOpenNewWindow(role));
        useAppStore.getState().setCanSetDockBadge(roleCanSetDockBadge(role));
        useAppStore.getState().setFixedMode(roleMode(role));
      }
      if (!freshSettled) fresh = (role as WindowRole | null)?.fresh === true;
      // What the other window handed over before this page listened (the app kept it for this answer).
      const pending = (role as WindowRole | null)?.pending;
      if (pending !== undefined && pending !== null) runForwarded(qc, pending);
    } catch (err) {
      console.error('asking for the window role failed', err);
    }
    roleKnown = true;
    reportIfNeeded();
  })();

  return () => {
    stopped = true;
    for (const c of cleanups) c();
  };
}
