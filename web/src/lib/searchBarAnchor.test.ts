import { describe, expect, it } from 'vitest';

import {
  BAR_HEIGHT_PX,
  BAR_LEFT_MARGIN_PX,
  BAR_RIGHT_MARGIN_PX,
  computeSearchBarAnchor,
} from './searchBarAnchor';

describe('computeSearchBarAnchor', () => {
  it('puts the bar’s right edge BAR_RIGHT_MARGIN_PX inside the header bar’s right edge', () => {
    const root = { top: 0, right: 1000 };
    const headerBar = { top: 0, left: 0, right: 1000, height: 52 };
    const anchor = computeSearchBarAnchor(root, headerBar);
    expect(anchor.right).toBe(BAR_RIGHT_MARGIN_PX);
    expect(root.right - anchor.right).toBe(headerBar.right - BAR_RIGHT_MARGIN_PX);
  });

  it('centers the bar vertically on the header bar', () => {
    const root = { top: 100, right: 1000 };
    const headerBar = { top: 100, left: 0, right: 1000, height: 52 };
    const anchor = computeSearchBarAnchor(root, headerBar);
    // header bar's center, in root space: 52 / 2 = 26
    expect(anchor.top + BAR_HEIGHT_PX / 2).toBe(26);
  });

  it('wide window: maxWidth spans the header bar minus both margins', () => {
    const anchor = computeSearchBarAnchor(
      { top: 0, right: 1600 },
      { top: 0, left: 0, right: 1600, height: 52 },
    );
    expect(anchor.maxWidth).toBe(1600 - BAR_LEFT_MARGIN_PX - BAR_RIGHT_MARGIN_PX);
  });

  it('narrow window: maxWidth shrinks with the header bar, with no floor', () => {
    const anchor = computeSearchBarAnchor(
      { top: 0, right: 300 },
      { top: 0, left: 0, right: 300, height: 52 },
    );
    expect(anchor.maxWidth).toBe(300 - BAR_LEFT_MARGIN_PX - BAR_RIGHT_MARGIN_PX);
    // the left edge lands exactly BAR_LEFT_MARGIN_PX inside the header bar
    expect(300 - anchor.right - anchor.maxWidth).toBe(BAR_LEFT_MARGIN_PX);
  });

  it('root and header bar offset from each other: measures in root space', () => {
    const root = { top: 110, right: 940 };
    const headerBar = { top: 100, left: 0, right: 1000, height: 52 };
    const anchor = computeSearchBarAnchor(root, headerBar);
    // bar right edge: 1000 - 14 = 986, which is 46px past root.right
    expect(anchor.right).toBe(940 - 986);
    // header center 100 + 26 = 126, root.top 110 -> 16 in root space
    expect(anchor.top + BAR_HEIGHT_PX / 2).toBe(16);
    expect(anchor.maxWidth).toBe(986 - BAR_LEFT_MARGIN_PX);
  });
});
