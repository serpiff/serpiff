// @vitest-environment happy-dom
//
// The pointer flow of `startRangeDrag` — document listeners, the 3px
// threshold, Esc — with `rowAt` injected (happy-dom has no layout, so
// `elementFromPoint` can't be exercised here).

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CommentableSides } from './comments';
import { peekRowIndexAtPoint, rowIndexAtPoint, rowIndexFromPeekLine, rowIndexFromRowElement, startRangeDrag } from './rangeDrag';
import type { RangeDragResult } from './rangeDrag';

const both: CommentableSides = { left: true, right: true };
const commentable = new Map<number, CommentableSides>([
  [0, both],
  [1, both],
  [2, both],
  [3, both],
]);

function pointer(type: string, x: number, y: number, buttons = 1) {
  document.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, buttons, bubbles: true }));
}

function setup(rowAtY: (y: number) => number | null) {
  const onEndChange = vi.fn();
  const onEscape = vi.fn();
  const results: RangeDragResult[] = [];
  const dispose = startRangeDrag({
    anchorRow: 1,
    startX: 10,
    startY: 100,
    canEnd: (i) => commentable.get(i)?.right === true,
    scrollEl: null,
    gridEl: null,
    rowAt: (_x, y) => rowAtY(y),
    onEndChange,
    onEscape,
    onFinish: (r) => results.push(r),
  });
  return { onEndChange, onEscape, results, dispose };
}

