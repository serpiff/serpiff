// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

const stop = vi.fn();
const getters: (() => unknown)[] = [];
vi.mock('./scrollAlign', () => ({
  alignUnderHeader: (_ref: unknown, getEl: () => unknown) => {
    getters.push(getEl);
    return stop;
  },
}));

import { alignUnlessVisible } from './scrollReveal';

const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

function setup(elRect: DOMRect) {
  const pane = document.createElement('div');
  const el = document.createElement('div');
  vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue(rect(100, 700));
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(elRect);
  alignUnlessVisible({ current: pane }, () => el, 40);
  return { el, getter: getters[getters.length - 1]! };
}

afterEach(() => {
  stop.mockClear();
  getters.length = 0;
});

describe('alignUnlessVisible', () => {
  it('an element fully in view (below the header, above the bottom): nothing to align, the watch is stopped', () => {
    const { getter } = setup(rect(200, 300));
    expect(getter()).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
    // The check is made once: it stays settled later.
    expect(getter()).toBeNull();
  });

  it('an element under the sticky header, below the bottom, or above the pane: handed to the align watch', () => {
    for (const r of [rect(110, 200), rect(650, 800), rect(-500, -400)]) {
      const { el, getter } = setup(r);
      expect(getter()).toBe(el);
    }
    expect(stop).not.toHaveBeenCalled();
  });

  it('nothing to measure yet (the element or the pane is not there): keeps waiting', () => {
    const pane = document.createElement('div');
    alignUnlessVisible({ current: pane }, () => null, 40);
    expect(getters[0]!()).toBeNull();
    expect(stop).not.toHaveBeenCalled();
  });
});
