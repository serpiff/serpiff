// @vitest-environment happy-dom
//
// Rendered Markdown panes (docs/design.md §2「選択とコピー」, §19). happy-dom's
// `innerText` loses the newline inside a `<pre>` and between `<li>`s, so
// `copyContentForSide` takes the reader as a parameter and these tests give it
// a small block-aware one; the default (`el.innerText`) is only checked to be
// the one `handleCopy` uses.
import { afterEach, describe, expect, it } from 'vitest';

import { copyContentForSide, handleCopy, recordSelectSide } from './copySide';

const BLOCKS = new Set(['P', 'H1', 'H2', 'PRE', 'LI', 'UL', 'OL', 'DIV', 'BLOCKQUOTE']);

/** A stand-in for layout: block elements start and end a line, `<br>` breaks one. */
function fakeInnerText(el: HTMLElement): string {
  let out = '';
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      out += n.textContent ?? '';
      return;
    }
    const e = n as HTMLElement;
    const block = BLOCKS.has(e.tagName);
    if (block && out !== '' && !out.endsWith('\n')) out += '\n';
    if (e.tagName === 'BR') out += '\n';
    e.childNodes.forEach(walk);
    if (block && !out.endsWith('\n')) out += '\n';
  };
  el.childNodes.forEach(walk);
  return out;
}

const LEFT = '<h1>Title</h1><p>one <b>two</b></p><pre><code>a = 1\nb = 2</code></pre><ul><li>x</li><li>y</li></ul>';
const RIGHT = '<h1>New</h1><p>right side</p>';

function pane(side: string, html: string, extra = ''): HTMLElement {
  const p = document.createElement('div');
  p.setAttribute('data-pane-side', side);
  p.setAttribute('data-copy-side', side === 'merged' ? 'unified' : side);
  p.setAttribute('data-copy-rendered', '');
  p.innerHTML = `<div aria-hidden="true">-</div>${html}<button>fold</button>${extra}`;
  return p;
}

function grid(rows: [string, string][], merged = false): HTMLElement {
  const g = document.createElement('div');
  g.setAttribute('data-rendered-grid', '');
  for (const [l, r] of rows) {
    const row = document.createElement('div');
    const lane = document.createElement('div');
    lane.textContent = '3';
    row.append(lane);
    if (merged) row.append(pane('merged', l));
    else row.append(pane('left', l), pane('right', r));
    const card = document.createElement('div');
    card.setAttribute('data-copy-skip', '');
    card.textContent = 'CARD';
    row.append(card);
    g.append(row);
  }
  document.body.append(g);
  return g;
}

function panes(g: Element, side: string): Element[] {
  return [...g.querySelectorAll(`[data-copy-side="${side}"]`)];
}

function range(a: Node, ao: number, b: Node, bo: number): Range {
  const r = document.createRange();
  r.setStart(a, ao);
  r.setEnd(b, bo);
  return r;
}

const press = (target: Element) => recordSelectSide({ button: 0, target });
const content = (r: Range) => copyContentForSide(r, undefined, fakeInnerText);

afterEach(() => {
  document.body.innerHTML = '';
});

