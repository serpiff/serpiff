// The messages the chat box's Up key goes back through (docs/design.md §110).

import type { ChatState } from './claudeChat';
import { parseRunHead } from './scheduleMarker';

/**
 * What was said in this conversation, oldest first: the user's items, then the message waiting for its `start`, the messages in flight and the queued ones (not
 * echoed yet). Left out: a message with no text (attachments only) and one serpiff sent itself (a run's head, §77); the
 * same text twice in a row is one. Sub-agents' prompts are in `state.agents`, not here.
 */
export function chatInputHistory(state: Pick<ChatState, 'items' | 'inFlight' | 'queued' | 'startText'>): string[] {
  const texts: string[] = [];
  for (const item of state.items) if (item.kind === 'user') texts.push(item.text);
  // A message sent with a `start` (no process ran) waits here until `started`; after that nothing holds it until its echo comes.
  if (state.startText !== null) texts.push(state.startText);
  for (const m of state.inFlight) texts.push(m.text);
  for (const m of state.queued) texts.push(m.text);
  const out: string[] = [];
  for (const text of texts) {
    if (text.trim() === '' || parseRunHead(text) !== null) continue;
    if (out[out.length - 1] !== text) out.push(text);
  }
  return out;
}
