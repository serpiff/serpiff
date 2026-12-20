// The inline diff of a `modified` row, cached per row object — shared by the
// diff column (`SplitDiff.tsx`, `PeekPanel.tsx`) and the review
// dialog's pending-comment excerpts, so both draw the same ranges.

import type { DiffRow } from '../api/types';
import { inlineDiff, type InlineDiff } from './inlineDiff';

const inlineCache = new WeakMap<DiffRow, InlineDiff | null>();

/** Issue #228 (docs/design.md §2 "行内差分"): the inline diff of a `modified`
 * row (`null` for any other kind, a missing side, or a pair not similar
 * enough — painted whole-row). Cached per row object, so a row's cells, its
 * class and both Unified lines share one computation, and only rows that
 * are actually drawn are ever computed. */
export function rowInlineDiff(row: DiffRow): InlineDiff | null {
  if (row.kind !== 'modified' || !row.left || !row.right) return null;
  const hit = inlineCache.get(row);
  if (hit !== undefined) return hit;
  const diff = inlineDiff(row.left.text, row.right.text);
  inlineCache.set(row, diff);
  return diff;
}
