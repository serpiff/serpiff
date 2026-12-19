import { describe, expect, it } from 'vitest';

import {
  naturalPanelHeight,
  placePopover,
  POPOVER_ANCHOR_GAP_PX,
  POPOVER_MIN_ROOM_BELOW_PX,
  POPOVER_VIEWPORT_MARGIN_PX,
} from './popoverPlacement';

const VIEWPORT = { width: 1000, height: 700 };
const M = POPOVER_VIEWPORT_MARGIN_PX;
const G = POPOVER_ANCHOR_GAP_PX;
const PANEL = { width: 320, height: 200 };
const anchorAt = (left: number, bottom: number, height = 20, width = 60) => ({ left, right: left + width, top: bottom - height, bottom });

describe('placePopover', () => {
  it('sits left-aligned just under the anchor when it fits', () => {
    expect(placePopover(anchorAt(200, 40), PANEL, VIEWPORT)).toEqual({
      left: 200,
      top: 40 + G,
      maxHeight: 700 - M - (40 + G),
      above: false,
    });
  });

  it('moves left so its right edge stays at the viewport width minus the margin', () => {
    const p = placePopover(anchorAt(900, 40), PANEL, VIEWPORT);
    expect(p.left).toBe(1000 - M - 320);
    expect(p.left + 320).toBe(1000 - M);
  });

  it('touching the right margin exactly is not moved', () => {
    expect(placePopover(anchorAt(1000 - M - 320, 40), PANEL, VIEWPORT).left).toBe(1000 - M - 320);
  });

  it('never puts its left edge left of the margin (anchor near the left edge)', () => {
    expect(placePopover(anchorAt(4, 40), PANEL, VIEWPORT).left).toBe(M);
  });

  it('keeps the left margin even when it is wider than the room left', () => {
    expect(placePopover(anchorAt(100, 40), { width: 400, height: 200 }, { width: 300, height: 700 }).left).toBe(M);
  });

  it('caps its height at the viewport bottom minus the margin', () => {
    expect(placePopover(anchorAt(0, 400), PANEL, VIEWPORT).maxHeight).toBe(700 - M - (400 + G));
  });

  it(`still opens below with at least ${POPOVER_MIN_ROOM_BELOW_PX}px of room there`, () => {
    const bottom = 700 - M - G - POPOVER_MIN_ROOM_BELOW_PX;
    const p = placePopover(anchorAt(0, bottom), PANEL, VIEWPORT);
    expect(p.above).toBe(false);
    expect(p.maxHeight).toBe(POPOVER_MIN_ROOM_BELOW_PX);
  });

  it('opens above when the room below is short and there is more above', () => {
    // Anchor near the bottom: 40px below it, far more above.
    const anchor = anchorAt(0, 700 - M - G - 40);
    const p = placePopover(anchor, PANEL, VIEWPORT);
    expect(p.above).toBe(true);
    expect(p.top + PANEL.height).toBe(anchor.top - G);
    expect(p.maxHeight).toBe(anchor.top - G - M);
  });

  it('opening above, a panel taller than the room up there starts at the top margin', () => {
    const anchor = anchorAt(0, 250);
    const p = placePopover(anchor, { width: 320, height: 1000 }, { width: 1000, height: 300 });
    expect(p.above).toBe(true);
    expect(p.top).toBe(M);
    expect(p.maxHeight).toBe(anchor.top - G - M);
  });

  it('stays below when the room below is short but the room above is shorter still', () => {
    const p = placePopover(anchorAt(0, 60, 40), PANEL, { width: 1000, height: 150 });
    expect(p.above).toBe(false);
    expect(p.maxHeight).toBe(150 - M - (60 + G));
  });
});

describe("placePopover with align: 'end'", () => {
  const end = (anchor: ReturnType<typeof anchorAt>, panel = PANEL, viewport = VIEWPORT) =>
    placePopover(anchor, panel, viewport, { align: 'end' });

  it('lines the panel up with the anchor right edge', () => {
    const anchor = anchorAt(500, 40);
    const p = end(anchor);
    expect(p.left).toBe(anchor.right - PANEL.width);
    expect(p.left + PANEL.width).toBe(anchor.right);
    expect(p.top).toBe(40 + G);
  });

  it('pushes right when the left edge would pass the margin', () => {
    expect(end(anchorAt(100, 40)).left).toBe(M);
  });

  it('keeps the right margin for an anchor at the right edge of the window', () => {
    const p = end({ left: 960, right: 1000, top: 20, bottom: 40 });
    expect(p.left + PANEL.width).toBe(1000 - M);
  });

  it('opens above, still right-aligned', () => {
    const anchor = anchorAt(800, 700 - M - G - 40);
    const p = end(anchor);
    expect(p.above).toBe(true);
    expect(p.left).toBe(anchor.right - PANEL.width);
    expect(p.top + PANEL.height).toBe(anchor.top - G);
  });
});

describe('naturalPanelHeight', () => {
  it("adds back the part of the body's content its cap hides", () => {
    // A 300px panel whose body shows 200px of 500px of rows.
    expect(naturalPanelHeight(300, 200, 500)).toBe(600);
  });

  it('is the panel height itself when the body does not overflow', () => {
    expect(naturalPanelHeight(300, 200, 200)).toBe(300);
  });
});

describe('placePopover side: right', () => {
  // A rail button at the bottom left: 40 wide, 40 high, flush with the window's bottom.
  const rail = { left: 0, right: 40, top: 660, bottom: 700 };
  const MENU = { width: 160, height: 72 };

  it('opens to the right of the anchor with its bottom on the anchor\'s bottom', () => {
    // The anchor reaches the window's bottom: the menu's bottom is flush with it, only the top keeps the margin.
    expect(placePopover(rail, MENU, VIEWPORT, { side: 'right' })).toEqual({
      left: 40 + G,
      top: 700 - 72,
      maxHeight: 700 - M,
      above: false,
    });
  });

  it('lines the bottom up with an anchor that is higher than the window\'s bottom', () => {
    const p = placePopover({ left: 0, right: 40, top: 300, bottom: 340 }, MENU, VIEWPORT, { side: 'right' });
    expect(p.top + MENU.height).toBe(340);
    expect(p.left).toBe(40 + G);
  });

  it('caps the height at the room up to the margin and scrolls past it', () => {
    const p = placePopover({ left: 0, right: 40, top: 60, bottom: 100 }, { width: 160, height: 400 }, VIEWPORT, { side: 'right' });
    expect(p.maxHeight).toBe(100 - M);
    expect(p.top).toBe(M);
  });

  it('opens to the left of the anchor when there is no room on the right and there is on the left', () => {
    const p = placePopover({ left: 700, right: 740, top: 300, bottom: 340 }, { width: 400, height: 72 }, VIEWPORT, { side: 'right' });
    expect(p.left).toBe(700 - G - 400);
  });

  it('keeps the right side, moved to the margin, when neither side has room', () => {
    const p = placePopover({ left: 100, right: 140, top: 300, bottom: 340 }, { width: 400, height: 72 }, { width: 300, height: 700 }, { side: 'right' });
    expect(p.left).toBe(M);
  });

  it('leaves the default (below) alone', () => {
    expect(placePopover(anchorAt(200, 40), PANEL, VIEWPORT, { side: 'below' })).toEqual(placePopover(anchorAt(200, 40), PANEL, VIEWPORT));
  });
});
