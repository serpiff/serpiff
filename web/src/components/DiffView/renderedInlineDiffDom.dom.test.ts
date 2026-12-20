// @vitest-environment happy-dom
//
// docs/design.md §19 "語単位の差分" (#88): a drawn unit's own text and the
// `Range`s of its changed words (happy-dom has no `CSS.highlights`, and this
// module doesn't need it — `RenderedDiff.tsx` registers the ranges).

import { describe, expect, it } from 'vitest';

import { ImageChars, pairedCodeLineRanges, pairedInlineRanges, rangesOverSegments, unitOwnImages, unitOwnText } from './renderedInlineDiffDom';

function el(html: string): HTMLElement {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div.firstElementChild as HTMLElement;
}

const texts = (ranges: Range[]) => ranges.map((r) => r.toString());

describe('unitOwnText', () => {
  it('joins the text nodes of a paragraph, markup and all', () => {
    expect(unitOwnText(el('<p>see <a href="x">the <b>docs</b></a> now</p>')).text).toBe('see the docs now');
  });

  it('leaves a nested list item out of its parent item', () => {
    const li = el('<ul><li>parent<ul><li>child</li></ul></li></ul>').querySelector('li')!;
    expect(unitOwnText(li).text).toBe('parent');
  });

  it('keeps table cells apart and skips the structural whitespace', () => {
    const tr = el('<table><tbody>\n<tr>\n<td>foo</td><td>bar</td></tr>\n</tbody></table>').querySelector('tr')!;
    expect(unitOwnText(tr).text).toBe('foo\nbar');
  });
});

describe('unitOwnText separators', () => {
  it('keeps the paragraphs of a loose list item apart', () => {
    const li = el('<ul><li>\n<p>a</p>\n<p>b</p>\n</li></ul>').querySelector('li')!;
    const words = unitOwnText(li).text.split(/\s+/).filter(Boolean);
    expect(words).toEqual(['a', 'b']);
  });

  it('keeps the cells of a header row apart', () => {
    const tr = el('<table><thead><tr><th>Plan</th><th>Price</th></tr></thead></table>').querySelector('tr')!;
    expect(unitOwnText(tr).text).toBe('Plan\nPrice');
  });

  it('keeps a table inside an item apart from the item text', () => {
    const li = el('<ul><li>text<table><tr><td>x</td><td>y</td></tr></table></li></ul>').querySelector('li')!;
    expect(unitOwnText(li).text.split(/\s+/)).toEqual(['text', 'x', 'y']);
  });

  it('reads a merged list item (data-merged-*) the same', () => {
    const li = el('<ul><li data-merged-left="0" data-merged-right="1">one<ul><li data-merged-right="2">child</li></ul></li></ul>').querySelector('li')!;
    expect(unitOwnText(li).text).toBe('one');
  });
});

describe('rangesOverSegments', () => {
  it('makes one range per text node a changed range touches', () => {
    const p = el('<p>alpha <b>beta</b> gamma</p>');
    const u = unitOwnText(p);
    const at = u.text.indexOf('ha be');
    expect(texts(rangesOverSegments(u.segments, [{ start: at, end: at + 5 }]))).toEqual(['ha ', 'be']);
  });

  it('does not paint a nested unit that a range spans', () => {
    const li = el('<ul><li>one <ul><li>nested</li></ul> two</li></ul>').querySelector('li')!;
    const u = unitOwnText(li);
    expect(u.text).toBe('one  two');
    expect(texts(rangesOverSegments(u.segments, [{ start: 0, end: u.text.length }]))).toEqual(['one ', ' two']);
  });
});

describe('pairedInlineRanges', () => {
  it('returns the changed words of each side as live ranges', () => {
    const a = el('<p>The <em>quick</em> brown fox jumps</p>');
    const b = el('<p>The <em>quick</em> red fox jumps</p>');
    const r = pairedInlineRanges(a, b)!;
    expect(texts(r.removed)).toEqual(['brown']);
    expect(texts(r.added)).toEqual(['red']);
  });

  it('is null for an image-only unit that differs, and unrelated text', () => {
    expect(pairedInlineRanges(el('<p><img src="a.png"></p>'), el('<p><img src="b.png"></p>'))).toBeNull();
    expect(pairedInlineRanges(el('<p>completely different</p>'), el('<p>nothing shared here</p>'))).toBeNull();
  });
});

