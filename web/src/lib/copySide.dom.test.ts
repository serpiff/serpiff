// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { copyTextForSide, handleCopy, recordSelectSide } from './copySide';

type Row = { left?: string; right?: string };

/** One file's grid, shaped like SplitDiff's: per row a number, the left text
 * cell, a number, the right text cell; `'card'` entries are a card (no text cell) between rows. */
function split(rows: (Row | 'card')[]): HTMLElement {
  const grid = document.createElement('div');
  grid.setAttribute('data-diff-grid', '');
  for (const r of rows) {
    if (r === 'card') {
      const card = document.createElement('div');
      card.className = 'card';
      card.textContent = 'CARD';
      grid.append(card);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'row';
    for (const side of ['left', 'right'] as const) {
      const num = document.createElement('div');
      num.className = 'num';
      num.textContent = '99';
      const text = document.createElement('div');
      text.setAttribute('data-copy-side', side);
      const v = r[side];
      if (v === undefined) text.setAttribute('data-copy-empty', '');
      else text.textContent = v;
      row.append(num, text);
    }
    const decl = document.createElement('div');
    decl.className = 'decl';
    decl.textContent = 'Viewed';
    row.append(decl);
    grid.append(row);
  }
  document.body.append(grid);
  return grid;
}

function unified(lines: string[]): HTMLElement {
  const grid = document.createElement('div');
  grid.setAttribute('data-diff-grid', '');
  for (const l of lines) {
    const row = document.createElement('div');
    row.className = 'row';
    const num = document.createElement('div');
    num.textContent = '7';
    const sign = document.createElement('div');
    sign.textContent = '+';
    const text = document.createElement('div');
    text.setAttribute('data-copy-side', 'unified');
    text.textContent = l;
    row.append(num, sign, text);
    grid.append(row);
  }
  document.body.append(grid);
  return grid;
}

function cell(grid: Element, side: string, n: number): Element {
  return grid.querySelectorAll(`[data-copy-side="${side}"]`)[n];
}

function range(a: Node, ao: number, b: Node, bo: number): Range {
  const r = document.createRange();
  r.setStart(a, ao);
  r.setEnd(b, bo);
  return r;
}

function press(target: Element, init: { button?: number; shiftKey?: boolean; ctrlKey?: boolean } = {}) {
  recordSelectSide({ button: 0, ...init, target });
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Split', () => {
  it('copies only the left column across several rows, middle ones whole', () => {
    const g = split([{ left: 'a1', right: 'b1' }, { left: 'a2', right: 'b2' }, { left: 'a3', right: 'b3' }]);
    press(cell(g, 'left', 0));
    const r = range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'right', 2).firstChild!, 2);
    expect(copyTextForSide(r)).toBe('a1\na2\na3');
  });

  it('copies only the right column when the press began there', () => {
    const g = split([{ left: 'a1', right: 'b1' }, { left: 'a2', right: 'b2' }]);
    press(cell(g, 'right', 0));
    const r = range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'right', 1).firstChild!, 2);
    expect(copyTextForSide(r)).toBe('b1\nb2');
  });

  it('cuts the first and last rows at the range offsets', () => {
    const g = split([{ left: 'abcdef', right: 'x' }, { left: 'ghijkl', right: 'y' }, { left: 'mnopqr', right: 'z' }]);
    press(cell(g, 'left', 0));
    const r = range(cell(g, 'left', 0).firstChild!, 2, cell(g, 'left', 2).firstChild!, 3);
    expect(copyTextForSide(r)).toBe('cdef\nghijkl\nmno');
  });

  it('keeps an empty line as an empty line and skips the blank half of a one-sided row', () => {
    const g = split([{ left: 'a', right: 'b' }, { left: '' }, { right: 'only' }, { left: 'c', right: 'd' }]);
    press(cell(g, 'left', 0));
    const r = range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'left', 3).firstChild!, 1);
    expect(copyTextForSide(r)).toBe('a\n\nc');
  });

  it('skips cards between rows', () => {
    const g = split([{ left: 'a', right: 'b' }, 'card', { left: 'c', right: 'd' }]);
    press(cell(g, 'left', 0));
    const r = range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'left', 1).firstChild!, 1);
    expect(copyTextForSide(r)).toBe('a\nc');
  });

  it('does not add a line for a cell the range only touches at its edge', () => {
    const g = split([{ left: 'ab', right: 'x' }, { left: 'cd', right: 'y' }]);
    press(cell(g, 'left', 0));
    const r = range(cell(g, 'left', 0).firstChild!, 2, cell(g, 'left', 1).firstChild!, 0);
    expect(copyTextForSide(r)).toBeNull();
  });
});

