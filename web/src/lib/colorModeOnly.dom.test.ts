// @vitest-environment happy-dom
//
// DOM tests for `dropColorModeOnly` (docs/design.md §7 "テーマ" → "Markdown の
// `#gh-dark-mode-only` / `#gh-light-mode-only`", #188).

import { describe, expect, it } from 'vitest';

import { dropColorModeOnly } from './colorModeOnly';

const PAIR = '<p><img src="d.png#gh-dark-mode-only" alt="d"><img src="l.png#gh-light-mode-only" alt="l"></p>';

describe('dropColorModeOnly', () => {
  it('keeps only the light image in light', () => {
    const out = dropColorModeOnly(PAIR, 'light');
    expect(out).toContain('l.png#gh-light-mode-only');
    expect(out).not.toContain('d.png');
  });

  it('keeps only the dark image in dark', () => {
    const out = dropColorModeOnly(PAIR, 'dark');
    expect(out).toContain('d.png#gh-dark-mode-only');
    expect(out).not.toContain('l.png');
  });

  it('matches by suffix: a query before the fragment counts', () => {
    expect(dropColorModeOnly('<img src="a.png?x=1#gh-dark-mode-only">', 'light')).not.toContain('<img');
  });

  it('does not match a longer fragment or a mark in the middle', () => {
    const a = '<img src="a.png#gh-dark-mode-only-x">';
    const b = '<img src="a.png#gh-dark-mode-only?x=1">';
    expect(dropColorModeOnly(a, 'light')).toBe(a);
    expect(dropColorModeOnly(b, 'light')).toBe(b);
  });

  it('is case-sensitive', () => {
    const html = '<img src="a.png#GH-DARK-MODE-ONLY">';
    expect(dropColorModeOnly(html, 'light')).toBe(html);
  });

  it('keeps an image inside a link', () => {
    const html = '<a href="https://example.com/"><img src="a.png#gh-dark-mode-only"></a>';
    expect(dropColorModeOnly(html, 'light')).toBe(html);
  });

  it('removes an <a href> with the mark together with its contents', () => {
    const html = '<p>x <a href="https://e.com/#gh-dark-mode-only">text <img src="in.png"></a> y</p>';
    const out = dropColorModeOnly(html, 'light');
    expect(out).toBe('<p>x  y</p>');
    expect(dropColorModeOnly(html, 'dark')).toBe(html);
  });

  it('returns the same string when there is no -mode-only', () => {
    const html = '<p>hello <img src="a.png"></p>';
    expect(dropColorModeOnly(html, 'dark')).toBe(html);
  });

  it('returns the same string when the mark is only in text', () => {
    const html = '<p>use #gh-dark-mode-only in a URL <code>a.png#gh-dark-mode-only</code></p>';
    expect(dropColorModeOnly(html, 'light')).toBe(html);
  });

  it('preserves leading whitespace', () => {
    const out = dropColorModeOnly('\n\n<img src="a.png#gh-dark-mode-only"><b>k</b>', 'light');
    expect(out.startsWith('\n\n')).toBe(true);
    expect(out).toContain('<b>k</b>');
  });
});

describe('dropColorModeOnly (picture, srcset, light mark)', () => {
  it('keeps an image inside a <picture>', () => {
    const html = '<picture><source srcset="d.png"><img src="a.png#gh-dark-mode-only"></picture>';
    expect(dropColorModeOnly(html, 'light')).toBe(html);
  });

  it('does not look at srcset or <source>', () => {
    const html = '<picture><source srcset="d.png#gh-dark-mode-only"><img srcset="x.png#gh-dark-mode-only" src="a.png"></picture>';
    expect(dropColorModeOnly(html, 'light')).toBe(html);
  });

  it('keeps a #gh-light-mode-only link in light and drops it in dark', () => {
    const html = '<p><a href="https://e.com/#gh-light-mode-only">t</a></p>';
    expect(dropColorModeOnly(html, 'light')).toBe(html);
    expect(dropColorModeOnly(html, 'dark')).toBe('<p></p>');
  });
});