const srcs = (els: Element[]) => els.map((e) => e.getAttribute('src'));
const img = (src: string, extra = '') => `<img src="${src}"${extra}>`;

describe('image marks (#649)', () => {
  it('stands an image for one character and gives the same key the same one on both sides', () => {
    const chars = new ImageChars();
    const a = unitOwnText(el(`<p>see ${img('a.png')} now</p>`), chars);
    const b = unitOwnText(el(`<p>see ${img('a.png')} now</p>`), chars);
    expect(a.text).toBe(b.text);
    expect(a.text.codePointAt(4)).toBe(0xf0000);
    expect(a.images).toHaveLength(1);
    expect(a.images[0].end - a.images[0].start).toBe(2);
  });

  it('marks only the image added in the middle of a paragraph', () => {
    const r = pairedInlineRanges(
      el(`<p>The quick brown fox jumps over ${img('a.png')} the lazy dog</p>`),
      el(`<p>The quick brown fox jumps over ${img('a.png')} ${img('b.png')} the lazy dog</p>`),
    )!;
    expect(srcs(r.removedImages)).toEqual([]);
    expect(srcs(r.addedImages)).toEqual(['b.png']);
    expect(texts(r.added).join('')).not.toMatch(/[\u{f0000}-\u{f0010}]/u);
  });

  it('marks the removed image on the base side', () => {
    const r = pairedInlineRanges(
      el(`<p>The quick brown fox ${img('a.png')} jumps over the lazy dog</p>`),
      el('<p>The quick brown fox jumps over the lazy dog</p>'),
    )!;
    expect(srcs(r.removedImages)).toEqual(['a.png']);
    expect(r.addedImages).toEqual([]);
  });

  it('marks both images of a swapped one, in a paragraph with text', () => {
    const r = pairedInlineRanges(
      el(`<p>Logo: ${img('a.png')} is the mark we use across the whole product line</p>`),
      el(`<p>Logo: ${img('b.png')} is the mark we use across the whole product line</p>`),
    )!;
    expect(srcs(r.removedImages)).toEqual(['a.png']);
    expect(srcs(r.addedImages)).toEqual(['b.png']);
  });

  it('marks the one changed badge of a row of space-separated images', () => {
    const r = pairedInlineRanges(
      el(`<p>${img('1.svg')} ${img('2.svg')} ${img('3.svg')} ${img('4.svg')}</p>`),
      el(`<p>${img('1.svg')} ${img('2.svg')} ${img('9.svg')} ${img('4.svg')}</p>`),
    )!;
    expect(srcs(r.removedImages)).toEqual(['3.svg']);
    expect(srcs(r.addedImages)).toEqual(['9.svg']);
  });

  it('pairs an alt-only change and frames both images (#302); null for an image-only paragraph that differs', () => {
    const r = pairedInlineRanges(el(`<p>text ${img('a.png', ' alt="x"')}</p>`), el(`<p>text ${img('a.png', ' alt="y"')}</p>`))!;
    expect(r.removed).toEqual([]);
    expect(r.added).toEqual([]);
    expect(r.removedImages.map((e) => e.getAttribute('alt'))).toEqual(['x']);
    expect(r.addedImages.map((e) => e.getAttribute('alt'))).toEqual(['y']);
    expect(pairedInlineRanges(el(`<p>${img('a.png')}</p>`), el(`<p>${img('b.png')}</p>`))).toBeNull();
  });

  it('keys a repo image by its repo path, not by its blob URL', () => {
    const r = pairedInlineRanges(
      el(`<p>some words here and ${img('/blob/base/a.png', ' data-serpiff-repo-path="a.png"')} more words</p>`),
      el(`<p>some words here and ${img('/blob/head/a.png', ' data-serpiff-repo-path="a.png"')} more words!</p>`),
    )!;
    expect(r.removedImages).toEqual([]);
    expect(r.addedImages).toEqual([]);
  });

  it('compares a placeholder with the image it replaced by their key', () => {
    const placeholder = '<span data-serpiff-image-key="a.png" role="img"><svg></svg><span data-label="x"></span></span>';
    const base = el(`<p>some words here and ${img('/blob/base/a.png', ' data-serpiff-repo-path="a.png"')} more words</p>`);
    const head = el(`<p>some words here and ${placeholder} more words, changed</p>`);
    const r = pairedInlineRanges(base, head)!;
    expect(r.removedImages).toEqual([]);
    expect(r.addedImages).toEqual([]);
    const r2 = pairedInlineRanges(base, el(`<p>some words here and <span data-serpiff-image-key="b.png"></span> more words</p>`))!;
    expect(srcs(r2.removedImages)).toEqual(['/blob/base/a.png']);
    expect(r2.addedImages).toHaveLength(1);
  });

  it('leaves a nested item\'s images out of the parent item', () => {
    const li = el(`<ul><li>parent ${img('p.png')}<ul><li>child ${img('c.png')}</li></ul></li></ul>`).querySelector('li')!;
    expect(srcs(unitOwnImages(li))).toEqual(['p.png']);
    expect(unitOwnText(li).text.split(/\s+/)).toHaveLength(2);
  });

  it('puts the images of table cells apart', () => {
    const tr = el(`<table><tbody><tr><td>${img('a.png')}</td><td>${img('b.png')}</td></tr></tbody></table>`).querySelector('tr')!;
    expect(srcs(unitOwnImages(tr))).toEqual(['a.png', 'b.png']);
    const chars = unitOwnText(tr).text;
    expect(chars).toHaveLength(5);
    expect(chars[2]).toBe('\n');
  });
});

