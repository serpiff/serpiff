import { describe, expect, it } from 'vitest';

import {
  canDockSidebar,
  RAIL_WIDTH,
  RAILS_WIDTH,
  maxDockedSidebarWidth,
  maxGraphWidth,
  MIN_DIFF_COLUMN_WIDTH_SPLIT,
  MIN_DIFF_COLUMN_WIDTH_UNIFIED,
  minDiffColumnWidth,
  shownDiffLayout,
  isNarrowWidth,
  NARROW_MAX_WIDTH,
  sidebarForm,
  type SidebarLayoutInput,
} from './sidebarLayout';

const base: SidebarLayoutInput = {
  windowWidth: 1200,
  narrow: false,
  sidebarWidth: 320,
  view: 'changes',
  commitGraphWidth: 360,
  diffLayout: 'split',
  rightPanelWidth: 0,
};

describe('canDockSidebar', () => {
  it('docks at exactly the minimum Split diff column (both 40px rails counted), not one px less', () => {
    expect(MIN_DIFF_COLUMN_WIDTH_SPLIT).toBe(800);
    expect(canDockSidebar(base)).toBe(true);
    expect(canDockSidebar({ ...base, windowWidth: 1199 })).toBe(false);
  });

  it('needs half as much in Unified (800 with the defaults)', () => {
    expect(MIN_DIFF_COLUMN_WIDTH_UNIFIED).toBe(400);
    expect(minDiffColumnWidth('unified')).toBe(400);
    expect(canDockSidebar({ ...base, windowWidth: 800, diffLayout: 'unified' })).toBe(true);
    expect(canDockSidebar({ ...base, windowWidth: 799, diffLayout: 'unified' })).toBe(false); // e.g. the app zoomed to 799 CSS px: not narrow
  });

  it('counts the graph column only on the Commits screen (1560 Split, 1160 Unified with the defaults)', () => {
    const commits = { ...base, view: 'commits' as const };
    expect(canDockSidebar({ ...commits, windowWidth: 1559 })).toBe(false);
    expect(canDockSidebar({ ...commits, windowWidth: 1560 })).toBe(true);
    expect(canDockSidebar({ ...commits, windowWidth: 1159, diffLayout: 'unified' })).toBe(false);
    expect(canDockSidebar({ ...commits, windowWidth: 1160, diffLayout: 'unified' })).toBe(true);
  });
});

describe('sidebarForm', () => {
  it('is docked where it can dock and the saved state is open', () => {
    expect(sidebarForm(base, false)).toBe('docked');
  });

  it('is a card, still open, where it cannot dock', () => {
    expect(sidebarForm({ ...base, windowWidth: 880 }, false)).toBe('card');
  });

  it('is closed whatever the width when no panel is open', () => {
    expect(sidebarForm(base, true)).toBe('closed');
    expect(sidebarForm({ ...base, windowWidth: 880 }, true)).toBe('closed');
  });

  it('takes the answer given instead of computing it (the one held during a drag)', () => {
    expect(sidebarForm({ ...base, windowWidth: 880 }, false, true)).toBe('docked');
    expect(sidebarForm(base, false, false)).toBe('card');
  });
});

describe('resizer limits', () => {
  it('stops the sidebar where the diff column would drop under its minimum', () => {
    expect(maxDockedSidebarWidth(1280, 'changes', 360, 800, 200)).toBe(400);
    expect(maxDockedSidebarWidth(1280, 'changes', 360, 400, 200)).toBe(800);
    expect(maxDockedSidebarWidth(1280, 'commits', 360, 800, 200)).toBe(200 /* 40 → floored at min */);
    expect(maxDockedSidebarWidth(1680, 'commits', 360, 800, 200)).toBe(440);
  });

  it('stops the graph column the same way while the sidebar is docked', () => {
    expect(maxGraphWidth(1680, 320, true, 800, 240, 720)).toBe(480);
    expect(maxGraphWidth(1680, 320, true, 400, 240, 720)).toBe(720);
    expect(maxGraphWidth(2480, 320, true, 800, 240, 720)).toBe(720);
    expect(maxGraphWidth(1080, 320, true, 800, 240, 720)).toBe(240);
  });

  it('leaves the graph column at its own maximum when the sidebar is not docked', () => {
    expect(maxGraphWidth(1000, 320, false, 800, 240, 720)).toBe(720);
  });
});

