// Keeps the focus in a list when the button that held it goes away with its row (Issue #1055, docs/design.md
// §54「web の実装」; first written for the Reviewers rows, §43). A pressed `×` stays focusable while its row runs
// (`aria-disabled`), but once the answer lands the row, and the button, may be gone, and the focus falls to
// <body>: it goes back to the list's root instead.
//
// `arm()` remembers the focused element (when it is inside `rootRef`) and the data as it was; the check runs
// when the data has changed and nothing is running any more, whichever of the two arrives first. If the
// element is gone and the focus is on <body>, the root takes it; a focus the reader moved elsewhere stays. A
// failed action calls `disarm()`, a succeeded one `settle(cached data)` (an answer that changed nothing
// forgets the press). No timers, nothing about when the cache tells its observers.

import { useCallback, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

export function useFocusAfterRemoval(
  rootRef: RefObject<HTMLElement | null>,
  data: unknown,
  running: ReadonlySet<string>,
): { arm: () => void; disarm: () => void; settle: (current: unknown) => void } {
  const pressed = useRef<{ el: Element; data: unknown } | null>(null);
  const dataNow = useRef(data);
  useLayoutEffect(() => {
    dataNow.current = data;
    const p = pressed.current;
    if (!p || running.size > 0 || p.data === data) return;
    pressed.current = null;
    if (p.el.isConnected) return;
    const active = document.activeElement;
    if (!active || active === document.body) rootRef.current?.focus();
  }, [data, running, rootRef]);
  const arm = useCallback(() => {
    const el = document.activeElement;
    pressed.current = el && rootRef.current?.contains(el) ? { el, data: dataNow.current } : null;
  }, [rootRef]);
  const disarm = useCallback(() => {
    pressed.current = null;
  }, []);
  // The action succeeded: `current` is the data as the cache holds it now. If that is still the data `arm` saw
  // (an answer that changed nothing: structural sharing keeps the reference), no row will go because of this
  // press, so forget it; a later change from somebody else must not move the focus.
  const settle = useCallback((current: unknown) => {
    if (pressed.current?.data === current) pressed.current = null;
  }, []);
  return { arm, disarm, settle };
}
