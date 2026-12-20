// Pure helper for `FileDiffSection.tsx`'s `FileDiffBody`: which server-side
// path to fetch each side of an image diff's blob from (#108, "差分で画像
// ファイルを画像として表示する") — pulled out of that component specifically
// because the RENAMED case is easy to get backwards (the base blob lives at
// the OLD path, not `entry.path`) and deserves its own pinned test rather
// than a ternary buried inline.

import type { ChangeKind, ImageInfo } from '../api/types';

/**
 * `basePath`/`headPath` for `ImageDiff`'s own props, derived from a
 * `FileEntry`'s `kind` and its (head-side, or base-side if deleted) `path`,
 * MASKED against `image`'s own per-side byte counts (review fix n2): a
 * `null` `base_bytes`/`head_bytes` means that side isn't actually an image
 * at all — e.g. a RENAME where only the new path has a recognized image
 * extension (`a.txt` → `a.png`: `kind.from` names a real base blob, but it's
 * not a picture) — so that side is reported `null` here too, same as a
 * genuinely absent side (added/deleted), even though `kind` alone would
 * otherwise say there's a path there. This is what makes `ImageDiff.tsx`
 * fall back to its single-frame view (`isSingleSidedImage` below) instead
 * of requesting a blob that was never an image to begin with.
 *
 * Per `kind.type`, before masking:
 *  - `added`: no base file — `basePath: null`.
 *  - `deleted`: no head file — `headPath: null`.
 *  - `renamed`: the base blob is at the OLD path (`kind.from`), the head
 *    blob at `path` (already the NEW one — `FileEntry.path`'s own doc).
 *  - `modified`: both sides at the same `path`.
 */
export function imageBlobPaths(
  path: string,
  kind: ChangeKind,
  image: Pick<ImageInfo, 'base_bytes' | 'head_bytes'>,
): { basePath: string | null; headPath: string | null } {
  const rawBasePath = kind.type === 'added' ? null : kind.type === 'renamed' ? kind.from : path;
  const rawHeadPath = kind.type === 'deleted' ? null : path;
  return {
    basePath: image.base_bytes !== null ? rawBasePath : null,
    headPath: image.head_bytes !== null ? rawHeadPath : null,
  };
}

/**
 * Whether an image diff has only ONE side present — an added/deleted file,
 * or (review fix n2) a renamed/modified entry where `imageBlobPaths` masked
 * one side away because it isn't actually an image there. `ImageDiff.tsx`'s
 * own top-level branch: `true` shows a single frame with no mode control at
 * all (nothing on the other side to compare against), same as GitHub's own
 * add/delete image diffs. Pulled out as its own pure predicate — mounting
 * nothing — since this repo has no component-test setup at all (no
 * `@testing-library/*` in `package.json`, and `vite.config.ts`'s own
 * `test.include` only ever matches `src/**\/*.test.ts`, never a `.tsx`) but
 * the behavior still deserves a pinned test.
 */
export function isSingleSidedImage(basePath: string | null, headPath: string | null): boolean {
  return basePath === null || headPath === null;
}
