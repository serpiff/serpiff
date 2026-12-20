// Pure maths for `ImageDiff.tsx`'s Swipe/Onion skin "stage" (#108, "差分で
// 画像ファイルを画像として表示する", review fix m2) — GitHub's own overlay
// sizing: when base and head are different pixel sizes, the stage is the
// LARGER of the two widths and the LARGER of the two heights, each image
// draws at its own natural size anchored top-left (never stretched to fill
// the stage — the bug this fix replaces: `object-fit: cover` on a
// `width:100%;height:100%` layer stretched/cropped whichever image was
// smaller), and the whole stage scales down as ONE unit to fit its pane
// (never up past either image's own natural size).
//
// Pulled out of the component so the actual arithmetic — which the
// component's own JSX only ever feeds straight into inline `style` — has a
// pinned test independent of mounting anything (this repo has no
// component-test setup at all: no `@testing-library/*` in `package.json`,
// and `vite.config.ts`'s own `test.include` only ever matches
// `src/**/*.test.ts`, never a `.tsx`).

import type { T } from '../i18n';

/** One image's (or the stage's own) pixel size, straight off `<img>`'s
 * `naturalWidth`/`naturalHeight`. */
export interface ImageDims {
  width: number;
  height: number;
}

/**
 * The CSS/SVG "default object size" (CSS Images Module Level 3 §3.2, and
 * identically what every browser's own replaced-element sizing already
 * falls back to) — review fix n-b: an SVG with neither a `width`/`height`
 * attribute nor a usable `viewBox`-derived ratio still `onLoad`s
 * successfully as an `<img>`, but reports `naturalWidth`/`naturalHeight` of
 * `0` — otherwise indistinguishable from "still loading", and left as-is
 * would collapse the whole Swipe/Onion stage down to a sliver (or, if the
 * OTHER side is also sizeless, nothing at all) rather than showing
 * something reasonable.
 */
const DEFAULT_IMAGE_SIZE: ImageDims = { width: 300, height: 150 };

/**
 * Treats a zero-width-or-height `dims` the same as "no intrinsic size at
 * all" by substituting `DEFAULT_IMAGE_SIZE` (review fix n-b) — used both by
 * `maxStageSize` below (so a sizeless side never zeroes out the stage) and
 * by `StageLayer`'s own `onLoad` (`ImageDiff.tsx`) before it ever stores
 * the raw `naturalWidth`/`naturalHeight` in state, so `stageLayerPercent`
 * sizes that SAME side's own `<img>` consistently with whatever
 * `maxStageSize` decided the stage itself is — a sizeless side that only
 * got normalized on the STAGE'S side of the maths would still render
 * itself at `0%`/`0%` (invisible) inside a stage sized to fit it.
 */
export function normalizeImageDims(dims: ImageDims): ImageDims {
  return dims.width > 0 && dims.height > 0 ? dims : DEFAULT_IMAGE_SIZE;
}

/**
 * The stage's own natural (unscaled) box: the larger width and the larger
 * height of the two sides. `null` while NEITHER side's size is known yet
 * (nothing has loaded — or failed to load — on either side); a side that's
 * still `null` (still loading, or failed) simply doesn't count, same as
 * `Math.max` would do with it left out of the call entirely — this never
 * waits on both sides to size the stage off just one. A side that IS known
 * but reports zero width or height (review fix n-b) is normalized via
 * `normalizeImageDims` first, so it contributes `DEFAULT_IMAGE_SIZE`
 * instead of `0` — the same "doesn't count as a real size" treatment as a
 * still-`null` side, just with a sensible fallback rather than dropping out
 * of the `Math.max` entirely (dropping out would let the OTHER side's real
 * size win even when it's smaller than a sensible minimum, which isn't
 * what "default object size" means).
 *
 * The component sizes `.stage` itself with `width: <width>px; max-width:
 * calc(100% - 2px); aspect-ratio: <width> / <height>` — CSS (not this
 * function) is what actually scales the whole box down as one unit to fit
 * its pane, so this only ever needs to report the box's own NATURAL size.
 */
