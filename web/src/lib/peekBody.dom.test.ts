// @vitest-environment happy-dom
//
// DOM-dependent test for `peekLineSelector` (#131 段階 2b) — the markup below
// mirrors `PeekPanel.tsx`'s own render (`.panel[data-depth]` >
// `.body[data-peek-body]` > per-line wrapper `<div>` > `PeekLine`
// `[data-peek-line-row]`, with a nested card inside the wrapper of the line
// it was opened from). Same per-file `happy-dom` opt-in as
// `markdownUrls.dom.test.ts`.

import { describe, expect, it } from 'vitest';

import { peekLineBaseSelector, peekLineSelector } from './peekBody';

function panel(depth: number, lines: number, nestedAt: number | null, nested: string): string {
  const body = Array.from(
    { length: lines },
    (_, i) => `<div><div data-peek-line-row="${i}" id="d${depth}-l${i}"></div>${nestedAt === i ? nested : ''}</div>`,
  ).join('');
  return `<div data-depth="${depth}"><div class="header"></div><div data-peek-body>${body}</div></div>`;
}

describe('peekLineSelector', () => {
  it("finds the card's own line, never a same-numbered line of a card nested inside it", () => {
    const child = panel(1, 3, null, '');
    const root = panel(0, 3, 0, child);
    document.body.innerHTML = `<div data-peek-row="7">${root}</div><div data-peek-row="8">${panel(0, 3, null, '')}</div>`;

    expect(document.querySelector(peekLineSelector(7, 0, 2))?.id).toBe('d0-l2');
    expect(document.querySelector(peekLineSelector(7, 1, 2))?.id).toBe('d1-l2');
    // Only ONE match each — the nested card's line 2 isn't picked up by the depth-0 lookup.
    expect(document.querySelectorAll(peekLineSelector(7, 0, 2))).toHaveLength(1);
    // Scoped to its own chain's origin row.
    expect(document.querySelectorAll(peekLineSelector(8, 0, 1))).toHaveLength(1);
    expect(document.querySelector(peekLineSelector(8, 1, 0))).toBeNull();
  });
});

describe('peekLineBaseSelector (Issue #229)', () => {
  it("finds a body row's Unified - line, scoped like peekLineSelector", () => {
    const body = `<div><div data-peek-line-base="1" id="base1"></div></div><div><div data-peek-line-row="1" id="head1"></div></div>`;
    const nested = `<div data-depth="1"><div data-peek-body><div><div data-peek-line-base="1" id="nested"></div></div></div></div>`;
    document.body.innerHTML = `<div data-peek-row="4"><div data-depth="0"><div data-peek-body>${body}<div>${nested}</div></div></div></div>`;
    expect(document.querySelector(peekLineBaseSelector(4, 0, 1))?.id).toBe('base1');
    expect(document.querySelectorAll(peekLineBaseSelector(4, 0, 1))).toHaveLength(1);
    expect(document.querySelector(peekLineSelector(4, 0, 1))?.id).toBe('head1');
    expect(document.querySelector(peekLineBaseSelector(4, 0, 2))).toBeNull();
  });
});
