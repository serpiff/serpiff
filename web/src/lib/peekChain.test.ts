import { describe, expect, it } from 'vitest';

import type { DeclRef } from '../api/types';
import { closeAt, expandBodyWindowAt, resetBodyWindowAt, withChildOrigins, firstVisible, hueOf, openAt, peekCardId, peekHeaderLine, returnTo, sameChain, viewedSuffixStart, wasTicked } from './peekChain';
import type { PeekChain, PeekLink } from './peekChain';

function decl(name: string): DeclRef {
  return {
    path: `${name}.go`,
    key: name,
    name,
    kind: 'func',
    start_line: 1,
    end_line: 2,
    in_repo: true,
    in_diff: false,
    status: null,
    viewed: null,
    changed_since_viewed: null,
    is_definition_site: false,
    name_span: null,
    resolved_line: 1,
    resolved_char: 0,
    narrowed: false,
    head_end_line: null,
  };
}

function link(name: string, fromLocalIndex: number | null = null): PeekLink {
  return { decl: decl(name), fromLocalIndex };
}

/** A link with no `key` (a location `lang::outline` doesn't recognize as a
 * declaration boundary) — `sameChain` falls back to `start_line` for these
 * instead of `key`. */
function keylessLink(path: string, startLine: number, fromLocalIndex: number | null = null): PeekLink {
  return { decl: { ...decl(path), key: null, start_line: startLine }, fromLocalIndex };
}

function chainOf(...names: string[]): PeekChain {
  return names.map((n, i) => link(n, i === 0 ? null : 0));
}

describe('openAt', () => {
  it('opens the root link with depth -1', () => {
    const chain = openAt([], -1, link('a'));
    expect(chain).toEqual([link('a')]);
  });

  it('appends a child after the given depth', () => {
    const chain = chainOf('a', 'b');
    const next = openAt(chain, 1, link('c', 3));
    expect(next.map((l) => l.decl.name)).toEqual(['a', 'b', 'c']);
  });

  it('replaces a deeper descendant when opened from a shallower depth', () => {
    const chain = chainOf('a', 'b', 'c', 'd');
    const next = openAt(chain, 0, link('x', 5));
    expect(next.map((l) => l.decl.name)).toEqual(['a', 'x']);
  });
});

describe('closeAt', () => {
  it('drops the link at depth and everything deeper', () => {
    const chain = chainOf('a', 'b', 'c');
    expect(closeAt(chain, 1).map((l) => l.decl.name)).toEqual(['a']);
  });

  it('closing depth 0 empties the chain', () => {
    const chain = chainOf('a', 'b');
    expect(closeAt(chain, 0)).toEqual([]);
  });
});

describe('returnTo', () => {
  it('keeps the chain up to and including depth, from a longer chain', () => {
    const chain = chainOf('a', 'b', 'c', 'd', 'e', 'f'); // 6 links, depths 0..5
    expect(returnTo(chain, 1).map((l) => l.decl.name)).toEqual(['a', 'b']);
  });

  it('returning to the last depth is a no-op', () => {
    const chain = chainOf('a', 'b', 'c');
    expect(returnTo(chain, 2)).toEqual(chain);
  });
});

describe('firstVisible', () => {
  it.each([
    [1, 0],
    [2, 0],
    [3, 0],
    [4, 1],
    [5, 2],
    [6, 3],
  ])('length %i -> first visible depth %i', (len, expected) => {
    const chain = chainOf(...Array.from({ length: len }, (_, i) => `c${i}`));
    expect(firstVisible(chain)).toBe(expected);
  });
});

describe('hueOf', () => {
  it.each([
    [0, 0],
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 0],
    [5, 1],
    [8, 0],
  ])('depth %i -> hue %i', (depth, expected) => {
    expect(hueOf(depth)).toBe(expected);
  });
});