export function maxStageSize(a: ImageDims | null, b: ImageDims | null): ImageDims | null {
  const na = a ? normalizeImageDims(a) : null;
  const nb = b ? normalizeImageDims(b) : null;
  if (!na && !nb) return null;
  return {
    width: Math.max(na?.width ?? 0, nb?.width ?? 0),
    height: Math.max(na?.height ?? 0, nb?.height ?? 0),
  };
}

/**
 * One image's own box as a PERCENTAGE of the stage's box — what an
 * absolutely-positioned, top-left-anchored `<img>` needs for its `width`/
 * `height` so it draws at its own natural aspect ratio without being
 * stretched, and stays correctly proportioned as the stage itself scales
 * (a percentage of the stage's OWN rendered box scales right along with it,
 * no `ResizeObserver`/recompute needed on resize — same trick this app's
 * `clip-path: inset()` Swipe divider already relies on, see `SwipeView`'s
 * own doc in `ImageDiff.tsx`).
 *
 * `0`/`0` if `stage` has zero area on either axis (shouldn't happen in
 * practice — a caller only has a `stage` at all once `maxStageSize` found
 * at least one non-zero side).
 */
export function stageLayerPercent(img: ImageDims, stage: ImageDims): { widthPct: number; heightPct: number } {
  return {
    widthPct: stage.width > 0 ? (img.width / stage.width) * 100 : 0,
    heightPct: stage.height > 0 ? (img.height / stage.height) * 100 : 0,
  };
}

/**
 * Clamps a Swipe/Onion slider value into `[0, 100]` — shared by pointer
 * drag (`SwipeView`'s `setFromClientX`), keyboard stepping/Home/End
 * (`nextSwipePercent` below), and Onion's own opacity `<input type="range">`
 * (whose own `min`/`max` already enforce this, but reusing the same
 * function costs nothing and keeps every clamp in this file in agreement).
 * Non-finite input (shouldn't happen — every caller's value is already a
 * number) falls back to `0`, the same "don't propagate NaN/Infinity into a
 * CSS percentage" convention `bytes.ts`'s `formatBytes` uses for its own
 * defensive fallback.
 */
export function clampPercent(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.max(0, Math.min(100, pct));
}

/** How far ArrowLeft/ArrowRight move the Swipe handle per keypress —
 * `lib/shortcuts.ts`'s own `'image diff swipe'` entry documents this same
 * 5% step. */
const SWIPE_KEYBOARD_STEP = 5;

/**
 * `SwipeView`'s keyboard handling (review fix n6: Home/End added alongside
 * the existing arrows), as a pure step function — `null` for a key Swipe
 * doesn't handle at all, so the caller knows to leave the event alone
 * (never calling `preventDefault()` on, say, Tab). Otherwise the new,
 * already-clamped percent: `ArrowLeft`/`ArrowRight` move by
 * `SWIPE_KEYBOARD_STEP`, `Home`/`End` jump straight to `0`/`100`.
 */
export function nextSwipePercent(current: number, key: string): number | null {
  switch (key) {
    case 'ArrowLeft':
      return clampPercent(current - SWIPE_KEYBOARD_STEP);
    case 'ArrowRight':
      return clampPercent(current + SWIPE_KEYBOARD_STEP);
    case 'Home':
      return 0;
    case 'End':
      return 100;
    default:
      return null;
  }
}

/**
 * Review fix n-c: the small muted note `SwipeView`/`OnionView` show BELOW
 * their `.stage` (never inside it) when one or both sides failed to load —
 * `null` when neither did. Replaces the earlier behavior of rendering
 * "Failed to load image" INSIDE the failed side's own full-stage `.layer`
 * (`StageLayer`, `ImageDiff.tsx`), which — being absolutely positioned and
 * `inset: 0` over the ENTIRE stage, same as a successfully-loaded layer —
 * visually sat on top of whatever the OTHER, successfully-loaded side was
 * showing underneath. Kept as its own pure function, same "testable without
 * mounting anything" reasoning as every other bit of arithmetic in this
 * file (see this file's own opening comment).
 */
export function stageFailureNote(baseFailed: boolean, headFailed: boolean, t: T): string | null {
  if (baseFailed && headFailed) return t('diff.image.bothFailed');
  if (baseFailed) return t('diff.image.beforeFailed');
  if (headFailed) return t('diff.image.afterFailed');
  return null;
}