const FORMATS_PLAIN = 'see the docs now please';

describe('format keys (#302)', () => {
  const keyAt = (html: string, text: string) => {
    const u = unitOwnText(el(html));
    return u.formats[u.text.indexOf(text)];
  };

  it('has one key per UTF-16 unit of the text, an image\'s two units alike', () => {
    const u = unitOwnText(el(`<p>a ${img('a.png', ' alt="x"')} b</p>`));
    expect(u.formats).toHaveLength(u.text.length);
    const at = u.text.indexOf(String.fromCodePoint(0xf0000));
    expect(u.formats[at]).toBe(u.formats[at + 1]);
    expect(u.formats[at]).toContain('img:');
    expect(u.formats[0]).toBe('');
  });

  it('lists the formatting ancestors outermost first, up to but not including the unit', () => {
    expect(keyAt('<p>x <em>y <strong>z</strong></em></p>', 'z')).toBe(JSON.stringify(['em', 'strong']));
    expect(keyAt('<p>x <em>y</em></p>', 'x')).toBe('');
    // The unit itself is not part of the key, nor is what is above it (a p inside a b).
    expect(unitOwnText(el('<b><p>x</p></b>').firstElementChild!).formats[0]).toBe('');
  });

  it('ignores other elements: an attribute-less span, the block itself', () => {
    expect(keyAt('<p><span>x</span> y</p>', 'x')).toBe('');
    expect(keyAt('<table><tr><td>x</td></tr></table>', 'x')).toBe('');
  });

  it('gives a separator an empty key', () => {
    const u = unitOwnText(el('<table><tr><td><b>a</b></td><td><b>b</b></td></tr></table>').querySelector('tr')!);
    expect(u.text).toBe('a\nb');
    expect(u.formats[1]).toBe('');
  });

  it('keeps an external href and a repo link key apart', () => {
    expect(keyAt('<p><a href="x">a</a></p>', 'a')).toBe(JSON.stringify(['a href:x']));
    expect(keyAt('<p><a href="/blob/s/x" data-serpiff-link-key="x">a</a></p>', 'a')).toBe(JSON.stringify(['a repo:x']));
    expect(keyAt('<p><a href="repo:x">a</a></p>', 'a')).not.toBe(keyAt('<p><a href="/b" data-serpiff-link-key="x">a</a></p>', 'a'));
  });

  it('takes a placeholder\'s alt and title from the data attributes, not the label', () => {
    const ph = (alt: string, label = 'shown') =>
      `<p><span data-serpiff-image-key="a.png" data-serpiff-image-alt="${alt}" data-serpiff-image-title="t" aria-label="${label}"></span></p>`;
    const c = String.fromCodePoint(0xf0000);
    expect(JSON.parse(JSON.parse(keyAt(ph('x'), c)!)[0].slice(4))).toEqual(['x', 't']);
    expect(keyAt(ph('x'), c)).not.toBe(keyAt(ph('y'), c));
    expect(keyAt(ph('x', 'a'), c)).toBe(keyAt(ph('x', 'b'), c));
  });

  it('gives a checkbox a character and a key by its checked state', () => {
    const li = (box: string) => el(`<ul><li>${box} task words</li></ul>`).querySelector('li')!;
    const off = unitOwnText(li('<input type="checkbox" disabled>'));
    const on = unitOwnText(li('<input type="checkbox" disabled checked>'));
    expect(off.images).toHaveLength(1);
    expect(off.text).toBe(on.text);
    expect(off.text).toHaveLength(2 + ' task words'.length);
    expect(off.formats[0]).not.toBe(on.formats[0]);
    expect(off.formats[0]).toBe(off.formats[1]);
  });

  it('leaves a nested item\'s checkbox out of the parent item', () => {
    const li = el('<ul><li>parent<ul><li><input type="checkbox"> child</li></ul></li></ul>').querySelector('li')!;
    expect(unitOwnText(li).images).toEqual([]);
    expect(unitOwnText(li).text).toBe('parent');
  });
});

