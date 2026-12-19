// Sends a worktree's notes to its chat (docs/design.md §103 「送る」): builds the message and hands it to the chat that is open for the
// worktree (`ClaudeChat`, which calls its `send` and answers through the store).

import { useAppStore } from '../store';
import { buildNotesMessage } from './worktreeNotes';
import { getNotes } from './worktreeNotesStore';

/** How long a chat that said it is open has to answer a request (a last resort: a worktree with no open chat is refused at once, §103). */
export const NOTE_SEND_TIMEOUT_MS = 3000;

/**
 * Asks the open chat of `sessionId` to send all of its notes as one message. Nothing happens without notes. The notes are removed by
 * the chat once it has taken the message (§103); if it does not they stay and `developNoteSendFailed` says why: no chat is open
 * (at once, or none answers within {@link NOTE_SEND_TIMEOUT_MS}), or the chat is open but not connected (its own answer).
 */
export function sendDevelopNotes(sessionId: number): void {
  const notes = getNotes(sessionId);
  if (notes.length === 0) return;
  // The timer is for the request that was accepted only: a worktree with no open chat is refused at once and waits for nothing.
  const nonce = useAppStore.getState().requestDevelopNoteSend({ sessionId, text: buildNotesMessage(notes), ids: notes.map((n) => n.id) });
  if (nonce === null) return;
  setTimeout(() => useAppStore.getState().finishDevelopNoteSend(nonce, 'no_chat'), NOTE_SEND_TIMEOUT_MS);
}
