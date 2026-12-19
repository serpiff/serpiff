import { describe, expect, it, vi } from 'vitest';

import {
  HEADER_BUTTON_ORDER,
  headerBarOverflows,
  maxButtonMoveLevel,
  maxOverflowLevel,
  menuGroups,
  movableButtonKeys,
  OVERFLOW_EPSILON_PX,
  overflowLevelInfo,
  repoLabelTruncated,
  settleOverflowLevel,
  type HeaderBarOverflowGeometry,
} from './headerOverflow';

describe('movableButtonKeys', () => {
  it('moves right-edge first: gear -> Develop -> Viewed patterns -> comments -> eye -> layout', () => {
    expect(movableButtonKeys(true)).toEqual([
      'settings',
      'openInDevelop',
      'viewedPatterns',
      'comments',
      'eye',
      'layout',
    ]);
  });

  it('drops comments for a session with no comments toggle (local_branch)', () => {
    expect(movableButtonKeys(false)).toEqual([
      'settings',
      'openInDevelop',
      'viewedPatterns',
      'eye',
      'layout',
    ]);
  });
});

describe('the stack chip (Issue #1336, §74)', () => {
  it('is the first of the header order and the last to move, and only while it is shown', () => {
    expect(HEADER_BUTTON_ORDER[0]).toBe('stack');
    expect(movableButtonKeys(true, true).at(-1)).toBe('stack');
    expect(movableButtonKeys(true, false)).not.toContain('stack');
    expect(movableButtonKeys(false, true)).toEqual(['settings', 'openInDevelop', 'viewedPatterns', 'eye', 'layout', 'stack']);
  });

  it('adds one move level and one overflow level, counted only with the chip', () => {
    expect(maxButtonMoveLevel(true, true)).toBe(maxButtonMoveLevel(true) + 1);
    expect(maxOverflowLevel(true, true)).toBe(maxOverflowLevel(true) + 1);
    expect(maxOverflowLevel(false, true)).toBe(maxOverflowLevel(false) + 1);
  });

  it('moves into the menu last, then the Review label goes and SessionSwitcher narrows', () => {
    const moves = maxButtonMoveLevel(true, true);
    expect(overflowLevelInfo(moves, true, true).movedButtons).not.toContain('stack');
    expect(overflowLevelInfo(moves + 1, true, true).movedButtons).toContain('stack');
    expect(overflowLevelInfo(moves + 1, true, true).reviewLabelHidden).toBe(false);
    expect(overflowLevelInfo(moves + 2, true, true).reviewLabelHidden).toBe(true);
    expect(overflowLevelInfo(moves + 3, true, true).sessionSwitcherNarrow).toBe(true);
    // Without the chip the same levels are one step earlier.
    expect(overflowLevelInfo(moves + 1, true, false).reviewLabelHidden).toBe(true);
  });

  it('is the first row of the menu’s right-hand group', () => {
    expect(menuGroups(['layout', 'stack', 'settings', 'viewedPatterns'])).toEqual({
      toggles: ['layout'],
      others: ['stack', 'viewedPatterns', 'settings'],
    });
  });
});

describe('maxButtonMoveLevel / maxOverflowLevel', () => {
  it('is 6 with a comments toggle, 5 without', () => {
    expect(maxButtonMoveLevel(true)).toBe(6);
    expect(maxButtonMoveLevel(false)).toBe(5);
  });

  it('adds 3 more levels (repo label, Review label, SessionSwitcher floor) around the buttons', () => {
    expect(maxOverflowLevel(true)).toBe(9);
    expect(maxOverflowLevel(false)).toBe(8);
  });
});

