// Whether a keydown's target is a textarea whose emoji candidates are open (Issue #785, docs/design.md §19):
// the dialogs that close on Esc at the document's capture phase (`ReviewDialog`, `ConversationDialog`) leave
// that Esc alone, so it reaches the textarea and closes only the list. `useEmojiCompletion` puts the
// attribute on the textarea while the list is open.

export const EMOJI_COMPLETION_OPEN_ATTR = 'data-emoji-completion-open';

export function isEmojiCompletionOpen(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.hasAttribute(EMOJI_COMPLETION_OPEN_ATTR);
}
