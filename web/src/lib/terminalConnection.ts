// Pure decisions for the terminal panel's WebSocket (docs/design.md §27
// "プロトコル" / "画面"): what to do after a close, how a control message is
// read, what input is sent. Framework-free, like `history.ts`; the actual
// `WebSocket` / xterm wiring lives in `components/Terminal/TerminalView.tsx`.

import type { T } from '../i18n';

/** The close code the server uses when another connection took the terminal
 * over (docs/design.md §27 "プロトコル"). */
export const CLOSE_REPLACED = 4001;
/** Going away: the session was deleted or the server is shutting down. */
export const CLOSE_GOING_AWAY = 1001;
/** The shell could not be started, or the session is being deleted. */
export const CLOSE_REJECTED = 1011;

/** Delays before each automatic reconnect: 1s, 2s, 4s, 8s, 16s (then the
 * panel waits for a click). */
export const RECONNECT_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 16000];

/** A connection that stayed open at least this long counts as healthy: the
 * attempt counter starts over after it, so a server that accepts and closes
 * at once (shutting down) cannot keep the panel retrying forever. */
export const STABLE_OPEN_MS = 10_000;

/** What the panel shows when it is not connected and not retrying. */
/** The 1011 reason of a connection whose worktree slot was given to another session (docs/design.md
 * §42): the layout is dropped with it, and a reconnect would take a worktree back, so only a click does. */
export const RELEASED_REASON = 'The worktree was given to another session';

/** Whether a close is the swap of the session's slot (see {@link RELEASED_REASON}). */
export function isReleasedClose(code: number, reason: string): boolean {
  return code === CLOSE_REJECTED && reason === RELEASED_REASON;
}

export type TerminalDisconnect =
  /** Another tab or window took the terminal over (4001). */
  | { kind: 'replaced' }
  /** The server refused or could not start the shell (1011). */
  | { kind: 'failed'; reason: string }
  /** Gave up reconnecting after a drop (1001, 1006, …). */
  | { kind: 'lost' };

export type ReconnectDecision =
  | { action: 'retry'; delayMs: number; attempt: number }
  | { action: 'stop'; disconnect: TerminalDisconnect };

/**
 * What to do after the socket closed.
 *
 * - 4001 (replaced): never reconnect by itself — two tabs would take the
 *   terminal back and forth forever. The panel waits for a click.
 * - 1011 (rejected / failed to start): not retried by itself either (a
 *   shell that cannot start would fail again, and a session being deleted is
 *   going away); the server's reason is shown, and a click reconnects, so a
 *   refused-during-deletion terminal is usable again once the deletion
 *   failed.
 * - everything else (1001 shutdown or deletion, 1006 a dropped or refused
 *   connection, …): retried with a growing delay, {@link RECONNECT_DELAYS_MS}
 *   long at most, then a click.
 *
 * `attempt` is how many automatic retries in a row have been made
 * (0 for the first close); `openMs` is how long the connection that just
 * closed was open (`null` if it never opened).
 */
export function decideReconnect(
  code: number,
  reason: string,
  attempt: number,
  openMs: number | null,
): ReconnectDecision {
  if (code === CLOSE_REPLACED) return { action: 'stop', disconnect: { kind: 'replaced' } };
  if (code === CLOSE_REJECTED) return { action: 'stop', disconnect: { kind: 'failed', reason } };
  const used = openMs !== null && openMs >= STABLE_OPEN_MS ? 0 : attempt;
  if (used >= RECONNECT_DELAYS_MS.length) return { action: 'stop', disconnect: { kind: 'lost' } };
  return { action: 'retry', delayMs: RECONNECT_DELAYS_MS[used], attempt: used + 1 };
}

