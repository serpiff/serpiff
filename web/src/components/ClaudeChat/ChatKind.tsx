import { createContext, useContext, useMemo } from 'react';

import { type T, useT } from '../../i18n';
import type { Key } from '../../i18n/en';

/** Whose chat is drawn: a session's (the default), a bot's (docs/design.md §76) or a standalone chat's (§104). */
export const ChatKindContext = createContext<'session' | 'bot' | 'standalone'>('session');

/** The texts that say "worktree" or "session" and read differently in a bot's chat: each has a `<key>.bot` beside it. */
const BOT_VARIANTS: ReadonlySet<string> = new Set<Key>([
  'claudeChat.chatClosed',
  'claudeChat.noToken.hint',
  'claudeChat.session.otherChat',
  'claudeChat.error.conversation_in_other_chat',
  'claudeChat.error.worktree_unreadable',
  'claudeChat.permission.always',
]);

/** The texts that say "bot" in their `.bot` wording and read differently in a standalone chat: each has a `<key>.standalone` beside it. */
const STANDALONE_VARIANTS: ReadonlySet<string> = new Set<Key>(['claudeChat.noToken.hint', 'claudeChat.error.worktree_unreadable']);

/** `useT` for the chat's own texts: in a bot's chat the keys of `BOT_VARIANTS` read their `.bot` wording; a session's chat is `useT` as it was. */
export function useChatT(): T {
  const t = useT();
  const kind = useContext(ChatKindContext);
  // (`chatClosed` is the session's plain text: a standalone chat is closed only by its deletion, which the server tells with the close reason "The chat was deleted" (the web takes it as a chat that is gone), so it has no wording of its own.)
  // A standalone chat reads as a bot's where the text says worktree or session (its own wording where it has one: `STANDALONE_VARIANTS`).
  return useMemo(
    () =>
      kind === 'session'
        ? t
        : (((key, params) => t(kind === 'standalone' && STANDALONE_VARIANTS.has(key) ? (`${key}.standalone` as Key) : kind === 'standalone' && key === 'claudeChat.chatClosed' ? key : BOT_VARIANTS.has(key) ? (`${key}.bot` as Key) : key, params)) as T),
    [t, kind],
  );
}