describe('pairedInlineRanges: formatting (#302)', () => {
  const p = (html: string) => el(`<p>${html}</p>`);

  it('marks only the word made bold', () => {
    const r = pairedInlineRanges(p(FORMATS_PLAIN), p('see the <strong>docs</strong> now please'))!;
    expect(texts(r.removed)).toEqual(['docs']);
    expect(texts(r.added)).toEqual(['docs']);
  });

  it('marks the word whose code span was removed', () => {
    const r = pairedInlineRanges(p('see the <code>docs</code> now please'), p(FORMATS_PLAIN))!;
    expect(texts(r.removed)).toEqual(['docs']);
    expect(texts(r.added)).toEqual(['docs']);
  });

  it('marks only the link text when the (external) target differs', () => {
    const r = pairedInlineRanges(p('see <a href="https://a.example/">the docs</a> now please'), p('see <a href="https://b.example/">the docs</a> now please'))!;
    expect(texts(r.removed)).toEqual(['the docs']);
    expect(texts(r.added)).toEqual(['the docs']);
  });

  it('treats a repo link with the same link key as the same target even when the rewritten href differs (sha)', () => {
    const link = (sha: string, key: string) => `see <a href="/blob/${sha}/x.md" data-serpiff-link-key="${key}">the docs</a> now please`;
    const same = pairedInlineRanges(p(link('aaa', 'x.md')), p(link('bbb', 'x.md')))!;
    expect(same).toEqual({ removed: [], added: [], removedImages: [], addedImages: [] });
    const other = pairedInlineRanges(p(link('aaa', 'x.md')), p(link('bbb', 'y.md')))!;
    expect(texts(other.removed)).toEqual(['the docs']);
    expect(texts(other.added)).toEqual(['the docs']);
  });

  it('does not count an attribute-less span around one side\'s text', () => {
    const r = pairedInlineRanges(p(FORMATS_PLAIN), p('<span>see the docs now please</span>'))!;
    expect(r.removed).toEqual([]);
    expect(r.added).toEqual([]);
  });

  it('is a pair with no range for a rewrap only (not null)', () => {
    const r = pairedInlineRanges(p('see the docs\nnow please'), p('see the docs now\nplease'))!;
    expect(r).not.toBeNull();
    expect(r.removed).toEqual([]);
    expect(r.added).toEqual([]);
  });

  it('marks all of a paragraph that is one link when only the target differs', () => {
    const r = pairedInlineRanges(p('<a href="https://a.example/">see the docs now</a>'), p('<a href="https://b.example/">see the docs now</a>'))!;
    expect(texts(r.removed)).toEqual(['see the docs now']);
    expect(texts(r.added)).toEqual(['see the docs now']);
  });

  it('marks a changed word and, apart from it, a link target change', () => {
    const r = pairedInlineRanges(
      p('the <a href="https://a.example/">quick</a> brown fox jumps'),
      p('the <a href="https://b.example/">quick</a> red fox jumps'),
    )!;
    expect(texts(r.removed)).toEqual(['quick', ' brown']);
    // (one range across the two text nodes, `quick brown`)
    expect(texts(r.added)).toEqual(['quick', ' red']);
  });

  it('frames both images and marks no text when only the alt differs', () => {
    const r = pairedInlineRanges(p(`some words here ${img('a.png', ' alt="x"')} more`), p(`some words here ${img('a.png', ' alt="y"')} more`))!;
    expect(r.removed).toEqual([]);
    expect(r.added).toEqual([]);
    expect(r.removedImages).toHaveLength(1);
    expect(r.addedImages).toHaveLength(1);
  });

  it('frames both images when only the title differs', () => {
    const r = pairedInlineRanges(p(`some words here ${img('a.png', ' title="x"')} more`), p(`some words here ${img('a.png', ' title="y"')} more`))!;
    expect(r.removedImages).toHaveLength(1);
    expect(r.addedImages).toHaveLength(1);
  });

  it('marks a table row whose cell changed format', () => {
    const tr = (cell: string) => el(`<table><tbody><tr><td>same</td><td>${cell}</td></tr></tbody></table>`).querySelector('tr')!;
    const r = pairedInlineRanges(tr('see the docs now'), tr('see the <em>docs</em> now'))!;
    expect(texts(r.removed)).toEqual(['docs']);
    expect(texts(r.added)).toEqual(['docs']);
  });

  it('does not count the formatting of a nested list item\'s text', () => {
    const li = (nested: string) => el(`<ul><li>parent text here<ul><li>${nested}</li></ul></li></ul>`).querySelector('li')!;
    const r = pairedInlineRanges(li('child words'), li('<b>child</b> words'))!;
    expect(r.removed).toEqual([]);
    expect(r.added).toEqual([]);
  });
});

