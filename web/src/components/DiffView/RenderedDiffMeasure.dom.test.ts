// @vitest-environment happy-dom
//
// What `RowItem`'s `measure()` decides for the units of a real `RenderedDiff`
// (docs/design.md §19 "語単位の差分"): which pairs are compared word by word
// (`pairedInlineRanges` / `pairedCodeLineRanges`) and painted with the
// `unitPaired*` class, and when the row measures again. The polyfill is
// installed before the dynamic import for the reason
// `searchHighlightRegistry.dom.test.ts` explains. The case without the
// Highlight API (a module constant) is in
// `RenderedDiffMeasureNoHighlight.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
import type { ShikiLine } from '../../lib/diffText';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { pairedCodeLineRanges, pairedInlineRanges } from './renderedInlineDiffDom';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
}));

// The real functions, wrapped so a test can see whether (and with which
// elements) `measure()` asked for a word-by-word comparison.
vi.mock('./renderedInlineDiffDom', async (importOriginal) => {
  const original = await importOriginal<typeof import('./renderedInlineDiffDom')>();
  return {
    ...original,
    pairedInlineRanges: vi.fn(original.pairedInlineRanges),
    pairedCodeLineRanges: vi.fn(original.pairedCodeLineRanges),
  };
});

// The tokens `CodeBlockPane` gets, per block text: none until a test sets
// them (the real hook tokenizes in a worker), and setting them re-renders the
// panes like the real hook's `setTokens` does.
const tokenStore = vi.hoisted(() => {
  let value = new Map<string, unknown[][]>();
  const subscribers = new Set<() => void>();
  return {
    get: (text: string) => value.get(text) ?? null,
    set: (next: Map<string, unknown[][]>) => {
      value = next;
      subscribers.forEach((f) => f());
    },
    subscribe: (f: () => void) => {
      subscribers.add(f);
      return () => subscribers.delete(f);
    },
  };
});
vi.mock('../../lib/useCodeTokens', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useCodeTokens: (text: string) => useSyncExternalStore(tokenStore.subscribe, () => tokenStore.get(text)) as ShikiLine[] | null,
  };
});

class TestHighlight extends Set<Range> {
  priority = 0;
}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
Object.defineProperty(globalThis, 'CSS', { value: Object.assign({}, CSS, { highlights: new Map() }), configurable: true, writable: true });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { RenderedDiff } = await import('./RenderedDiff');
const { INLINE_ADDED_HIGHLIGHT_NAME, INLINE_REMOVED_HIGHLIGHT_NAME } = await import('./searchHighlightRegistry');

const PATH = 'notes.md';
const FOX = 'the quick brown fox jumps over the lazy dog';
const CAT = 'the quick brown cat jumps over the lazy dog';

const ctx = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: '' }, right: { number: n, text: '' } });
const mod = (n: number): DiffRow => ({ kind: 'modified', left: { number: n, text: '' }, right: { number: n, text: '' } });
const ws = (n: number): DiffRow => ({ kind: 'whitespace', left: { number: n, text: '' }, right: { number: n, text: '' } });
const removedLine = (n: number): DiffRow => ({ kind: 'removed', left: { number: n, text: '' }, right: null });
const fileDiff = (rows: DiffRow[]): FileDiff => ({ rows, added: 0, removed: 0, binary: false }) as FileDiff;

const para = (html: string, start: number, end = start): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${start}:1-${end}:9">${html}</p>`,
  start_line: start,
  end_line: end,
  units: [{ start_line: start, end_line: end }],
});
// A table: the header at line 1, the delimiter at 2, a row per cell from 3.
const table = (cells: string[]): RenderedBlock => ({
  type: 'html',
  html: `<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n${cells.map((c) => `<tr>\n<td>${c}</td>\n</tr>`).join('\n')}\n</tbody>\n</table>\n`,
  start_line: 1,
  end_line: cells.length + 2,
  units: [1, ...cells.map((_, i) => i + 3)].map((l) => ({ start_line: l, end_line: l })),
});
const code = (lines: string[]): RenderedBlock => ({
  type: 'code',
  lang: 'ts',
  text: lines.join('\n'),
  start_line: 1,
  end_line: lines.length + 2,
  first_line: 2,
  units: lines.map((_, i) => ({ start_line: i + 2, end_line: i + 2 })),
});
const modified = (base: RenderedBlock, head: RenderedBlock): RenderedRow => ({ base, head, status: 'modified', added: 1, removed: 1 });

const rect = (top: number, height: number): DOMRect =>
  ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

