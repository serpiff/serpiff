// Where the focus goes when the right panel's content goes away (docs/design.md §13「レールと 1
// 区画ずつの表示」「フォーカス」): back to the diff (`[data-diff-scroll]`), as the left sidebar and the
// full-file pane do, so it does not fall to the page, away from j/k and `b`. Opening never moves it.

import { useLayoutEffect, useRef } from 'react';

import { useAppStore } from '../store';
import type { RightPanelTab } from './rightPanel';

const PANEL = '[data-right-panel]';

function focusDiff(): void {
  document.querySelector<HTMLElement>('[data-diff-scroll]')?.focus({ preventScroll: true });
}

/** The panel's close button: closes the panel, then the focus to the diff — the button goes with
 * the panel. Only if the button itself (or nothing) held it: focus in the terminal stays there. */
export function closeRightPanelFromButton(button: HTMLElement): void {
  useAppStore.getState().closeRightPanel();
  const active = document.activeElement;
  if (active === button || active === document.body || active === null) focusDiff();
}

/**
 * The drawn tab changed (`visible` is null while the panel is closed or not drawn): if the focus
 * was inside the panel's content that went away — remembered by `focusin`, since the removed
 * element can no longer be asked — and it is now on `body` (or still in a hidden remainder), it
 * goes to the diff. Focus that is elsewhere (the rail button that was pressed, the terminal) is
 * left alone. A layout effect: after React has committed the removal, before the browser moves
 * the focus.
 */
export function useReturnFocusWhenRightPanelChanges(visible: RightPanelTab | null): void {
  const inPanel = useRef(false);
  const previous = useRef(visible);
  useLayoutEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      inPanel.current = e.target instanceof Element && e.target.closest(PANEL) !== null;
    };
    document.addEventListener('focusin', onFocusIn);
    return () => document.removeEventListener('focusin', onFocusIn);
  }, []);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = visible;
    if (before === visible || before === null) return;
    const el = document.activeElement;
    const lost = el === null || el === document.body || el.closest(PANEL) !== null;
    if (inPanel.current && lost) focusDiff();
    inPanel.current = false;
  }, [visible]);
}