describe('overflowLevelInfo', () => {
  it('moves nothing and hides nothing at level 0', () => {
    expect(overflowLevelInfo(0, true)).toEqual({
      repoLabelHidden: false,
      movedButtons: [],
      reviewLabelHidden: false,
      sessionSwitcherNarrow: false,
    });
  });

  it('hides only the repo label at level 1', () => {
    expect(overflowLevelInfo(1, true)).toEqual({
      repoLabelHidden: true,
      movedButtons: [],
      reviewLabelHidden: false,
      sessionSwitcherNarrow: false,
    });
  });

  it('moves buttons one at a time from level 2, right-edge first, keeping the repo label hidden', () => {
    expect(overflowLevelInfo(2, true).movedButtons).toEqual(['settings']);
    expect(overflowLevelInfo(3, true).movedButtons).toEqual(['settings', 'openInDevelop']);
    expect(overflowLevelInfo(4, true).movedButtons).toEqual(['settings', 'openInDevelop', 'viewedPatterns']);
    expect(overflowLevelInfo(4, true).repoLabelHidden).toBe(true);
  });

  it('has every movable button moved, but the Review label still shown, at the last "buttons" level', () => {
    const info = overflowLevelInfo(maxButtonMoveLevel(true) + 1, true);
    expect(info.movedButtons).toHaveLength(6);
    expect(info.reviewLabelHidden).toBe(false);
    expect(info.sessionSwitcherNarrow).toBe(false);
  });

  it('hides the Review label one level past every button moved', () => {
    const info = overflowLevelInfo(maxButtonMoveLevel(true) + 2, true);
    expect(info.movedButtons).toHaveLength(6);
    expect(info.reviewLabelHidden).toBe(true);
    expect(info.sessionSwitcherNarrow).toBe(false);
  });

  it('narrows SessionSwitcher at maxOverflowLevel', () => {
    const info = overflowLevelInfo(maxOverflowLevel(true), true);
    expect(info.repoLabelHidden).toBe(true);
    expect(info.reviewLabelHidden).toBe(true);
    expect(info.sessionSwitcherNarrow).toBe(true);
  });

  it('clamps a level past maxOverflowLevel instead of moving buttons that do not exist', () => {
    const info = overflowLevelInfo(maxOverflowLevel(true) + 5, true);
    expect(info.movedButtons).toHaveLength(6);
    expect(info.reviewLabelHidden).toBe(true);
    expect(info.sessionSwitcherNarrow).toBe(true);
  });

  it('skips comments for a session with no comments toggle', () => {
    const info = overflowLevelInfo(maxButtonMoveLevel(false) + 1, false);
    expect(info.movedButtons).not.toContain('comments');
    expect(info.movedButtons).toHaveLength(5);
  });
});

describe('repoLabelTruncated', () => {
  it('is false for a hidden (0 / 0) label', () => {
    expect(repoLabelTruncated(0, 0)).toBe(false);
  });

  it('detects a sub-pixel cut that integer scrollWidth/clientWidth would miss', () => {
    expect(repoLabelTruncated(132.1, 132.031)).toBe(true);
  });

  it('is false when the text fits, exactly or with room to spare', () => {
    expect(repoLabelTruncated(132.1, 132.109)).toBe(false);
    expect(repoLabelTruncated(120, 120)).toBe(false);
    expect(repoLabelTruncated(100, 120)).toBe(false);
  });

  it('ignores floating-point jitter below 0.01px', () => {
    expect(repoLabelTruncated(120.005, 120)).toBe(false);
    expect(repoLabelTruncated(120.02, 120)).toBe(true);
  });
});

describe('menuGroups', () => {
  it('splits into the toggle group and the rest, both in header order', () => {
    expect(menuGroups(['settings', 'viewedPatterns', 'eye'])).toEqual({
      toggles: ['eye'],
      others: ['viewedPatterns', 'settings'],
    });
  });

  it('returns an empty group rather than omitting it, when only one side has rows', () => {
    expect(menuGroups(['eye', 'comments'])).toEqual({
      toggles: ['eye', 'comments'],
      others: [],
    });
    expect(menuGroups(['settings', 'openInDevelop'])).toEqual({
      toggles: [],
      others: ['openInDevelop', 'settings'],
    });
  });

  it('is empty for an empty input', () => {
    expect(menuGroups([])).toEqual({ toggles: [], others: [] });
  });

  // Issue #229: the Split/Unified toggle is the leftmost header button, so
  // it moves LAST, and heads the toggle group in the menu.
  it('puts layout first among the toggles, and moves it only at the last button level', () => {
    expect(menuGroups(['comments', 'layout', 'eye', 'settings'])).toEqual({
      toggles: ['layout', 'eye', 'comments'],
      others: ['settings'],
    });
    expect(overflowLevelInfo(maxButtonMoveLevel(true), true).movedButtons).not.toContain('layout');
    expect(overflowLevelInfo(maxButtonMoveLevel(true) + 1, true).movedButtons.at(-1)).toBe('layout');
  });
});

