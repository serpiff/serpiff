// Pure helpers for the resizable story-pair frame (`StoryFrame.tsx`,
// docs/design.md §21 "web": "高さは固定の初期値で、縦にドラッグして変えられる")
// — same split as `lib/sidebarWidth.ts`'s clamp helper, kept framework-free
// so the clamping logic is unit-testable on its own.
//
// Not specified by the design doc: whether the height is shared across every
// story pair in a file or per-pair. This is PER STORY PAIR (`StoryFrame`'s
// own `useState`, not lifted to `store.ts` or even to the file's own
// `StorybookPanel`) — different stories in the same file often need very
// different heights (a small button vs. a full-page layout), and nothing in
// the design doc suggests they should move together. Never persisted, same
// as every other per-file/per-story "temporary" UI state in this app
// (Image diff's own mode, docs/design.md §2).

/** The 2-up iframe pair's height when a story is first shown. */
export const DEFAULT_STORY_FRAME_HEIGHT = 420;

/** Shorter than this and most components' own chrome (padding, a button, a
 * line of text) stops being usable inside the frame. */
export const MIN_STORY_FRAME_HEIGHT = 120;

/** Taller than this and a single story starts dominating the whole pane —
 * past this, scrolling the pane itself is more useful than a taller frame. */
export const MAX_STORY_FRAME_HEIGHT = 1400;

/**
 * Clamps a candidate frame height to `[min, max]` — used both while
 * dragging the resize handle (so the pointer can move arbitrarily far past
 * either edge without the frame following it past the limit) and when
 * seeding a fresh `StoryFrame`'s initial state.
 */
export function clampStoryFrameHeight(
  height: number,
  min: number = MIN_STORY_FRAME_HEIGHT,
  max: number = MAX_STORY_FRAME_HEIGHT,
): number {
  return Math.min(Math.max(height, min), max);
}