describe('rendered panes', () => {
  it('copies only the left pane across a paragraph, a code block and a list', () => {
    const g = grid([[LEFT, RIGHT]]);
    const [l] = panes(g, 'left');
    press(l);
    const r = range(l.querySelector('h1')!.firstChild!, 0, l.querySelector('ul')!.lastChild!.firstChild!, 1);
    const c = content(r)!;
    expect(c.text).toBe('Title\none two\na = 1\nb = 2\nx\ny');
    expect(c.html).toContain('<pre>');
    expect(c.html).not.toContain('right side');
  });

  it('cuts the first and last blocks at the range offsets', () => {
    const g = grid([[LEFT, RIGHT]]);
    const [l] = panes(g, 'left');
    press(l);
    const r = range(l.querySelector('h1')!.firstChild!, 2, l.querySelector('pre code')!.firstChild!, 5);
    expect(content(r)!.text).toBe('tle\none two\na = 1');
  });

  it('leaves out aria-hidden signs, buttons and cards', () => {
    const g = grid([[LEFT, RIGHT]]);
    const [l] = panes(g, 'left');
    press(l);
    const card = document.createElement('div');
    card.setAttribute('data-copy-skip', '');
    card.textContent = 'POPOVER';
    l.append(card);
    const c = content(range(l, 0, l, l.childNodes.length))!;
    expect(c.text).not.toMatch(/fold|POPOVER|^-/);
    expect(c.text.startsWith('Title')).toBe(true);
    expect(c.html).not.toMatch(/button|aria-hidden|POPOVER/);
  });

  it('joins the panes of several rows with a newline, and takes the other column for a drag from the right', () => {
    const g = grid([
      ['<p>L1</p>', '<p>R1</p>'],
      ['<p>L2</p>', '<p>R2</p>'],
    ]);
    const ls = panes(g, 'left');
    const rs = panes(g, 'right');
    press(rs[0]);
    expect(content(range(rs[0].querySelector('p')!.firstChild!, 0, ls[1].querySelector('p')!.firstChild!, 1))!.text).toBe('R1\nR2');
    press(ls[1]);
    expect(content(range(rs[0].querySelector('p')!.firstChild!, 1, ls[1].querySelector('p')!.firstChild!, 1))!.text).toBe('L1\nL');
  });

  it('Unified (merged): one pane per row, side unified', () => {
    const g = grid([['<p>m1</p>', ''], ['<p>m2</p>', '']], true);
    const ms = panes(g, 'unified');
    press(ms[0]);
    const c = content(range(ms[0].querySelector('p')!.firstChild!, 0, ms[1].querySelector('p')!.firstChild!, 2))!;
    expect(c.text).toBe('m1\nm2');
    expect(c.html).toBe('<p>m1</p><p>m2</p>');
  });

  it('null across files and with no side recorded', () => {
    const a = grid([[LEFT, RIGHT]]);
    const b = grid([[LEFT, RIGHT]]);
    const [la] = panes(a, 'left');
    const [lb] = panes(b, 'left');
    press(la);
    expect(content(range(la.querySelector('p')!.firstChild!, 0, lb.querySelector('p')!.firstChild!, 1))).toBeNull();
    press(document.body);
    expect(content(range(la.querySelector('h1')!.firstChild!, 0, la.querySelector('p')!.firstChild!, 1))).toBeNull();
  });

  it('raw rows give no html', () => {
    const g = document.createElement('div');
    g.setAttribute('data-diff-grid', '');
    g.innerHTML = '<div><div data-copy-side="left">a</div></div><div><div data-copy-side="left">b</div></div>';
    document.body.append(g);
    const cs = g.querySelectorAll('[data-copy-side]');
    press(cs[0]);
    const c = copyContentForSide(range(cs[0].firstChild!, 0, cs[1].firstChild!, 1))!;
    expect(c).toEqual({ text: 'a\nb', html: null });
  });
});

describe('Unified with stacked panes', () => {
  it('copies the base and head panes inside .unifiedPanes (all `unified`)', () => {
    const g = document.createElement('div');
    g.setAttribute('data-rendered-grid', '');
    for (const [a, b] of [['<p>old1</p>', '<p>new1</p>'], ['<p>old2</p>', '<p>new2</p>']]) {
      const row = document.createElement('div');
      const wrap = document.createElement('div');
      wrap.className = 'unifiedPanes';
      wrap.append(pane('left', a), pane('right', b));
      for (const p of wrap.children) p.setAttribute('data-copy-side', 'unified');
      row.append(wrap);
      g.append(row);
    }
    document.body.append(g);
    const ps = panes(g, 'unified');
    expect(ps).toHaveLength(4);
    press(ps[1]);
    expect(g.getAttribute('data-select-side')).toBe('unified');
    const c = content(range(ps[0].querySelector('p')!.firstChild!, 0, ps[3].querySelector('p')!.firstChild!, 4))!;
    expect(c.text).toBe('old1\nnew1\nold2\nnew2');
  });
});

