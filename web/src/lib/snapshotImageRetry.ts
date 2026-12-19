// An image of a Develop worktree snapshot that fails to load (docs/design.md §69): an `<img>` is not a query and has no status, so
// the failure cannot be told from `snapshot_unknown` (the server forgot the pair). The screen is asked to take the snapshot again
// once per image URL; when that is answered, the images read their URL again (`done` is part of their `v`). An image that fails
// again after that is broken, and nothing more is asked.

import { useAppStore } from '../store';

// Never emptied (outside tests): an image is asked for once per URL, ever, which is what stops a broken image from retaking
// the snapshot again and again (each retake would make it read its URL again and fail again).
const tried = new Set<string>();

/** Whether `url` is a snapshot's blob URL. */
export function isSnapshotBlobUrl(url: string): boolean {
  return url.includes('/worktree-changes/');
}

/** Asks for a retake for a failed snapshot image, once per image URL (without its query) and no more. One failure moves `done`
 * for the whole app when the retake is answered, so every snapshot image reads its URL again, not only the one that failed. */
export function retrySnapshotImage(url: string): void {
  if (!isSnapshotBlobUrl(url)) return;
  const base = url.split('?')[0]!;
  if (tried.has(base)) return;
  tried.add(base);
  useAppStore.getState().requestSnapshotRetake();
}

/** Forgets what was tried (tests). */
export function resetSnapshotImageRetry(): void {
  tried.clear();
}
