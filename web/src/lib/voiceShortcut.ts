// The key of chat voice input (docs/design.md §82 「入力欄での操作」): ⌘⇧Space (Ctrl+Shift+Space off macOS) starts and stops
// the recording of the chat box. Which box hears it is decided here, so that several boxes in the page (the Develop chat and the
// review panel's) do not all start at once.

import { isMac } from './platform';
import { isModalDialogOpen } from './searchBar';

/** Marks the message box's root: what `receivesVoiceShortcut` looks for. */
export const COMPOSER_SELECTOR = '[data-chat-composer]';

/** Whether `e` is ⌘⇧Space (Ctrl+Shift+Space off macOS). `code`, not `key`: the key's text is `' '` or a composed character by layout. */
export function isVoiceShortcut(e: Pick<KeyboardEvent, 'code' | 'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey' | 'repeat' | 'isComposing'>): boolean {
  if (e.code !== 'Space' || !e.shiftKey || e.altKey || e.repeat || e.isComposing) return false;
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** How the key is written for the person (the tooltip, the help). */
export const VOICE_SHORTCUT_LABEL = isMac ? '⌘⇧Space' : 'Ctrl+Shift+Space';

/** Marks a box that is recording or waiting for its text (set by `ChatComposer`): the shortcut stops that one, wherever the focus is. */
export const VOICE_ACTIVE_ATTR = 'data-voice-active';

/**
 * Whether `el` can be used now: it has a box on screen, is not `visibility: hidden` (the Develop chat while the changes show, §71),
 * and is not under something that is covered or hidden from the page (a pop-out's backdrop: `data-covered`, `aria-hidden`, `inert`).
 */
export function isReachable(el: Element): boolean {
  if (el.getClientRects().length === 0) return false;
  if (el.closest('[data-covered], [aria-hidden="true"], [inert]') !== null) return false;
  return getComputedStyle(el).visibility !== 'hidden';
}

/**
 * Whether the box under `root` is the one the key is for: the box that is recording or turning speech into text (it is stopped
 * wherever the focus is); else the box the focus is in; else, when the focus is in no box, the first box that can be used (`isReachable`).
 */
export function receivesVoiceShortcut(root: Element | null): boolean {
  if (root === null || isModalDialogOpen()) return false;
  const boxes = [...document.querySelectorAll(COMPOSER_SELECTOR)];
  const busy = boxes.filter((b) => b.hasAttribute(VOICE_ACTIVE_ATTR));
  if (busy.length > 0) return busy[0] === root;
  const active = document.activeElement;
  if (active !== null && root.contains(active)) return isReachable(root);
  if (active !== null && boxes.some((b) => b !== root && b.contains(active) && isReachable(b))) return false;
  return boxes.find(isReachable) === root;
}
