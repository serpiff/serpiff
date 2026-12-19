import { useEffect } from 'react';

import { useAppStore } from '../store';
import { isInputBlocked } from './inputBlock';
import { isTypingTarget } from './typingTarget';

const OVERLAY = '[role="dialog"], [role="menu"], [role="listbox"]';

/** Whether this Esc belongs to an overlay: aimed at something inside a
 * dialog / menu / listbox, or one is open anywhere (a popover closes on a
 * bubble-phase document listener that never `preventDefault`s, so it can be
 * gone from the DOM by the time this Esc bubbles up to us — evaluate this
 * in the capture phase, before any of them has run). */
export function escapeBelongsToOverlay(e: KeyboardEvent): boolean {
  const target = e.target instanceof HTMLElement ? e.target : null;
  if (target?.closest(OVERLAY)) return true;
  return document.querySelector('[role="dialog"], [role="menu"]') !== null;
}

/**
 * docs/design.md §16 "スレッド" "複数行の作成" "行番号の選択": Esc clears the
 * line-number selection — unless it is typed in a text field (Esc in the
 * comment editor closes the editor and leaves the selection, as on GitHub),
 * another handler already claimed it (`defaultPrevented`), or it belongs to
 * an overlay (`overlayAtStart`, from `escapeBelongsToOverlay` at capture).
 */
export function isSelectionEscape(e: KeyboardEvent, overlayAtStart: boolean): boolean {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || overlayAtStart) return false;
  return !isTypingTarget(e.target);
}

/** Mounted once, app-wide (`App.tsx`'s `GlobalShortcuts`). Window listeners:
 * the capture one records whether an overlay owned the Esc when it began, the
 * bubble one clears the selection (the dialogs' own capture-phase Esc
 * handlers `stopImmediatePropagation` before it ever sees theirs). */
export function useClearLineSelectionOnEscape(): void {
  useEffect(() => {
    let overlayAtStart = false;
    function onCapture(e: KeyboardEvent) {
      // `LoadingOverlay` (§7「セッションを開く間の表示」) owns every key; this capture listener was
      // registered before its own, so it has to look itself.
      overlayAtStart = isInputBlocked() || (e.key === 'Escape' && escapeBelongsToOverlay(e));
    }
    function onKeyDown(e: KeyboardEvent) {
      if (isInputBlocked() || useAppStore.getState().lineSelection === null || !isSelectionEscape(e, overlayAtStart)) return;
      e.preventDefault();
      e.stopPropagation();
      useAppStore.getState().clearLineSelection();
    }
    window.addEventListener('keydown', onCapture, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onCapture, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);
}
