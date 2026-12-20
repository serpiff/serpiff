// @vitest-environment happy-dom
//
// Units that differ only in formatting or wrapping (docs/design.md §19 "語単位の
// 差分" "テキストが同じ組" / "書式の違い", #302) in a real `RenderedDiff`: they
// are a pair (the paired ground and left-edge line, not the whole-unit tint),
// a rewrap alone marks no word, and a format difference marks that word. Split
// and Unified (a merged table and list too). The polyfill is installed before
// the dynamic import for the reason `searchHighlightRegistry.dom.test.ts`
// explains.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
}));

class TestHighlight extends Set<Range> {
  priority = 0;
}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
Object.defineProperty(globalThis, 'CSS', { value: Object.assign({}, CSS, { highlights: new Map() }), configurable: true, writable: true });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { RenderedDiff } = await import('./RenderedDiff');
const { INLINE_ADDED_HIGHLIGHT_NAME, INLINE_REMOVED_HIGHLIGHT_NAME } = await import('./searchHighlightRegistry');

const PATH = 'notes.md';

const ctx = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: '' }, right: { number: n, text: '' } });
const mod = (n: number): DiffRow => ({ kind: 'modified', left: { number: n, text: '' }, right: { number: n, text: '' } });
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
  html: `<table>\n<thead>\n<tr data-sourcepos="1:1-1:5">\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n${cells.map((c, i) => `<tr data-sourcepos="${i + 3}:1-${i + 3}:5">\n<td>${c}</td>\n</tr>`).join('\n')}\n</tbody>\n</table>\n`,
  start_line: 1,
  end_line: cells.length + 2,
  units: [1, ...cells.map((_, i) => i + 3)].map((l) => ({ start_line: l, end_line: l })),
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

async function mount(pr = false) {
  const scroll = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    path: PATH,
    enabled: true,
    isPullRequest: pr,
    commentsHeld: false,
    sessionHeadSha: 'h',
    repo: pr ? { owner: 'o', name: 'r' } : null,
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

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1, showDiffSigns: true, diffLayout: 'split' });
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

const wordsOf = (name: string) => [...(CSS.highlights.get(name) ?? [])].map((r) => (r as Range).toString());
const lineCount = () => container.querySelectorAll('[aria-hidden="true"][class*="unitPairedLine"]').length;

