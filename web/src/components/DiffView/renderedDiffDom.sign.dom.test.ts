// @vitest-environment happy-dom
//
// Issue #489 (docs/design.md §2 "色覚への配慮" "描画した Markdown"): where a
// changed unit's `+` / `-` goes — pane-relative, centred on the unit's first
// line.

import { describe, expect, it } from 'vitest';

import { firstNonBlankTextNode, RENDERED_SIGN_SIZE_PX, signTopInPane, unitLineSegmentsInPane } from './renderedDiffDom';

const rect = (top: number, height: number): DOMRect => ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

describe('signTopInPane', () => {
  it('centres the sign box on the unit first line, relative to the pane padding edge', () => {
    const pane = document.createElement('div');
    const el = document.createElement('p');
    el.style.lineHeight = '20px';
    pane.appendChild(el);
    document.body.appendChild(pane);
    el.getBoundingClientRect = () => rect(130, 60);
    // The first line (no text, so the line-height estimate) spans 130..150:
    // its centre 140, 40 below the pane's top, 39 inside its border.
    expect(signTopInPane(el, rect(100, 400), 1)).toBe(140 - 100 - 1 - RENDERED_SIGN_SIZE_PX / 2);
    pane.remove();
  });
});

describe('unitLineSegmentsInPane', () => {
  it('spans the unit border box (a table row too), relative to the pane padding edge', () => {
    const tr = document.createElement('tr');
    tr.getBoundingClientRect = () => rect(130, 24);
    expect(unitLineSegmentsInPane(tr, rect(100, 400), 1)).toEqual([{ top: 29, height: 24 }]);
  });

  const item = (html: string, boxes: Record<string, [number, number]>, hidden: string[] = []) => {
    const li = document.createElement('li');
    li.innerHTML = html;
    li.getBoundingClientRect = () => rect(...boxes.li!);
    li.getClientRects = () => [rect(...boxes.li!)] as unknown as DOMRectList;
    li.querySelectorAll('ul, ol').forEach((l, i) => {
      l.getBoundingClientRect = () => rect(...(boxes[`list${i}`] ?? [0, 0]));
      (l as HTMLElement).checkVisibility = () => !hidden.includes(`list${i}`);
      l.getClientRects = () => (hidden.includes(`list${i}`) ? [] : [rect(...(boxes[`list${i}`] ?? [0, 0]))]) as unknown as DOMRectList;
    });
    return li;
  };

  it('leaves out a nested list (#301), keeping the part above it', () => {
    const li = item('text<ul><li>child<ul><li>deep</li></ul></li></ul>', { li: [130, 90], list0: [150, 70], list1: [170, 30] });
    expect(unitLineSegmentsInPane(li, rect(100, 400), 0)).toEqual([{ top: 30, height: 20 }]);
  });

  it('adds a segment below the nested list for a loose item', () => {
    const li = item('<p>a</p><ol><li>child</li></ol><p>b</p>', { li: [130, 100], list0: [150, 50] });
    expect(unitLineSegmentsInPane(li, rect(100, 400), 0)).toEqual([
      { top: 30, height: 20 },
      { top: 100, height: 30 },
    ]);
  });

  it('cuts three segments around two nested lists, ol or ul', () => {
    const li = item('a<ul><li>x</li></ul>b<ol><li>y</li></ol>c', { li: [130, 100], list0: [140, 20], list1: [180, 20] });
    expect(unitLineSegmentsInPane(li, rect(100, 400), 0)).toEqual([
      { top: 30, height: 10 },
      { top: 60, height: 20 },
      { top: 100, height: 30 },
    ]);
  });

  it('ignores a nested list that is not displayed', () => {
    const li = item('a<ul><li>x</li></ul>', { li: [130, 60], list0: [150, 20] }, ['list0']);
    expect(unitLineSegmentsInPane(li, rect(100, 400), 0)).toEqual([{ top: 30, height: 60 }]);
  });

  it('cuts a list inside a quote in the item, keeping the quote part', () => {
    const li = item('a<blockquote>q<ul><li>b</li></ul></blockquote>', { li: [130, 60], list0: [160, 30] });
    expect(unitLineSegmentsInPane(li, rect(100, 400), 0)).toEqual([
      { top: 30, height: 30 },
    ]);
  });

  it('keeps the whole box for an item drawn whole as one side\'s (data-merged-whole)', () => {
    const li = item('a<ul><li>x</li></ul>', { li: [130, 60], list0: [150, 20] });
    li.setAttribute('data-merged-whole', '');
    expect(unitLineSegmentsInPane(li, rect(100, 400), 0)).toEqual([{ top: 30, height: 60 }]);
  });

  it('keeps the whole box for a nested item inside a whole-drawn one', () => {
    const outer = document.createElement('li');
    outer.setAttribute('data-merged-whole', '');
    outer.innerHTML = 'a<ul><li>b<ul><li>c</li></ul></li></ul>';
    const inner = outer.querySelector('li')!;
    inner.getBoundingClientRect = () => rect(150, 40);
    inner.querySelector('ul')!.getBoundingClientRect = () => rect(170, 20);
    expect(unitLineSegmentsInPane(inner, rect(100, 400), 0)).toEqual([{ top: 50, height: 40 }]);
  });

  it('drops a segment of no height', () => {
    const li = item('<ul><li>child</li></ul>', { li: [130, 50], list0: [130, 50] });
    expect(unitLineSegmentsInPane(li, rect(100, 400), 0)).toEqual([]);
  });

  it('keeps the whole box for a non-item unit, quote lists included', () => {
    const bq = document.createElement('blockquote');
    bq.innerHTML = '<ul><li>a</li></ul>';
    bq.getBoundingClientRect = () => rect(130, 60);
    expect(unitLineSegmentsInPane(bq, rect(100, 400), 0)).toEqual([{ top: 30, height: 60 }]);
  });
});

describe('firstNonBlankTextNode', () => {
  const el = (html: string) => {
    const div = document.createElement('div');
    div.innerHTML = html;
    return div;
  };

  it('picks the first text of a blockquote paragraph, not the paragraph box', () => {
    expect(firstNonBlankTextNode(el('<blockquote>\n<p>first <b>line</b></p><p>second</p></blockquote>'))?.data).toBe('first ');
  });

  it('skips whitespace-only text nodes, e.g. before a loose list item paragraph', () => {
    expect(firstNonBlankTextNode(el('<li>\n  <p>item</p>\n</li>'))?.data).toBe('item');
  });

  it('is null for an image-only unit', () => {
    expect(firstNonBlankTextNode(el('<p><img src="x.png"></p>'))).toBeNull();
  });
});