describe('overlaps without text and the pasted HTML', () => {
  it('keeps an image-only overlap in text/html, with an empty text', () => {
    const g = grid([['<p><img src="/blob/head/a.png" class="x" data-k="1"></p>', '<p>r</p>']]);
    const [l] = panes(g, 'left');
    press(l);
    const c = content(range(l, 0, l, l.childNodes.length))!;
    expect(c.text).toBe('');
    expect(c.html).toBe('<p><img src="/blob/head/a.png"></p>');
  });

  it('keeps a rule between paragraphs in html while the text has only the paragraphs', () => {
    const g = grid([['<p>a</p>', ''], ['<hr>', ''], ['<p>b</p>', '']]);
    const ls = panes(g, 'left');
    press(ls[0]);
    const c = content(range(ls[0].querySelector('p')!.firstChild!, 0, ls[2].querySelector('p')!.firstChild!, 1))!;
    expect(c.text).toBe('a\nb');
    expect(c.html).toBe('<p>a</p><hr><p>b</p>');
  });

  it('drops class and data-* but keeps href and src', () => {
    const g = grid([['<p class="c" data-sourcepos="1:1"><a href="https://e.x/" class="l">k</a></p>', '']]);
    const [l] = panes(g, 'left');
    press(l);
    expect(content(range(l, 0, l, l.childNodes.length))!.html).toBe('<p><a href="https://e.x/">k</a></p>');
  });
});

describe('a range that only touches a pane edge', () => {
  it('copies nothing from the pane it ends at the start of, so the default stays when nothing else is left', () => {
    const g = grid([['<p>left one</p>', '<p>right one</p>']]);
    const [l] = panes(g, 'left');
    const [r] = panes(g, 'right');
    press(l);
    // from the end of the left paragraph's text into the first character of the right pane
    const touch = range(l.querySelector('p')!.firstChild!, 8, r.querySelector('p')!.firstChild!, 1);
    expect(content(touch)).toBeNull();
  });

  it('an empty table clone from touching the last cell edge is not content', () => {
    const g = grid([['<table><tbody><tr><td>a</td><td>cell</td></tr></tbody></table>', '<p>right one</p>']]);
    const [l] = panes(g, 'left');
    const [r] = panes(g, 'right');
    press(l);
    const touch = range(l.querySelectorAll('td')[1].firstChild!, 4, r.querySelector('p')!.firstChild!, 1);
    expect(content(touch)).toBeNull();
  });

  it('handleCopy leaves the clipboard alone then', () => {
    const g = grid([['<p>left one</p>', '<p>right one</p>']]);
    const [l] = panes(g, 'left');
    const [r] = panes(g, 'right');
    press(l);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range(l.querySelector('p')!.firstChild!, 8, r.querySelector('p')!.firstChild!, 1));
    const data: Record<string, string> = {};
    const e = new Event('copy', { cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(e, 'clipboardData', { value: { setData: (k: string, v: string) => (data[k] = v) } });
    handleCopy(e, sel);
    expect(data).toEqual({});
    expect(e.defaultPrevented).toBe(false);
  });
});

describe('handleCopy', () => {
  it('puts text/html next to text/plain for a rendered pane (default innerText)', () => {
    const g = grid([['<p>one</p>', '<p>two</p>']]);
    const [l] = panes(g, 'left');
    press(l);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range(l.querySelector('p')!.firstChild!, 0, l.querySelector('p')!.firstChild!, 3));
    const data: Record<string, string> = {};
    const e = new Event('copy', { cancelable: true }) as unknown as ClipboardEvent;
    Object.defineProperty(e, 'clipboardData', { value: { setData: (k: string, v: string) => (data[k] = v) } });
    handleCopy(e, sel);
    expect(data['text/plain']).toBe('one');
    expect(data['text/html']).toBe('one');
    expect(e.defaultPrevented).toBe(true);
  });
});
