// @vitest-environment happy-dom
//
// Issue #1686 (docs/design.md §10): a PeekPanel instance reused for another declaration (the card window
// shifting) never draws the previous body's highlighted text. Its wrapping differs, so lines would move.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeclRef } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { PeekPanel } from './PeekPanel';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

/** Bodies whose highlighting is held back, by a word in their text. */
const held = new Set<string>();
const tokenized: string[] = [];
/** A body with this word in its text fails to highlight. */
const FAILS = 'echo';
/** Source texts by file name, where a test needs its own. */
const sources = new Map<string, string>();
vi.mock('../../lib/highlighter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/highlighter')>()),
  tokenizeLines: (text: string) => {
    tokenized.push(text);
    if ([...held].some((word) => text.includes(word))) return new Promise(() => undefined);
    if (text.includes(FAILS)) return Promise.resolve(null);
    return Promise.resolve(text.split('\n').map((content) => [{ content, color: '#ff0000', fontStyle: 0 }]));
  },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const decl = (name: string, start = 1): DeclRef => ({
  path: `src/${name}.ts`,
  key: `func:${name}`,
  name,
  kind: 'func',
  start_line: start,
  end_line: start + 1,
  in_repo: true,
  in_diff: false,
  status: 'unchanged',
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: { line: 1, start_char: 0, end_char: 1 },
  resolved_line: 1,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

/** One chain per declaration object, so rendering it again does not rebuild the card's rows. */
const chains = new WeakMap<DeclRef, unknown[]>();
const chainOf = (d: DeclRef) => chains.get(d) ?? chains.set(d, [{ decl: d, fromLocalIndex: null }]).get(d)!;

/** Renders one card per declaration; the same position keeps the same PeekPanel instance. */
async function renderCards(...decls: DeclRef[]) {
  const props = (d: DeclRef) => ({
    sessionId: 1,
    chain: chainOf(d),
    depth: 0,
    theme: 'dark',
    onOpenNested: vi.fn(),
    onCloseAt: vi.fn(),
    applyCloseAt: vi.fn(),
    onBodyChanged: vi.fn(),
    hostPath: 'src/host.ts',
    originRow: 0,
    originDeclKey: null,
    onBeforeViewedToggle: vi.fn(),
  });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: true, commit: 'c'.repeat(40) } as never,
          createElement(
            SearchProvider,
            { sessionId: 1 } as never,
            ...decls.map((d, i) => createElement(PeekPanel, { ...props(d), key: i } as never)),
          ),
        ),
      ),
    );
  });
  await settle();
}
const settle = async () => {
  for (let i = 0; i < 6; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const renderCard = (name: string, start?: number) => renderCards(decl(name, start));

const body = () => container.querySelector('[data-peek-body]')!.textContent;
const coloredText = (within: Element = container) => [...within.querySelectorAll('[data-peek-body] span[style*="color"]')].map((e) => e.textContent);
const colored = () => coloredText().length;

beforeEach(() => {
  held.clear();
  sources.clear();
  tokenized.length = 0;
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    const name = /\/source\/src\/(\w+)\.ts/.exec(url)?.[1];
    if (url === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h' };
    if (url.endsWith('/files')) return [];
    return name ? { path: `src/${name}.ts`, text: sources.get(name) ?? `${name} one\n${name} two\n`, decls: null, unavailable: null } : {};
  });
  useAppStore.setState({ selectedSessionId: 1, diffLayout: 'split' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('the highlighting of a reused card', () => {
  it('draws the new body plain, never the previous one, until its own tokens arrive', async () => {
    held.add('bravo');
    await renderCard('bravo'); // its source is now cached, its tokens are not
    await renderCard('alpha');
    expect(colored()).toBeGreaterThan(0);
    await renderCard('bravo');
    expect(body()).toContain('bravo one');
    expect(body()).not.toContain('alpha');
    expect(colored()).toBe(0);
  });

  it('colors a body tokenized before without tokenizing it again', async () => {
    await renderCard('charlie');
    await renderCard('delta');
    const asked = tokenized.length;
    held.add('charlie');
    await renderCard('charlie');
    expect(tokenized).toHaveLength(asked);
    expect(body()).toContain('charlie one');
    expect(colored()).toBeGreaterThan(0);
  });

  it('colors a card whose body another card cached after it first rendered', async () => {
    const card = decl('foxtrot');
    held.add('foxtrot');
    await renderCards(card);
    held.clear();
    await renderCards(card, decl('foxtrot'));
    const [first] = container.querySelectorAll('[data-peek-body]');
    expect(coloredText(first!.parentElement!)).toEqual([]); // its own request never answers
    // The source is read again, unchanged within the declaration: new rows, same body.
    sources.set('foxtrot', 'foxtrot one\nfoxtrot two\nmore\n');
    await act(async () => void (await qc.invalidateQueries()));
    await settle();
    expect(coloredText(first!.parentElement!)).toEqual(['foxtrot one', 'foxtrot two']);
  });

  it('keeps no tokens of a body that failed to highlight', async () => {
    await renderCard(FAILS);
    await renderCard('golf');
    const asked = tokenized.length;
    await renderCard(FAILS);
    expect(tokenized.length).toBeGreaterThan(asked);
  });

  it('colors the right lines when the same text sits on other lines', async () => {
    sources.set('hotel', 'x = 1\ny = 2\nx = 1\ny = 2\n');
    await renderCard('hotel');
    const asked = tokenized.length;
    await renderCard('hotel', 3);
    expect(tokenized).toHaveLength(asked);
    expect(body()).toContain('3x = 1');
    expect(coloredText()).toEqual(['x = 1', 'y = 2']);
  });
});