/** Whether a close must be followed by a look at the layout before anything else (docs/design.md
 * §27 「タブと分割」): the shell may have left the layout (another window's PUT, a swap or
 * deletion of the slot), which the browser only reports as 1001, 1011 `The terminal was closed`, or
 * a 1006 for the handshake's 404. If it is gone, the pane goes away instead of retrying. Only 4001
 * is exempt: the shell is there, another connection has it. */
export function shouldRecheckLayout(code: number): boolean {
  return code !== CLOSE_REPLACED;
}

/** The line the panel shows for a disconnect (docs/design.md §27 "画面"). */
export function disconnectMessage(d: TerminalDisconnect, t: T): string {
  switch (d.kind) {
    case 'replaced':
      return t('terminal.replaced');
    case 'failed':
      return d.reason === '' ? t('terminal.startFailed') : t('terminal.failedReason', { reason: d.reason });
    case 'lost':
      return t('terminal.lost');
  }
}

/** `ws://host/api/sessions/{id}/terminal?shell=…&token=…`; the scheme follows the
 * page's (`wss:` under https). `token` is required — the caller does not
 * connect without one. `open` (`&open=1`) is the reader's own click to connect:
 * the server then touches the session and starts a worktree assignment when it
 * has none. The first connect and the automatic reconnects are plain (a session
 * without a worktree closes 1011 `The session has no worktree` after a short
 * wait), so they cannot take a slot the reader did not ask for (docs/design.md
 * §42 「割り当て」). */
export function terminalUrl(
  sessionId: number,
  shellId: string,
  token: string,
  location: { protocol: string; host: string },
  open = false,
): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/api/sessions/${sessionId}/terminal?shell=${encodeURIComponent(shellId)}&token=${encodeURIComponent(token)}${open ? '&open=1' : ''}`;
}

/** A control message from the server (a text frame), or `null` for anything
 * else. `code` is `null` when the server could not tell. */
export type TerminalControl =
  | { type: 'exited'; code: number | null }
  /** The session has no worktree yet and the server waits for its assignment (§42) before it
   * starts the shell; output (or `replayed`) follows. */
  | { type: 'preparing' };

export function parseTerminalControl(text: string): TerminalControl | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const p = parsed as Record<string, unknown>;
  if (p.type === 'preparing') return { type: 'preparing' };
  if (p.type !== 'exited') return null;
  return { type: 'exited', code: typeof p.code === 'number' ? p.code : null };
}

/** A first input (§47: `claude auth login` into a new tab) waits for the shell's startup to be over,
 * so it does not mix with what the shell does while it starts (fish 4 asks the terminal questions,
 * DA1 and others, and an rc file may be interactive): it is typed once output has come after the
 * replay (the prompt) and then stopped for this long. No OSC 133 mark is waited for: some shells
 * never send one. */
export const FIRST_INPUT_QUIET_MS = 300;
/** ... and when output never stops (or never starts) it is typed after this long anyway. */
export const FIRST_INPUT_MAX_WAIT_MS = 5000;

/** The server's marker that the replay of its kept output is over (sent once
 * per connection, even when the replay was empty). */
export function isReplayedControl(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === 'replayed';
  } catch {
    return false;
  }
}

/** The line written into the terminal when the shell ended. */
export function exitedLine(code: number | null, t: T): string {
  return code === null ? t('terminal.exited') : t('terminal.exitedCode', { code });
}

/** Once the shell has exited, only Enter does anything: it restarts the
 * shell. Everything else typed is dropped (there is no shell to read it, and
 * sending it would land in the next one). */
export function isRestartKey(data: string): boolean {
  return data === '\r';
}

/** What to do with what xterm emitted on `onData`/`onBinary`.
 * - while the kept output is replayed (`replaying`): nothing — what xterm
 *   emits then answers the OLD output's queries and must not reach the live
 *   shell (an Enter then does not restart either: `exited` is not known yet);
 * - after the shell exited: Enter restarts, the rest is dropped;
 * - otherwise: sent. */
export function decideInput(
  state: { replaying: boolean; exited: boolean },
  data: string,
): 'send' | 'restart' | 'drop' {
  if (state.replaying) return 'drop';
  if (state.exited) return isRestartKey(data) ? 'restart' : 'drop';
  return 'send';
}

export function resizeMessage(cols: number, rows: number): string {
  return JSON.stringify({ type: 'resize', cols, rows });
}

export const RESTART_MESSAGE = JSON.stringify({ type: 'restart' });

/** Whether a fit result differs from the size last sent (`null`: nothing sent
 * yet on this connection), and is usable (the server ignores 0). */
export function shouldSendResize(
  last: { cols: number; rows: number } | null,
  cols: number,
  rows: number,
): boolean {
  if (!(cols > 0 && rows > 0)) return false;
  return last === null || last.cols !== cols || last.rows !== rows;
}

/** xterm's `onData`: a JS string, sent as UTF-8. */
export function encodeInput(data: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(data);
}

/** xterm's `onBinary`: a "binary string" (one char per byte, 0–255 — the
 * mouse reports that are not valid UTF-8). Sent byte for byte, NOT as UTF-8
 * (which would turn every byte ≥ 0x80 into two). */
export function encodeBinaryInput(data: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) bytes[i] = data.charCodeAt(i) & 0xff;
  return bytes;
}

/** `Ctrl+\`` — the open/close shortcut. Ctrl on macOS too, since ⌘+` is the
 * OS's own window switcher. Two ways to be that key: the physical key
 * (`e.code === 'Backquote'`, whatever it types — without Shift, which makes
 * it `~`), or the character itself (`e.key === '`'`), which is how a JIS
 * keyboard types it: Shift+@ (`code` `BracketLeft`). */
export function isTerminalToggleShortcut(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  code: string;
  key: string;
}): boolean {
  if (!e.ctrlKey || e.metaKey || e.altKey) return false;
  return e.key === '`' || (e.code === 'Backquote' && !e.shiftKey);
}

