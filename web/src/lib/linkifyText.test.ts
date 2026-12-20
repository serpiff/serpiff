import { describe, expect, it } from 'vitest';

import { splitTextLinks } from './linkifyText';

const links = (s: string) => splitTextLinks(s).flatMap((p) => (p.kind === 'link' ? [p.text] : []));

describe('splitTextLinks', () => {
  it('cuts at the first non-ASCII character', () => {
    expect(links('https://example.com/a。次の文')).toEqual(['https://example.com/a']);
    expect(links('見て https://example.com/a、それと')).toEqual(['https://example.com/a']);
    expect(links('「https://example.com/a」')).toEqual(['https://example.com/a']);
    expect(links('https://example.com/aです')).toEqual(['https://example.com/a']);
    expect(links('https://example.com/a）')).toEqual(['https://example.com/a']);
    expect(links('https://ja.wikipedia.org/wiki/日本')).toEqual(['https://ja.wikipedia.org/wiki/']);
  });

  it('drops trailing punctuation and unmatched brackets', () => {
    expect(links('https://example.com/a.')).toEqual(['https://example.com/a']);
    expect(links('(https://example.com/a)')).toEqual(['https://example.com/a']);
    expect(links('"https://x.com/a"')).toEqual(['https://x.com/a']);
    expect(links('[参考 https://x.com/a]')).toEqual(['https://x.com/a']);
    expect(links('https://en.wikipedia.org/wiki/Foo_(bar)')).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)']);
    expect(links('https://en.wikipedia.org/wiki/Foo_(bar).')).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)']);
  });

  it('does not link what is not an http(s) URL with a host', () => {
    expect(links('www.example.com')).toEqual([]);
    expect(links('foohttps://x.com')).toEqual([]);
    expect(links('https://')).toEqual([]);
    expect(links('ftp://x.com')).toEqual([]);
  });

  it('keeps every character, newlines included', () => {
    const s = 'a\n\nhttps://x.com/a\n  b https://y.com. c\n';
    const parts = splitTextLinks(s);
    expect(parts.map((p) => p.text).join('')).toBe(s);
    expect(links(s)).toEqual(['https://x.com/a', 'https://y.com']);
  });

  it('is case-insensitive on the scheme and finds several links', () => {
    expect(links('HTTP://A.com/x and https://b.com/y')).toEqual(['HTTP://A.com/x', 'https://b.com/y']);
  });

  it('does not link a URL with a backslash', () => {
    expect(links('https://a.com\\evil.com/x')).toEqual([]);
    expect(links('https://a.com%5Cevil.com')).toEqual([]);
    expect(links('https://a.com%5cevil.com')).toEqual([]);
  });

  it.each([
    ['**https://x.com**', 'https://x.com'],
    ['~~https://x.com~~', 'https://x.com'],
    ['https://x.com/a:', 'https://x.com/a'],
    ['https://x.com/a;', 'https://x.com/a'],
    ['https://x.com/a!?', 'https://x.com/a'],
    ["'https://x.com/a'", 'https://x.com/a'],
    ['https://x.com<b', 'https://x.com'],
    ['[docs](https://a.com)', 'https://a.com'],
    ['(https://a.com/x))', 'https://a.com/x'],
    ['https://a.com/(x))', 'https://a.com/(x)'],
    ['😀https://a.com/x😀', 'https://a.com/x'],
    ['https://a.com/a[1]', 'https://a.com/a[1]'],
  ])('cuts %s to %s', (input, expected) => {
    expect(links(input)).toEqual([expected]);
  });

  it('is fast on bad input', () => {
    const t = performance.now();
    splitTextLinks(`https://x.com/${')'.repeat(200000)}`);
    splitTextLinks(')'.repeat(200000));
    splitTextLinks('ahttps://'.repeat(30000));
    splitTextLinks('https://'.repeat(30000));
    expect(performance.now() - t).toBeLessThan(1500);
  });
});
