// @vitest-environment happy-dom
//
// The image marks of a real `RenderedDiff` (Issue #649, docs/design.md §19
// "画像の印"): a whole-tinted unit frames all its own images, a word-compared
// one only the images in a changed range, a re-measure clears what no longer
// holds, and a missing image swapped for its placeholder gets its frame too. The polyfill is installed before the dynamic
// import for the reason `searchHighlightRegistry.dom.test.ts` explains.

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

const { RenderedDiff } = await import('./RenderedDiff');

const PATH = 'notes.md';
const img = (n: string) => `<img src="https://example.com/${n}.png" data-serpiff-repo-path="${n}.png" alt="${n}">`;
const para = (html: string, line: number): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${line}:1-${line}:9">${html}</p>`,
  start_line: line,
  end_line: line,
  units: [{ start_line: line, end_line: line }],
});
const row = (base: string, head: string): RenderedRow => ({ base: para(base, 1), head: para(head, 1), status: 'modified', added: 1, removed: 1 });
const TEXT = 'the quick brown fox jumps over the lazy dog';
// Word-compared: one image added to a sentence.
const PAIRED = row(`${TEXT} ${img('a')}`, `${TEXT} ${img('a')} ${img('b')}`);
// Whole-tinted: nothing in common but images.
const TINTED = row(`${img('a')} ${img('b')}`, img('c'));
const DIFF: FileDiff = {
  rows: [{ kind: 'modified', left: { number: 1, text: 'x' }, right: { number: 1, text: 'y' } }],
  added: 1,
  removed: 1,
  binary: false,
} as FileDiff;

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

const setRows = async (r: RenderedRow) => {
  await act(async () => {
    qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [r] });
  });
  await wait(0);
  await wait(0);
};
/** The framed images' srcs (or `placeholder`), per side class. */
const framed = (side: 'Removed' | 'Added') =>
  [...container.querySelectorAll(`[class*="imageMark${side}"]`)].map((e) => e.getAttribute('src') ?? e.getAttribute('data-serpiff-image-key') ?? '?');

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1, showDiffSigns: true, diffLayout: 'split' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [PAIRED] });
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
});

const adjacent = (a: string, b: string, c: string) => `<a href="#1">${img(a)}</a><a href="#2">${img(b)}</a><a href="#3">${img(c)}</a>`;
const BASE = 'https://example.com/';