describe('pairedInlineRanges: checkboxes, placeholders, links (#302)', () => {
  const p = (html: string) => el(`<p>${html}</p>`);
  const li = (html: string) => el(`<ul><li>${html}</li></ul>`).querySelector('li')!;
  const box = (checked: boolean) => `<input type="checkbox" disabled${checked ? ' checked' : ''}>`;
  const ph = (alt: string, title = '') =>
    `<span data-serpiff-image-key="a.png" data-serpiff-image-alt="${alt}" data-serpiff-image-title="${title}" aria-label="label"></span>`;

  it('frames both checkboxes of an item that only goes from [ ] to [x]', () => {
    const r = pairedInlineRanges(li(`${box(false)} write the docs now`), li(`${box(true)} write the docs now`))!;
    expect(r.removed).toEqual([]);
    expect(r.added).toEqual([]);
    expect(r.removedImages.map((e) => e.hasAttribute('checked'))).toEqual([false]);
    expect(r.addedImages.map((e) => e.hasAttribute('checked'))).toEqual([true]);
  });

  it('frames nothing for an unchanged checkbox', () => {
    const r = pairedInlineRanges(li(`${box(true)} write the docs now`), li(`${box(true)} write the docs later`))!;
    expect(r.removedImages).toEqual([]);
    expect(r.addedImages).toEqual([]);
  });

  it('frames nothing for an image without alt and the placeholder of the same image', () => {
    const base = p(`some words here ${img('/blob/b/a.png', ' data-serpiff-repo-path="a.png"')} more`);
    const head = p(`some words here ${ph('')} more`);
    const r = pairedInlineRanges(base, head)!;
    expect(r.removedImages).toEqual([]);
    expect(r.addedImages).toEqual([]);
    const withAlt = pairedInlineRanges(
      p(`some words here ${img('/blob/b/a.png', ' data-serpiff-repo-path="a.png" alt="x" title="t"')} more`),
      p(`some words here ${ph('x', 't')} more`),
    )!;
    expect(withAlt.removedImages).toEqual([]);
  });

  it('frames two placeholders of one image whose alt differs, and not when it is the same', () => {
    const r = pairedInlineRanges(p(`some words here ${ph('x')} more`), p(`some words here ${ph('y')} more`))!;
    expect(r.removedImages).toHaveLength(1);
    expect(r.addedImages).toHaveLength(1);
    const same = pairedInlineRanges(p(`some words here ${ph('x')} more`), p(`some words here ${ph('x')} more`))!;
    expect(same.removedImages).toEqual([]);
  });

  it('marks the text of a link that was unwrapped on one side', () => {
    const r = pairedInlineRanges(p('see <a href="https://a.example/">the docs</a> now please'), p('see the docs now please'))!;
    expect(texts(r.removed)).toEqual(['the docs']);
    expect(texts(r.added)).toEqual(['the docs']);
  });

  it('frames the images of a badge whose link target alone changed (the image has no text to range)', () => {
    const badge = (href: string) => p(`<a href="${href}">${img('b.svg', ' alt="build"')}</a> status of the build`);
    const r = pairedInlineRanges(badge('https://a.example/'), badge('https://b.example/'))!;
    expect(r.removed).toEqual([]);
    expect(r.added).toEqual([]);
    expect(r.removedImages).toHaveLength(1);
    expect(r.addedImages).toHaveLength(1);
  });

  it('is null for a text out of range, without comparing', () => {
    const long = (t: string) => p(`${t} `.repeat(2100));
    expect(pairedInlineRanges(long('ab'), long('ab'))).toBeNull();
  });

  it('pairs up to 4095 units and not 4096', () => {
    const text = (n: number) => 'a'.repeat(n - 1) + ' ';
    // (a word of n-1 letters and a space: n units, which must stay under the limit)
    const ok = pairedInlineRanges(p(`${text(4094)}x`), p(`${text(4094)}x`))!; // 4095 units
    expect(ok).toEqual({ removed: [], added: [], removedImages: [], addedImages: [] });
    expect(pairedInlineRanges(p(`${text(4095)}x`), p(`${text(4095)}x`))).toBeNull(); // 4096 units
  });
});

