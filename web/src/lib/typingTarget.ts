/** Whether keyboard input at `target` types text (so single-key shortcuts and
 * Esc handlers stand down): a textarea, a select, a contentEditable, or a
 * text-like input. A checkbox / radio / button input keeps focus after a click
 * but takes no text. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit';
  }
  return tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/** Drops the focus from a text field (a click on a line number must not
 * leave the comment editor holding Esc and j/k). Returns whether it did. */
export function blurTypingFocus(): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLElement && isTypingTarget(active)) {
    active.blur();
    return true;
  }
  return false;
}

/** Whether `target` is inside the terminal panel (docs/design.md §27 "画面").
 * xterm takes input through a hidden `<textarea class="xterm-helper-textarea">`
 * (a typing target, so `isTypingTarget` stands the single-key shortcuts down
 * there) and stops the keys it consumes from bubbling. This is for handlers
 * that listen in the capture phase (the Conversation pop-out's Esc), which
 * run before xterm can stop anything, and as a defence for chords that are
 * also the shell's own (Ctrl+F). */
export function isTerminalTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-terminal]') !== null;
}