describe('viewedSuffixStart', () => {
  // Root-first, innermost LAST — matching `PeekChain`'s own indexing.
  it('leaves the chain alone when the innermost link is not viewed', () => {
    expect(viewedSuffixStart([true, true, false])).toBe(3);
  });

  it('drops every link once the innermost becomes viewed too', () => {
    expect(viewedSuffixStart([true, true, true])).toBe(0);
  });

  it('cascades outward through a viewed run, stopping at the first unviewed link', () => {
    expect(viewedSuffixStart([false, true, true])).toBe(1);
  });

  it('a non-reviewable (null) innermost link falls with the cascade, same as a viewed one', () => {
    expect(viewedSuffixStart([true, null])).toBe(0);
  });

  it('a non-reviewable link one out from the innermost falls too', () => {
    expect(viewedSuffixStart([null, true])).toBe(0);
  });

  it('still stops at a genuine false past a non-reviewable link', () => {
    expect(viewedSuffixStart([false, null, true])).toBe(1);
  });

  it('an empty chain is a 0-length no-op', () => {
    expect(viewedSuffixStart([])).toBe(0);
  });

  it('an all-viewed chain drops to 0', () => {
    expect(viewedSuffixStart([true, true])).toBe(0);
  });

  it('an all-non-reviewable chain also resolves to 0 (never auto-closes in practice — see PeekChainWatcher)', () => {
    expect(viewedSuffixStart([null])).toBe(0);
  });

  it('a single unviewed link is left unchanged', () => {
    expect(viewedSuffixStart([false])).toBe(1);
  });
});

describe("viewedSuffixStart with 'unknown' (Issue #612)", () => {
  it("stops at an 'unknown' innermost link, like a false", () => {
    expect(viewedSuffixStart([true, 'unknown'])).toBe(2);
  });

  it("stops at an 'unknown' behind viewed links and nulls", () => {
    expect(viewedSuffixStart(['unknown', true, null])).toBe(1);
  });
});

describe("wasTicked with 'unknown' (Issue #612)", () => {
  it("does not count 'unknown' turning true as a tick", () => {
    expect(wasTicked(['unknown'], [true])).toBe(false);
  });

  it("does not count 'unknown' turning false as a tick", () => {
    expect(wasTicked(['unknown'], [false])).toBe(false);
  });

  it('still counts a real false turning true next to an unknown', () => {
    expect(wasTicked([false, 'unknown'], [true, 'unknown'])).toBe(true);
  });
});

describe('wasTicked', () => {
  it('closes through an unchanged (null) link when the innermost is ticked (Issue #606)', () => {
    expect(wasTicked([true, null, false], [true, null, true])).toBe(true);
    expect(viewedSuffixStart([true, null, true])).toBe(0);
  });

  it('is true when some link goes false -> true', () => {
    expect(wasTicked([false, null], [true, null])).toBe(true);
  });

  it('is false for the reverse: some link going true -> false (an untick)', () => {
    expect(wasTicked([true, null], [false, null])).toBe(false);
  });

  it('is false when nothing reviewable ever changes (null -> null)', () => {
    expect(wasTicked([null], [null])).toBe(false);
  });

  it('is false for two identical arrays', () => {
    expect(wasTicked([true, false], [true, false])).toBe(false);
  });

  it('is false for arrays of different lengths (a reshape, not a tick)', () => {
    expect(wasTicked([true], [true, true])).toBe(false);
  });
});

