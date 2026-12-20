// Handing a mode change over to the other window (docs/design.md §89 「web が自分の立場を知る」). While the app has a
// Review window and a Develop window, each stays in its mode: an action that would take this window to the other mode is not
// run here but given to the app (`open_in_other_window`), which brings the other window forward and sends it the same action
// (`serpiff:open-in-window`). This module only knows the names and the argument shapes of those actions; the store calls
// `forwardToOtherWindow` from its mode-changing actions, and `lib/windowRole.ts` runs what arrives.

import { isApp } from './tauri';

/** The store actions that may be handed over: every one that changes `appMode`, with the mode it goes to (`mode`: where
 * the action takes the window, or `arg0` for `setAppMode`, whose first argument is it) and the shape of its arguments.
 * The receiver ignores any other name. */
export const FORWARDED_ACTIONS = {
  setAppMode: { mode: 'arg0', args: ['mode'] },
  openSessionInReview: { mode: 'review', args: ['id'] },
  openSessionInDevelop: { mode: 'develop', args: ['id'] },
  openChatInDevelop: { mode: 'develop', args: ['id', 'id'] },
  openBotInDevelop: { mode: 'develop', args: ['id'] },
  openStandaloneInDevelop: { mode: 'develop', args: ['id'] },
  requestDevelopFromPr: { mode: 'develop', args: ['id', 'id'] },
} as const;

export type ForwardedActionName = keyof typeof FORWARDED_ACTIONS;

export interface ForwardedAction {
  action: ForwardedActionName;
  args: unknown[];
}

/** The mode the action takes the window to. */
export function forwardedTarget(f: ForwardedAction): 'review' | 'develop' {
  const mode = FORWARDED_ACTIONS[f.action].mode;
  return mode === 'arg0' ? (f.args[0] as 'review' | 'develop') : mode;
}

/** The payload of `serpiff:open-in-window` as a known action with well-formed arguments, or `null` (dropped). */
export function parseForwardedAction(payload: unknown): ForwardedAction | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const { action, args } = payload as { action?: unknown; args?: unknown };
  if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(FORWARDED_ACTIONS, action)) return null;
  if (!Array.isArray(args)) return null;
  const shape = FORWARDED_ACTIONS[action as ForwardedActionName].args as readonly string[];
  if (args.length !== shape.length) return null;
  for (let i = 0; i < shape.length; i++) {
    const v: unknown = args[i];
    if (shape[i] === 'mode' ? v !== 'review' && v !== 'develop' : typeof v !== 'number' || !Number.isInteger(v) || v <= 0) return null;
  }
  return { action: action as ForwardedActionName, args };
}

/** Gives the action to the other window (the app brings it forward and runs it there). Inside the app only. When the app
 * refuses (the other window closed in the meantime: "only one window is open"), the app is asked whether the window is still fixed and
 * `onFailure(stillFixed)` runs: when the window is no longer fixed the caller does the action itself, so the press is not
 * lost; when it still is (or the app cannot say), the action is dropped. */
export function forwardToOtherWindow(action: ForwardedActionName, args: unknown[], onFailure: (stillFixed: boolean) => void): void {
  if (!isApp()) return;
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('open_in_other_window', { payload: { action, args } }))
    .catch(async (err: unknown) => {
      console.error('opening in the other window failed', err);
      let stillFixed = true;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        // Not `window_role`: that answer is given once, with the `fresh` and the handed-over action of the window.
        const fixed = await invoke<unknown>('window_fixed_mode');
        stillFixed = fixed === 'review' || fixed === 'develop';
      } catch (e) {
        console.error('asking for the window role failed', e);
      }
      onFailure(stillFixed);
    });
}
