import { describe, expect, it } from 'vitest';

import {
  canGoBack,
  canGoForward,
  goBack,
  goForward,
  HISTORY_LIMIT,
  pushHistory,
  sameEntry,
  type History,
  type HistoryEntry,
  type ScrollAnchor,
} from './history';

const EMPTY: History = { entries: [], index: -1 };

function entry(path: string, decl: string | null = null, anchor?: ScrollAnchor): HistoryEntry {
  return anchor === undefined ? { path, decl } : { path, decl, anchor };
}

describe('sameEntry', () => {
  it('is true for matching path/decl', () => {
    expect(sameEntry(entry('a.go', 'func:Foo'), entry('a.go', 'func:Foo'))).toBe(true);
  });

  it('is false for a different decl in the same file', () => {
    expect(sameEntry(entry('a.go', 'func:Foo'), entry('a.go', 'func:Bar'))).toBe(false);
  });

  it('treats null as equal only to null', () => {
    expect(sameEntry(null, null)).toBe(true);
    expect(sameEntry(null, entry('a.go'))).toBe(false);
    expect(sameEntry(entry('a.go'), null)).toBe(false);
  });

  it('is true for matching (path, decl) with no anchor on either side', () => {
    expect(sameEntry(entry('a.go', 'func:Foo'), entry('a.go', 'func:Foo'))).toBe(true);
  });

  it('is false when only one side has an anchor', () => {
    const anchored = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 3 });
    const plain = entry('a.go', 'func:Foo');
    expect(sameEntry(anchored, plain)).toBe(false);
    expect(sameEntry(plain, anchored)).toBe(false);
  });

  it('is true for matching anchors (same kind and rowIndex)', () => {
    const a = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 3 });
    const b = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 3 });
    expect(sameEntry(a, b)).toBe(true);
  });

  it('is false for the same rowIndex but a different anchor kind', () => {
    const row = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 3 });
    const peek = entry('a.go', 'func:Foo', { kind: 'peek', rowIndex: 3 });
    expect(sameEntry(row, peek)).toBe(false);
  });

  it('is false for the same anchor kind but a different rowIndex', () => {
    const a = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 3 });
    const b = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 9 });
    expect(sameEntry(a, b)).toBe(false);
  });

  // 段階 2b: 'peekLine' compares rowIndex/depth/localIndex, unlike the
  // rowIndex-only comparison every other non-thread kind shares.
  it("is true for matching 'peekLine' anchors (same rowIndex/depth/localIndex)", () => {
    const a = entry('a.go', 'func:Foo', { kind: 'peekLine', rowIndex: 3, depth: 1, localIndex: 2 });
    const b = entry('a.go', 'func:Foo', { kind: 'peekLine', rowIndex: 3, depth: 1, localIndex: 2 });
    expect(sameEntry(a, b)).toBe(true);
  });

  it("is false for 'peekLine' anchors differing only in depth or localIndex", () => {
    const base = entry('a.go', 'func:Foo', { kind: 'peekLine', rowIndex: 3, depth: 1, localIndex: 2 });
    const differentDepth = entry('a.go', 'func:Foo', { kind: 'peekLine', rowIndex: 3, depth: 2, localIndex: 2 });
    const differentLocalIndex = entry('a.go', 'func:Foo', { kind: 'peekLine', rowIndex: 3, depth: 1, localIndex: 9 });
    expect(sameEntry(base, differentDepth)).toBe(false);
    expect(sameEntry(base, differentLocalIndex)).toBe(false);
  });

  it("is false between a 'peekLine' anchor and a 'row'/'peek' anchor sharing the same rowIndex", () => {
    const peekLine = entry('a.go', 'func:Foo', { kind: 'peekLine', rowIndex: 3, depth: 0, localIndex: 0 });
    const row = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 3 });
    expect(sameEntry(peekLine, row)).toBe(false);
    expect(sameEntry(row, peekLine)).toBe(false);
  });
});

