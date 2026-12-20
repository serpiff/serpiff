import { measureElement as defaultMeasureElement } from '@tanstack/react-virtual';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  beginMeasureCommit,
  MAX_SYNC_MEASURE_PASSES,
  measureRowBudgeted,
  noteMeasureCommit,
  resetSyncMeasureBudget,
  syncMeasureAllowed,
} from './syncMeasureBudget';

beforeEach(() => resetSyncMeasureBudget());

/** One React commit with `renders` components that measure rows. */
function commit(renders: number): void {
  for (let i = 0; i < renders; i += 1) beginMeasureCommit();
  for (let i = 0; i < renders; i += 1) noteMeasureCommit();
}

describe('syncMeasureBudget', () => {
  it('allows measuring until the commits of one synchronous run reach the limit', () => {
    expect(syncMeasureAllowed()).toBe(true);
    for (let i = 0; i < MAX_SYNC_MEASURE_PASSES - 1; i += 1) commit(1);
    expect(syncMeasureAllowed()).toBe(true);
    commit(1);
    expect(syncMeasureAllowed()).toBe(false);
  });

  it('counts a commit once however many components rendered in it', () => {
    commit(30);
    expect(syncMeasureAllowed()).toBe(true);
    for (let i = 0; i < MAX_SYNC_MEASURE_PASSES - 1; i += 1) commit(30);
    expect(syncMeasureAllowed()).toBe(false);
  });

  it('allows measuring again once the synchronous run has finished', async () => {
    for (let i = 0; i < MAX_SYNC_MEASURE_PASSES; i += 1) commit(1);
    expect(syncMeasureAllowed()).toBe(false);
    await Promise.resolve();
    expect(syncMeasureAllowed()).toBe(true);
  });
});

describe('measureRowBudgeted', () => {
  const element = { offsetHeight: 77 } as unknown as Element;
  const instance = (cached: number | undefined, itemSize?: number) =>
    ({
      indexFromElement: () => 3,
      measurementsCache: cached === undefined ? [] : Object.assign([], { 3: { size: cached } }),
      options: { estimateSize: () => 20, getItemKey: (i: number) => i, horizontal: false, useCachedMeasurements: false },
      itemSizeCache: new Map(itemSize === undefined ? [] : [[3, itemSize]]),
    }) as never;
  const entry = { borderBoxSize: [{ blockSize: 123, inlineSize: 9 }] } as unknown as ResizeObserverEntry;
  const exhaust = () => {
    for (let i = 0; i < MAX_SYNC_MEASURE_PASSES; i += 1) commit(1);
  };

  it('measures as the default does while the budget lasts', () => {
    expect(measureRowBudgeted(element, undefined, instance(40))).toBe(defaultMeasureElement(element, undefined, instance(40)));
    expect(measureRowBudgeted(element, undefined, instance(40))).toBe(77);
  });

  it('keeps the known size, or the estimate, of a row with no entry once the budget is spent', () => {
    exhaust();
    expect(measureRowBudgeted(element, undefined, instance(40))).toBe(40);
    expect(measureRowBudgeted(element, undefined, instance(undefined))).toBe(20);
  });

  it('prefers itemSizeCache, which resizeItem writes before measurementsCache is recomputed', () => {
    exhaust();
    expect(measureRowBudgeted(element, undefined, instance(40, 55))).toBe(55);
  });

  it('measures a ResizeObserver entry whatever the budget', () => {
    exhaust();
    expect(measureRowBudgeted(element, entry, instance(40))).toBe(123);
  });
});
