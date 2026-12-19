// @vitest-environment happy-dom
//
// docs/design.md §72: the dot's tooltip texts (en / ja), and that it adds no text node (so selection,
// copy and `charIndexFromPoint`'s sum of text-node lengths never see it); a dot between tokens / marks.

import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { translator } from '../../i18n';
import { CallMarkDot } from './CallMarkDot';
import { callDotTitle } from '../../lib/callMarks';
import { charIndexFromPoint } from '../../lib/identifier';
import { TokenizedText } from './SplitDiff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dot = (status: 'added' | 'modified', viewed: boolean, changedSinceViewed: boolean) => ({ status, viewed, changedSinceViewed });

describe('callDotTitle', () => {
  it('en', () => {
    const t = translator('en');
    expect(callDotTitle(t, dot('added', false, false))).toBe('Added · Not viewed');
    expect(callDotTitle(t, dot('modified', true, false))).toBe('Modified · Viewed');
    expect(callDotTitle(t, dot('added', true, true))).toBe('Added · Changed since viewed');
  });
  it('en, implementations', () => {
    const t = translator('en');
    expect(callDotTitle(t, { ...dot('modified', false, false), implementations: { changed: 3, notViewed: 1, changedSinceViewed: 1 } })).toBe(
      'Implementations: 3 changed · 1 not viewed · 1 changed since viewed',
    );
    expect(callDotTitle(t, { ...dot('added', true, false), implementations: { changed: 2, notViewed: 0, changedSinceViewed: 0 } })).toBe('Implementations: 2 changed');
    expect(callDotTitle(t, { ...dot('modified', false, false), implementations: { changed: 2, notViewed: 2, changedSinceViewed: 0 } })).toBe('Implementations: 2 changed · 2 not viewed');
  });
  it('rings, en / ja (targetOutside adds "outside the diff" to noImplementations only)', () => {
    const en = translator('en');
    const ja = translator('ja');
    expect(callDotTitle(en, { ring: 'noImplementations' })).toBe('No changed implementations');
    expect(callDotTitle(en, { ring: 'noImplementations', targetOutside: true })).toBe('No changed implementations · Outside the diff');
    expect(callDotTitle(ja, { ring: 'noImplementations' })).toBe('実装に変更なし');
    expect(callDotTitle(ja, { ring: 'noImplementations', targetOutside: true })).toBe('実装に変更なし · 差分の外');
    expect(callDotTitle(ja, { ring: 'outside' })).toBe('差分の外');
  });
  it('ja, implementations', () => {
    const t = translator('ja');
    expect(callDotTitle(t, { ...dot('modified', false, false), implementations: { changed: 3, notViewed: 1, changedSinceViewed: 1 } })).toBe(
      '実装：変更3件 · 未Viewed1件 · Viewedにしてから変更1件',
    );
    expect(callDotTitle(t, { ...dot('added', true, false), implementations: { changed: 2, notViewed: 0, changedSinceViewed: 0 } })).toBe('実装：変更2件');
  });
  it('ja', () => {
    const t = translator('ja');
    expect(callDotTitle(t, dot('added', false, false))).toBe('追加 · 未Viewed');
    expect(callDotTitle(t, dot('modified', true, false))).toBe('変更 · Viewed');
    expect(callDotTitle(t, dot('added', true, true))).toBe('追加 · Viewedにしてから変更');
  });
});

let host: HTMLDivElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});

function render(props: Parameters<typeof TokenizedText>[0]) {
  host = document.createElement('div');
  document.body.appendChild(host);
  act(() => createRoot(host!).render(createElement(TokenizedText, props)));
  return host;
}

describe('callDotTitle of a ring (Issue #1367)', () => {
  it('en', () => {
    const t = translator('en');
    expect(callDotTitle(t, { ring: 'outside' })).toBe('Outside the diff');
    expect(callDotTitle(t, { ring: 'unchanged' })).toBe('Not changed');
    expect(callDotTitle(t, { ring: 'noImplementations' })).toBe('No changed implementations');
  });
  it('ja', () => {
    const t = translator('ja');
    expect(callDotTitle(t, { ring: 'outside' })).toBe('差分の外');
    expect(callDotTitle(t, { ring: 'unchanged' })).toBe('変更なし');
    expect(callDotTitle(t, { ring: 'noImplementations' })).toBe('実装に変更なし');
  });
});

