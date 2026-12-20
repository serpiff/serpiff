// @vitest-environment happy-dom
//
// A real `RenderedDiff` where `HIGHLIGHT_API_SUPPORTED` is false (docs/design.md
// §19 "語単位の差分": without the Highlight API the whole unit stays tinted, no
// word-by-word comparison, no paired line). The constant is fixed when
// `searchHighlightRegistry` loads, so this needs a file of its own; the others
// (`RenderedDiffMeasure.dom.test.ts`) run with the API.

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
import { pairedInlineRanges } from './renderedInlineDiffDom';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
}));

vi.mock('./searchHighlightRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./searchHighlightRegistry')>()),
  HIGHLIGHT_API_SUPPORTED: false,
}));
vi.mock('./renderedInlineDiffDom', async (importOriginal) => {
  const original = await importOriginal<typeof import('./renderedInlineDiffDom')>();
  return { ...original, pairedInlineRanges: vi.fn(original.pairedInlineRanges) };
});

// The API itself is there; only the constant above says it is not.
class TestHighlight extends Set<Range> {
  priority = 0;
}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
Object.defineProperty(globalThis, 'CSS', { value: Object.assign({}, CSS, { highlights: new Map() }), configurable: true, writable: true });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  vi.mocked(pairedInlineRanges).mockClear();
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

describe('RenderedDiff without the Highlight API', () => {
  it('tints the whole unit instead of comparing word by word', async () => {
    await mount();
    expect(container.querySelectorAll('[class*="unitTintRemoved"]')).toHaveLength(1);
    expect(container.querySelectorAll('[class*="unitTintAdded"]')).toHaveLength(1);
    expect(container.querySelectorAll('[class*="unitPairedRemoved"], [class*="unitPairedAdded"]')).toHaveLength(0);
    expect(lines()).toHaveLength(0);
    expect(pairedInlineRanges).not.toHaveBeenCalled();
  });
});