afterEach(() => {
  document.body.style.userSelect = '';
  document.body.style.cursor = '';
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('startRangeDrag', () => {
  it('reports a click when released within 3px', () => {
    const { results, onEndChange } = setup(() => 3);
    pointer('pointermove', 12, 102);
    pointer('pointerup', 12, 102);
    expect(results).toEqual([{ kind: 'click' }]);
    expect(onEndChange).not.toHaveBeenCalled();
  });

  it('reports the row under the pointer at release after a downward drag', () => {
    const { results, onEndChange } = setup((y) => (y >= 140 ? 3 : null));
    pointer('pointermove', 10, 120);
    expect(document.body.style.userSelect).toBe('none');
    pointer('pointermove', 10, 150);
    pointer('pointerup', 10, 150);
    expect(onEndChange).toHaveBeenLastCalledWith(3);
    expect(results).toEqual([{ kind: 'range', endRow: 3 }]);
    expect(document.body.style.userSelect).toBe('');
  });

  it('keeps the previous end over a row that is not commentable', () => {
    const { results } = setup((y) => (y > 130 ? 99 : 2));
    pointer('pointermove', 10, 120);
    pointer('pointermove', 10, 160);
    pointer('pointerup', 10, 160);
    expect(results).toEqual([{ kind: 'range', endRow: 2 }]);
  });

  it('goes back to the anchor row when released there (a range of one)', () => {
    const { results } = setup((y) => (y > 130 ? 3 : 1));
    pointer('pointermove', 10, 150);
    pointer('pointermove', 10, 110);
    pointer('pointerup', 10, 110);
    expect(results).toEqual([{ kind: 'range', endRow: 1 }]);
  });

  it('cancels on Escape: nothing is reported until release, which is "cancelled"', () => {
    const { results, onEscape } = setup(() => 3);
    pointer('pointermove', 10, 150);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(onEscape).toHaveBeenCalledTimes(1);
    pointer('pointerup', 10, 150);
    expect(results).toEqual([{ kind: 'cancelled' }]);
  });

  it('uses the given cursor (and leaves the normal one for an empty string)', () => {
    for (const cursor of ['', 'crosshair']) {
      const results: RangeDragResult[] = [];
      startRangeDrag({
        anchorRow: 1,
        startX: 10,
        startY: 100,
        canEnd: () => true,
        cursor,
        scrollEl: null,
        gridEl: null,
        rowAt: () => 2,
        onEndChange: () => {},
        onFinish: (r) => results.push(r),
      });
      pointer('pointermove', 10, 150);
      expect(document.body.style.cursor).toBe(cursor);
      pointer('pointerup', 10, 150);
    }
  });

  it('lets any row the predicate accepts be the end (a line-number drag)', () => {
    const results: RangeDragResult[] = [];
    startRangeDrag({
      anchorRow: 1,
      startX: 10,
      startY: 100,
      canEnd: (i) => i !== 3,
      scrollEl: null,
      gridEl: null,
      rowAt: (_x, y) => (y > 140 ? 3 : 7),
      onEndChange: () => {},
      onFinish: (r) => results.push(r),
    });
    pointer('pointermove', 10, 120);
    pointer('pointermove', 10, 150);
    pointer('pointerup', 10, 150);
    expect(results).toEqual([{ kind: 'range', endRow: 7 }]);
  });

  it('stops listening once disposed', () => {
    const { results, dispose, onEndChange } = setup(() => 3);
    dispose();
    pointer('pointermove', 10, 150);
    pointer('pointerup', 10, 150);
    expect(results).toEqual([]);
    expect(onEndChange).not.toHaveBeenCalled();
  });

  it('cancels on pointercancel', () => {
    const { results } = setup(() => 3);
    pointer('pointermove', 10, 150);
    pointer('pointercancel', 10, 150);
    expect(results).toEqual([{ kind: 'cancelled' }]);
    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.cursor).toBe('');
  });

  it('cancels when a move arrives with no button down (the release was missed)', () => {
    const { results } = setup(() => 3);
    pointer('pointermove', 10, 150);
    pointer('pointermove', 10, 160, 0);
    expect(results).toEqual([{ kind: 'cancelled' }]);
  });

  it('cancels on window blur and on a context menu', () => {
    const a = setup(() => 3);
    window.dispatchEvent(new Event('blur'));
    expect(a.results).toEqual([{ kind: 'cancelled' }]);
    const b = setup(() => 3);
    document.dispatchEvent(new Event('contextmenu', { bubbles: true }));
    expect(b.results).toEqual([{ kind: 'cancelled' }]);
  });

  it('pins the cursor while dragging and restores it', () => {
    setup(() => 3);
    pointer('pointermove', 10, 150);
    expect(document.body.style.cursor).toBe('ns-resize');
    pointer('pointerup', 10, 150);
    expect(document.body.style.cursor).toBe('');
  });

  it('swallows Escape before it reaches window listeners', () => {
    setup(() => 3);
    const seen = vi.fn();
    window.addEventListener('keydown', seen);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    window.removeEventListener('keydown', seen);
    expect(seen).not.toHaveBeenCalled();
  });
});

describe('startRangeDrag auto-scroll', () => {
  function rect(top: number, bottom: number) {
    return { top, bottom, left: 0, right: 500, width: 500, height: bottom - top, x: 0, y: top, toJSON: () => ({}) };
  }
  function stubs(gridTop: number, gridBottom: number, startY = 590, topInset = 0) {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const scrollEl = document.createElement('div');
    scrollEl.getBoundingClientRect = () => rect(0, 600) as DOMRect;
    scrollEl.scrollTop = 1000;
    const gridEl = document.createElement('div');
    gridEl.getBoundingClientRect = () => rect(gridTop, gridBottom) as DOMRect;
    const rowAtCalls: number[] = [];
    const results: RangeDragResult[] = [];
    startRangeDrag({
      anchorRow: 1,
      startX: 10,
      startY,
      canEnd: (i) => commentable.get(i)?.right === true,
      scrollEl,
      gridEl,
      topInset,
      rowAt: (_x, y) => {
        rowAtCalls.push(y);
        return 2;
      },
      onEndChange: () => {},
      onFinish: (r) => results.push(r),
    });
    const step = () => frames.splice(0).forEach((cb) => cb(0));
    return { scrollEl, rowAtCalls, step, results };
  }

  it('keeps scrolling while the pointer rests near the bottom edge and re-resolves the end', () => {
    const { scrollEl, rowAtCalls, step } = stubs(-5000, 5000);
    pointer('pointermove', 10, 595);
    rowAtCalls.length = 0;
    step();
    expect(scrollEl.scrollTop).toBeGreaterThan(1000);
    expect(rowAtCalls.length).toBe(1);
    const after = scrollEl.scrollTop;
    step();
    expect(scrollEl.scrollTop).toBeGreaterThan(after);
  });

  it('looks the row up inside the pane even with the pointer past its edge', () => {
    const { rowAtCalls } = stubs(-5000, 5000);
    pointer('pointermove', 10, 900);
    expect(Math.max(...rowAtCalls)).toBeLessThan(600);
  });

  it('scrolls up while the grid top is above the pane, and stops once it is below the sticky header', () => {
    const above = stubs(-300, 5000, 10);
    pointer('pointermove', 10, 5);
    above.step();
    expect(above.scrollEl.scrollTop).toBeLessThan(1000);
    // The grid's first row sits 20px under the pane top: in view without a
    // header, but still hidden behind a 40px one — so scrolling goes on.
    const hidden = stubs(20, 5000, 10, 40);
    pointer('pointermove', 10, 5);
    hidden.step();
    expect(hidden.scrollEl.scrollTop).toBeLessThan(1000);
    const shown = stubs(50, 5000, 10, 40);
    pointer('pointermove', 10, 5);
    shown.step();
    expect(shown.scrollEl.scrollTop).toBe(1000);
  });

  it('stops once the grid bottom is inside the pane', () => {
    const { scrollEl, step } = stubs(-5000, 580);
    pointer('pointermove', 10, 595);
    step();
    expect(scrollEl.scrollTop).toBe(1000);
  });
});

describe('rowIndexFromRowElement / rowIndexAtPoint', () => {
  function build() {
    document.body.innerHTML = `
      <div data-diff-grid id="g1">
        <div id="split" data-row="4" data-row-kind="row"></div>
        <div id="gap" data-row="5" data-row-kind="gap"></div>
        <div id="old" data-row-base="7" data-uline-side="left"></div>
        <div id="new" data-row="7" data-row-kind="row" data-uline-side="right"></div>
        <div id="ctx" data-row="8" data-row-kind="row" data-uline-side="both"></div>
      </div>
      <div data-diff-grid id="g2"><div id="other" data-row="1" data-row-kind="row"></div></div>
      <div id="header"></div>`;
    const el = (id: string) => document.getElementById(id)!;
    return { el, g1: el('g1') };
  }

  it('reads a row of this grid', () => {
    const { el, g1 } = build();
    expect(rowIndexFromRowElement(el('split'), g1, 'right')).toBe(4);
  });
  it('rejects another file, a gap', () => {
    const { el, g1 } = build();
    expect(rowIndexFromRowElement(el('other'), g1, 'right')).toBeNull();
    expect(rowIndexFromRowElement(el('gap'), g1, 'right')).toBeNull();
  });
  it('rejects a Unified line of the other side, keeps its own and "both"', () => {
    const { el, g1 } = build();
    expect(rowIndexFromRowElement(el('old'), g1, 'right')).toBeNull();
    expect(rowIndexFromRowElement(el('new'), g1, 'right')).toBe(7);
    expect(rowIndexFromRowElement(el('old'), g1, 'left')).toBe(7);
    expect(rowIndexFromRowElement(el('new'), g1, 'left')).toBeNull();
    expect(rowIndexFromRowElement(el('ctx'), g1, 'left')).toBe(8);
  });
  function stubStack(stack: () => Element[]) {
    if (!document.elementsFromPoint) document.elementsFromPoint = () => [];
    return vi.spyOn(document, 'elementsFromPoint').mockImplementation(stack);
  }
  it('finds the row under overlapping elements (a sticky header on top)', () => {
    const { el, g1 } = build();
    const spy = stubStack(() => [el('header'), el('split')]);
    expect(rowIndexAtPoint(0, 0, g1, 'right')).toBe(4);
    spy.mockImplementation(() => [el('header')]);
    expect(rowIndexAtPoint(0, 0, g1, 'right')).toBeNull();
    spy.mockRestore();
  });
  it('looks past another file\'s row on top to this grid\'s row below', () => {
    const { el, g1 } = build();
    const spy = stubStack(() => [el('other'), el('split')]);
    expect(rowIndexAtPoint(0, 0, g1, 'right')).toBe(4);
    spy.mockRestore();
  });
});

// docs/design.md §10 "範囲と Suggest change": the end of a drag in a peek card moves only to a line the SAME card draws.
describe('peekRowIndexAtPoint', () => {
  function build() {
    document.body.innerHTML = `
      <div id="main-row" data-row="9"></div>
      <div id="card" data-peek-body>
        <div><div id="l0" data-peek-line-row="0"></div></div>
        <div><div id="old" data-peek-line-base="1" data-uline-side="left"></div><div id="new" data-peek-line-row="1" data-uline-side="right"></div><div id="bundle"><span id="bundle-in"></span></div>
          <div data-peek-body id="nested">
            <div><div id="n0" data-peek-line-row="0"></div></div>
          </div>
        </div>
        <div id="band"><span id="band-in"></span></div>
      </div>`;
    const el = (id: string) => document.getElementById(id)!;
    return { el, body: el('card') };
  }
  function stack(els: Element[]) {
    if (!document.elementsFromPoint) document.elementsFromPoint = () => [];
    return vi.spyOn(document, 'elementsFromPoint').mockImplementation(() => els);
  }
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('is the card\'s own line, the primary or the `-` one by side', () => {
    const { el, body } = build();
    expect(rowIndexFromPeekLine(el('l0'), body, 'right')).toBe(0);
    expect(rowIndexFromPeekLine(el('new'), body, 'right')).toBe(1);
    expect(rowIndexFromPeekLine(el('old'), body, 'left')).toBe(1);
  });
  it('rejects a Unified line of the other side', () => {
    const { el, body } = build();
    expect(rowIndexFromPeekLine(el('old'), body, 'right')).toBeNull();
    expect(rowIndexFromPeekLine(el('new'), body, 'left')).toBeNull();
  });
  it('rejects a line of a nested card (the same index, another card)', () => {
    const { el, body } = build();
    expect(rowIndexFromPeekLine(el('n0'), body, 'right')).toBeNull();
    stack([el('n0'), el('l0')]);
    expect(peekRowIndexAtPoint(0, 0, body, 'right')).toBeNull();
  });
  it('finds nothing in a comment bundle, a window band or the main diff above/below the card', () => {
    const { el, body } = build();
    const spy = stack([el('bundle-in'), el('bundle')]);
    expect(peekRowIndexAtPoint(0, 0, body, 'right')).toBeNull();
    spy.mockImplementation(() => [el('band-in'), el('band')]);
    expect(peekRowIndexAtPoint(0, 0, body, 'right')).toBeNull();
    spy.mockImplementation(() => [el('main-row')]);
    expect(peekRowIndexAtPoint(0, 0, body, 'right')).toBeNull();
  });
  it('looks past a sticky header on top to the line below', () => {
    const { el, body } = build();
    stack([el('band'), el('l0')]);
    expect(peekRowIndexAtPoint(0, 0, body, 'right')).toBe(0);
  });
  it('is for the body it is given: another card\'s drag does not take this card\'s line', () => {
    const { el } = build();
    stack([el('l0')]);
    expect(peekRowIndexAtPoint(0, 0, el('nested'), 'right')).toBeNull();
  });
});