describe('RenderedDiff image marks', () => {
  it('frames only the image in a changed range of a word-compared unit', async () => {
    await mount();
    expect(framed('Removed')).toEqual([]);
    expect(framed('Added')).toEqual(['https://example.com/b.png']);
  });

  it('frames all the own images of a whole-tinted unit, on each side', async () => {
    await setRows(TINTED);
    await mount();
    expect(framed('Removed')).toEqual(['https://example.com/a.png', 'https://example.com/b.png']);
    expect(framed('Added')).toEqual(['https://example.com/c.png']);
  });

  it('clears the frames a re-measure no longer finds', async () => {
    await mount();
    expect(framed('Added')).toHaveLength(1);
    await setRows(row(`${TEXT} ${img('a')}`, `${TEXT} ${img('a')} changed`));
    expect(framed('Added')).toEqual([]);
    expect(framed('Removed')).toEqual([]);
  });

  it('frames the placeholder of an image it already saw once it errors', async () => {
    await mount();
    const b = container.querySelector<HTMLImageElement>('img[data-serpiff-repo-path="b.png"]')!;
    await act(async () => {
      b.dispatchEvent(new Event('error', { bubbles: false }));
    });
    await wait(0);
    expect(container.querySelector('img[data-serpiff-repo-path="b.png"]')).toBeNull();
    expect(framed('Added')).toEqual(['b.png']);
  });

  it('frames only the one changed image of a run with no space between them', async () => {
    await setRows(row(adjacent('1', '2', '3'), adjacent('1', '9', '3')));
    await mount();
    expect(framed('Removed')).toEqual([`${BASE}2.png`]);
    expect(framed('Added')).toEqual([`${BASE}9.png`]);
  });

  it('leaves no frame behind when a unit goes from word-compared to whole-tinted and back', async () => {
    await mount();
    expect(framed('Added')).toEqual([`${BASE}b.png`]);
    await setRows(TINTED);
    expect(framed('Removed')).toEqual([`${BASE}a.png`, `${BASE}b.png`]);
    expect(framed('Added')).toEqual([`${BASE}c.png`]);
    await setRows(PAIRED);
    expect(framed('Removed')).toEqual([]);
    expect(framed('Added')).toEqual([`${BASE}b.png`]);
  });

  it('frames in the Unified layout and clears there too', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await setRows(TINTED);
    await mount();
    expect(framed('Removed')).toEqual([`${BASE}a.png`, `${BASE}b.png`]);
    expect(framed('Added')).toEqual([`${BASE}c.png`]);
    await setRows(row(`${TEXT} ${img('a')}`, `${TEXT} ${img('a')} changed`));
    expect(framed('Removed')).toEqual([]);
    expect(framed('Added')).toEqual([]);
  });

  it('frames a merged list\'s changed parent item without taking in its unchanged nested item', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    const list = (html: string): RenderedBlock => ({
      type: 'html',
      html,
      start_line: 1,
      end_line: 3,
      units: [
        { start_line: 1, end_line: 2 },
        { start_line: 2, end_line: 2 },
        { start_line: 3, end_line: 3 },
      ],
    });
    const html = (parent: string) =>
      `<ul data-sourcepos="1:1-3:6">\n<li data-sourcepos="1:1-2:9">${img(parent)}\n<ul data-sourcepos="2:3-2:9">\n<li data-sourcepos="2:3-2:9">kid ${img('n')}</li>\n</ul>\n</li>\n<li data-sourcepos="3:1-3:6">keep</li>\n</ul>\n`;
    const merged: RenderedRow = { base: list(html('b')), head: list(html('h')), status: 'modified', added: 1, removed: 1 };
    qc.setQueryData(keys.fileDiff(1, PATH), {
      rows: [
        { kind: 'modified', left: { number: 1, text: '' }, right: { number: 1, text: '' } },
        { kind: 'context', left: { number: 2, text: '' }, right: { number: 2, text: '' } },
        { kind: 'context', left: { number: 3, text: '' }, right: { number: 3, text: '' } },
      ],
      added: 1,
      removed: 1,
      binary: false,
    });
    await setRows(merged);
    await mount();
    expect(container.querySelectorAll('li[data-merged-left], li[data-merged-right]').length).toBeGreaterThan(0);
    expect(framed('Removed')).toEqual([`${BASE}b.png`]);
    expect(framed('Added')).toEqual([`${BASE}h.png`]);
    expect(container.querySelector('img[data-serpiff-repo-path="n.png"]')!.className).toBe('');
  });

  it('a merged list\'s changed item frames its base image red and its head image green', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    const list = (html: string, start: number, end: number, units: [number, number][]): RenderedBlock => ({
      type: 'html',
      html,
      start_line: start,
      end_line: end,
      units: units.map(([s, e]) => ({ start_line: s, end_line: e })),
    });
    const merged: RenderedRow = {
      base: list(`<ul data-sourcepos="1:1-2:6">\n<li data-sourcepos="1:1-1:5">${img('b')}</li>\n<li data-sourcepos="2:1-2:6">keep</li>\n</ul>\n`, 1, 2, [[1, 1], [2, 2]]),
      head: list(`<ul data-sourcepos="1:1-2:6">\n<li data-sourcepos="1:1-1:5">${img('h')}</li>\n<li data-sourcepos="2:1-2:6">keep</li>\n</ul>\n`, 1, 2, [[1, 1], [2, 2]]),
      status: 'modified',
      added: 1,
      removed: 1,
    };
    qc.setQueryData(keys.fileDiff(1, PATH), {
      rows: [
        { kind: 'modified', left: { number: 1, text: '' }, right: { number: 1, text: '' } },
        { kind: 'context', left: { number: 2, text: '' }, right: { number: 2, text: '' } },
      ],
      added: 1,
      removed: 1,
      binary: false,
    });
    await setRows(merged);
    await mount();
    expect(framed('Removed')).toEqual([`${BASE}b.png`]);
    expect(framed('Added')).toEqual([`${BASE}h.png`]);
  });

  it('frames an image swapped in at the same size once it loads, and skips the load of one it already saw', async () => {
    await mount();
    const old = container.querySelector<HTMLImageElement>('img[data-serpiff-repo-path="b.png"]')!;
    const fresh = document.createElement('img');
    fresh.setAttribute('src', old.getAttribute('src')!);
    fresh.setAttribute('data-serpiff-repo-path', 'b.png');
    old.replaceWith(fresh);
    expect(fresh.className).toBe('');
    await act(async () => {
      fresh.dispatchEvent(new Event('load'));
    });
    await wait(0);
    expect(fresh.className).toContain('imageMarkAdded');
    // `fresh` was seen by that measure: its next load measures nothing.
    fresh.classList.remove(...fresh.classList);
    await act(async () => {
      fresh.dispatchEvent(new Event('load'));
    });
    await wait(0);
    expect(fresh.className).toBe('');
  });

  it('does not re-measure on the load of an image outside the panes', async () => {
    await mount();
    const b = container.querySelector<HTMLElement>('img[data-serpiff-repo-path="b.png"]')!;
    b.classList.remove(...b.classList);
    const outside = document.createElement('img');
    // A popover's avatar sits in the row but outside both panes' content.
    container.querySelector('[data-row-index]')!.appendChild(outside);
    await act(async () => {
      outside.dispatchEvent(new Event('load'));
    });
    await wait(0);
    expect(b.className).toBe('');
  });
});