describe('sameChain', () => {
  it('is true for two structurally identical chains, even as distinct arrays/objects', () => {
    expect(sameChain(chainOf('a', 'b'), chainOf('a', 'b'))).toBe(true);
  });

  it('is false for chains of different lengths', () => {
    expect(sameChain(chainOf('a', 'b'), chainOf('a', 'b', 'c'))).toBe(false);
    expect(sameChain(chainOf('a', 'b', 'c'), chainOf('a', 'b'))).toBe(false);
  });

  it('is false when only the last link differs', () => {
    expect(sameChain(chainOf('a', 'b'), chainOf('a', 'c'))).toBe(false);
  });

  it('is false when an earlier link differs, even with the same last link', () => {
    expect(sameChain(chainOf('a', 'c'), chainOf('b', 'c'))).toBe(false);
  });

  it('compares key-less links by start_line instead of key', () => {
    const a = [keylessLink('x.go', 42)];
    const b = [keylessLink('x.go', 42)];
    const c = [keylessLink('x.go', 43)];
    expect(sameChain(a, b)).toBe(true);
    expect(sameChain(a, c)).toBe(false);
  });

  it('treats the same start_line in a different file as different', () => {
    expect(sameChain([keylessLink('x.go', 42)], [keylessLink('y.go', 42)])).toBe(false);
  });

  it('ignores fromLocalIndex — only decl identity matters', () => {
    expect(sameChain([link('a', 0)], [link('a', 5)])).toBe(true);
  });

  it('is true for two empty chains', () => {
    expect(sameChain([], [])).toBe(true);
  });

  // docs/design.md §12, Issue #40 stage 3, review fix r3: several distinct
  // callees nested inside the same bigger declaration unit (a `.d.ts`
  // `namespace`'s members, say) share the exact same `key` — `sameChain`
  // must not read opening a peek at a DIFFERENT sibling as "the same node,
  // close it" just because `key` matches.
  function nestedLink(key: string, resolvedLine: number, resolvedChar = 0): PeekLink {
    return {
      decl: { ...decl(key), key, is_definition_site: false, resolved_line: resolvedLine, resolved_char: resolvedChar },
      fromLocalIndex: null,
    };
  }

  it('is false for two different nested callees sharing the same enclosing key', () => {
    const useRef = [nestedLink('namespace:React', 10, 2)];
    const useState = [nestedLink('namespace:React', 20, 2)];
    expect(sameChain(useRef, useState)).toBe(false);
  });

  it('is true for the exact same nested callee (same key AND same resolved position)', () => {
    const useRef = [nestedLink('namespace:React', 10, 2)];
    const sameUseRefAgain = [nestedLink('namespace:React', 10, 2)];
    expect(sameChain(useRef, sameUseRefAgain)).toBe(true);
  });

  it('is true for an ORDINARY (non-nested) link — resolved_line/char never consulted', () => {
    const a = [{ decl: { ...decl('func:A'), is_definition_site: true, resolved_line: 999 }, fromLocalIndex: null }];
    const b = [{ decl: { ...decl('func:A'), is_definition_site: true, resolved_line: 1 }, fromLocalIndex: null }];
    expect(sameChain(a, b)).toBe(true);
  });
});

describe('sameChain call line (Issue #326)', () => {
  const at = (callLine?: number | null): PeekChain => [{ decl: decl('a'), fromLocalIndex: null, ...(callLine === undefined ? {} : { callLine }) }];

  it('is false for the same declaration reached through different call lines', () => {
    expect(sameChain(at(10), at(20))).toBe(false);
  });

  it('is true for the same declaration and the same call line', () => {
    expect(sameChain(at(10), at(10))).toBe(true);
  });

  it('treats null and an absent callLine as the same "none"', () => {
    expect(sameChain(at(null), at(undefined))).toBe(true);
    expect(sameChain(at(null), at(null))).toBe(true);
  });

  it('is false when only one side has a call line', () => {
    expect(sameChain(at(10), at(undefined))).toBe(false);
    expect(sameChain(at(null), at(10))).toBe(false);
  });

  it('compares the call line on any link of the chain', () => {
    const a: PeekChain = [{ decl: decl('a'), fromLocalIndex: null, callLine: 1 }, ...at(5)];
    const b: PeekChain = [{ decl: decl('a'), fromLocalIndex: null, callLine: 2 }, ...at(5)];
    expect(sameChain(a, b)).toBe(false);
  });

  it('leaves peekCardId unaffected by the call line', () => {
    expect(peekCardId(at(10), 0)).toBe(peekCardId(at(20), 0));
  });
});

describe('peekHeaderLine', () => {
  const decl = { resolved_line: 31, start_line: 30 } as DeclRef;

  it('is the call line of an incoming caller', () => {
    expect(peekHeaderLine({ decl, fromLocalIndex: null, callLine: 120 })).toBe(120);
  });

  it("is the declaration's name line otherwise, the start line when that is not a real line", () => {
    expect(peekHeaderLine({ decl, fromLocalIndex: null })).toBe(31);
    expect(peekHeaderLine({ decl, fromLocalIndex: 4, callLine: null })).toBe(31);
    expect(peekHeaderLine({ decl: { ...decl, resolved_line: 0 }, fromLocalIndex: null })).toBe(30);
  });
});