describe('pushHistory', () => {
  it('pushes just the destination from an empty history with no origin', () => {
    const h = pushHistory(EMPTY, null, entry('a.go'));
    expect(h).toEqual({ entries: [entry('a.go')], index: 0 });
  });

  it('pushes both origin and destination when they differ', () => {
    const h = pushHistory(EMPTY, entry('a.go'), entry('b.go'));
    expect(h.entries).toEqual([entry('a.go'), entry('b.go')]);
    expect(h.index).toBe(1);
  });

  it('does not duplicate the origin when it already sits at the tail', () => {
    // A jump FROM b.go (already the last entry) TO c.go: pushing b.go
    // again would be a redundant back-step.
    const h0 = pushHistory(EMPTY, entry('a.go'), entry('b.go'));
    const h1 = pushHistory(h0, entry('b.go'), entry('c.go'));
    expect(h1.entries).toEqual([entry('a.go'), entry('b.go'), entry('c.go')]);
  });

  it('does not push a destination equal to the tail (origin just pushed)', () => {
    // Jumping "from a.go to a.go" (a no-op jump target) pushes the origin
    // once, not a duplicate pair.
    const h = pushHistory(EMPTY, entry('a.go'), entry('a.go'));
    expect(h.entries).toEqual([entry('a.go')]);
    expect(h.index).toBe(0);
  });

  it('discards entries past the current index before pushing (forward branch)', () => {
    // Three jumps, then back once (index now points at the middle entry) —
    // a new jump from there must drop the discarded forward entry.
    let h = pushHistory(EMPTY, null, entry('a.go'));
    h = pushHistory(h, entry('a.go'), entry('b.go'));
    h = pushHistory(h, entry('b.go'), entry('c.go'));
    h = goBack(h); // index now at 'b.go', 'c.go' still in entries past it
    h = pushHistory(h, entry('b.go'), entry('d.go'));
    expect(h.entries).toEqual([entry('a.go'), entry('b.go'), entry('d.go')]);
    expect(h.index).toBe(2);
  });

  it('pushes an anchored origin even when it names the same (path, decl) as the tail', () => {
    // docs/design.md §11, "戻り先は行": a Ctrl+Shift+click's
    // origin carries the exact clicked row — jumping away and back to the
    // SAME declaration from a DIFFERENT row must still push a new (distinct)
    // origin entry, not get silently deduped against the one already at the
    // tail just because `sameEntry`'s old (path, decl)-only comparison
    // would have called them equal.
    const h0 = pushHistory(EMPTY, null, entry('a.go', 'func:Foo'));
    const anchoredOrigin = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 12 });
    const h1 = pushHistory(h0, anchoredOrigin, entry('b.go'));
    expect(h1.entries).toEqual([entry('a.go', 'func:Foo'), anchoredOrigin, entry('b.go')]);
    expect(h1.index).toBe(2);
  });

  it('still dedupes an anchored origin against an IDENTICALLY anchored tail', () => {
    const anchoredOrigin = entry('a.go', 'func:Foo', { kind: 'row', rowIndex: 12 });
    const h0 = pushHistory(EMPTY, null, anchoredOrigin);
    const h1 = pushHistory(h0, anchoredOrigin, entry('b.go'));
    expect(h1.entries).toEqual([anchoredOrigin, entry('b.go')]);
  });

  it('caps at HISTORY_LIMIT, dropping from the front, index at the tail', () => {
    let h = EMPTY;
    for (let i = 0; i < HISTORY_LIMIT + 10; i++) {
      h = pushHistory(h, null, entry(`f${i}.go`));
    }
    expect(h.entries.length).toBe(HISTORY_LIMIT);
    expect(h.entries[h.entries.length - 1]).toEqual(entry(`f${HISTORY_LIMIT + 9}.go`));
    expect(h.entries[0]).toEqual(entry(`f${10}.go`));
    expect(h.index).toBe(HISTORY_LIMIT - 1);
  });
});

describe('canGoBack / canGoForward / goBack / goForward', () => {
  it('report false on an empty history', () => {
    expect(canGoBack(EMPTY)).toBe(false);
    expect(canGoForward(EMPTY)).toBe(false);
    expect(goBack(EMPTY)).toBe(EMPTY);
    expect(goForward(EMPTY)).toBe(EMPTY);
  });

  it('can go back after two jumps and forward again after that', () => {
    let h = pushHistory(EMPTY, null, entry('a.go'));
    h = pushHistory(h, entry('a.go'), entry('b.go'));
    expect(canGoBack(h)).toBe(true);
    expect(canGoForward(h)).toBe(false);

    const back = goBack(h);
    expect(back.index).toBe(0);
    expect(canGoBack(back)).toBe(false);
    expect(canGoForward(back)).toBe(true);

    const forward = goForward(back);
    expect(forward.index).toBe(1);
    expect(forward).toEqual(h);
  });

  it('goBack/goForward are no-ops at their respective ends', () => {
    let h = pushHistory(EMPTY, null, entry('a.go'));
    h = pushHistory(h, entry('a.go'), entry('b.go'));
    const atStart = goBack(h);
    expect(goBack(atStart)).toBe(atStart);
    expect(goForward(h)).toBe(h);
  });
});
