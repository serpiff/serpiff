// Bridges to the Tauri shell (docs/design.md §17 「IPC」). The window loads
// this page from the local server, and Tauri injects `__TAURI_INTERNALS__`
// into it; the capability that lets it call the dialog plugin is added by
// `crates/app`. In a plain browser none of this exists, so callers ask
// `canPickDirectory()` first and leave the feature out. `confirmAction` is the
// one exception: it works in both (the page's own dialog, §48).

import { getToken } from '../api/token';
import { askConfirm } from './confirmQueue';
import { isInputBlocked } from './inputBlock';

/**
 * True only inside the app window. `getToken() !== null` alone would also be
 * true for `serpiffd serve --token` opened in a browser, and
 * `__TAURI_INTERNALS__` alone would be true in a Tauri window that is not
 * this app's (e.g. a future one); both together mean "the serpiff app".
 */
export function isApp(): boolean {
  // The cheap test first: `getToken` reads `sessionStorage`, and a browser (the narrow screen's) has no `__TAURI_INTERNALS__`.
  return '__TAURI_INTERNALS__' in window && getToken() !== null;
}

/** Whether the native folder chooser is offered (inside the app only). */
export function canPickDirectory(): boolean {
  return isApp();
}

/**
 * Opens the native folder chooser and resolves to the absolute path picked,
 * or `null` when the user cancels. `defaultPath` is where it opens.
 *
 * The plugin is imported on first use, not at load: the browser build never
 * calls this, so it never fetches the plugin's chunk.
 */
export async function pickDirectory(defaultPath?: string): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  return open({ directory: true, multiple: false, defaultPath });
}

/**
 * A yes/no confirmation, asked in the page's own `ConfirmDialog` (docs/design.md §48 「アプリ内の確認と知らせ」), in the
 * app and in a browser alike. Not `window.confirm` (the app's plugin turns it into an async function whose Promise is
 * always truthy) and not the plugin's native dialog. Questions asked while one is open wait their turn. It resolves to
 * `false` when no answer can be had (the dialog is not mounted, or goes away): the actions it guards are destructive,
 * so not asking means not doing it.
 */
export function confirmAction(message: string): Promise<boolean> {
  return askConfirm(message);
}

/**
 * The macOS menu bar's bridge (docs/design.md §17 「メニュー」). Each page-aware
 * menu item has an event the app emits to `main` when it is chosen, and a
 * command that enables/disables it; to add an item, add a row here and its
 * counterparts in `crates/app` (`menu.rs`, `build.rs`, the capability). Both
 * functions do nothing outside the app, and on Windows/Linux, where the app
 * has no menu, the command is a no-op.
 */
const MENU_ITEMS = {
  'close-session': { event: 'menu://close-session', setEnabled: 'set_close_session_enabled' },
} as const;

export type MenuItemName = keyof typeof MENU_ITEMS;
/** The items whose enabled state the page sets. */
export type SwitchableMenuItemName = {
  [K in MenuItemName]: (typeof MENU_ITEMS)[K] extends { setEnabled: string } ? K : never;
}[MenuItemName];

/**
 * Waits for an event the app sent to this window (`emit_to(label)`). `listen` from
 * `@tauri-apps/api/event` has the target `Any`, so with two windows (docs/design.md §89) it would also
 * hear events meant for the other one; this listens on the current webview window only. Used for every
 * event the app sends (the menu's, the updater's, `serpiff:windows-changed`, `serpiff:open-in-window`).
 * Outside the app it is not to be called (check `isApp()` first).
 */
export async function listenOwnEvent<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void> {
  const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  return getCurrentWebviewWindow().listen<T>(event, handler);
}

/**
 * Calls `handler` each time the menu item is chosen. Returns the cleanup for
 * an effect; one called before the (dynamically imported) listener is
 * registered still removes it once it is.
 */
export function listenMenuEvent(item: MenuItemName, handler: () => void): () => void {
  if (!isApp()) return () => {};
  let cancelled = false;
  let unlisten: (() => void) | null = null;
  void listenOwnEvent(MENU_ITEMS[item].event, () => {
    // The loading overlay covers the window (§7): no menu action reaches the page under it.
    if (!isInputBlocked()) handler();
  })
    .then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    })
    .catch((err: unknown) => console.error('listening for the menu event failed', err));
  return () => {
    cancelled = true;
    unlisten?.();
    unlisten = null;
  };
}

/**
 * What the app sends on `updater://state` while it updates itself (docs/design.md §17 「自動更新」,
 * 「更新の間の表示」; the sender is `crates/app/src/updater.rs`). `percent` is left out when the
 * download's total size is unknown. `idle` ends it (a failure, or the app giving up); it can arrive twice.
 */
