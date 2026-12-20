import { describe, expect, it } from 'vitest';

import { chooseScrollAnchor, type IdScrollAnchor, type RowScrollAnchor } from './sinceViewedScrollAnchor';

function row(path: string, rowIndex: number, top: number, bottom: number, hasRight = true): RowScrollAnchor {
  return { kind: 'row', path, rowIndex, hasRight, top, bottom };
}

function id(idValue: string, top: number, bottom: number): IdScrollAnchor {
  return { kind: 'id', id: idValue, top, bottom };
}

// docs/design.md §6 "トグル" (review n1): picks ONE pane-wide anchor to
// preserve across a since-viewed toggle.
describe('chooseScrollAnchor', () => {
  it('picks the first (topmost) VISIBLE row candidate', () => {
    const rows = [row('a.go', 0, -50, -10), row('a.go', 1, 20, 40), row('a.go', 2, 50, 70)];
    expect(chooseScrollAnchor(rows, [], 0, 100)).toEqual(rows[1]);
  });

  it('ignores a row candidate entirely above the pane', () => {
    const rows = [row('a.go', 0, -50, -10)];
    expect(chooseScrollAnchor(rows, [], 0, 100)).toBeNull();
  });

  it('ignores a row candidate entirely below the pane', () => {
    const rows = [row('a.go', 0, 150, 170)];
    expect(chooseScrollAnchor(rows, [], 0, 100)).toBeNull();
  });

  it('counts a row candidate straddling the pane edge as visible (partial overlap is enough)', () => {
    const rows = [row('a.go', 0, -10, 10)];
    expect(chooseScrollAnchor(rows, [], 0, 100)).toEqual(rows[0]);
  });

  it('falls back to the topmost visible id candidate only when NO row candidate is visible', () => {
    const rows = [row('a.go', 0, -50, -10)]; // above the pane — not visible
    const ids = [id('decl-a.go-func:Foo', 5, 30)];
    expect(chooseScrollAnchor(rows, ids, 0, 100)).toEqual(ids[0]);
  });

  it('prefers a visible row candidate over a visible id candidate even when the id candidate is higher up', () => {
    const rows = [row('a.go', 0, 40, 60)];
    const ids = [id('decl-a.go-func:Foo', 5, 30)];
    expect(chooseScrollAnchor(rows, ids, 0, 100)).toEqual(rows[0]);
  });

  it('returns null when nothing is visible at all', () => {
    const rows = [row('a.go', 0, -50, -10)];
    const ids = [id('decl-a.go-func:Foo', 200, 230)];
    expect(chooseScrollAnchor(rows, ids, 0, 100)).toBeNull();
  });

  it('returns null when both lists are empty', () => {
    expect(chooseScrollAnchor([], [], 0, 100)).toBeNull();
  });

  // Review q1 (docs/design.md §6 "右側を持つ行"): a row without a right side
  // (a base-only deletion row) has no `from viewed` counterpart to re-find, so
  // it must never be picked, however visible or however high up it is.
  it('skips a visible row candidate with no right side, even the topmost one', () => {
    const rows = [row('a.go', 0, 10, 30, false), row('a.go', 1, 40, 60, true)];
    expect(chooseScrollAnchor(rows, [], 0, 100)).toEqual(rows[1]);
  });

  it('falls back to the topmost visible id candidate when every visible row lacks a right side', () => {
    const rows = [row('a.go', 0, 10, 30, false)];
    const ids = [id('decl-a.go-func:Foo', 40, 60)];
    expect(chooseScrollAnchor(rows, ids, 0, 100)).toEqual(ids[0]);
  });

  it('returns null when the only visible candidates are right-less rows and there is no id fallback', () => {
    const rows = [row('a.go', 0, 10, 30, false)];
    expect(chooseScrollAnchor(rows, [], 0, 100)).toBeNull();
  });
});
