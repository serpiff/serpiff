// The element that opened the check run dialog (a row of the Checks panel), so closing the dialog
// can give focus back to it. Kept in a module variable, not the store (no DOM in state), and
// handed over at click time: by the time the dialog mounts, another dialog closing under it (the
// Conversation pop-out) may already have moved focus to its own button, so `document.activeElement`
// at mount is not the opener.

let opener: HTMLElement | null = null;

export function rememberCheckDialogOpener(el: HTMLElement | null): void {
  opener = el;
}

/** The remembered opener, once: the next open without a click (a story, a test) falls back to
 * whatever has focus. */
export function takeCheckDialogOpener(): HTMLElement | null {
  const el = opener;
  opener = null;
  return el;
}