export type UpdaterState =
  | { phase: 'downloading'; percent?: number }
  | { phase: 'installing' }
  | { phase: 'relaunching' }
  | { phase: 'idle' };
/** The states that cover the window (everything but `idle`). */
export type UpdaterOverlayState = Exclude<UpdaterState, { phase: 'idle' }>;

/** The payload as a known state, or `null` for anything else (an unknown phase, a `percent` that is
 * not an integer from 0 to 100): a malformed event is dropped, not shown. */
function parseUpdaterState(payload: unknown): UpdaterState | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { phase, percent } = payload as { phase?: unknown; percent?: unknown };
  if (phase === 'downloading') {
    if (percent === undefined) return { phase };
    return typeof percent === 'number' && Number.isInteger(percent) && percent >= 0 && percent <= 100 ? { phase, percent } : null;
  }
  return phase === 'installing' || phase === 'relaunching' || phase === 'idle' ? { phase } : null;
}

/**
 * Calls `handler` with each state the app reports while it updates itself. Returns the cleanup for
 * an effect, with the same late-unlisten handling as `listenMenuEvent`. Not gated by the loading
 * overlay's input block: this is what raises it. Does nothing outside the app.
 */
export function listenUpdaterState(handler: (state: UpdaterState) => void): () => void {
  if (!isApp()) return () => {};
  let cancelled = false;
  let unlisten: (() => void) | null = null;
  // An event heard before the answer to the question below is newer than the answer.
  let heard = false;
  void listenOwnEvent<UpdaterState>('updater://state', (event) => {
    const state = parseUpdaterState(event.payload);
    if (!state) return;
    heard = true;
    handler(state);
  })
    .then(async (fn) => {
      if (cancelled) {
        fn();
        return;
      }
      unlisten = fn;
      // A window opened during an update has not heard the earlier stages (§89): ask the app for
      // the last one, once, now that the listener is in.
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const state = parseUpdaterState(await invoke('updater_phase'));
        if (state && state.phase !== 'idle' && !heard && !cancelled) handler(state);
      } catch (err: unknown) {
        console.error('asking for the updater state failed', err);
      }
    })
    .catch((err: unknown) => console.error('listening for the updater state failed', err));
  return () => {
    cancelled = true;
    unlisten?.();
    unlisten = null;
  };
}

/**
 * What the app asks the page to show (docs/design.md §48 「アプリ内の確認と知らせ」; the sender is
 * `crates/app/src/app_dialogs.rs`, whose `Kind` this mirrors). The page picks the words (`appDialog.*`).
 */
export type AppDialogKind =
  | { kind: 'updateAvailable'; newVersion: string; currentVersion: string; chats: number }
  | { kind: 'upToDate'; currentVersion: string }
  | { kind: 'updateCheckFailed'; error: string }
  | { kind: 'updateFailed'; error: string }
  | { kind: 'updateNotABundle' }
  | { kind: 'openAtLoginFailed'; enable: boolean; error: string };
export type AppDialogItem = { id: number } & AppDialogKind;
/** The buttons an answer can name: `ok` for a notice, `later` / `update` for the update question. */
export type AppDialogButton = 'ok' | 'later' | 'update';

/** The app's queue of dialogs, oldest first (the `get_app_dialogs` command). Empty outside the app. */
export async function fetchAppDialogs(): Promise<AppDialogItem[]> {
  if (!isApp()) return [];
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<AppDialogItem[]>('get_app_dialogs');
}

/**
 * Answers dialog `id` (the `answer_app_dialog` command). Resolves to `false` when the app ignored the answer (an
 * `id` it no longer has, or a button the dialog does not have): the page's view of the queue is out of date.
 */
export async function answerAppDialog(id: number, button: AppDialogButton): Promise<boolean> {
  if (!isApp()) return true;
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<boolean>('answer_app_dialog', { id, button });
}

/**
 * Calls `handler` each time the app's queue of dialogs changed (`app-dialogs://changed`, which carries
 * nothing: the page fetches the queue). Resolves to the cleanup once the listener is registered, so a caller
 * that reads the queue afterwards cannot miss a change in between. A caller that stops before then calls the
 * cleanup once it resolves (as `AppDialogBridge` does with `cancelled`). Resolves to a no-op outside the app
 * and when listening fails.
 */
export function listenAppDialogsChanged(handler: () => void): Promise<() => void> {
  if (!isApp()) return Promise.resolve(() => {});
  // Only this window's (docs/design.md §89): the app tells the window the dialogs are shown in.
  return listenOwnEvent('app-dialogs://changed', () => handler()).catch((err: unknown) => {
    console.error('listening for the app dialogs failed', err);
    return () => {};
  });
}

