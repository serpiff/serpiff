// Pure decisions for the Claude chat's WebSocket (docs/design.md §47 "server" / §27 "プロトコル"):
// the URL, and what to do after a close. Framework-free, like `terminalConnection.ts`, whose
// delays and constants it shares; the socket itself lives in `components/ClaudeChat/useClaudeChat.ts`.

import type { T } from '../i18n';
import { CLOSE_REJECTED, CLOSE_REPLACED, RECONNECT_DELAYS_MS, STABLE_OPEN_MS } from './terminalConnection';

export { CLOSE_REJECTED, CLOSE_REPLACED, RECONNECT_DELAYS_MS, STABLE_OPEN_MS };

/** "Policy violation": the outward listener ends the connection because remote access was turned off or the device was revoked
 * (docs/design.md §91, §98). Retrying cannot help; a click reconnects. */
export const CLOSE_POLICY = 1008;

/** "Try again later": the connection did not keep up, or the worktree could not be read just now. */
export const CLOSE_TRY_AGAIN = 1013;

/** The reason of the 1011 the server closes a closed chat's connection with (docs/design.md §59); worded by the dictionary. */
export const CHAT_CLOSED_REASON = 'The chat was closed';

/** The reasons of the 1011 the server closes a bot's connection with when the bot is gone (docs/design.md §76): "The bot was deleted" and
 * "failed to attach: …" with the same words in it. Worded by the dictionary. */
export const BOT_DELETED_REASON = 'The bot was deleted';

/** Whether a 1011's reason says the bot is gone. */
export function isBotDeletedReason(reason: string): boolean {
  return reason === BOT_DELETED_REASON || (reason.startsWith('failed to attach:') && reason.toLowerCase().includes('bot was deleted'));
}

/** The reason of the 1011 the server closes a standalone chat's connection with when the chat is gone (docs/design.md §104). Worded by the dictionary. */
export const STANDALONE_DELETED_REASON = 'The chat was deleted';

/** Whether a 1011's reason says the standalone chat is gone. */
export function isStandaloneDeletedReason(reason: string): boolean {
  return reason === STANDALONE_DELETED_REASON || (reason.startsWith('failed to attach:') && reason.toLowerCase().includes('chat was deleted'));
}

/** What the chat shows when it is not connected and not retrying. */
export type ChatDisconnect =
  /** Another tab or window took the chat over (4001). */
  | { kind: 'replaced' }
  /** The server refused the chat (1011: the worktree went to another session, ...). */
  | { kind: 'failed'; reason: string }
  /** The outward listener ended the connection (1008, §98): the device was revoked, or the listener stopped. */
  | { kind: 'ended' }
  /** Gave up reconnecting after a drop (1001, 1006, 1013, ...). */
  | { kind: 'lost' };

export type ChatReconnectDecision =
  | { action: 'retry'; delayMs: number; attempt: number }
  | { action: 'stop'; disconnect: ChatDisconnect };

/**
 * What to do after the socket closed (`attempt`: automatic retries in a row so far; `openMs`: how
 * long the connection that closed was open, `null` if it never opened).
 *
 * - 4001 (replaced) and 1011 (failed: the slot was lost, the worktree changed, `claude` could not
 *   be attached): never retried by themselves; a click reconnects. A retry would take the chat
 *   back from the other tab, or fail the same way.
 * - 1008 (the outward listener ended the connection, §98) is not retried either.
 * - everything else (1001 shutdown or a stopped chat, 1013 try again later, 1006 a dropped
 *   connection, ...): retried with a growing delay, then a click. A connection that stayed open
 *   {@link STABLE_OPEN_MS} starts the count over.
 */
export function decideChatReconnect(
  code: number,
  reason: string,
  attempt: number,
  openMs: number | null,
): ChatReconnectDecision {
  if (code === CLOSE_REPLACED) return { action: 'stop', disconnect: { kind: 'replaced' } };
  if (code === CLOSE_POLICY) return { action: 'stop', disconnect: { kind: 'ended' } };
  if (code === CLOSE_REJECTED) return { action: 'stop', disconnect: { kind: 'failed', reason } };
  const used = openMs !== null && openMs >= STABLE_OPEN_MS ? 0 : attempt;
  if (used >= RECONNECT_DELAYS_MS.length) return { action: 'stop', disconnect: { kind: 'lost' } };
  return { action: 'retry', delayMs: RECONNECT_DELAYS_MS[used], attempt: used + 1 };
}

/** The line the chat shows for a disconnect. */
export function chatDisconnectMessage(d: ChatDisconnect, t: T): string {
  switch (d.kind) {
    case 'replaced':
      return t('claudeChat.replaced');
    case 'failed':
      if (isBotDeletedReason(d.reason)) return t('claudeChat.botDeleted');
      if (isStandaloneDeletedReason(d.reason)) return t('claudeChat.standaloneDeleted');
      if (d.reason === CHAT_CLOSED_REASON) return t('claudeChat.chatClosed');
      return d.reason === '' ? t('claudeChat.failed') : t('claudeChat.failedReason', { reason: d.reason });
    case 'ended':
      return t('claudeChat.ended');
    case 'lost':
      return t('claudeChat.lost');
  }
}

/** Whether the chat should connect again by itself: the session's worktree came back (it was not
 * `ok` / `stale`, now is) while the chat sits disconnected because the server refused it (1011:
 * the slot was lost, ...). A plain connect, as a retry is. Any other disconnect is left to the
 * reader's click (4001: another tab has it) or to the retries. */
export function shouldReconnectOnWorktree(
  before: string | undefined,
  now: string | undefined,
  disconnect: ChatDisconnect | null,
): boolean {
  const usable = (s: string | undefined) => s === 'ok' || s === 'stale';
  return !usable(before) && usable(now) && disconnect?.kind === 'failed';
}

/** Whose chat a connection is for (docs/design.md §76, §104): a session's (its id), a bot's, or a standalone chat's. */
export type ChatOwner = number | { bot: number } | { standalone: number };

/** `ws://host/api/sessions/{id}/claude?token=…[&chat=N][&open=1]` (`chat`: the Develop screen's chat, §59); the scheme follows the page's. `open` is
 * the reader's own click to connect: the server then touches the session and starts a worktree
 * assignment when it has none (docs/design.md §42 「割り当て」). The first connect and the
 * automatic reconnects are plain, like the terminal's. A bot's is `/api/bots/{id}/claude?token=…` alone: it has one chat and
 * no worktree assignment, so neither parameter is sent (§76). A standalone chat's is `/api/chats/{id}/claude?token=…`, likewise (§104). */
export function claudeChatUrl(
  owner: ChatOwner,
  token: string,
  location: { protocol: string; host: string },
  open = false,
  chatId?: number,
): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${scheme}//${location.host}`;
  if (typeof owner !== 'number') {
    const path = 'bot' in owner ? `/api/bots/${owner.bot}` : `/api/chats/${owner.standalone}`;
    return `${base}${path}/claude?token=${encodeURIComponent(token)}`;
  }
  const chat = chatId === undefined ? '' : `&chat=${chatId}`;
  return `${base}/api/sessions/${owner}/claude?token=${encodeURIComponent(token)}${chat}${open ? '&open=1' : ''}`;
}
