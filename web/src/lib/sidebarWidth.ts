// Pure helpers for the resizable sidebar (`SidebarResizer`/`App`/`store.ts`).
// Kept free of React/DOM so the clamping logic itself is trivially
// unit-testable, separate from the pointer-event plumbing that calls it.

/** The sidebar's width when the app has no persisted preference yet, and
 * what double-clicking the resizer resets it back to. */
export const DEFAULT_SIDEBAR_WIDTH = 320;

/** Narrower than this and the session list / file tree stop being usable
 * (long branch names and paths have nowhere left to ellipsize to). */
export const MIN_SIDEBAR_WIDTH = 200;

/** Wider than this and the diff pane starts losing more width than the
 * sidebar gains in usefulness. */
export const MAX_SIDEBAR_WIDTH = 600;

/**
 * Clamps a candidate sidebar width to `[min, max]`. Used both while
 * dragging the resizer (so the pointer can move arbitrarily far past
 * either edge without the sidebar following it past the limit) and when
 * restoring a persisted width (so a value hand-edited into localStorage,
 * or left over from a build with different limits, can't wedge the layout).
 */
export function clampSidebarWidth(
  width: number,
  min: number = MIN_SIDEBAR_WIDTH,
  max: number = MAX_SIDEBAR_WIDTH,
): number {
  return Math.min(Math.max(width, min), max);
}