function setDiff(rows: RenderedRow[], diffRows: DiffRow[]) {
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows });
  qc.setQueryData(keys.fileDiff(1, PATH), fileDiff(diffRows));
}

async function mount() {
  const scroll = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    path: PATH,
    enabled: true,
    isPullRequest: false,
    commentsHeld: false,
    sessionHeadSha: 'h',
    repo: null,
    baseSha: 'm',
    onToggleDeclViewed: () => undefined,
    onStickyUnitChange: () => undefined,
    headerHeight: 0,
    scrollElRef: scroll,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: false, commit: null } as never,
          createElement(
            SearchProvider,
            { sessionId: 1 } as never,
            createElement('div', { ref: scroll }, createElement(RenderedDiff, props as never)),
          ),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

const unitsOf = (cls: string) => [...container.querySelectorAll<HTMLElement>(`[class*="${cls}"]`)].filter((el) => !el.matches('[class*="unitPairedLine"]'));
const mergedAttrs = (el: Element) => [el.getAttribute('data-merged-left'), el.getAttribute('data-merged-right')];

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1, showDiffSigns: true, diffLayout: 'split' });
  vi.mocked(pairedInlineRanges).mockClear();
  vi.mocked(pairedCodeLineRanges).mockClear();
  tokenStore.set(new Map());
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'DIV' && /pane/.test(this.className)) return rect(100, 400);
    return rect(150, 40);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ showDiffSigns: true, diffLayout: 'split' });
});

describe('RenderedDiff measure: units drawn once in Unified', () => {
  it('compares only the real pair of a merged table, not a row drawn once for both sides', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    // Unit 1 differs in its indentation only (`whitespace`: a changed unit
    // on both sides, yet one merged row, `baseTwin`); unit 2 really changed.
    setDiff(
      [modified(table(['same', FOX]), table(['same', CAT]))],
      [ctx(1), ctx(2), ws(3), mod(4)],
    );
    await mount();

    const twin = container.querySelector<HTMLElement>('[data-merged-left="1"][data-merged-right="1"]')!;
    expect(twin).not.toBeNull();
    const calls = vi.mocked(pairedInlineRanges).mock.calls;
    // The contrast: the changed pair (base row then head row) is compared…
    expect(calls.map(([b, h]) => [mergedAttrs(b), mergedAttrs(h)])).toEqual([[['2', null], [null, '2']]]);
    // (A table twin is one `<tr>`, so this holds by the same-element guard
    // alone, `baseEl === headEl`; the merge guard is held by the list test.)
    expect(calls.flat()).not.toContain(twin);
    // …and painted word by word, while the twin carries no mark at all.
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(twin.className).not.toMatch(/unitPaired/);
  });

  // Items "A" and "B" only change number (an item inserted above them, or
  // the one above removed): each is one merged item (`plainHead`) though its
  // line changed. With the item inserted, the pair (0,0) (base "A", head "X")
  // is stopped by `baseTwin` alone; with the item removed, the pair (0,0)
  // (base "Z", head "A") by `plainHead` alone.
  const list = (items: string[]): RenderedBlock => ({
    type: 'html',
    html: `<ol>\n${items.map((t, i) => `<li data-sourcepos="${i + 1}:1-${i + 1}:5">${t}</li>`).join('\n')}\n</ol>\n`,
    start_line: 1,
    end_line: items.length,
    units: items.map((_, i) => ({ start_line: i + 1, end_line: i + 1 })),
  });
  it.each([
    ['inserted above', ['A', 'B'], ['X', 'A', 'B'], [mod(1), mod(2), { kind: 'added', left: null, right: { number: 3, text: '' } } as DiffRow]],
    ['removed above', ['Z', 'A', 'B'], ['A', 'B'], [mod(1), mod(2), { kind: 'removed', left: { number: 3, text: '' }, right: null } as DiffRow]],
  ])('compares nothing for a merged list item drawn once with only its number changed (plainHead), item %s', async (_name, baseItems, headItems, diffRows) => {
    useAppStore.setState({ diffLayout: 'unified' });
    setDiff([modified(list(baseItems), list(headItems))], diffRows);
    await mount();
    const plain = [...container.querySelectorAll<HTMLElement>('li[data-merged-left][data-merged-right]')];
    expect(plain).toHaveLength(2);
    expect(vi.mocked(pairedInlineRanges).mock.calls.flat().filter((el) => plain.includes(el as HTMLElement))).toEqual([]);
    for (const li of plain) expect(li.className).not.toMatch(/unitPaired|unitTint/);
  });
});

