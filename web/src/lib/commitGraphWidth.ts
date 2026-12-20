// The Commits graph column's width (docs/design.md §28 "画面"): the same
// clamp-on-set-and-restore scheme as `sidebarWidth.ts`.

export const DEFAULT_COMMIT_GRAPH_WIDTH = 360;

/** Narrower than this and a row's subject has no room left after the lanes. */
export const MIN_COMMIT_GRAPH_WIDTH = 240;

/** Wider than this and the diff column loses more than the graph gains. */
export const MAX_COMMIT_GRAPH_WIDTH = 720;

export function clampCommitGraphWidth(
  width: number,
  min: number = MIN_COMMIT_GRAPH_WIDTH,
  max: number = MAX_COMMIT_GRAPH_WIDTH,
): number {
  if (!Number.isFinite(width)) return DEFAULT_COMMIT_GRAPH_WIDTH;
  return Math.min(Math.max(width, min), max);
}
