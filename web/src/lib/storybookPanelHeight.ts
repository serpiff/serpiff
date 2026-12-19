// Pure helpers for the resizable Storybook dock (`StorybookDock.tsx`/
// `store.ts`'s `storybookPanelHeight`) — same split as `lib/sidebarWidth.ts`'s
// clamp helper, kept framework-free so the clamping logic is unit-testable
// on its own.

/** The dock's height when a session first opens one (nothing persisted
 * yet), and what double-clicking the resizer resets it back to.
 *
 * **Review "e4"**: an earlier value (360) was smaller than one story's own
 * default-height 2-up frame alone (`DEFAULT_STORY_FRAME_HEIGHT`,
 * `lib/storyFrameHeight.ts`, 420px) despite the doc here claiming it left
 * room for one — a plain contradiction. 480px actually covers the common
 * case: the dock's own header row (~34px, `StorybookDock.module.css`'s
 * `.header`) plus one story's default 420px frame, with a little slack left
 * over for `StoryFrame`'s own heading row and resize handle. It does NOT
 * promise the whole dock body (the per-side build-status rows above the
 * story list, or a `missing_in_index`/trust notice) fits with zero
 * scrolling too — the dock's own body scrolls independently
 * (`StorybookDock.module.css`'s `.body`) for exactly that reason. */
export const DEFAULT_STORYBOOK_PANEL_HEIGHT = 480;

/** Shorter than this and the heading row plus even a heavily-shrunk story
 * frame stop being useful — about enough for the heading and a sliver of
 * one story. */
export const MIN_STORYBOOK_PANEL_HEIGHT = 160;

/** Taller than this and the dock leaves too little of the diff pane above
 * it to be worth calling a *split* view — past this point closing the dock
 * and looking at the story alone (or resizing a normal window) serves
 * better. */
export const MAX_STORYBOOK_PANEL_HEIGHT = 800;

/**
 * Clamps a candidate dock height to `[min, max]` — used both while
 * dragging the resize handle (so the pointer can move arbitrarily far past
 * either edge without the dock following it past the limit) and when
 * restoring a persisted height (a value hand-edited into localStorage, or
 * left over from a build with different limits, can't wedge the layout).
 */
export function clampStorybookPanelHeight(
  height: number,
  min: number = MIN_STORYBOOK_PANEL_HEIGHT,
  max: number = MAX_STORYBOOK_PANEL_HEIGHT,
): number {
  return Math.min(Math.max(height, min), max);
}

/** The smallest the diff pane above the dock should ever be squeezed down
 * to — review "e3": `.scrollPane`'s own `flex: 1; min-height: 0`
 * (`DiffView.module.css`) means it will shrink to make room for whatever
 * explicit height the dock asks for, with nothing else stopping it from
 * shrinking to a sliver — a `storybookPanelHeight` dragged tall on a big
 * monitor, then persisted and restored on a small window (Tauri's own
 * minimum is 500px tall, docs/design.md §17 "ウィンドウ状態"), could
 * otherwise leave almost no diff visible at all. */
export const MIN_DIFF_PANE_HEIGHT = 200;

/**
 * The dock's own RENDERED height — review "e3": `min(persisted height, root
 * height − MIN_DIFF_PANE_HEIGHT)`, so the diff pane always keeps at least
 * `MIN_DIFF_PANE_HEIGHT` of room even when the persisted height (set on a
 * bigger window) would otherwise leave it none. This is purely what
 * `StorybookDock.tsx` passes to its own inline `style.height` — it never
 * touches the PERSISTED value (`store.ts`'s `storybookPanelHeight`), so
 * resizing the window back up restores the taller height the reader
 * actually chose rather than whatever it got capped down to meanwhile.
 *
 * `rootHeight === null` (not measured yet — e.g. the very first render,
 * before `DiffView.tsx`'s own `ResizeObserver` has reported anything) skips
 * the cap entirely and returns `persistedHeight` unchanged: better to
 * briefly risk the un-clamped height for one frame than guess a wrong cap.
 * `Math.max(0, …)` is a defensive floor only — `rootHeight` should never
 * actually be small enough to make `rootHeight - MIN_DIFF_PANE_HEIGHT`
 * negative given Tauri's own 500px minimum window height, but an inline
 * `style.height` of a negative number is still worth never producing.
 */
export function renderedStorybookPanelHeight(persistedHeight: number, rootHeight: number | null): number {
  if (rootHeight === null) return persistedHeight;
  return Math.min(persistedHeight, Math.max(0, rootHeight - MIN_DIFF_PANE_HEIGHT));
}