describe('RenderedDiff measure: one side changed', () => {
  const paragraphs = () => [...container.querySelectorAll('p')];

  it('paints both units word by word when only the base unit has a changed line', async () => {
    // Line 2 of the base paragraph was removed; line 1 is context on both
    // sides, so the head unit has no changed line of its own.
    setDiff(
      [modified(para(`${FOX}\nextra words here`, 1, 2), para(FOX, 1))],
      [ctx(1), removedLine(2)],
    );
    await mount();
    expect(vi.mocked(pairedInlineRanges).mock.calls).toEqual([paragraphs()]);
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
  });

  it('paints both units word by word when only the head unit has a changed line', async () => {
    setDiff(
      [modified(para(FOX, 1), para(`${FOX}\nextra words here`, 1, 2))],
      [ctx(1), { kind: 'added', left: null, right: { number: 2, text: '' } }],
    );
    await mount();
    expect(vi.mocked(pairedInlineRanges).mock.calls).toEqual([paragraphs()]);
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
  });
});

describe('RenderedDiff measure: code tokens', () => {
  const tokens = (lines: string[]): ShikiLine[] => lines.map((l) => [{ content: l, color: '#abcdef' }]);

  it('measures again when the Shiki tokens arrive, and the marks stay', async () => {
    const base = ['const a = 1;'];
    const head = ['const b = 1;'];
    setDiff([modified(code(base), code(head))], [ctx(1), mod(2), ctx(3)]);
    await mount();
    expect(vi.mocked(pairedCodeLineRanges)).toHaveBeenCalled();
    // Quiet by now (the observers have had their go).
    const before = vi.mocked(pairedCodeLineRanges).mock.calls.length;

    await act(async () => {
      tokenStore.set(new Map([[base.join('\n'), tokens(base)], [head.join('\n'), tokens(head)]]));
    });
    await wait(0);
    expect(vi.mocked(pairedCodeLineRanges).mock.calls.length).toBeGreaterThan(before);
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    // The Ranges were laid again over the new text nodes (the old ones are
    // gone with the replaced line children).
    for (const name of [INLINE_REMOVED_HIGHLIGHT_NAME, INLINE_ADDED_HIGHLIGHT_NAME]) {
      const ranges = [...(CSS.highlights.get(name) ?? [])];
      expect(ranges.length).toBeGreaterThan(0);
      for (const r of ranges) expect(r.startContainer.isConnected).toBe(true);
    }
  });
});

describe('RenderedDiff measure: a merged table whose columns change (#252)', () => {
  // Header at line 1, delimiter at 2, one row at 3; head has a second column
  // whose heading is an image.
  const cols = (header: string[], row: string[]): RenderedBlock => ({
    type: 'html',
    html: `<table>\n<thead>\n<tr>\n${header.join('\n')}\n</tr>\n</thead>\n<tbody>\n<tr>\n${row.join('\n')}\n</tr>\n</tbody>\n</table>\n`,
    start_line: 1,
    end_line: 3,
    units: [{ start_line: 1, end_line: 1 }, { start_line: 3, end_line: 3 }],
  });

  it('leaves the header row untinted, keeps the column marks, and frames the added heading\'s image', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    const base = cols(['<th>a</th>'], ['<td>1</td>']);
    const head = cols(['<th>a</th>', '<th><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="b"></th>'], ['<td>1</td>', '<td>2</td>']);
    setDiff([modified(base, head)], [mod(1), ctx(2), mod(3)]);
    await mount();

    const header = container.querySelector<HTMLElement>('tr[data-merged-right="0"]')!;
    expect(header.className).not.toMatch(/unitTint|unitPaired/);
    expect(container.querySelector('th[data-merged-added]')).not.toBeNull();
    expect(container.querySelector('th[data-merged-added] img')!.className).toMatch(/imageMarkAdded/);
    // The changed body row is still marked (here word-compared).
    expect(container.querySelector<HTMLElement>('tr[data-merged-right="1"]')!.className).toMatch(/unitPairedAdded/);
  });

  it('frames the image in a removed column\'s heading as removed, not added', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    const base = cols(['<th>a</th>', '<th><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="b"></th>'], ['<td>1</td>', '<td>2</td>']);
    const head = cols(['<th>a</th>'], ['<td>1</td>']);
    setDiff([modified(base, head)], [mod(1), ctx(2), mod(3)]);
    await mount();

    const img = container.querySelector('th[data-merged-removed] img')!;
    expect(img.className).toMatch(/imageMarkRemoved/);
    expect(img.className).not.toMatch(/imageMarkAdded/);
  });
});