describe('Unified', () => {
  it('copies the text cells without numbers or signs', () => {
    const g = unified(['one', 'two', 'three']);
    press(cell(g, 'unified', 0));
    const num = g.querySelectorAll('.row')[0].firstChild!;
    const r = range(num, 0, cell(g, 'unified', 2).firstChild!, 5);
    expect(copyTextForSide(r)).toBe('one\ntwo\nthree');
  });
});

describe('leaves the default copy alone', () => {
  it('across two files', () => {
    const a = split([{ left: 'a', right: 'b' }]);
    const b = split([{ left: 'c', right: 'd' }]);
    press(cell(a, 'left', 0));
    expect(copyTextForSide(range(cell(a, 'left', 0).firstChild!, 0, cell(b, 'left', 0).firstChild!, 1))).toBeNull();
  });

  it('with no side recorded (the press began outside a text cell)', () => {
    const g = split([{ left: 'a', right: 'b' }, { left: 'c', right: 'd' }]);
    press(cell(g, 'left', 0));
    press(g.querySelector('.num')!);
    expect(g.hasAttribute('data-select-side')).toBe(false);
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'left', 1).firstChild!, 1))).toBeNull();
  });

  it('when an end is inside a peek, and a press in a peek records nothing', () => {
    const g = split([{ left: 'a', right: 'b' }, { left: 'c', right: 'd' }]);
    const peek = document.createElement('div');
    peek.setAttribute('data-peek-row', '0');
    const inner = document.createElement('div');
    inner.setAttribute('data-copy-side', 'unified');
    inner.textContent = 'peeked';
    peek.append(inner);
    g.append(peek);
    press(inner);
    expect(g.hasAttribute('data-select-side')).toBe(false);
    press(cell(g, 'left', 0));
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 0, inner.firstChild!, 3))).toBeNull();
  });

  it('for a collapsed range and for a press that is not the left button', () => {
    const g = split([{ left: 'a', right: 'b' }]);
    press(cell(g, 'left', 0), { button: 2 });
    expect(g.hasAttribute('data-select-side')).toBe(false);
    press(cell(g, 'left', 0));
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'left', 0).firstChild!, 0))).toBeNull();
    press(cell(g, 'left', 0), { button: 2 });
    expect(g.getAttribute('data-select-side')).toBe('left');
  });
});

describe('handleCopy', () => {
  it('sets text/plain and prevents the default', () => {
    const g = split([{ left: 'a', right: 'b' }, { left: 'c', right: 'd' }]);
    press(cell(g, 'left', 0));
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'right', 1).firstChild!, 1));
    const data: Record<string, string> = {};
    const e = new Event('copy', { cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(e, 'clipboardData', { value: { setData: (k: string, v: string) => (data[k] = v) } });
    handleCopy(e, sel);
    expect(data['text/plain']).toBe('a\nc');
    expect(e.defaultPrevented).toBe(true);
  });
});

