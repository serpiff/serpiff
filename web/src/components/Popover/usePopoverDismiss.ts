// How a header popover closes (docs/design.md §49): on a press outside it or on Escape, with the focus
// going back to the anchor, and nested popovers closing innermost first.

import { useCallback, useEffect, useRef } from 'react';
import type { RefObject } from 'react';

import { isPressOnLayerAbove, pressOrigin } from '../../lib/searchBar';

// The panels of the popovers that are open. A panel is "outer" to another when it contains it in the
// DOM: Escape then closes the inner one first. The DOM shape decides, not the order of registration
// (effects run child-first). A panel is registered in the same effect that attaches its listeners, so
// a popover that is in the registry always has a listener to close it: an outer one never yields to
// an inner one that could not take the Escape.
const panels = new Set<HTMLElement>();

// The panels that had another open popover inside them when an Escape first reached a popover
// listener, per event. The listeners of nested popovers run one after another, and a commit can land
// between them (the inner one's `onClose` unmounts it, taking it out of the registry and out of the
// DOM before the outer listener runs): every listener reads this one snapshot, so the outer still
// sees the inner as open.
const outerAtEvent = new WeakMap<Event, ReadonlySet<HTMLElement>>();

/** Whether another popover that was open for `e` sits inside `panel` (a nested one takes Escape first; §49). */
function hasNestedPopover(panel: HTMLElement, e: Event): boolean {
  let outers = outerAtEvent.get(e);
  if (!outers) {
    const found = new Set<HTMLElement>();
    for (const a of panels) {
      for (const b of panels) if (a !== b && a.contains(b)) found.add(a);
    }
    outers = found;
    outerAtEvent.set(e, outers);
  }
  return outers.has(panel);
}

export interface PopoverDismissOptions {
  /** The popover's panel element. */
  panelRef: RefObject<HTMLElement | null>;
  /** The button (or chip) it opened from: a press on it is not "outside", and the focus returns to it. */
  anchorRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}

/**
 * Closes the popover on a press outside it or on Escape, and returns `close` (`onClose`, then the
 * focus to the anchor) for the ✕ and the like to call. Both listeners are on the document in the
 * bubble phase, attached once while the popover is open: capture would get ahead of a dialog's
 * Escape and of the search bar's `stopPropagation`. `onClose` and `anchorRef` are read as they are
 * when the event fires.
 *
 * The panel must stay rendered for as long as this hook runs: it is registered when the hook's
 * component mounts, so a panel drawn conditionally after that is never seen (render `<Popover>` itself
 * only while open, as `Popover` does).
 */
export function usePopoverDismiss({ panelRef, anchorRef, onClose }: PopoverDismissOptions): () => void {
  const latest = useRef({ onClose, anchorRef });
  useEffect(() => {
    latest.current = { onClose, anchorRef };
  });

  const close = useCallback(() => {
    const { onClose, anchorRef } = latest.current;
    onClose();
    anchorRef.current?.focus();
  }, []);

  useEffect(() => {
    const panel = panelRef.current;
    if (panel !== null) panels.add(panel);
    function onPointerDown(e: PointerEvent) {
      const target = pressOrigin(e.target) as Node; // an attachment counts as its owner (§48)
      const panel = panelRef.current;
      if (isPressOnLayerAbove(target, panel)) return; // a dialog above takes this press (§48)
      if (panel?.contains(target)) return;
      if (latest.current.anchorRef.current?.contains(target)) return;
      close();
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.key !== 'Escape') return;
      // IME composition: Escape cancels the conversion, not the popover (§48).
      if (e.isComposing || e.keyCode === 229) return;
      const panel = panelRef.current;
      if (panel && hasNestedPopover(panel, e)) return; // the nested one closes first
      close();
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      if (panel !== null) panels.delete(panel);
    };
  }, [panelRef, close]);

  return close;
}
