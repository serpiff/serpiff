// @vitest-environment happy-dom
//
// The paired line of a real `RenderedDiff` (Issue #520, docs/design.md §19
// "語単位の差分" "見た目"): an overlay at the pane's left edge, as tall as the
// unit's border box, only for a word-compared unit (not a whole-tint one), and
// whatever `showDiffSigns` says. The polyfill is installed before the dynamic
// import for the reason `searchHighlightRegistry.dom.test.ts` explains.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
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

// The CSS Modules file as text: `?raw` of a `.module.css` gives vitest's class-name proxy, not the source.
const css = readFileSync(join(import.meta.dirname, 'RenderedDiff.module.css'), 'utf8');

const { RenderedDiff } = await import('./RenderedDiff');

const PATH = 'notes.md';
const para = (html: string, line: number): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${line}:1-${line}:9">${html}</p>`,
  start_line: line,
  end_line: line,
  units: [{ start_line: line, end_line: line }],
});
const RENDERED: RenderedRow[] = [
  { base: para('the quick brown fox jumps over the lazy dog', 1), head: para('the quick brown cat jumps over the lazy dog', 1), status: 'modified', added: 1, removed: 1 },
  { base: para('same', 3), head: para('same', 3), status: 'unchanged', added: 0, removed: 0 },
];
const DIFF: FileDiff = {
  rows: [
    { kind: 'modified', left: { number: 1, text: 'the quick brown fox jumps over the lazy dog' }, right: { number: 1, text: 'the quick brown cat jumps over the lazy dog' } },
    { kind: 'context', left: { number: 3, text: 'same' }, right: { number: 3, text: 'same' } },
  ],
  added: 1,
  removed: 1,
  binary: false,
} as FileDiff;

const rect = (top: number, height: number): DOMRect =>
  ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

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

const lines = () => [...container.querySelectorAll<HTMLElement>('[aria-hidden="true"][class*="unitPairedLine"]')];

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1, showDiffSigns: true, diffLayout: 'split' });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'P') return rect(150, 40);
    if (this.tagName === 'DIV' && /pane/.test(this.className)) return rect(100, 400);
    return rect(0, 0);
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: RENDERED });
  qc.setQueryData(keys.fileDiff(1, PATH), DIFF);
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

describe('RenderedDiff paired line', () => {
  it('draws one line per side at the unit border box, relative to the pane', async () => {
    await mount();
    const ls = lines();
    expect(ls).toHaveLength(2);
    expect(ls.map((l) => l.className.includes('Removed'))).toEqual([true, false]);
    for (const l of ls) {
      expect(l.style.top).toBe('50px');
      expect(l.style.height).toBe('40px');
    }
  });

  it('still draws while the signs are off', async () => {
    useAppStore.setState({ showDiffSigns: false });
    await mount();
    expect(lines()).toHaveLength(2);
    expect(container.querySelectorAll('[class*="unitSign"]')).toHaveLength(0);
  });

  it('draws none for a dissimilar pair (whole-unit tint)', async () => {
    qc.setQueryData(keys.renderedDiff(1, PATH), {
      rows: [{ base: para('alpha beta', 1), head: para('gamma delta epsilon zeta', 1), status: 'modified', added: 1, removed: 1 }],
    });
    await mount();
    expect(lines()).toHaveLength(0);
  });

  it('removes the lines when a re-measure finds the units are no longer paired', async () => {
    await mount();
    expect(lines()).toHaveLength(2);
    await act(async () => {
      qc.setQueryData(keys.renderedDiff(1, PATH), {
        rows: [{ base: para('alpha beta', 1), head: para('gamma delta epsilon zeta', 1), status: 'modified', added: 1, removed: 1 }],
      });
    });
    await wait(0);
    await wait(0);
    expect(lines()).toHaveLength(0);
  });

  // Issue #301 (docs/design.md §19 "語単位の差分" "入れ子の項目は塗らない"): a
  // list item's line leaves out its nested list's vertical extent.
  describe('list item with a nested list', () => {
    const item = (text: string, after: string): RenderedBlock => ({
      type: 'html',
      html: `<ul data-sourcepos="1:1-2:9"><li data-sourcepos="1:1-2:9">${text}<ul data-sourcepos="2:3-2:9"><li data-sourcepos="2:3-2:9">child</li></ul>${after}</li></ul>`,
      start_line: 1,
      end_line: 2,
      units: [{ start_line: 1, end_line: 1 }],
    });
    const setItems = (after: string) =>
      qc.setQueryData(keys.renderedDiff(1, PATH), {
        rows: [
          {
            base: item('the quick brown fox jumps over the lazy dog', after),
            head: item('the quick brown cat jumps over the lazy dog', after),
            status: 'modified',
            added: 1,
            removed: 1,
          },
        ],
      });
    const stubRects = (itemHeight: number) =>
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        // Pane top 100; item from 150, nested list 170..220.
        if (this.tagName === 'LI' && this.parentElement?.parentElement?.tagName !== 'LI') return rect(150, itemHeight);
        if (this.tagName === 'UL' && this.parentElement?.tagName === 'LI') return rect(170, 50);
        if (this.tagName === 'DIV' && /pane/.test(this.className)) return rect(100, 400);
        return rect(0, 0);
      });

    const addedLines = () => lines().filter((l) => l.className.includes('Added')).map((l) => [l.style.top, l.style.height]);

    it('draws one line from the item top to the nested list top', async () => {
      setItems('');
      stubRects(70);
      await mount();
      // Item 150..220 ends with the nested list (170..220): 150..170 only.
      expect(addedLines()).toEqual([['50px', '20px']]);
    });

    it('draws two lines when a paragraph follows the nested list', async () => {
      setItems('<p>tail</p>');
      stubRects(100);
      await mount();
      // Item 150..250: above the nested list, and below it (220..250).
      expect(addedLines()).toEqual([['50px', '20px'], ['120px', '30px']]);
    });
  });

  // happy-dom doesn't apply CSS Modules, so only that the rule is there.
  it("hides a coloured item's ground from its nested lists in CSS (li only, not a whole-drawn pair)", () => {
    expect(css).toMatch(/li:is\([^)]*unitPairedRemoved[^)]*unitPairedAdded[^)]*unitTintRemoved[^)]*unitTintAdded[^)]*\):not\(\[data-merged-whole\],\s*\[data-merged-whole\] li\) :is\(ul, ol\) \{\s*background-color: var\(--diff-context-bg\)/);
  });
});
