// Pure helper for DiffView's scroll-position compensation: when a file
// section's height changes (its "Loading diff…" placeholder swaps for the
// real grid, or a gap folds/unfolds), anything ABOVE the viewport's top
// edge growing or shrinking would otherwise visually shove everything
// below it around, even though the user hasn't touched the scroll pane at
// all. Compensating by adjusting `scrollTop` by the same amount keeps
// whatever's currently at the top of the viewport visually in place.
//
// This file only decides the resulting `scrollTop` delta from a batch of
// height changes — it knows nothing about the DOM, `ResizeObserver`, or
// React; see DiffView.tsx for how it's wired up (a single `ResizeObserver`
// over every section's root element).

/** One section's height change, in the scroll pane's own coordinate space
 * (i.e. `top` is measured the same way `scrollTop` is — see DiffView.tsx's
 * `el.offsetTop` for how that's obtained — NOT viewport-relative). */
export interface SectionHeightChange {
  /** The section's top offset within the scrollable content, read when the
   * change was reported — so it is the layout AFTER the whole batch: a
   * section above that also changed has already moved this one. A section's
   * own height change never moves its own `top`. */
  top: number;
  oldHeight: number;
  newHeight: number;
  /** Whether `oldHeight` was an estimate (the "Loading diff…" placeholder or
   * a §105 shell) rather than a measured height. Decides whether a section
   * straddling the viewport's top edge is compensated (Issue #1561). */
  estimated: boolean;
}

/**
 * How much to adjust the scroll pane's `scrollTop` by, given a batch of
 * section height changes, the pane's current (pre-adjustment) `scrollTop`
 * and its `clientHeight`, so that what the reader is looking at stays
 * visually in place despite sections at/above the viewport's top resizing.
 *
 * Per change (docs/design.md §15 「セクション単位のスクロール補正」 and
 * 「見積もりの高さからの置き換え」, Issue #1561), with `bottom = top + oldHeight`:
 *  - entirely above the viewport (`bottom <= scrollTop`): the difference
 *    `newHeight - oldHeight`, whether or not the old height was an estimate;
 *  - entirely below (`top >= scrollTop`): ignored;
 *  - straddling the top edge (`top < scrollTop < bottom`) and the old height
 *    was NOT an estimate (a gap opening, a peek, a comment): ignored — the
 *    reader is looking at it, and "keep it in place" has no single meaning;
 *  - straddling and the old height WAS an estimate (the blank placeholder or
 *    shell; what the reader sees is the real content below it):
 *      - old bottom inside the viewport (`bottom <= scrollTop + clientHeight`):
 *        pin the bottom edge, i.e. the difference as is;
 *      - old bottom below the viewport (the section covers it): keep the
 *        proportion, `scrollTop' = top + (scrollTop - top) * new / old`, i.e.
 *        a delta of `(scrollTop - top) * (new / old - 1)`.
 *
 * Entries are processed in ascending `top` order, each against the running
 * `scrollTop + delta so far`: a section above that changed has already
 * shifted every `top` below it (they are post-change), and the reader's
 * position moves by the compensation for it, so the section below must be
 * judged and computed against that position. The result doesn't depend on
 * the order entries arrive in.
 *
 * Deliberately checks only the OLD height for "above", not the new one too
 * (tried and reverted in an earlier pass at #131): a section still ABOVE the
 * viewport both before and after growing is exactly the ordinary case this
 * function exists for — the one case that genuinely needs excluding, a
 * landing's own target section growing as `alignUnderHeader`
 * (`lib/scrollAlign.ts`) is busy correcting `scrollTop` for it, is
 * `DiffView.tsx`'s job to skip calling this at all for (`isAligning()`).
 */
export function scrollCompensation(entries: SectionHeightChange[], scrollTop: number, clientHeight: number): number {
  const sorted = [...entries].sort((a, b) => a.top - b.top);
  let delta = 0;
  for (const { top, oldHeight, newHeight, estimated } of sorted) {
    const current = scrollTop + delta;
    const bottom = top + oldHeight;
    if (bottom <= current) {
      delta += newHeight - oldHeight;
    } else if (top < current && estimated) {
      if (bottom <= current + clientHeight) {
        delta += newHeight - oldHeight;
      } else {
        delta += (current - top) * (newHeight / oldHeight - 1);
      }
    }
  }
  return delta;
}
