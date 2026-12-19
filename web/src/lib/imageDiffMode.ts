// Pure helper for `FileDiffSection.tsx`'s `FileDiffBody` (docs/design.md §2
// "画像" LFS section): which body to render for a file whose `FileDiff.image`
// is set — `ImageDiff` (the picture), a text fallback over the pointer
// blobs' own diff rows (an LFS pointer `ImageDiff` couldn't actually load),
// or the ordinary text diff (an SVG the header's own Raw/Rendered toggle
// hasn't switched to the image view). Pulled out as its own pure predicate,
// same reasoning as `imageBlobPaths.ts`'s own functions: no component-test
// setup in this repo to mount `FileDiffSection.tsx` itself, but the branch
// logic still deserves a pinned test.

/**
 * `'image'`: render `ImageDiff` — every raster image (LFS-resolved or not),
 * and an SVG whose header toggle has switched it to the image view.
 *
 * `'lfs_fallback'`: `ImageDiff` was showing (or would show) a picture, but
 * `lfsFallback` (`isLfsFallback`'s result) says a rendered side's `<img>` already failed to load —
 * show the ordinary split text diff over the pointer blobs' OWN rows
 * instead (`FileDiff.rows`, a real diff for an LFS pointer, unlike a
 * non-LFS raster image's always-empty ones), with a muted note above it
 * explaining why. Only reachable when `lfs` is set — `lfsFallback` is
 * otherwise never true in the first place (`ImageDiff` only reports a
 * failure up when `image.lfs` was true to begin with; `isLfsFallback` also
 * checks `lfs`).
 *
 * `'text'`: an SVG shown raw (the header toggle hasn't switched it to the
 * image view) — the ordinary case that predates LFS entirely, unaffected by
 * `lfs`/`lfsFallback`.
 */
export type ImageDiffBodyMode = 'image' | 'lfs_fallback' | 'text';

/**
 * `isSvg`/`svgRendered`: same meaning as `FileDiffBody`'s own
 * `isSvgPath(path)`/the `svgRendered` store value — always `false`/`false`
 * for a raster image (never SVG-gated at all). `lfs`/`lfsFallback`: the
 * image's own `ImageInfo.lfs`, and `isLfsFallback`'s result: whether `ImageDiff` has already
 * reported a load failure for this file (the store's `lfsFallback`, matched
 * against the current `head_sha` so a Refresh gets a fresh attempt;
 * docs/design.md §2 "画像" LFS section, Issue #148).
 */
export function imageDiffBodyMode(
  isSvg: boolean,
  svgRendered: boolean,
  lfs: boolean,
  lfsFallback: boolean,
): ImageDiffBodyMode {
  const wantsImageView = !isSvg || svgRendered;
  if (!wantsImageView) return 'text';
  return lfs && lfsFallback ? 'lfs_fallback' : 'image';
}

/**
 * Whether `path` is currently in the LFS fallback (shown as its pointer's
 * text diff). The one decision shared by the display (`FileDiffBody`) and the
 * search (`lib/useSearch.ts`, via `isShownAsImage`) so they cannot disagree
 * (docs/design.md §2 "画像" LFS section / §20 "検索", Issue #148): the file is
 * an LFS image, the store has a failure for it, and that failure was recorded
 * at the diff's current `head_sha` — a failure from an older head counts as
 * none (a head change retries). A file never rendered has no value, so it
 * stays an image.
 */
export function isLfsFallback(
  lfs: boolean,
  fallbackHeadSha: string | undefined,
  currentHeadSha: string | null | undefined,
): boolean {
  return lfs && fallbackHeadSha !== undefined && currentHeadSha != null && fallbackHeadSha === currentHeadSha;
}
