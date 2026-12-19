// Opening a peek by a tap on the narrow screen (docs/design.md §92, §10): a tap on code is the Cmd/Ctrl+click (a peek of the definition), there
// being no modifier key and no hover on a phone. The desktop's click and its modifier routes are not touched.

import { selectIsNarrow, useAppStore } from '../store';
import { can } from './capabilities';
import { TAP_SLOP_PX } from './rangeDrag';

/** How far (px) the pointer may be from where it went down for a mouseup to be a click: 3px, and `TAP_SLOP_PX` on the narrow screen
 * (a finger). The mouse events after a touch share one point, and a scroll makes none. */
export function clickSlopPx(): number {
  return selectIsNarrow(useAppStore.getState()) ? TAP_SLOP_PX : 3;
}

/**
 * Whether this mouseup, which was a click (no text selected, the pointer where it went down), is a tap that opens a peek: the narrow screen,
 * no modifier key, and the language server offered (`can('codeNavigation')`, which an external connection has too, §96).
 * A press on a line number is not a tap on code (the caller looks for a `[data-side]` text cell).
 */
export function isTapPeek(e: { ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
  const s = useAppStore.getState();
  return selectIsNarrow(s) && can('codeNavigation', s);
}