/** Opens the window of the other mode (the `open_new_window` command, docs/design.md §89 「画面の中の入口」): what the menu's
 * `Open … in New Window` does, for the window the button is in. `mode` is the mode this window shows now. Inside the app only. */
export function openNewWindow(mode: 'review' | 'develop'): void {
  if (!isApp()) return;
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('open_new_window', { mode }))
    .catch((err: unknown) => console.error('opening a new window failed', err));
}

/** Shows this window and brings it forward (the `focus_self` command): the window that applied a CLI open request while
 * two windows are open (docs/design.md §89 「CLI から開く要求」), and the consent gate that draws the agreement on a hidden
 * start (§17 「ログイン時の起動」). Inside the app only; a failure is only logged. */
export function focusSelf(): void {
  if (!isApp()) return;
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('focus_self'))
    .catch((err: unknown) => console.error('bringing the window forward failed', err));
}

/** Enables or disables the menu item (greyed out when disabled). */
export function setMenuItemEnabled(item: SwitchableMenuItemName, enabled: boolean): void {
  if (!isApp()) return;
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke(MENU_ITEMS[item].setEnabled, { enabled }))
    .catch((err: unknown) => console.error('updating the menu item failed', err));
}

/**
 * Shows `count` on the app's Dock icon (docs/design.md §34 「アプリのアイコンの
 * バッジ」); `0` (or less) clears it. Inside the app only. macOS-only in
 * effect: `setBadgeCount` is not supported on Windows, and a call that fails
 * (that, or the window being gone) is ignored — a missing badge is not
 * worth a message.
 */
export function setDockBadge(count: number): void {
  if (!isApp()) return;
  void import('@tauri-apps/api/window')
    .then(({ getCurrentWindow }) => getCurrentWindow().setBadgeCount(count > 0 ? count : undefined))
    .catch(() => {});
}

/**
 * Quits the app (the `quit_app` command): the consent screen's `同意しない` (docs/design.md
 * §22 「使用許諾契約書とプライバシーポリシーへの同意」). A no-op in a browser; returns whether
 * the quit was requested, so the caller can say something when it was not.
 */
export function quitApp(): Promise<boolean> {
  if (!isApp()) return Promise.resolve(false);
  return import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('quit_app'))
    .then(() => true)
    .catch((err: unknown) => {
      console.error('quitting failed', err);
      return false;
    });
}

type Invoke = typeof import('@tauri-apps/api/core').invoke;
let resolvedInvoke: Invoke | null = null;

/**
 * Resolves `invoke` ahead of `saveLocalStorage`, so that a call made while the page unloads (when no
 * task runs after the current one) starts the IPC at once.
 */
export function preloadInvoke(): Promise<void> {
  return import('@tauri-apps/api/core').then(
    ({ invoke }) => {
      resolvedInvoke = invoke;
    },
    (err: unknown) => console.error('loading the Tauri API failed', err),
  );
}

/**
 * Hands the app's `serpiff-` localStorage entries (a JSON object as a string) to the app, which
 * keeps them across restarts (the `save_local_storage` command, docs/design.md §64). Rejects when
 * the app refuses (too large, wrong shape) or the call fails. Once `preloadInvoke` has resolved, the
 * call starts synchronously.
 */
export function saveLocalStorage(entries: string): Promise<void> {
  if (resolvedInvoke) return resolvedInvoke<void>('save_local_storage', { entries });
  return import('@tauri-apps/api/core').then(({ invoke }) => invoke<void>('save_local_storage', { entries }));
}

/**
 * Lays `patch` (a JSON object text of the changed display preferences) over the app's saved ones
 * (the `save_app_prefs` command, docs/design.md §102 「書き方」). Resolves to the whole saved object as
 * JSON text; rejects (with the app's message) when the app refuses or the call fails. Callers send the
 * next one only after this returned.
 */
export function saveAppPrefs(patch: string): Promise<string> {
  if (resolvedInvoke) return resolvedInvoke<string>('save_app_prefs', { patch });
  return import('@tauri-apps/api/core').then(({ invoke }) => invoke<string>('save_app_prefs', { patch }));
}

/** The app's saved display preferences now, as JSON text (`null`: no row); rejects when the DB cannot be read (`load_app_prefs`, §102 「読み方」). */
export function loadAppPrefs(): Promise<string | null> {
  if (resolvedInvoke) return resolvedInvoke<string | null>('load_app_prefs');
  return import('@tauri-apps/api/core').then(({ invoke }) => invoke<string | null>('load_app_prefs'));
}

/** The event the app sends to every window after saving display preferences: the whole saved object as JSON text (§102 「2 つのウィンドウ」). */
export const APP_PREFS_CHANGED_EVENT = 'app-prefs-changed';
