// The Develop mode's worktree list width (docs/design.md §59 「画面」), clamped like the sidebar's
// (`sidebarWidth.ts`) but with its own default and its own saved value.

/** The width before the reader has dragged it, and what double-clicking the resizer resets to. */
export const DEFAULT_DEVELOP_LIST_WIDTH = 260;

/** Narrower than this and a branch name has nowhere to ellipsize to. */
export const MIN_DEVELOP_LIST_WIDTH = 180;

/** Wider than this and the chat loses more than the list gains. */
export const MAX_DEVELOP_LIST_WIDTH = 480;

/** Clamps a candidate width; a value that is not a finite number (a hand-edited store) is the default. */
export function clampDevelopListWidth(
  width: unknown,
  min: number = MIN_DEVELOP_LIST_WIDTH,
  max: number = MAX_DEVELOP_LIST_WIDTH,
): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return DEFAULT_DEVELOP_LIST_WIDTH;
  return Math.min(Math.max(width, min), max);
}
