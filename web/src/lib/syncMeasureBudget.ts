// A budget for the virtualizer's synchronous row measurements, so a long chain of "measure, the
// range moves, new rows mount, measure them" cannot reach React's nested update limit (error
// #185, Issue #1068).
//
// `virtualizer.measureElement` is a ref callback: it measures the row the moment it mounts and,
// when the size differs from the estimate, calls the virtualizer's `onChange`, whose `rerender()`
// (not a flushSync) is a setState made during the commit. That is a SyncLane update, which React
// processes synchronously at the end of that commit: a nested update. React throws when a root
// has more than 50 of them in a row. Usually a chain is a couple of passes long. It gets long
// when a pane lands deep in a file whose rows are all taller than the estimate (long lines
// wrapped in a narrow window, as in the 853px window of #1068): scroll adjustments are off
// (`SplitDiff`'s `shouldAdjustScrollPositionOnItemSizeChange`), so each pass's measured rows push
// the viewport back by up to one overscan's worth of rows and the next pass mounts the rows
// before them. The length depends on the window width and on where the pane lands.
//
// Past `MAX_SYNC_MEASURE_PASSES` commits within one synchronous run, a mounting row is not
// measured in its ref callback. The virtualizer's ResizeObserver reports every newly observed row
// (that has a size) a moment later, outside the commit, where it re-renders as an ordinary update
// and the chain carries on without counting as nested.
import { measureElement as defaultMeasureElement } from '@tanstack/react-virtual';
import type { Virtualizer } from '@tanstack/react-virtual';

/** In React commits of one synchronous run (the unit React counts), below its limit of 50 nested
 * updates, with room for the other updates in the same run. Only the commits in which a
 * `SplitDiff` rendered are counted; the nested updates of anything else are absorbed by the
 * difference from 50. */
export const MAX_SYNC_MEASURE_PASSES = 24;

let passes = 0;
let resetQueued = false;
let countedThisCommit = false;

/** Called from a `useInsertionEffect` without dependencies in every component that measures its
 * rows: it runs in the mutation phase, before any layout effect of the same commit. */
export function beginMeasureCommit(): void {
  countedThisCommit = false;
}

/** Called from a `useLayoutEffect` without dependencies in the same components. Counts the React
 * commit once, however many of those components rendered in it. */
export function noteMeasureCommit(): void {
  if (countedThisCommit) return;
  countedThisCommit = true;
  passes += 1;
  if (resetQueued) return;
  resetQueued = true;
  // Nested commits finish within one synchronous run; a microtask is after all of them.
  queueMicrotask(() => {
    passes = 0;
    resetQueued = false;
  });
}

/** Whether a row that just mounted may be measured now (true), or is left to the ResizeObserver (false). */
export function syncMeasureAllowed(): boolean {
  return passes < MAX_SYNC_MEASURE_PASSES;
}

/** Test only: the state back to a fresh run. */
export function resetSyncMeasureBudget(): void {
  passes = 0;
  resetQueued = false;
  countedThisCommit = false;
}

/**
 * The virtualizer's `measureElement` option: the default, except that a row measured in its ref
 * callback (no ResizeObserver entry) once `syncMeasureAllowed` says the commit chain is long keeps
 * the size the virtualizer already has, so the change is always 0 and nothing re-renders.
 */
export function measureRowBudgeted<S extends Element | Window>(
  element: Element,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<S, Element>,
): number {
  if (!entry && !syncMeasureAllowed()) {
    const index = instance.indexFromElement(element);
    // The order of virtual-core's `resizeItem`: it writes `itemSizeCache` at once, while
    // `measurementsCache` is only recomputed by the next `getMeasurements`, so the former is newer.
    return (
      instance.itemSizeCache.get(instance.options.getItemKey(index)) ??
      instance.measurementsCache[index]?.size ??
      instance.options.estimateSize(index)
    );
  }
  return defaultMeasureElement(element, entry, instance);
}
