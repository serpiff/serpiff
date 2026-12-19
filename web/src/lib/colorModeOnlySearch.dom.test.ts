// @vitest-environment happy-dom
//
// Search offsets vs. the drawn DOM for blocks that `dropColorModeOnly` thins
// (#188): the text search counts must equal the text of what is drawn.

import { describe, expect, it } from 'vitest';

import type { MarkdownSegment, RenderedBlock } from '../api/types';
import { dropColorModeOnly } from './colorModeOnly';
import { unitTextIndex } from './renderedMerge';
import { compileSearch, searchCommentSegments, themedExtractHtmlText } from './search';

const HTML = '<p>aaa <a href="https://e.com/#gh-dark-mode-only">dark</a> bbb</p>';

function drawnText(html: string, theme: 'light' | 'dark'): string {
  const t = document.createElement('template');
  t.innerHTML = dropColorModeOnly(html, theme);
  return t.content.textContent ?? '';
}

function find(query: string, theme: 'light' | 'dark') {
  const compiled = compileSearch({ query, regex: false, caseSensitive: true });
  if (compiled.type !== 'ok') throw new Error('compile');
  const seg: MarkdownSegment = { type: 'html', html: HTML };
  return searchCommentSegments([seg], compiled, themedExtractHtmlText(theme));
}

describe('search text under dropColorModeOnly', () => {
  it('offsets of a match after a removed link equal the drawn DOM positions', () => {
    const [m] = find('bbb', 'light');
    expect(drawnText(HTML, 'light').slice(m!.start, m!.end)).toBe('bbb');
  });

  it('does not match the removed text, and does in the other theme', () => {
    expect(find('dark', 'light')).toHaveLength(0);
    const [m] = find('dark', 'dark');
    expect(drawnText(HTML, 'dark').slice(m!.start, m!.end)).toBe('dark');
  });

  it('the match set changes when the theme flips', () => {
    expect(find('bbb', 'light')[0]!.start).not.toBe(find('bbb', 'dark')[0]!.start);
  });

  it('unitTextIndex counts per theme', () => {
    const block: RenderedBlock = {
      type: 'html',
      html: '<ul><li><a href="x#gh-dark-mode-only">gone</a>kept</li></ul>',
      start_line: 1,
      end_line: 1,
      units: [],
    };
    expect(unitTextIndex(block, 'li', 'light')).toEqual([{ unit: 0, start: 0, end: 4, local: 0 }]);
    expect(unitTextIndex(block, 'li', 'dark')).toEqual([
      { unit: 0, start: 0, end: 4, local: 0 },
      { unit: 0, start: 4, end: 8, local: 4 },
    ]);
  });
});

describe('caches split by theme', () => {
  it('searchCommentSegments and searchRenderedRowsCached change with the theme (light, dark, light)', async () => {
    const { searchRenderedRowsCached } = await import('./search');
    const compiled = compileSearch({ query: 'dark', regex: false, caseSensitive: true });
    if (compiled.type !== 'ok') throw new Error('compile');
    const seg: MarkdownSegment = { type: 'html', html: HTML };
    const block: RenderedBlock = { type: 'html', html: HTML, start_line: 1, end_line: 1, units: [] };
    const rows = [{ base: null, head: block, status: 'added', added: 1, removed: 0 }] as never;
    const counts = (theme: 'light' | 'dark') => [
      searchCommentSegments([seg], compiled, themedExtractHtmlText(theme)).length,
      searchRenderedRowsCached(rows, compiled, themedExtractHtmlText(theme)).length,
    ];
    expect(counts('light')).toEqual([0, 0]);
    expect(counts('dark')).toEqual([1, 1]);
    expect(counts('light')).toEqual([0, 0]);
  });
});
