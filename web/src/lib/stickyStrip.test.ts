import { describe, expect, it } from 'vitest';

import type { UnifiedDisplayItem } from './hunks';
import { stripSourceItem } from './stickyStrip';

const row = (index: number) => ({ type: 'row', index }) as unknown as UnifiedDisplayItem;
const peek = (r: number) => ({ type: 'peek', row: r, key: 'k' }) as unknown as UnifiedDisplayItem;
const comments = () => ({ type: 'comments' }) as unknown as UnifiedDisplayItem;
const uline = (index: number) => ({ type: 'uline', index }) as unknown as UnifiedDisplayItem;

const kinds = ['gap', 'folded', 'since-viewed-header', 'since-viewed-row', 'since-viewed-uline'] as const;

describe('stripSourceItem', () => {
  it.each(kinds)('is the item itself for a %s item', (type) => {
    const items = [row(0), { type } as unknown as UnifiedDisplayItem];
    expect(stripSourceItem(items, 1)).toBe(items[1]);
  });
  it('is the comments item itself when nothing is above it', () => {
    const items = [comments()];
    expect(stripSourceItem(items, 0)).toBe(items[0]);
  });
  it('reads the row above a peek for a comments item first in [row, peek, comments]', () => {
    const items = [row(3), peek(3), comments()];
    expect(stripSourceItem(items, 2)).toBe(items[0]);
  });
  it('is null for a peek even directly after comments', () => {
    const items = [row(0), comments(), peek(0)];
    expect(stripSourceItem(items, 2)).toBeNull();
  });
  it('is the item itself for a line item', () => {
    const items = [row(0), row(1)];
    expect(stripSourceItem(items, 1)).toBe(items[1]);
  });
  it('is the row above for a comments item', () => {
    const items = [row(0), row(1), comments()];
    expect(stripSourceItem(items, 2)).toBe(items[1]);
  });
  it('is null when a peek is first (its header is stuck instead)', () => {
    const items = [row(0), row(1), peek(1), row(2)];
    expect(stripSourceItem(items, 2)).toBeNull();
  });
  it('still reads the row above for a comments item after a peek', () => {
    const items = [row(0), peek(0), comments()];
    expect(stripSourceItem(items, 2)).toBe(items[0]);
  });
  it('works in Unified', () => {
    const items = [uline(0), peek(0)];
    expect(stripSourceItem(items, 0)).toBe(items[0]);
    expect(stripSourceItem(items, 1)).toBeNull();
  });
  it('is null for an out-of-range index', () => {
    expect(stripSourceItem([row(0)], 5)).toBeNull();
  });
});
