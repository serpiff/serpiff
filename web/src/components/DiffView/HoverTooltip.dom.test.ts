// @vitest-environment happy-dom
//
// `HoverTooltip`'s `thisDecl` suffix (Issues #168 and #193): ` (class Foo)` /
// ` (interface I)` follows the signature on the same line, and the signature
// text itself is not rewritten. Same raw `createRoot` setup as
// `LspTrustNotice.dom.test.ts`; Shiki's worker is stubbed out (no tokens, so
// `ShikiCode` falls back to the plain text).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeclRef, LspThisDecl } from '../../api/types';
import { HoverTooltip } from './HoverTooltip';

// `tokenize` switches `useCodeTokens` between "no tokens" (the plain-text
// path) and "one token per line" (the per-line `<div>` path of `ShikiCode`).
let tokenize = false;
// Cached per text: a fresh array each render would re-fire the tooltip's layout effect forever.
const tokenCache = new Map<string, { content: string }[][]>();
vi.mock('../../lib/useCodeTokens', () => ({
  useCodeTokens: (text: string) => {
    if (!tokenize) return null;
    let t = tokenCache.get(text);
    if (!t) tokenCache.set(text, (t = text.split('\n').map((l) => [{ content: l }])));
    return t;
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  tokenize = false;
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderTooltip(signature: string, thisDecl: LspThisDecl | null): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      createElement(HoverTooltip, {
        signature,
        doc: null,
        target: null,
        language: 'typescript',
        thisDecl,
        point: { x: 10, y: 10 },
        theme: 'light',
      }),
    );
  });
  const tip = document.body.querySelector<HTMLElement>('[role="tooltip"]');
  if (!tip) throw new Error('tooltip not rendered');
  return tip;
}

describe('HoverTooltip thisDecl', () => {
  it('appends (class Foo) after a value-position `this: this`', () => {
    const tip = renderTooltip('this: this\n', { kind: 'class', name: 'Foo' });
    expect(tip.querySelector('pre')?.textContent).toBe('this: this (class Foo)');
  });

  it('appends (class Foo) after a type-position `this`', () => {
    const tip = renderTooltip('this', { kind: 'class', name: 'Foo' });
    expect(tip.querySelector('pre')?.textContent).toBe('this (class Foo)');
  });

  it('appends (interface Chain) for an interface', () => {
    const tip = renderTooltip('this', { kind: 'interface', name: 'Chain' });
    expect(tip.querySelector('pre')?.textContent).toBe('this (interface Chain)');
  });

  it('adds nothing without thisDecl', () => {
    const tip = renderTooltip('this: this', null);
    expect(tip.querySelector('pre')?.textContent).toBe('this: this');
  });

  it('puts the suffix on the last line div when tokens are present', () => {
    tokenize = true;
    for (const [signature, decl, expected] of [
      ['this: this\n', { kind: 'class', name: 'Foo' }, 'this: this (class Foo)'],
      ['this', { kind: 'interface', name: 'Chain' }, 'this (interface Chain)'],
    ] as const) {
      const tip = renderTooltip(signature, decl);
      const divs = tip.querySelectorAll('pre code > div');
      expect(divs[divs.length - 1]?.textContent).toBe(expected);
      act(() => root?.unmount());
      container?.remove();
    }
  });
});

const declRef = (over: Partial<DeclRef>): DeclRef => ({
  path: 'src/a.ts',
  key: 'class:Merged',
  name: 'Merged',
  kind: 'class',
  start_line: 1,
  end_line: 9,
  in_repo: true,
  in_diff: false,
  status: null,
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: null,
  resolved_line: 1,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
  ...over,
});

function renderWithTargets(targets: DeclRef[] | undefined): string {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const target = targets?.[0] ?? declRef({});
  act(() => {
    root!.render(
      createElement(HoverTooltip, {
        signature: 'class Merged',
        doc: null,
        target,
        targets,
        language: 'typescript',
        thisDecl: null,
        point: { x: 10, y: 10 },
        theme: 'light',
      }),
    );
  });
  return document.body.querySelector('[role="tooltip"]')!.textContent ?? '';
}

describe('HoverTooltip definitions count (Issue #58)', () => {
  it('says `· 2 definitions` next to the location when there are two distinct ones', () => {
    const text = renderWithTargets([declRef({ key: 'interface:Merged', kind: 'interface' }), declRef({})]);
    expect(text).toContain('src/a.ts:1 · 2 definitions');
  });

  it('counts narrowed ones by range (a def on each side of an if / else)', () => {
    const text = renderWithTargets([
      declRef({ key: 'stmt:if X', narrowed: true, start_line: 10, end_line: 11 }),
      declRef({ key: 'stmt:if X', narrowed: true, start_line: 15, end_line: 16 }),
    ]);
    expect(text).toContain('2 definitions');
  });

  it('shows nothing for narrowed ones with the same range', () => {
    const text = renderWithTargets([
      declRef({ key: 'stmt:if X', narrowed: true, start_line: 10, end_line: 11 }),
      declRef({ key: 'stmt:if X', narrowed: true, start_line: 10, end_line: 11, resolved_line: 11 }),
    ]);
    expect(text).not.toContain('definitions');
  });

  it('shows nothing for a narrowed one inside the whole unit of the same key', () => {
    const text = renderWithTargets([declRef({ start_line: 1, end_line: 9 }), declRef({ narrowed: true, start_line: 5, end_line: 6 })]);
    expect(text).not.toContain('definitions');
  });

  it('shows nothing when only one is inside the repository', () => {
    const text = renderWithTargets([declRef({}), declRef({ key: 'class:Other', in_repo: false, path: '/lib/x.d.ts' })]);
    expect(text).not.toContain('definitions');
  });

  it('shows nothing without `targets`', () => {
    expect(renderWithTargets(undefined)).not.toContain('definitions');
  });
});