/** What a terminal key combination asks of the layout (docs/design.md §27 「タブと分割」「キー」). */
export type TerminalCommand = 'new-tab' | 'split' | 'focus-prev' | 'focus-next' | 'tab-prev' | 'tab-next';

/**
 * The tab and split keys (macOS), or `null`. Like {@link isTerminalToggleShortcut} they must reach
 * the window even from the terminal, so `TerminalView` makes xterm skip them.
 *
 * - `Ctrl+Shift+\``: a new tab. On a US keyboard that is `~` (`Shift+Backquote`); on a JIS one
 *   the same `~` is `Shift+^` (JIS's `\`` is `Shift+@`, which is already the toggle).
 * - `⌘\`: split. A JIS keyboard types `¥` (`IntlYen`) there.
 * - `⌘⌥←` / `⌘⌥→`: focus the previous / next pane.
 * - `⌘⇧[` / `⌘⇧]`: the previous / next tab. By character, not by physical key: JIS has `[` and
 *   `]` on other keys than a US keyboard does. Shift makes them `{` / `}`.
 */
export function terminalShortcut(e: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  code: string;
  key: string;
}): TerminalCommand | null {
  if (e.ctrlKey && !e.metaKey && !e.altKey) {
    return e.key === '~' || (e.code === 'Backquote' && e.shiftKey) ? 'new-tab' : null;
  }
  if (!e.metaKey || e.ctrlKey) return null;
  if (e.altKey) {
    if (e.shiftKey) return null;
    if (e.key === 'ArrowLeft') return 'focus-prev';
    if (e.key === 'ArrowRight') return 'focus-next';
    return null;
  }
  if (e.shiftKey) {
    if (e.key === '[' || e.key === '{') return 'tab-prev';
    if (e.key === ']' || e.key === '}') return 'tab-next';
    return null;
  }
  return e.key === '\\' || e.key === '¥' || e.code === 'IntlYen' ? 'split' : null;
}