describe('range ends at element offsets', () => {
  const rows3 = () => split([{ left: 'a1', right: 'b1' }, { left: 'a2', right: 'b2' }, { left: 'a3', right: 'b3' }]);

  it('(row, 2) to (row, 1): ends in no text cell take only the rows between', () => {
    const g = rows3();
    const rs = g.querySelectorAll('.row');
    press(cell(g, 'left', 0));
    expect(copyTextForSide(range(rs[0], 2, rs[2], 1))).toBe('a2');
    press(cell(g, 'right', 0));
    expect(copyTextForSide(range(rs[0], 2, rs[2], 1))).toBe('b1\nb2');
  });

  it('an end in a number, sign or DeclControls does not pull in the whole row', () => {
    const g = rows3();
    const rs = g.querySelectorAll('.row');
    press(cell(g, 'left', 0));
    // release in the third row's left number
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 0, rs[2].firstChild!.firstChild!, 1))).toBe('a1\na2');
    // start at the end of the first row's left text
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 2, cell(g, 'left', 2).firstChild!, 1))).toBe('a2\na');
    press(cell(g, 'right', 2));
    // drag up from the third row, starting inside the first row's DeclControls
    expect(copyTextForSide(range(rs[0].querySelector('.decl')!.firstChild!, 2, cell(g, 'right', 2).firstChild!, 1))).toBe('b2\nb');
    const u = unified(['one', 'two', 'three']);
    press(cell(u, 'unified', 0));
    const urows = u.querySelectorAll('.row');
    expect(copyTextForSide(range(cell(u, 'unified', 0).firstChild!, 0, urows[2].children[0].firstChild!, 1))).toBe('one\ntwo');
    expect(copyTextForSide(range(cell(u, 'unified', 0).firstChild!, 0, urows[2].children[1].firstChild!, 1))).toBe('one\ntwo');
  });

  it('(grid, 1) to (grid, 3): a virtualized start, only the rows between', () => {
    const g = rows3();
    press(cell(g, 'left', 1));
    expect(copyTextForSide(range(g, 1, g, 3))).toBe('a2\na3');
  });

  it('a triple click that ends at the next row head or next empty line adds nothing', () => {
    const g = split([{ left: 'a1', right: 'b1' }, { left: '', right: 'x' }, { left: 'a3', right: 'b3' }]);
    const rs = g.querySelectorAll('.row');
    press(cell(g, 'left', 0));
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 0, rs[1], 0))).toBe('a1');
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'left', 1), 0))).toBe('a1');
    expect(copyTextForSide(range(cell(g, 'left', 0).firstChild!, 0, cell(g, 'left', 2).firstChild!, 0))).toBe('a1\n');
  });

  it('release in the other column keeps the end rows (both drag directions)', () => {
    const g = rows3();
    press(cell(g, 'right', 0));
    expect(copyTextForSide(range(cell(g, 'right', 0).firstChild!, 0, cell(g, 'left', 2).firstChild!, 1))).toBe('b1\nb2\nb3');
    press(cell(g, 'left', 2));
    expect(copyTextForSide(range(cell(g, 'right', 0).firstChild!, 1, cell(g, 'left', 2).firstChild!, 1))).toBe('a1\na2\na');
  });

  it('works when the text is inside token spans', () => {
    const g = rows3();
    for (const side of ['left', 'right']) {
      for (const c of g.querySelectorAll(`[data-copy-side="${side}"]`)) {
        const t = c.textContent ?? '';
        c.innerHTML = `<span style="color:red">${t.slice(0, 1)}</span><mark>${t.slice(1)}</mark>`;
      }
    }
    press(cell(g, 'left', 0));
    const first = cell(g, 'left', 0).firstChild!.firstChild!;
    const last = cell(g, 'left', 2).lastChild!.firstChild!;
    expect(copyTextForSide(range(first, 0, last, 1))).toBe('a1\na2\na3');
    expect(copyTextForSide(range(cell(g, 'left', 0).lastChild!.firstChild!, 0, last, 0))).toBe('1\na2\na');
  });
});

describe('recording', () => {
  it('a press outside every grid clears the recorded side', () => {
    const g = split([{ left: 'a', right: 'b' }]);
    const outside = document.createElement('div');
    document.body.append(outside);
    press(cell(g, 'left', 0));
    expect(g.getAttribute('data-select-side')).toBe('left');
    press(outside);
    expect(g.hasAttribute('data-select-side')).toBe(false);
  });

  it('a press in another grid moves the record there', () => {
    const a = split([{ left: 'a', right: 'b' }]);
    const b = split([{ left: 'c', right: 'd' }]);
    press(cell(a, 'left', 0));
    press(cell(b, 'right', 0));
    expect(a.hasAttribute('data-select-side')).toBe(false);
    expect(b.getAttribute('data-select-side')).toBe('right');
  });

  it('Shift+click and Ctrl+click change nothing', () => {
    const g = split([{ left: 'a', right: 'b' }]);
    press(cell(g, 'left', 0));
    press(cell(g, 'right', 0), { shiftKey: true });
    expect(g.getAttribute('data-select-side')).toBe('left');
    press(g.querySelector('.num')!, { ctrlKey: true });
    expect(g.getAttribute('data-select-side')).toBe('left');
  });
});
