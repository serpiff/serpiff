import { describe, expect, it } from 'vitest';

import { clampSidebarWidth, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from './sidebarWidth';

describe('clampSidebarWidth', () => {
  it('leaves a width already within range untouched', () => {
    expect(clampSidebarWidth(320)).toBe(320);
  });

  it('clamps a width below the minimum up to it', () => {
    expect(clampSidebarWidth(50)).toBe(MIN_SIDEBAR_WIDTH);
  });

  it('clamps a width above the maximum down to it', () => {
    expect(clampSidebarWidth(9999)).toBe(MAX_SIDEBAR_WIDTH);
  });

  it('treats the min/max bounds themselves as in range', () => {
    expect(clampSidebarWidth(MIN_SIDEBAR_WIDTH)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(MAX_SIDEBAR_WIDTH)).toBe(MAX_SIDEBAR_WIDTH);
  });

  it('accepts explicit min/max overrides', () => {
    expect(clampSidebarWidth(100, 150, 400)).toBe(150);
    expect(clampSidebarWidth(500, 150, 400)).toBe(400);
    expect(clampSidebarWidth(250, 150, 400)).toBe(250);
  });
});
