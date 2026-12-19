// @vitest-environment happy-dom
//
// Reading the position from the DOM (docs/design.md §70): gap and folded rows have no `data-index`, so a line on one takes
// the item next to it instead of falling back to the file's header from far away.

import { afterEach, describe, expect, it } from 'vitest';

import { fileDomId } from './domId';
import { measureDiffPosition, registerItemKeys } from './diffPosition';

const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
function at(el: HTMLElement, top: number, bottom: number) {
  el.getBoundingClientRect = () => rect(top, bottom);
  return el;
}

let pane: HTMLElement;
afterEach(() => pane?.remove());

/** A pane at 0, a 40px header (the line is at 40), and a file whose grid starts at `gridTop` with items given as
 * `[index | null, top, bottom]` (`null`: a gap/folded row without `data-index`). */
function build(gridTop: number, items: [number | null, number, number][]): HTMLElement {
  pane = at(document.createElement('div'), 0, 600);
  pane.setAttribute('data-diff-scroll', '');
  const section = at(document.createElement('div'), gridTop - 40, gridTop + 1000);
  section.id = fileDomId('a.ts');
  const grid = at(document.createElement('div'), gridTop, gridTop + 1000);
  grid.setAttribute('data-diff-grid', '');
  for (const [index, top, bottom] of items) {
    const child = at(document.createElement('div'), top, bottom);
    if (index !== null) child.dataset.index = String(index);
    grid.append(child);
  }
  registerItemKeys(grid, { key: (i) => `k${i}`, print: () => null });
  section.append(grid);
  pane.append(section);
  document.body.append(pane);
  return pane;
}

describe('measureDiffPosition', () => {
  it('a line inside an item takes that item', () => {
    build(-10, [[0, -10, 30], [1, 30, 50]]);
    expect(measureDiffPosition(pane, ['a.ts'], 40)).toEqual({ path: 'a.ts', key: 'k1', offset: -10, print: null });
  });

  it('a line on a gap row (no data-index) takes the first item below it, with a positive offset', () => {
    build(-10, [[0, -10, 10], [null, 10, 50], [1, 50, 70]]);
    expect(measureDiffPosition(pane, ['a.ts'], 40)).toEqual({ path: 'a.ts', key: 'k1', offset: 10, print: null });
  });

  it('a line on a gap row with no item below takes the last item above it', () => {
    build(-10, [[0, -10, 10], [null, 10, 90]]);
    expect(measureDiffPosition(pane, ['a.ts'], 40)).toEqual({ path: 'a.ts', key: 'k0', offset: -50, print: null });
  });

  it('a line above the grid (on the file\'s header) has no key and is measured from the section', () => {
    build(100, [[0, 100, 120]]);
    expect(measureDiffPosition(pane, ['a.ts'], 40)).toEqual({ path: 'a.ts', key: null, offset: 60 - 40 });
  });
});
