import { describe, expect, it } from 'vitest';

import type { TerminalLayout } from '../api/types';
import {
  activeTab,
  addTab,
  addTabBlock,
  allShells,
  anyBusy,
  closePane,
  closeTab,
  dragBoundary,
  focusedShell,
  hasShell,
  moveFocus,
  newShellId,
  newTabId,
  nextTabNumber,
  randomSuffix,
  setActiveTab,
  setSizes,
  setFocusedShell,
  shellCount,
  splitBlock,
  splitFocused,
  tabTitle,
  switchTab,
  tabNumber,
} from './terminalLayout';

const initial: TerminalLayout = { tabs: [{ id: 't1', panes: ['s1'], sizes: [1] }], active_tab: 't1', focused: {} };

function many(n: number): TerminalLayout {
  let l = initial;
  for (let i = 2; i <= n; i += 1) l = addTab(l, `t${i}-x`, `s${i}`);
  return l;
}

describe('tab numbers', () => {
  it('reads the number out of the id', () => {
    expect(tabNumber({ id: 't1', panes: [], sizes: [] }, 0)).toBe(1);
    expect(tabNumber({ id: 't12-ab34', panes: [], sizes: [] }, 0)).toBe(12);
    expect(tabNumber({ id: 'zzz', panes: [], sizes: [] }, 4)).toBe(5);
    expect(tabNumber({ id: 't3x', panes: [], sizes: [] }, 0)).toBe(1);
  });

  it('goes on after the biggest, and does not reuse a closed tab\'s number', () => {
    const l = addTab(addTab(initial, 't2-a', 's2'), 't3-a', 's3');
    expect(nextTabNumber(l, 0)).toBe(4);
    const closed = closeTab(l, 't3-a');
    expect(nextTabNumber(closed, 0)).toBe(3);
    expect(nextTabNumber(closed, 3)).toBe(4);
  });

  it('makes ids the server accepts', () => {
    const ok = /^[A-Za-z0-9_-]{1,32}$/;
    expect(newTabId(12, randomSuffix())).toMatch(ok);
    expect(newShellId(randomSuffix())).toMatch(ok);
    expect(randomSuffix()).not.toBe(randomSuffix());
  });
});

describe('addTab', () => {
  it('appends, activates and focuses', () => {
    const l = addTab(initial, 't2-a', 's2');
    expect(l.tabs.map((t) => t.id)).toEqual(['t1', 't2-a']);
    expect(l.active_tab).toBe('t2-a');
    expect(l.focused['t2-a']).toBe('s2');
    expect(l.tabs[1]).toEqual({ id: 't2-a', panes: ['s2'], sizes: [1] });
  });

  it('stops at 8 shells', () => {
    const l = many(8);
    expect(shellCount(l)).toBe(8);
    expect(addTabBlock(l)).toBe('maxShells');
    expect(addTab(l, 't9-x', 's9')).toBe(l);
    expect(addTabBlock(many(7))).toBeNull();
  });
});

describe('splitFocused', () => {
  it('puts the new pane to the right of the focused one, at an equal width', () => {
    const l = splitFocused(initial, 's2');
    expect(l.tabs[0].panes).toEqual(['s1', 's2']);
    expect(l.tabs[0].sizes).toEqual([0.5, 0.5]);
    expect(l.focused.t1).toBe('s2');
  });

  it('makes every pane of the tab equally wide, whatever the widths were', () => {
    let l: TerminalLayout = {
      tabs: [{ id: 't1', panes: ['a', 'b', 'c'], sizes: [0.2, 0.5, 0.3] }],
      active_tab: 't1',
      focused: { t1: 'b' },
    };
    l = splitFocused(l, 'n');
    expect(l.tabs[0].panes).toEqual(['a', 'b', 'n', 'c']);
    expect(l.tabs[0].sizes).toEqual([0.25, 0.25, 0.25, 0.25]);
    const three = splitFocused(splitFocused(initial, 's2'), 's3');
    expect(three.tabs[0].sizes).toEqual([1 / 3, 1 / 3, 1 / 3]);
    expect(three.tabs[0].sizes.reduce((x, y) => x + y)).toBeCloseTo(1);
  });

  it('splits the first pane when the tab has no focus entry', () => {
    const l: TerminalLayout = {
      tabs: [{ id: 't1', panes: ['a', 'b'], sizes: [0.5, 0.5] }],
      active_tab: 't1',
      focused: {},
    };
    expect(splitFocused(l, 'n').tabs[0].panes).toEqual(['a', 'n', 'b']);
  });

  it('stops at 4 panes in the tab and at 8 shells', () => {
    let l = initial;
    for (const id of ['s2', 's3', 's4']) l = splitFocused(l, id);
    expect(l.tabs[0].panes).toHaveLength(4);
    expect(splitBlock(l)).toBe('maxPanes');
    expect(splitFocused(l, 's5')).toBe(l);
    // another tab, but the session is full
    let full = many(8);
    expect(splitBlock(full)).toBe('maxShells');
    full = splitFocused(full, 'zz');
    expect(shellCount(full)).toBe(8);
  });
});

