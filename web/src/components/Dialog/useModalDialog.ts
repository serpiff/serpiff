// The keys and the focus of a modal dialog (docs/design.md §48): one document-level Escape / Tab
// handler that only the front-most dialog acts on, the first focus (not while a dialog above covers
// this one, nor while `LoadingOverlay` blocks the page), and the way back to where the focus was.

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';

import { useAppStore } from '../../store';
import { useFocusReturn } from '../../lib/focusReturn';
import { useInputBlocked } from '../../lib/inputBlock';
import { isFrontModal } from '../../lib/searchBar';
import { moveTabFocus } from '../../lib/tabTrap';

/** The default list of elements Tab goes round (§48; the selector of `moveTabFocus`). */
export const DEFAULT_TAB_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

// The frames of the dialogs that are mounted. A dialog is "covered" while another one registered here
// comes after its frame in the DOM (the later one is drawn above: the dialogs share a `z-index`).
const frames = new Set<HTMLElement>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of [...listeners]) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Whether a registered dialog other than `frame` follows it in the DOM (a descendant counts as after). */
function isCovered(frame: HTMLElement | null): boolean {
  if (frame === null) return false;
  for (const other of frames) {
    if (other !== frame && frame.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) return true;
  }
  return false;
}

type StoreState = ReturnType<typeof useAppStore.getState>;
const never = () => false;

/** Whether a mounted dialog drawn after `frameRef`'s frame covers it (the registry's reading, for
 * callers that act on the focus themselves, like License's key field; §48). */
export function useDialogCovered(frameRef: RefObject<HTMLElement | null>): boolean {
  return useSyncExternalStore(subscribe, () => isCovered(frameRef.current));
}

export interface ModalDialogOptions {
  /** The dialog's frame (the `aria-modal` element, `tabIndex={-1}`). */
  frameRef: RefObject<HTMLElement | null>;
  /** Escape. Without it Escape does nothing (a dialog that cannot be dismissed). */
  onClose?: () => void;
  /** Escape is swallowed and does not close. */
  busy?: boolean;
  /** Takes the first focus (a ref, or a function that finds the element when the focus is taken, like
   * `fallbackFocus`); the frame when it is `null` or cannot take it (disabled ...). */
  initialFocus?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
  /** The elements Tab goes round; {@link DEFAULT_TAB_SELECTOR} when omitted. */
  tabSelector?: string;
  /** While it is true the dialog leaves both the keys and the focus alone (§17 変更点のダイアログ). */
  yieldWhile?: (s: StoreState) => boolean;
  /** Where the focus goes on close when nothing it could go back to is left. */
  fallbackFocus?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
  /** The caller's own keys. Called first, and only while this dialog is front-most; returning true
   * means the key is handled and the hook does nothing with it. */
  onKeyDown?: (e: KeyboardEvent) => boolean;
}

export function useModalDialog({
  frameRef,
  onClose,
  busy,
  initialFocus,
  tabSelector,
  yieldWhile,
  fallbackFocus,
  onKeyDown,
}: ModalDialogOptions): void {
  const selector = yieldWhile ?? never;
  const yielded = useAppStore(selector);
  const blocked = useInputBlocked();
  const covered = useDialogCovered(frameRef);
  const rememberFocus = useFocusReturn(true, frameRef, fallbackFocus);

  // The registry: layout effect so it is complete before any effect of this commit reads it.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    frames.add(frame);
    notify();
    return () => {
      frames.delete(frame);
      notify();
    };
  }, [frameRef]);

  const initialFocusRef = useRef(initialFocus);
  useEffect(() => {
    initialFocusRef.current = initialFocus;
  });

  // Whether the dialog has taken the focus once.
  const tookFocus = useRef(false);

  // Runs again only when a condition changes (a dialog below opening or closing must not take the
  // focus from the one in front). `covered` is read live too: this effect can run before the render
  // that follows this commit's registration has caught up.
  useEffect(() => {
    const frame = frameRef.current;
    if (frame === null || covered || yielded || blocked || isCovered(frame)) return;
    // Taken once already and the focus is still inside (the dialog above handed it back to a button
    // here): leave it, so the way back that `rememberFocus` noted is not overwritten.
    if (tookFocus.current && frame.contains(document.activeElement)) return;
    tookFocus.current = true;
    rememberFocus();
    const wanted = initialFocusRef.current;
    const target = typeof wanted === 'function' ? wanted() : wanted?.current;
    target?.focus();
    if (!target || document.activeElement !== target) frame.focus();
  }, [frameRef, covered, yielded, blocked, rememberFocus]);

  const latest = useRef({ onClose, busy, tabSelector, yieldWhile: selector, onKeyDown });
  useEffect(() => {
    latest.current = { onClose, busy, tabSelector, yieldWhile: selector, onKeyDown };
  });

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      const frame = frameRef.current;
      const { onClose, busy, tabSelector, yieldWhile, onKeyDown } = latest.current;
      if (yieldWhile(useAppStore.getState()) || !isFrontModal(frame)) return;
      if (onKeyDown?.(e)) return;
      // Cmd / Ctrl / Alt + Tab are the system's and the browser's (switching windows or tabs): left alone.
      if (!(e.metaKey || e.ctrlKey || e.altKey) && moveTabFocus(e, frame, tabSelector ?? DEFAULT_TAB_SELECTOR)) return;
      if (e.key !== 'Escape') return;
      // IME composition: Escape cancels the conversion, not the dialog.
      if (e.isComposing || e.keyCode === 229) return;
      if (!onClose) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (busy) return;
      onClose();
    },
    [frameRef],
  );

  useEffect(() => {
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [handleKeyDown]);
}
