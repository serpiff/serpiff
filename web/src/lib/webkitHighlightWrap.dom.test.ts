// @vitest-environment happy-dom
//
// `wrapBlockParentText` (Issue #648, docs/design.md §19 "WebKit の匿名ブロック").

import { describe, expect, it } from 'vitest';

import type { DiffRow, RenderedRow } from '../api/types';
import { pairedInlineRanges, unitOwnText } from '../components/DiffView/renderedInlineDiffDom';
import casesRaw from './fixtures/unifiedListCases.json?raw';
import { planListMerge } from './renderedListMerge';
import { ownTextNodes } from './renderedMerge';
import { defaultExtractHtmlText } from './search';
import { wrapBlockParentText } from './webkitHighlightWrap';

function root(html: string): HTMLElement {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
}

/** Text nodes as `search.ts` / `unitTextIndex` count them: a `<template>` fragment. */
function textNodes(html: string): string[] {
  const out: string[] = [];
  const template = document.createElement('template');
  template.innerHTML = html;
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  while ((n = walker.nextNode())) out.push(n.nodeValue ?? '');
  return out;
}

const ITEM = '<ul><li>上がり方: README の画像（<code>docs/images/</code> の gif と png）、読み込み<ul><li>子</li></ul></li></ul>';

describe('wrapBlockParentText', () => {
  it('wraps the text of an item that holds a nested list, around its <code>', () => {
    const out = wrapBlockParentText(ITEM);
    expect(out).toBe(
      '<ul><li><span>上がり方: README の画像（</span><code>docs/images/</code><span> の gif と png）、読み込み</span><ul><li>子</li></ul></li></ul>',
    );
  });

  it('wraps an item text without <code>', () => {
    expect(wrapBlockParentText('<ul><li>plain<ul><li>x</li></ul></li></ul>')).toBe(
      '<ul><li><span>plain</span><ul><li>x</li></ul></li></ul>',
    );
  });

  it('wraps the text of a div that holds a div', () => {
    expect(wrapBlockParentText('<div>lead<div>inner</div></div>')).toBe('<div><span>lead</span><div>inner</div></div>');
  });

  it('wraps at every depth', () => {
    expect(wrapBlockParentText('<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li></ul>')).toBe(
      '<ul><li><span>a</span><ul><li><span>b</span><ul><li>c</li></ul></li></ul></li></ul>',
    );
  });

  it('returns the very same string when no element holds a block child', () => {
    for (const html of ['<ul><li>a</li><li>b</li></ul>', '<p>one <em>two</em></p>', '<p>a</p><p>b</p>', '<p>x &amp; y</p>']) {
      expect(wrapBlockParentText(html)).toBe(html);
    }
  });

  it('does not wrap the whitespace between structural elements or blank text', () => {
    const html = '<ul>\n<li>a</li>\n<li>b</li>\n</ul><table>\n<tbody>\n<tr>\n<td>x</td>\n</tr>\n</tbody>\n</table><div> <p>p</p> </div>';
    expect(wrapBlockParentText(html)).toBe(html);
  });

  it('keeps the text nodes, their order and the text content', () => {
    const out = wrapBlockParentText(ITEM);
    expect(out).not.toBe(ITEM);
    expect(textNodes(out)).toEqual(textNodes(ITEM));
    expect(root(out).textContent).toBe(root(ITEM).textContent);
  });
});

