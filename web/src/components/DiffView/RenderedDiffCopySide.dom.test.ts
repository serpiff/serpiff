// @vitest-environment happy-dom
//
// The panes of a real `RenderedDiff` carry the markers `lib/copySide.ts` reads
// (docs/design.md §2「選択とコピー」, Issue #958): `data-copy-side` per pane,
// `data-copy-rendered`, and `data-rendered-grid` on the grid.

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
import { RenderedDiff } from './RenderedDiff';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'notes.md';
const para = (html: string, line: number): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${line}:1-${line}:9">${html}</p>`,
  start_line: line,
  end_line: line,
  units: [{ start_line: line, end_line: line }],
});
const RENDERED: RenderedRow[] = [
  { base: para('old words', 1), head: para('new text', 1), status: 'modified', added: 1, removed: 1 },
  { base: para('same', 3), head: para('same', 3), status: 'unchanged', added: 0, removed: 0 },
];
const DIFF: FileDiff = {
  rows: [
    { kind: 'modified', left: { number: 1, text: 'old words' }, right: { number: 1, text: 'new text' } },
    { kind: 'context', left: { number: 3, text: 'same' }, right: { number: 3, text: 'same' } },
  ],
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

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1, showDiffSigns: true, diffLayout: 'split', windowWidth: 1920 });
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
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ showDiffSigns: true, diffLayout: 'split', windowWidth: 1920 });
});


const panes = () => [...container.querySelectorAll('[data-copy-side]')].map((c) => [c.getAttribute('data-copy-side'), c.hasAttribute('data-copy-rendered'), c.textContent]);

describe('RenderedDiff copy-side markers', () => {
  it('Split: a left and a right pane per row, inside the rendered grid', async () => {
    await mount();
    expect(container.querySelectorAll('[data-rendered-grid]')).toHaveLength(1);
    expect(panes().map((p) => [p[0], p[1]])).toEqual([
      ['left', true],
      ['right', true],
    ]);
    expect(container.querySelector('[data-copy-side="left"]')!.textContent).toContain('old words');
  });

  it('Unified: every pane (a changed row, stacked base and head too) is `unified`', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount();
    const sides = panes().map((p) => p[0]);
    expect(sides.length).toBe(2);
    expect(sides.every((x) => x === 'unified')).toBe(true);
  });
});