describe('CallMarkDot shape', () => {
  const renderDot = (props: Parameters<typeof CallMarkDot>[0]) => {
    host = document.createElement('div');
    document.body.appendChild(host);
    act(() => createRoot(host!).render(createElement(CallMarkDot, props)));
    return host.querySelector('[data-call-mark]')!;
  };

  it('an aggregate dot is two discs, the back one masked, and has the wider attribute', () => {
    const el = renderDot({ dot: { ...dot('modified', false, false), implementations: { changed: 2, notViewed: 1, changedSinceViewed: 0 } } });
    expect(el.hasAttribute('data-stack')).toBe(true);
    expect(el.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 22 16');
    expect(el.querySelectorAll('svg > circle')).toHaveLength(2);
    const mask = el.querySelector('mask')!;
    expect(mask.id).not.toBe('');
    expect(el.querySelector('svg > circle')?.getAttribute('mask')).toBe(`url(#${mask.id})`);
    expect(el.querySelectorAll('svg > circle')[1].hasAttribute('mask')).toBe(false);
    expect(el.querySelector('svg > g')?.getAttribute('transform')).toMatch(/^translate\(8 8\.5\)/);
    expect(el.textContent).toBe('');
  });

  it('two aggregate dots get different mask ids', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    const impl = { ...dot('added', false, false), implementations: { changed: 1, notViewed: 1, changedSinceViewed: 0 } };
    act(() => createRoot(host!).render(createElement('div', null, createElement(CallMarkDot, { dot: impl }), createElement(CallMarkDot, { dot: impl }))));
    const ids = [...host.querySelectorAll('mask')].map((m) => m.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('a ring is a double circle (outer ring r 6.25, filled core r 3) with no glyph, not stacked for outside / unchanged', () => {
    const el = renderDot({ dot: { ring: 'unchanged' } });
    expect(el.getAttribute('data-kind')).toBe('ring');
    expect(el.hasAttribute('data-stack')).toBe(false);
    expect(el.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16');
    expect(el.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    const circles = el.querySelectorAll('svg circle');
    expect(circles).toHaveLength(2);
    expect(circles[0].getAttribute('r')).toBe('6.25');
    expect(circles[1].getAttribute('r')).toBe('3');
    expect(el.querySelector('svg g')).toBeNull();
    expect(el.getAttribute('title')).toBe('Not changed');
    expect(el.textContent).toBe('');
    expect(renderDot({ dot: { ring: 'outside' } }).hasAttribute('data-stack')).toBe(false);
  });

  it('a noImplementations ring is stacked: a masked fainter double circle behind a ring and a core, in 22 x 16 (§72)', () => {
    const el = renderDot({ dot: { ring: 'noImplementations' } });
    expect(el.hasAttribute('data-stack')).toBe(true);
    expect(el.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 22 16');
    expect(el.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    const circles = [...el.querySelectorAll('svg > circle'), ...el.querySelectorAll('svg > g > circle')];
    expect(circles).toHaveLength(4);
    const mask = el.querySelector('mask')!;
    expect(mask.id).not.toBe('');
    expect(mask.querySelector('circle')?.getAttribute('r')).toBe('7.6');
    const at = (c: Element) => [c.getAttribute('cx'), c.getAttribute('cy'), c.getAttribute('r')];
    // The front ring and core are direct children; the fainter double circle behind is a masked group.
    expect(at(circles[0])).toEqual(['8', '8.5', '5.85']);
    expect(at(circles[1])).toEqual(['8', '8.5', '2.8']);
    const back = el.querySelector('svg > g')!;
    expect(back.getAttribute('mask')).toBe(`url(#${mask.id})`);
    expect(back.getAttribute('class')).toContain('back');
    expect(at(circles[2])).toEqual(['14', '6.5', '5.35']);
    expect(at(circles[3])).toEqual(['14', '6.5', '2.5']);
    expect(circles[2].getAttribute('class')).toContain('ring');
    expect(circles[3].getAttribute('class')).toContain('core');
    expect(el.getAttribute('title')).toBe('No changed implementations');
    expect(el.textContent).toBe('');
  });

  it('every double circle is data-kind=ring in the info colour whatever its ring; targetOutside only changes the tooltip (§72, Issue #1487)', () => {
    expect(renderDot({ dot: { ring: 'outside' } }).getAttribute('data-ring')).toBe('outside');
    expect(renderDot({ dot: { ring: 'unchanged' } }).getAttribute('data-ring')).toBe('unchanged');
    expect(renderDot({ dot: { ring: 'noImplementations' } }).getAttribute('data-ring')).toBe('noImplementations');
    for (const dt of [{ ring: 'outside' }, { ring: 'unchanged' }, { ring: 'noImplementations' }, { ring: 'noImplementations', targetOutside: true }] as const) {
      expect(renderDot({ dot: dt }).getAttribute('data-kind')).toBe('ring');
    }
    expect(renderDot({ dot: dot('added', false, false) }).getAttribute('data-kind')).not.toBe('ring');
    const out = renderDot({ dot: { ring: 'noImplementations', targetOutside: true } });
    expect(out.getAttribute('title')).toBe('No changed implementations · Outside the diff');
    expect(renderDot({ dot: { ring: 'noImplementations' } }).getAttribute('title')).toBe('No changed implementations');
    const css = readFileSync('src/components/DiffView/CallMarkDot.module.css', 'utf8');
    expect(css).toMatch(/\n\.dot\[data-kind='ring'\]\s*\{[^}]*--dot-fill:\s*var\(--info\)/);
    expect(css).not.toMatch(/data-target-outside/);
  });

  it('a plain dot stays one disc without the wider attribute', () => {
    const el = renderDot({ dot: dot('added', false, false) });
    expect(el.hasAttribute('data-stack')).toBe(false);
    expect(el.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16');
    expect(el.querySelectorAll('svg > circle')).toHaveLength(1);
    expect(el.querySelector('mask')).toBeNull();
  });
});

describe('TokenizedText with dots', () => {
  const text = 'x = foo(a) + bar(b)';
  const dots = [
    { at: 7, status: 'added' as const, viewed: false, changedSinceViewed: false },
    { at: 17, status: 'modified' as const, viewed: true, changedSinceViewed: false },
  ];

  it('keeps the text exactly (no text node from a dot) and puts each dot after its name', () => {
    for (const tokens of [undefined, [{ content: 'x = foo(a) ', color: '#111' }, { content: '+ bar(b)', color: '#222' }]]) {
      const el = render({ text, tokens, dots });
      expect(el.textContent).toBe(text);
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n = '';
      while (walker.nextNode()) n += walker.currentNode.textContent;
      expect(n).toBe(text);
      const marks = [...el.querySelectorAll('[data-call-mark]')];
      expect(marks).toHaveLength(2);
      for (const m of marks) {
        expect(m.getAttribute('title')).toMatch(/ · /);
        expect(m.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
      }
      // what precedes the first dot is exactly "x = foo"
      const before = document.createRange();
      before.setStart(el, 0);
      before.setEndBefore(marks[0]);
      expect(before.toString()).toBe('x = foo');
      host?.remove();
    }
  });

  it('survives a search mark and a ref mark over the name, and an inline range across it', () => {
    const el = render({
      text,
      tokens: undefined,
      matches: [
        { start: 4, end: 7, current: false },
        { start: 11, end: 18, current: false, ref: true },
      ],
      inline: { ranges: [{ start: 2, end: 9 }], className: 'inl', lineClassName: 'inl-line' },
      dots,
    });
    expect(el.textContent).toBe(text);
    expect(el.querySelectorAll('[data-call-mark]')).toHaveLength(2);
  });

  it('puts a dot at the right end of an inline range after the range, outside its tint', () => {
    const el = render({
      text: 'x = foo(a) + 1',
      tokens: undefined,
      inline: { ranges: [{ start: 4, end: 7 }], className: 'inl', lineClassName: 'inl-line' },
      dots: [{ at: 7, status: 'added', viewed: false, changedSinceViewed: false }],
    });
    expect(el.textContent).toBe('x = foo(a) + 1');
    const dotEl = el.querySelector('[data-call-mark]')!;
    expect(dotEl.closest('.inl')).toBeNull();
    expect(dotEl.closest('.inl-line')).toBeNull();
    const before = document.createRange();
    before.setStart(el, 0);
    before.setEndBefore(dotEl);
    expect(before.toString()).toBe('x = foo');
  });

  it('keeps a dot at the end of a range that runs to the end of the line, and inside a range', () => {
    const el = render({ text: 'x = foo', tokens: undefined, inline: { ranges: [{ start: 4, end: 7 }], className: 'inl', lineClassName: 'inl-line' }, dots: [{ at: 7, status: 'added', viewed: false, changedSinceViewed: false }] });
    expect(el.querySelectorAll('[data-call-mark]')).toHaveLength(1);
    const el2 = render({ text: 'foo(a)', tokens: undefined, inline: { ranges: [{ start: 0, end: 6 }], className: 'inl', lineClassName: 'inl-line' }, dots: [{ at: 3, status: 'added', viewed: false, changedSinceViewed: false }] });
    expect(el2.querySelectorAll('[data-call-mark]')).toHaveLength(1);
    expect(el2.textContent).toBe('foo(a)');
  });

  it('survives an indent span cut', () => {
    const el = render({ text: '    foo(a)', tokens: undefined, dots: [{ ...dots[0], at: 7 }], indent: { commonPrefixLen: 2, extra: '  ', extraClassName: 'x' } });
    expect(el.textContent).toBe('    foo(a)');
    expect(el.querySelectorAll('[data-call-mark]')).toHaveLength(1);
  });

  it('is invisible to charIndexFromPoint: the text-node walk counts the same columns', () => {
    const el = render({ text, tokens: undefined, dots });
    // Without a caret API in happy-dom the function answers null; the dot adds no text node to its walk.
    expect(charIndexFromPoint(el, 0, 0)).toBeNull();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let total = 0;
    while (walker.nextNode()) total += walker.currentNode.textContent!.length;
    expect(total).toBe(text.length);
  });
});