describe.each(['split', 'unified'] as const)('RenderedDiff text-same pairs (%s)', (layout) => {
  beforeEach(() => {
    useAppStore.setState({ diffLayout: layout });
  });

  it('pairs a rewrap-only paragraph: ground and line, no tint, no word', async () => {
    setDiff(
      [modified(para('alpha beta gamma\ndelta epsilon', 1, 2), para('alpha beta\ngamma delta epsilon', 1, 2))],
      [mod(1), mod(2)],
    );
    await mount();
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
    expect(lineCount()).toBe(2);
    expect(wordsOf(INLINE_REMOVED_HIGHLIGHT_NAME)).toEqual([]);
    expect(wordsOf(INLINE_ADDED_HIGHLIGHT_NAME)).toEqual([]);
  });

  it('pairs a format-only paragraph and marks the formatted word on both sides', async () => {
    setDiff([modified(para('see the docs now please', 1), para('see the <b>docs</b> now please', 1))], [mod(1)]);
    await mount();
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
    expect(lineCount()).toBe(2);
    expect(wordsOf(INLINE_REMOVED_HIGHLIGHT_NAME)).toEqual(['docs']);
    expect(wordsOf(INLINE_ADDED_HIGHLIGHT_NAME)).toEqual(['docs']);
  });

  it('pairs a table row whose cell only changed format', async () => {
    setDiff(
      [modified(table(['same', 'see the docs now']), table(['same', 'see the <code>docs</code> now']))],
      [ctx(1), ctx(2), ctx(3), mod(4)],
    );
    await mount();
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
    expect(wordsOf(INLINE_ADDED_HIGHLIGHT_NAME)).toEqual(['docs']);
    if (layout === 'unified') {
      // Through the merged DOM: the base row and the head row are separate merged elements.
      expect(container.querySelector('tr[data-merged-left="2"]')!.className).toMatch(/unitPairedRemoved/);
      expect(container.querySelector('tr[data-merged-right="2"]')!.className).toMatch(/unitPairedAdded/);
    }
  });

  it('pairs a list item that only rewraps, with no word marked', async () => {
    const list = (t: string): RenderedBlock => ({
      type: 'html',
      html: `<ul>\n<li data-sourcepos="1:1-2:5">${t}</li>\n</ul>\n`,
      start_line: 1,
      end_line: 2,
      units: [{ start_line: 1, end_line: 2 }],
    });
    setDiff([modified(list('one two\nthree four'), list('one two three\nfour'))], [mod(1), mod(2)]);
    await mount();
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
    expect(wordsOf(INLINE_ADDED_HIGHLIGHT_NAME)).toEqual([]);
    if (layout === 'unified') {
      expect(container.querySelector('li[data-merged-left]')!.className).toMatch(/unitPairedRemoved/);
      expect(container.querySelector('li[data-merged-right]')!.className).toMatch(/unitPairedAdded/);
    }
  });

  it('frames the checkboxes of an item that only goes from [ ] to [x]', async () => {
    const list = (checked: boolean): RenderedBlock => ({
      type: 'html',
      html: `<ul>\n<li data-sourcepos="1:1-1:5"><input type="checkbox" disabled${checked ? ' checked' : ''}> write the docs</li>\n</ul>\n`,
      start_line: 1,
      end_line: 1,
      units: [{ start_line: 1, end_line: 1 }],
    });
    setDiff([modified(list(false), list(true))], [mod(1)]);
    await mount();
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
    expect(wordsOf(INLINE_REMOVED_HIGHLIGHT_NAME)).toEqual([]);
    const boxes = [...container.querySelectorAll('input[type="checkbox"]')];
    expect(boxes).toHaveLength(2);
    expect(boxes.map((b) => /imageMarkRemoved/.test(b.className))).toEqual([true, false]);
    expect(boxes.map((b) => /imageMarkAdded/.test(b.className))).toEqual([false, true]);
    if (layout === 'unified') expect(container.querySelector('li[data-merged-left]')).not.toBeNull();
  });

  // The server sends an in-repository link as a sentinel URL; the web side
  // rewrites it to a per-side GitHub URL (the base and head shas differ) and
  // keeps the path in `data-serpiff-link-key`.
  it('marks no link text when only the sha of an in-repository link differs', async () => {
    const link = '<a href="https://repo.serpiff.invalid/docs/guide.md">the docs</a>';
    setDiff([modified(para(`see ${link} now\nplease`, 1, 2), para(`see ${link}\nnow please`, 1, 2))], [mod(1), mod(2)]);
    await mount(true);
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(new Set(hrefs).size).toBe(2); // the rewritten hrefs do differ (base sha vs head sha)
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitPairedAdded')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
    expect(wordsOf(INLINE_REMOVED_HIGHLIGHT_NAME)).toEqual([]);
    expect(wordsOf(INLINE_ADDED_HIGHLIGHT_NAME)).toEqual([]);
  });

  it('marks the link text when the path of an in-repository link differs', async () => {
    const link = (path: string) => `<a href="https://repo.serpiff.invalid/${path}">the docs</a>`;
    setDiff([modified(para(`see ${link('docs/a.md')} now please`, 1), para(`see ${link('docs/b.md')} now please`, 1))], [mod(1)]);
    await mount(true);
    expect(unitsOf('unitPairedRemoved')).toHaveLength(1);
    expect(unitsOf('unitTint')).toHaveLength(0);
    expect(wordsOf(INLINE_REMOVED_HIGHLIGHT_NAME)).toEqual(['the docs']);
    expect(wordsOf(INLINE_ADDED_HIGHLIGHT_NAME)).toEqual(['the docs']);
  });
});