describe('tabTitle', () => {
  const l: TerminalLayout = {
    tabs: [{ id: 't1', panes: ['a', 'b', 'c'], sizes: [0.25, 0.25, 0.5] }],
    active_tab: 't1',
    focused: { t1: 'b' },
  };
  it('is the focused pane\'s title', () => {
    expect(tabTitle(l, l.tabs[0], { a: 'zsh', b: 'cargo test' })).toBe('cargo test');
  });
  it('keeps another pane\'s title while the focused shell has none yet (just split off)', () => {
    expect(tabTitle(l, l.tabs[0], { c: 'vim' })).toBe('vim');
    expect(tabTitle(l, l.tabs[0], { a: 'zsh', b: '', c: 'vim' })).toBe('zsh');
  });
  it('is empty when no pane has a title', () => {
    expect(tabTitle(l, l.tabs[0], {})).toBe('');
  });
});

describe('closeTab', () => {
  it('moves the active tab to the right neighbour, or the left one for the last tab', () => {
    const l = many(3);
    const mid = closeTab({ ...l, active_tab: 't2-x' }, 't2-x');
    expect(mid.active_tab).toBe('t3-x');
    expect(closeTab(l, 't3-x').active_tab).toBe('t2-x');
  });

  it('keeps the active tab when another one closes, and drops the closed tab\'s focus', () => {
    const l = splitFocused(many(2), 'n');
    const c = closeTab({ ...l, active_tab: 't1' }, 't2-x');
    expect(c.active_tab).toBe('t1');
    expect(c.focused['t2-x']).toBeUndefined();
  });

  it('can leave no tabs (the caller PUTs {tabs: []})', () => {
    const c = closeTab(initial, 't1');
    expect(c.tabs).toEqual([]);
    expect(activeTab(c)).toBeUndefined();
  });

  it('ignores an unknown tab', () => {
    expect(closeTab(initial, 'nope')).toBe(initial);
  });
});

describe('closePane', () => {
  const three: TerminalLayout = {
    tabs: [{ id: 't1', panes: ['a', 'b', 'c'], sizes: [0.25, 0.5, 0.25] }],
    active_tab: 't1',
    focused: { t1: 'b' },
  };

  it('gives its width and the focus to the left neighbour', () => {
    const l = closePane(three, 't1', 'b');
    expect(l.tabs[0].panes).toEqual(['a', 'c']);
    expect(l.tabs[0].sizes).toEqual([0.75, 0.25]);
    expect(l.focused.t1).toBe('a');
  });

  it('gives them to the right neighbour for the first pane', () => {
    const l = closePane({ ...three, focused: { t1: 'a' } }, 't1', 'a');
    expect(l.tabs[0].panes).toEqual(['b', 'c']);
    expect(l.tabs[0].sizes).toEqual([0.75, 0.25]);
    expect(l.focused.t1).toBe('b');
  });

  it('keeps the focus when another pane closes', () => {
    expect(closePane(three, 't1', 'c').focused.t1).toBe('b');
  });

  it('closes the tab with its last pane', () => {
    const l = closePane(many(2), 't2-x', 's2');
    expect(l.tabs.map((t) => t.id)).toEqual(['t1']);
  });
});

describe('active tab, focus, moving around', () => {
  it('switches tabs with wrap-around', () => {
    const l = { ...many(3), active_tab: 't1' };
    expect(switchTab(l, 1).active_tab).toBe('t2-x');
    expect(switchTab(l, -1).active_tab).toBe('t3-x');
    expect(switchTab(initial, 1)).toBe(initial);
  });

  it('moves the focus between panes and stops at the ends', () => {
    let l = splitFocused(initial, 's2');
    expect(focusedShell(l, activeTab(l)!)).toBe('s2');
    expect(moveFocus(l, 1)).toBe(l);
    l = moveFocus(l, -1);
    expect(l.focused.t1).toBe('s1');
    expect(moveFocus(l, -1)).toBe(l);
  });

  it('returns the same layout when nothing changes', () => {
    expect(setActiveTab(initial, 't1')).toBe(initial);
    expect(setActiveTab(initial, 'nope')).toBe(initial);
    expect(setFocusedShell(initial, 't1', 'nope')).toBe(initial);
    const l = setFocusedShell(initial, 't1', 's1');
    expect(setFocusedShell(l, 't1', 's1')).toBe(l);
  });

  it('falls back to the first tab and pane for a stale active tab / focus', () => {
    const l: TerminalLayout = { ...many(2), active_tab: 'gone', focused: { 't1': 'gone' } };
    expect(activeTab(l)?.id).toBe('t1');
    expect(focusedShell(l, l.tabs[0])).toBe('s1');
  });
});