describe('wrapBlockParentText edge cases', () => {
  it('keeps the whitespace before the first element (the search counts it)', () => {
    const html = '  <div>lead<div>x</div></div>';
    const out = wrapBlockParentText(html);
    expect(out).toBe('  <div><span>lead</span><div>x</div></div>');
    expect(textNodes(out)).toEqual(textNodes(html));
    expect(defaultExtractHtmlText(out)).toBe(defaultExtractHtmlText(html));
  });

  it('leaves stray text directly in a structural element alone, and its owner unit', () => {
    const html = '<ul><li>a<ul>stray<li>b</li></ul></li></ul>';
    const out = wrapBlockParentText(html);
    expect(out).toBe('<ul><li><span>a</span><ul>stray<li>b</li></ul></li></ul>');
    const owned = (h: string) => ownTextNodes(root(h).querySelector('li')!, 'li').map((n) => n.data);
    expect(owned(out)).toEqual(owned(html));
  });

  it('keeps data-merged-* attributes and the unit selectors of a merged list', () => {
    const cases = JSON.parse(casesRaw) as Record<string, { diffRows: DiffRow[]; renderedRows: RenderedRow[] }>;
    const c = cases.nested_insert!;
    const plan = planListMerge(c.renderedRows[0]!, c.diffRows)!;
    const out = wrapBlockParentText(plan.html);
    const attrs = (h: string) => Array.from(root(h).querySelectorAll('li')).map((li) => [li.getAttribute('data-merged-left'), li.getAttribute('data-merged-right')]);
    expect(attrs(out)).toEqual(attrs(plan.html));
    expect(out).not.toBe(plan.html);
    expect(textNodes(out)).toEqual(textNodes(plan.html));
    for (const [l, r] of attrs(out)) {
      const sel = r !== null ? `[data-merged-right="${r}"]` : `[data-merged-left="${l}"]`;
      expect(root(out).querySelector(sel)?.tagName).toBe('LI');
    }
  });

  it('wraps details text and keeps the summary', () => {
    expect(wrapBlockParentText('<details><summary>S</summary>本文<p>x</p></details>')).toBe(
      '<details><summary>S</summary><span>本文</span><p>x</p></details>',
    );
  });

  it('round-trips a task item with a child list, input and attributes kept', () => {
    const html = '<ul><li data-sourcepos="1:1"><input type="checkbox" checked="" disabled=""> task<ul><li>c</li></ul></li></ul>';
    expect(wrapBlockParentText(html)).toBe(
      '<ul><li data-sourcepos="1:1"><input type="checkbox" checked="" disabled=""><span> task</span><ul><li>c</li></ul></li></ul>',
    );
  });

  it('pre-check: uppercase and attributed tags count, <picture> and a lone <pre> do not', () => {
    expect(wrapBlockParentText('<DIV class="a">t<P>x</P></DIV>')).toBe('<div class="a"><span>t</span><p>x</p></div>');
    const picture = '<p>a<picture><source srcset="x"><img src="y"></picture>b</p>';
    expect(wrapBlockParentText(picture)).toBe(picture);
    const pre = '<pre><code>a\nb</code></pre>';
    expect(wrapBlockParentText(pre)).toBe(pre);
  });

  it('does not wrap text directly in a raw <pre>', () => {
    const html = '<pre>raw<div>x</div></pre>';
    expect(wrapBlockParentText(html)).toBe(html);
  });

  it('returns the original string when parsed but nothing needs wrapping', () => {
    for (const html of ["<div>  <p>a</p>  </div>", '<ul><li>a</li></ul><p>b</p>', 'top<p>a</p><p>b</p>', '<li>bare</li>']) {
      expect(wrapBlockParentText(html)).toBe(html);
    }
  });

  it('still parses a bare <li> fragment that holds a nested list', () => {
    expect(wrapBlockParentText('<li>t<ul><li>c</li></ul></li>')).toBe('<li><span>t</span><ul><li>c</li></ul></li>');
  });
});

describe('wrapBlockParentText keeps a unit\'s own text and inline diff', () => {
  const base = '<ul><li>上がり方: README の画像（<code>docs/images/</code> の gif と png）<ul><li>子</li></ul></li></ul>';
  const head =
    '<ul><li>上がり方: README の画像（<code>docs/images/</code> の gif と png）。さらに文を足す<ul><li>子</li></ul></li></ul>';

  it('gives unitOwnText the same text and segments', () => {
    const plain = unitOwnText(root(head).querySelector('li')!);
    const wrapped = unitOwnText(root(wrapBlockParentText(head)).querySelector('li')!);
    expect(wrapped.text).toBe(plain.text);
    expect(wrapped.segments.map((s) => [s.node.data, s.start, s.end])).toEqual(
      plain.segments.map((s) => [s.node.data, s.start, s.end]),
    );
  });

  it('gives pairedInlineRanges the same ranges', () => {
    const run = (b: string, h: string) => {
      const r = pairedInlineRanges(root(b).querySelector('li')!, root(h).querySelector('li')!);
      return r && { removed: r.removed.map((x) => x.toString()), added: r.added.map((x) => x.toString()) };
    };
    const plain = run(base, head);
    expect(plain?.added.length).toBeGreaterThan(0);
    expect(run(wrapBlockParentText(base), wrapBlockParentText(head))).toEqual(plain);
  });
});