describe('expandBodyWindowAt (Issue #152)', () => {
  it('widens only the link at that depth, keeping descendants open', () => {
    const chain = chainOf('a', 'b', 'c');
    const out = expandBodyWindowAt(chain, 1, 'above', 200);
    expect(out).toHaveLength(3);
    expect(out[1]!.bodyWindow).toEqual({ above: 200, below: 0 });
    expect(out[0]).toBe(chain[0]);
    expect(out[2]).toBe(chain[2]);
    expect(chain[1]!.bodyWindow).toBeUndefined();
  });

  it('accumulates per side, and Infinity opens the whole side', () => {
    let chain = chainOf('a');
    chain = expandBodyWindowAt(chain, 0, 'below', 200);
    chain = expandBodyWindowAt(chain, 0, 'below', 200);
    chain = expandBodyWindowAt(chain, 0, 'above', Infinity);
    expect(chain[0]!.bodyWindow).toEqual({ above: Infinity, below: 400 });
  });

  it('returns the chain as is for a depth outside it', () => {
    const chain = chainOf('a');
    expect(expandBodyWindowAt(chain, 3, 'above', 200)).toBe(chain);
  });

  it('does not change the chain identity or a card id', () => {
    const chain = chainOf('a', 'b');
    const out = expandBodyWindowAt(chain, 0, 'below', 200);
    expect(sameChain(chain, out)).toBe(true);
    expect(peekCardId(out, 1)).toBe(peekCardId(chain, 1));
  });
});

describe('bodyInclude (Issue #152)', () => {
  it('openAt records the child origin on the parent, and keeps it when the child is closed or replaced', () => {
    let chain: PeekChain = [link('a')];
    chain = openAt(chain, 0, link('b', 7));
    expect(chain[0]!.bodyInclude).toEqual({ lo: 7, hi: 7 });
    chain = closeAt(chain, 1);
    expect(chain[0]!.bodyInclude).toEqual({ lo: 7, hi: 7 });
    chain = openAt(chain, 0, link('c', 3));
    expect(chain[0]!.bodyInclude).toEqual({ lo: 3, hi: 7 });
    chain = returnTo(chain, 0);
    expect(chain[0]!.bodyInclude).toEqual({ lo: 3, hi: 7 });
  });

  it('a root open (depth -1) and a null origin change nothing', () => {
    expect(openAt([], -1, link('a'))[0]!.bodyInclude).toBeUndefined();
    const chain = openAt([link('a')], 0, { decl: decl('b'), fromLocalIndex: null });
    expect(chain[0]!.bodyInclude).toBeUndefined();
  });

  it('withChildOrigins covers each child origin on its parent only', () => {
    const out = withChildOrigins([link('a'), link('b', 40), link('c', 9)]);
    expect(out[0]!.bodyInclude).toEqual({ lo: 40, hi: 40 });
    expect(out[1]!.bodyInclude).toEqual({ lo: 9, hi: 9 });
    expect(out[2]!.bodyInclude).toBeUndefined();
  });

  it('is kept by window expansion and ignored by identity', () => {
    const chain = openAt([link('a')], 0, link('b', 7));
    const out = expandBodyWindowAt(chain, 0, 'below', 200);
    expect(out[0]!.bodyInclude).toEqual({ lo: 7, hi: 7 });
    expect(sameChain(chain, [link('a'), link('b', 7)])).toBe(true);
    expect(peekCardId(chain, 1)).toBe(peekCardId([link('a'), link('b', 7)], 1));
  });
});

describe('resetBodyWindowAt (Issue #152)', () => {
  it('drops the widened window and include range of that link only', () => {
    let chain = openAt([link('a')], 0, link('b', 7));
    chain = openAt(chain, 1, link('c', 2));
    chain = expandBodyWindowAt(chain, 0, 'above', 200);
    chain = expandBodyWindowAt(chain, 1, 'below', 200);
    const out = resetBodyWindowAt(chain, 0);
    expect(out[0]!.bodyWindow).toBeUndefined();
    expect(out[0]!.bodyInclude).toBeUndefined();
    expect(out[1]).toBe(chain[1]);
    expect(out[0]!.decl).toBe(chain[0]!.decl);
  });

  it('returns the chain as is when there is nothing to drop', () => {
    const chain = chainOf('a', 'b');
    expect(resetBodyWindowAt(chain, 0)).toBe(chain);
    expect(resetBodyWindowAt(chain, 5)).toBe(chain);
  });
});