describe('the right panel (docs/design.md §13, §47)', () => {
  it('takes its minimum width off the diff column when deciding to dock', () => {
    expect(canDockSidebar({ ...base, windowWidth: 1199 + 320, rightPanelWidth: 320 })).toBe(false);
    expect(canDockSidebar({ ...base, windowWidth: 1200 + 320, rightPanelWidth: 320 })).toBe(true);
    expect(sidebarForm({ ...base, windowWidth: 1200, rightPanelWidth: 320 }, false)).toBe('card');
  });

  it('lowers the sidebar and graph resizers\' upper limits', () => {
    expect(maxDockedSidebarWidth(1680, 'changes', 360, 800, 200, 320)).toBe(480 /* 1680 - 80 - 800 - 320 */);
    expect(maxGraphWidth(1680, 320, true, 800, 200, 600, 320)).toBe(200 /* 1680 - 80 - 800 - 320 - 320 = 160 → floored at min */);
    expect(maxGraphWidth(1880, 320, true, 800, 200, 600, 320)).toBe(360 /* 1880 - 80 - 800 - 320 - 320 */);
    expect(maxGraphWidth(1680, 320, false, 800, 200, 600, 320)).toBe(600);
  });
});

describe('the rails (docs/design.md §13「レールと 1 区画ずつの表示」)', () => {
  it('are 40px each, both counted whatever is open', () => {
    expect(RAIL_WIDTH).toBe(40);
    expect(RAILS_WIDTH).toBe(80);
    // 1200 = 320 sidebar + 800 diff + 2 x 40: one px less and the panel floats as a card.
    expect(canDockSidebar({ ...base, windowWidth: 1200 })).toBe(true);
    expect(canDockSidebar({ ...base, windowWidth: 1199 })).toBe(false);
  });
});

describe('shownDiffLayout (docs/design.md §13「幅が足りない Split は一時的に Unified にする」)', () => {
  // 80 (rails) + 320 (sidebar) + 800 = 1200 for Split; 800 for Unified.
  const shown = (over: Partial<SidebarLayoutInput>, closed = false) => shownDiffLayout({ ...base, ...over }, closed);

  it('enters at one pixel under Split\'s threshold and leaves at exactly the threshold', () => {
    expect(shown({ windowWidth: 1200 })).toBe('split');
    expect(shown({ windowWidth: 1199 })).toBe('unified');
    expect(shown({ windowWidth: 800 })).toBe('unified');
  });

  it('stays Unified (with the card) where Unified does not fit either', () => {
    expect(shown({ windowWidth: 799 })).toBe('unified');
    expect(sidebarForm({ ...base, windowWidth: 799 }, false, canDockSidebar({ ...base, windowWidth: 799, diffLayout: 'unified' }))).toBe('card');
  });

  it('is Split when the panel is closed, whatever the width', () => {
    expect(shown({ windowWidth: 800 }, true)).toBe('split');
  });

  it('leaves a saved Unified alone', () => {
    expect(shown({ diffLayout: 'unified', windowWidth: 2000 })).toBe('unified');
    expect(shown({ diffLayout: 'unified', windowWidth: 2000 }, true)).toBe('unified');
  });

  it('counts the Commits graph column and the right panel', () => {
    expect(shown({ view: 'commits', windowWidth: 1560 })).toBe('split');
    expect(shown({ view: 'commits', windowWidth: 1559 })).toBe('unified');
    expect(shown({ rightPanelWidth: 320, windowWidth: 1520 })).toBe('split');
    expect(shown({ rightPanelWidth: 320, windowWidth: 1519 })).toBe('unified');
  });

  it('uses the held answer when one is given', () => {
    expect(shownDiffLayout({ ...base, windowWidth: 2000 }, false, false)).toBe('unified');
    expect(shownDiffLayout({ ...base, windowWidth: 800 }, false, true)).toBe('split');
  });
});

describe('the narrow screen (docs/design.md §92)', () => {
  it('is narrower than 800px, so the app\'s own minimum window is not narrow', () => {
    expect(NARROW_MAX_WIDTH).toBe(800);
    expect(isNarrowWidth(799)).toBe(true);
    expect(isNarrowWidth(390)).toBe(true);
    expect(isNarrowWidth(800)).toBe(false);
    expect(isNarrowWidth(1920)).toBe(false);
  });
  it('shows Unified whatever is saved, with the sidebar open or closed', () => {
    for (const closed of [true, false]) {
      expect(shownDiffLayout({ ...base, windowWidth: 390, narrow: true, diffLayout: 'split' }, closed)).toBe('unified');
      expect(shownDiffLayout({ ...base, windowWidth: 799, narrow: true, diffLayout: 'unified' }, closed)).toBe('unified');
    }
    // 800 is the desktop: Split stays Split where it fits (closed sidebar).
    expect(shownDiffLayout({ ...base, windowWidth: 800, diffLayout: 'split' }, true)).toBe('split');
  });
});
