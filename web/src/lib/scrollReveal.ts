// A field the reader asked for that can be far off (the file comment's editor, the draft with no place of its own) is brought under
// the sticky header on request. A module of its own so `alignUnderHeader` is called across a module boundary (the tests replace it).

import type { RefObject } from 'react';

import { alignUnderHeader } from './scrollAlign';

/**
 * Brings the element `getEl()` finds under the sticky header (`alignUnderHeader`), unless it is fully on screen already: a field the
 * reader asked for that can be far off (the file comment's editor, the draft with no place of its own). The check is made once, on the
 * first pass that finds the element, so the watch stops at once when there is nothing to do. Returns the stop, like `alignUnderHeader`.
 */
export function alignUnlessVisible(
  scrollElRef: RefObject<HTMLDivElement | null>,
  getEl: () => HTMLElement | null,
  headerHeight: number,
): () => void {
  let alreadyVisible: boolean | null = null;
  let stop: () => void = () => {};
  stop = alignUnderHeader(
    scrollElRef,
    () => {
      const el = getEl();
      const pane = scrollElRef.current;
      if (!el || !pane) return null;
      if (alreadyVisible === null) {
        const r = el.getBoundingClientRect();
        const p = pane.getBoundingClientRect();
        alreadyVisible = r.top >= p.top + headerHeight && r.bottom <= p.bottom;
        if (alreadyVisible) stop();
      }
      return alreadyVisible ? null : el;
    },
    headerHeight,
  );
  return stop;
}
