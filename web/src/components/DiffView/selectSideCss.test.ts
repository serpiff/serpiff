import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Issue #997: `:has()` in a selector that is always present makes every row DOM
// add/remove invalidate styles for the whole document. The selection rules keyed
// on `data-select-side` must not use it.
// The CSS Modules file as text: `?raw` of a `.module.css` gives vitest's class-name proxy, not the source.
function selectorLists(file: string): string[] {
  const css = readFileSync(join(import.meta.dirname, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // The whole text before each `{` is one rule's selector list; not split on commas,
  // since a comma inside `:is(...)` / `:has(...)` must not separate `:has(` from `data-select-side`.
  return [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1]!.trim()).filter((s) => s.includes('data-select-side'));
}

describe('data-select-side selectors', () => {
  for (const file of ['RenderedDiff.module.css', 'SplitDiff.module.css']) {
    it(`${file} has them and none uses :has()`, () => {
      const sels = selectorLists(file);
      expect(sels.length).toBeGreaterThan(0);
      expect(sels.filter((s) => s.includes(':has('))).toEqual([]);
    });
  }
});