describe('settleOverflowLevel', () => {
  it('stops at level 1 when only the truncated repo label made level 0 overflow', () => {
    const measure = vi.fn((level: number) => level === 0);
    expect(settleOverflowLevel(10, measure)).toBe(1);
    expect(measure.mock.calls.map((c) => c[0])).toEqual([0, 1]);
  });

  it('returns 0 and measures only once when level 0 already fits', () => {
    const measure = vi.fn(() => false);
    expect(settleOverflowLevel(7, measure)).toBe(0);
    expect(measure).toHaveBeenCalledTimes(1);
    expect(measure).toHaveBeenCalledWith(0);
  });

  it('steps up one level at a time until it fits, applying every level in between', () => {
    // Overflows at 0, 1, 2 — fits starting at 3.
    const measure = vi.fn((level: number) => level < 3);
    expect(settleOverflowLevel(7, measure)).toBe(3);
    expect(measure.mock.calls.map((c) => c[0])).toEqual([0, 1, 2, 3]);
  });

  it('stops at maxLevel even if that level still overflows', () => {
    const measure = vi.fn((_level: number) => true);
    expect(settleOverflowLevel(4, measure)).toBe(4);
    // Applied (measured) every level up to and including maxLevel, never
    // past it.
    expect(measure.mock.calls.map((c) => c[0])).toEqual([0, 1, 2, 3, 4]);
  });

  it('resolves a multi-level jump in a single call — no incremental step-down needed', () => {
    // Simulates the window suddenly maximizing after being stuck needing
    // every level: a FRESH call with content that now fits at 0 goes
    // straight there, regardless of what any earlier call returned.
    const stuck = settleOverflowLevel(7, () => true);
    expect(stuck).toBe(7);

    const measureAfterMaximize = vi.fn(() => false);
    const settled = settleOverflowLevel(7, measureAfterMaximize);
    expect(settled).toBe(0);
    // A single measurement at level 0 was enough — nothing about the
    // previous call's level 7 leaked into this one.
    expect(measureAfterMaximize).toHaveBeenCalledTimes(1);
  });

  it('goes back to 0 when the CONTENT shrinks at an unchanged width (no per-level memory to block it)', () => {
    // A notice disappearing, a session switch, or a chip's text getting
    // shorter can all free up room without the bar's own width changing at
    // all — `settleOverflowLevel` has no notion of "width" of its own (the
    // caller's `measureAtLevel` decides that), so this is just "content
    // fits at 0 now" with nothing left over from before to disagree.
    expect(settleOverflowLevel(9, () => false)).toBe(0);
  });

  it('is idempotent — calling it twice with the same measurement never disagrees with itself (no oscillation)', () => {
    const scenario = (level: number) => level < 5;
    expect(settleOverflowLevel(9, scenario)).toBe(5);
    expect(settleOverflowLevel(9, scenario)).toBe(5);
  });
});

describe('headerBarOverflows', () => {
  const BASE: HeaderBarOverflowGeometry = {
    barRight: 1000,
    borderRightWidth: 1,
    paddingRight: 14,
    lastVisibleChildRight: 985, // exactly at the content-box edge (1000 - 1 - 14)
  };

  it('fits when the last child lands exactly at the content-box edge (SessionSwitcher flex-grow filling a wide bar)', () => {
    expect(headerBarOverflows(BASE)).toBe(false);
  });

  it('fits with room to spare', () => {
    expect(headerBarOverflows({ ...BASE, lastVisibleChildRight: 900 })).toBe(false);
  });

  it('overflows once the last child eats into the padding, past the epsilon', () => {
    expect(
      headerBarOverflows({ ...BASE, lastVisibleChildRight: 985 + OVERFLOW_EPSILON_PX + 0.1 }),
    ).toBe(true);
  });

  it('treats a difference within the epsilon as still fitting (subpixel rounding noise)', () => {
    expect(headerBarOverflows({ ...BASE, lastVisibleChildRight: 985 + OVERFLOW_EPSILON_PX })).toBe(
      false,
    );
    expect(
      headerBarOverflows({ ...BASE, lastVisibleChildRight: 985 + OVERFLOW_EPSILON_PX / 2 }),
    ).toBe(false);
  });

  it('still detects overflow once a flex item can no longer shrink and the bar keeps narrowing', () => {
    // The bar narrows (barRight drops) but the last child's own right edge
    // stays put (it's already at its min-width, nothing left to give) —
    // the gap that used to exist between it and the content-box edge
    // closes and then goes negative.
    expect(headerBarOverflows({ ...BASE, barRight: 960, lastVisibleChildRight: 985 })).toBe(true);
  });

  it('never overflows with no visible children at all', () => {
    expect(headerBarOverflows({ ...BASE, lastVisibleChildRight: null })).toBe(false);
  });

  it('accounts for border-right-width, not just padding', () => {
    // Same padding, but a wider border eats into the same nominal
    // `barRight` — the content-box edge moves left with it.
    expect(headerBarOverflows({ ...BASE, borderRightWidth: 5, lastVisibleChildRight: 983 })).toBe(
      true,
    );
  });
});

describe('buttons the bar does not draw (absent)', () => {
  it('are left out of the buttons that move, and shorten the walk by their number', () => {
    const absent = ['openInDevelop', 'viewedPatterns'] as const;
    expect(movableButtonKeys(true, false, absent)).not.toContain('openInDevelop');
    expect(movableButtonKeys(true, false, absent)).not.toContain('viewedPatterns');
    expect(maxButtonMoveLevel(true, false, absent)).toBe(maxButtonMoveLevel(true, false) - 2);
    expect(maxOverflowLevel(true, false, absent)).toBe(maxOverflowLevel(true, false) - 2);
    expect(overflowLevelInfo(99, true, false, absent).movedButtons).toEqual(movableButtonKeys(true, false, absent));
  });
});
