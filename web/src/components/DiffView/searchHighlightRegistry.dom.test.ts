// @vitest-environment happy-dom
//
// `searchHighlightRegistry.ts`: the inline (word diff, #88) highlights' sync /
// clear, and the priorities (search above inline). The polyfill is installed
// before the dynamic import for the reason `Markdown.dom.test.ts` explains.

import { afterEach, describe, expect, it } from 'vitest';

class TestHighlight extends Set<Range> {
  priority = 0;
}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
const fixedCss = Object.assign({}, CSS, { highlights: new Map<string, TestHighlight>() });
Object.defineProperty(globalThis, 'CSS', { value: fixedCss, configurable: true, writable: true });

const reg = await import('./searchHighlightRegistry');

const highlights = () => CSS.highlights as unknown as Map<string, TestHighlight>;
const range = () => document.createRange();

afterEach(() => {
  for (const h of highlights().values()) h.clear();
});

describe('inline highlights', () => {
  it('syncs a row: removes its previous ranges, adds the new ones, leaves other rows alone', () => {
    const other = range();
    const a = range();
    const b = range();
    const otherPrev = reg.syncRowHighlights(reg.emptyRowHighlightRanges(), { ...reg.emptyRowHighlightRanges(), inlineRemoved: [other] });
    const prev = reg.syncRowHighlights(reg.emptyRowHighlightRanges(), { ...reg.emptyRowHighlightRanges(), inlineRemoved: [a], inlineAdded: [b] });
    const removed = highlights().get(reg.INLINE_REMOVED_HIGHLIGHT_NAME)!;
    const added = highlights().get(reg.INLINE_ADDED_HIGHLIGHT_NAME)!;
    expect([...removed]).toEqual([other, a]);
    expect([...added]).toEqual([b]);
    const c = range();
    reg.syncRowHighlights(prev, { ...reg.emptyRowHighlightRanges(), inlineRemoved: [c] });
    expect([...removed]).toEqual([other, c]);
    expect(added.size).toBe(0);
    reg.clearRowHighlights(otherPrev);
    expect([...removed]).toEqual([c]);
  });

  it('paints under the search highlights: inline 0, match 1, current 2', () => {
    reg.syncRowHighlights(reg.emptyRowHighlightRanges(), { ...reg.emptyRowHighlightRanges(), match: [range()], current: [range()] });
    expect(highlights().get(reg.INLINE_REMOVED_HIGHLIGHT_NAME)!.priority).toBe(0);
    expect(highlights().get(reg.INLINE_ADDED_HIGHLIGHT_NAME)!.priority).toBe(0);
    expect(highlights().get(reg.SEARCH_MATCH_HIGHLIGHT_NAME)!.priority).toBe(1);
    expect(highlights().get(reg.SEARCH_CURRENT_HIGHLIGHT_NAME)!.priority).toBe(2);
  });
});
