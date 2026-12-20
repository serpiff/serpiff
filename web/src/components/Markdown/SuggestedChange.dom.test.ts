// @vitest-environment happy-dom
//
// `Markdown`'s suggestion segment (Issue #375, docs/design.md §16 "Suggested
// changes"): which segments become a `SuggestedChange`, and its rows. Plain
// `createRoot` + `createElement` like `Markdown.dom.test.ts` (this file is
// `.dom.test.ts` for `vite.config.ts`'s `test.include`). Shiki's worker isn't
// available here, so code renders through `ShikiCode`'s plain-text fallback.

import { afterEach, describe, expect, it } from 'vitest';

import type { RenderedMarkdown } from '../../api/types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
type Root = import('react-dom/client').Root;
const { Markdown } = await import('./Markdown');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
});

const code = (text: string, start_line = 2, end_line = 5) => ({ type: 'code' as const, lang: 'suggestion', text, start_line, end_line });
const rendered: RenderedMarkdown = { segments: [{ type: 'html', html: '<p>try this</p>' }, code('new a\nnew b')] };

function mount(
  suggestion?: Parameters<typeof Markdown>[0]['suggestion'],
  doc: RenderedMarkdown = rendered,
  searchMatchesBySegment?: Map<number, { start: number; end: number; current: boolean }[]>,
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(createElement(Markdown, { rendered: doc, theme: 'light', suggestion, searchMatchesBySegment }));
  });
  return container;
}

/** The `-` / `+` rows only (not the `rows` wrapper around them). */
function rowTexts(el: HTMLElement): (string | null)[] {
  return [...el.querySelectorAll('div')].filter((d) => /(^|_)row(_|$)/.test(d.className)).map((d) => d.textContent);
}

describe('Markdown suggestion segment', () => {
  it('draws - / + rows numbered from the range start', () => {
    const el = mount({ lang: 'ts', original: { startLine: 10, lines: ['old a', 'old b'] }, outdated: false });
    expect(el.textContent).toContain('Suggested change');
    expect(el.textContent).not.toContain('Original lines unavailable');
    expect(rowTexts(el)).toEqual(['10-old a', '11-old b', '10+new a', '11+new b']);
  });

  it('numbers a left-side original the same way', () => {
    const el = mount({ lang: null, original: { startLine: 4, lines: ['gone'] }, outdated: false });
    expect(rowTexts(el)[0]).toBe('4-gone');
  });

  it('shows only the + side, unnumbered, when the original is unavailable', () => {
    const el = mount({ lang: 'ts', original: null, outdated: false });
    expect(el.textContent).toContain('Original lines unavailable');
    expect(el.textContent).not.toContain('(outdated)');
    expect(rowTexts(el)).toEqual(['+new a', '+new b']);
  });

  it('adds (outdated) for an outdated thread', () => {
    const el = mount({ lang: 'ts', original: null, outdated: true });
    expect(el.textContent).toContain('Original lines unavailable (outdated)');
  });

  it('empty block is - only; a blank line block is one + blank line', () => {
    const ctx = { lang: null, original: { startLine: 7, lines: ['x'] }, outdated: false };
    expect(rowTexts(mount(ctx, { segments: [code('', 2, 3)] }))).toEqual(['7-x']);
    act(() => root!.unmount());
    container!.remove();
    expect(rowTexts(mount(ctx, { segments: [code('', 2, 4)] }))).toEqual(['7-x', '7+']);
  });

  it('draws every block against the same range', () => {
    const ctx = { lang: null, original: { startLine: 1, lines: ['o'] }, outdated: false };
    const el = mount(ctx, { segments: [code('p'), code('q')] });
    expect(rowTexts(el)).toEqual(['1-o', '1+p', '1-o', '1+q']);
  });

  it('marks search matches on the + side, also with CRLF', () => {
    const ctx = { lang: null, original: { startLine: 1, lines: ['new'] }, outdated: false };
    const doc = { segments: [code('new a\r\nnew b')] };
    const el = mount(ctx, doc, new Map([[0, [{ start: 4, end: 5, current: false }, { start: 11, end: 12, current: false }]]]));
    expect([...el.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['a', 'b']);
    expect(rowTexts(el)).toEqual(['1-new', '1+new a', '2+new b']);
  });

  it('keeps a plain code block without the suggestion prop', () => {
    const el = mount(undefined);
    expect(el.textContent).not.toContain('Suggested change');
    expect(el.querySelector('pre')?.textContent).toBe('new a\nnew b');
  });
});
