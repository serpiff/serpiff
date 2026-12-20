// @vitest-environment happy-dom
//
// The grid's column variable of a real `RenderedDiff` (Issue #972, docs/design.md
// §19 "列の構成・宣言の Viewed" "列"): Split sets `renderedRowColumns` so the center
// line matches raw's; Unified sets none.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { renderedRowColumns } from '../../lib/diffColumns';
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

const gridVar = () => (container.querySelector('[data-rendered-grid]') as HTMLElement).style.getPropertyValue('--rendered-row-columns');

beforeEach(() => {
  useAppStore.setState({ selectedSessionId: 1, diffLayout: 'split', windowWidth: 1920 });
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
  useAppStore.setState({ diffLayout: 'split', windowWidth: 1920 });
});

describe('RenderedDiff center line', () => {
  it('Split: sets the columns', async () => {
    await mount();
    expect(gridVar()).toBe(renderedRowColumns());
  });

  it('Unified: sets none, so .rowUnified keeps its own columns', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount();
    expect(container.querySelector('[data-rendered-grid]')).not.toBeNull();
    expect(gridVar()).toBe('');
  });
});
