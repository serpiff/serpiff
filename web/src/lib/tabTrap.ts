/** The parts of a `KeyboardEvent` (DOM or React's) that {@link moveTabFocus} reads. */
interface TabKeyEvent {
  key: string;
  keyCode: number;
  isComposing?: boolean;
  shiftKey: boolean;
  preventDefault(): void;
}

/**
 * Tab inside a dialog (docs/design.md §7 「ダイアログの Tab の閉じ込め」): on every Tab, moves focus by
 * script to the next element of `container` matching `selector` in DOM order (Shift+Tab: the previous),
 * wrapping at the ends, and always cancels the browser's own move (WebKit skips buttons and links
 * without Full Keyboard Access). The list is collected on each press; disabled, negative `tabIndex` and
 * undrawn (`getClientRects()` empty) elements are left out. Focus outside `container` goes to the
 * first (Shift+Tab: the last); focus on an element not in the list goes to the one after (before) it
 * in DOM position. Returns whether the event was a Tab (and so handled); other keys, and a Tab during IME composition
 * (`isComposing`, `keyCode` 229), are left alone.
 */
export function moveTabFocus(e: TabKeyEvent, container: HTMLElement | null, selector: string): boolean {
  if (e.isComposing || e.keyCode === 229) return false;
  if (e.key !== 'Tab') return false;
  e.preventDefault();
  if (container === null) return true;
  const items = [...container.querySelectorAll<HTMLElement>(selector)].filter(
    (el) => !el.matches(':disabled') && el.tabIndex >= 0 && el.getClientRects().length > 0,
  );
  if (items.length === 0) return true;
  const forward = !e.shiftKey;
  const active = document.activeElement;
  let target: HTMLElement | undefined;
  if (active !== null && container.contains(active)) {
    const i = items.indexOf(active as HTMLElement);
    if (i >= 0) {
      target = items[i + (forward ? 1 : -1)];
    } else if (forward) {
      target = items.find((el) => active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    } else {
      target = items.findLast((el) => active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING);
    }
  }
  target ??= forward ? items[0] : items[items.length - 1];
  target?.focus();
  return true;
}
