// Pure helpers for showing an image's byte size (#108, "差分で画像ファイルを画像
// として表示する"): `FileHeader.tsx`/`FileTree.tsx` show these instead of the
// ordinary `+added -removed` line counts for a raster image entry (which has
// no lines at all — `FileDiff.rows` is empty, `binary: true`), and
// `ImageDiff.tsx` shows them per side under each frame in 2-up mode.

import type { ImageInfo } from '../api/types';

const KB = 1024;
const MB = KB * 1024;

/**
 * Formats a byte count 1024-based, the way GitHub's own PR file list does:
 * `512 B` below 1 KB, one decimal place from 1 KB up to 1 MB (`3.4 KB`),
 * one decimal place from 1 MB up (`12.3 MB`). Always keeps the decimal
 * place once it switches to KB/MB (never drops a trailing `.0`) — a STABLE
 * width reads better next to the header bar's other `tabular-nums` figures
 * than one that reflows depending on the exact byte count.
 *
 * Negative or non-finite input (shouldn't happen — every caller's value
 * comes from a server-reported byte count, `ImageInfo.base_bytes`/
 * `head_bytes`) falls back to `'0 B'` rather than printing something
 * nonsensical.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < KB) return `${Math.round(bytes)} B`;
  if (bytes < MB) return `${(bytes / KB).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(1)} MB`;
}

/**
 * The larger of an `ImageInfo`'s two present sides — used for the "Image
 * too large to display (12.3 MB)" status line (`FileDiffSection.tsx`),
 * where only ONE figure fits and the bigger side is the more useful one to
 * report (it's very often the one that actually tripped the cap). A side
 * that's `null` (the file doesn't exist there — added/deleted) counts as
 * 0, same as `Math.max` would do with it left out entirely.
 */
export function largestImageBytes(image: ImageInfo): number {
  return Math.max(image.base_bytes ?? 0, image.head_bytes ?? 0);
}

/**
 * The header/tree "counts" text for a raster image entry, replacing the
 * ordinary `+added -removed` (meaningless for an image — it has no lines):
 * `3.4 KB → 4.1 KB` when both sides exist (a modification), or just the one
 * present side's size for an added/deleted file. Empty string in the
 * (shouldn't-happen) case neither side has a byte count at all.
 */
export function imageSizeSummary(image: ImageInfo): string {
  const { base_bytes, head_bytes } = image;
  if (base_bytes !== null && head_bytes !== null) {
    return `${formatBytes(base_bytes)} → ${formatBytes(head_bytes)}`;
  }
  if (head_bytes !== null) return formatBytes(head_bytes);
  if (base_bytes !== null) return formatBytes(base_bytes);
  return '';
}