describe('dragBoundary', () => {
  it('trades width between the two neighbours', () => {
    const next = dragBoundary([0.5, 0.5], 0, 100, 1000);
    expect(next[0]).toBeCloseTo(0.6);
    expect(next[1]).toBeCloseTo(0.4);
  });

  it('leaves the other panes alone', () => {
    const next = dragBoundary([0.25, 0.25, 0.5], 0, -50, 1000);
    expect(next[0]).toBeCloseTo(0.2);
    expect(next[1]).toBeCloseTo(0.3);
    expect(next[2]).toBe(0.5);
  });

  it('keeps every pane at least 160px', () => {
    const right = dragBoundary([0.5, 0.5], 0, 5000, 1000);
    expect(right[1]).toBeCloseTo(0.16);
    const left = dragBoundary([0.5, 0.5], 0, -5000, 1000);
    expect(left[0]).toBeCloseTo(0.16);
    expect(left.reduce((a, b) => a + b)).toBeCloseTo(1);
  });

  it('falls back to an equal share when the row is too narrow for 160px each', () => {
    const next = dragBoundary([0.25, 0.25, 0.25, 0.25], 1, 9999, 400);
    expect(next[1]).toBeGreaterThanOrEqual(0.25 - 1e-9);
    expect(next[2]).toBeGreaterThanOrEqual(0.25 - 1e-9);
    expect(next.reduce((a, b) => a + b)).toBeCloseTo(1);
  });

  it('never makes a zero or negative share, whatever the pane and the width', () => {
    const starts = [
      [0.125, 0.125, 0.25, 0.5],
      [0.053, 0.947],
      [0.02, 0.03, 0.45, 0.5],
      [0.25, 0.25, 0.25, 0.25],
    ];
    for (const start of starts) {
      for (const width of [100, 400, 600, 1600]) {
        for (let b = 0; b + 1 < start.length; b += 1) {
          for (const delta of [-5000, -300, -20, 0, 20, 300, 5000]) {
            const next = dragBoundary(start, b, delta, width);
            expect(next).toHaveLength(start.length);
            expect(next.every((x) => x > 0)).toBe(true);
            expect(next.reduce((a, c) => a + c)).toBeCloseTo(1, 9);
          }
        }
      }
    }
  });

  it('touching a squeezed pane brings it up to the minimum and the sum stays 1', () => {
    // 0.053 of 600px is 32px: under the minimum, so the first touch lifts it to 160px.
    const next = dragBoundary([0.053, 0.947], 0, -10, 600);
    expect(next[0]).toBeCloseTo(160 / 600);
    expect(next[0] + next[1]).toBeCloseTo(1);
  });

  it('ignores a boundary that does not exist or a row with no width', () => {
    expect(dragBoundary([1], 0, 10, 100)).toEqual([1]);
    expect(dragBoundary([0.5, 0.5], 0, 10, 0)).toEqual([0.5, 0.5]);
  });
});

describe('server state helpers', () => {
  it('lists shells and finds one', () => {
    const l = splitFocused(many(2), 'n');
    expect(allShells(l).sort()).toEqual(['n', 's1', 's2'].sort());
    expect(hasShell(l, 'n')).toBe(true);
    expect(hasShell(l, 'zz')).toBe(false);
  });

  it('is busy when any of the shells is', () => {
    const states = { a: { state: 'running' as const }, b: { state: 'busy' as const } };
    expect(anyBusy(['a'], states)).toBe(false);
    expect(anyBusy(['a', 'b'], states)).toBe(true);
    expect(anyBusy(['zz'], states)).toBe(false);
  });
});

describe('setSizes', () => {
  it('does nothing when the pane count changed meanwhile', () => {
    const l = splitFocused(initial, 's2');
    expect(setSizes(l, 't1', [0.3, 0.3, 0.4])).toBe(l);
    expect(setSizes(l, 'gone', [0.5, 0.5])).toBe(l);
    expect(setSizes(l, 't1', [0.3, 0.7]).tabs[0].sizes).toEqual([0.3, 0.7]);
  });
});