describe('pairedCodeLineRanges', () => {
  it('marks the changed tokens of two code lines by raw\'s line rule', () => {
    const base = el('<div data-line="3"><span>const </span><span>foo</span><span> = 1;</span></div>');
    const head = el('<div data-line="3"><span>const </span><span>bar</span><span> = 1;</span></div>');
    const r = pairedCodeLineRanges(base, head)!;
    expect(texts(r.removed)).toEqual(['foo']);
    expect(texts(r.added)).toEqual(['bar']);
  });

  it('is null for dissimilar lines', () => {
    expect(pairedCodeLineRanges(el('<div>aaaa bbbb</div>'), el('<div>xxxx yyyy zzzz</div>'))).toBeNull();
  });

  it('is null when the lines are drawn the same', () => {
    expect(pairedCodeLineRanges(el('<div>same text</div>'), el('<div>same text</div>'))).toBeNull();
  });

  it('cuts the ranges around a search match', () => {
    const base = el('<div data-line="3">const <mark>foo</mark> = 1;</div>');
    const head = el('<div data-line="3">const bar = 1;</div>');
    const r = pairedCodeLineRanges(base, head)!;
    expect(texts(r.removed)).toEqual([]);
    expect(texts(r.added)).toEqual(['bar']);
  });

  it('builds fresh ranges over the replaced children of a line (the onRendered re-measure itself needs a real browser)', () => {
    const base = el('<div data-line="3">const foo = 1;</div>');
    const head = el('<div data-line="3">const bar = 1;</div>');
    const first = pairedCodeLineRanges(base, head)!;
    base.innerHTML = '<span>const </span><span>foo</span><span> = 1;</span>';
    expect(first.removed).toHaveLength(1);
    // A re-measure over the new text nodes draws them again.
    expect(texts(pairedCodeLineRanges(base, head)!.removed)).toEqual(['foo']);
  });
});
