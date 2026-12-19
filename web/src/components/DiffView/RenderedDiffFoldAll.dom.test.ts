// @vitest-environment happy-dom
//
// A pending "expand changed declarations" (Issue #137, docs/design.md §7
// "ファイルの宣言の一括開閉") in a real `RenderedDiff` that is mounted BEFORE
// its file diff arrives: spent after the clear that the arrival triggers.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { RenderedDiff } from './RenderedDiff';

let diff: () => Promise<unknown>;
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url === '/api/sessions/1/diff/notes.md') return diff();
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
// row0: unchanged front matter block, row1: changed front matter block.
const RENDERED: RenderedRow[] = [
  { base: para('same', 1), head: para('same', 1), status: 'unchanged', added: 0, removed: 0 },
  { base: para('old words', 2), head: para('new text', 2), status: 'modified', added: 1, removed: 1 },
];
const DIFF = (header: Partial<DeclEntry>): FileDiff =>
  ({
    rows: [
      { kind: 'context', left: { number: 1, text: 'same' }, right: { number: 1, text: 'same' } },
      { kind: 'modified', left: { number: 2, text: 'old words' }, right: { number: 2, text: 'new text' } },
    ],
    added: 1,
    removed: 1,
    binary: false,
    decls: [
      {
        key: 'header',
        kind: 'header',
        name: '',
        status: 'modified',
        segments: [{ start: 0, end: 2 }],
        viewed: false,
        collapsed: false,
        changed_since_viewed: false,
        since_viewed: false,
        name_span: null,
        ...header,
      },
    ],
  }) as unknown as FileDiff;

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
  useAppStore.setState({
    selectedSessionId: 1,
    hideViewed: false,
    diffLayout: 'split',
    declFolds: new Map(),
    pendingDeclExpand: new Set(),
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: RENDERED });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RenderedDiff pending expand (#137)', () => {
  it('mounted before the diff arrives, it opens the changed declarations once decls appear', async () => {
    let release: (v: FileDiff) => void = () => {};
    diff = () => new Promise<FileDiff>((r) => (release = r));
    useAppStore.getState().requestDeclExpand(PATH);
    await mount();
    expect(useAppStore.getState().pendingDeclExpand.has(PATH)).toBe(true);
    await act(async () => release(DIFF({ collapsed: true, viewed: true })));
    await wait(0);
    await wait(0);
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
    expect(useAppStore.getState().declFolds.get(PATH)?.get('header')).toEqual({ folded: false, against: true });
  });

  it('drops the pending request when the diff fetch fails', async () => {
    let fail: (e: Error) => void = () => {};
    diff = () => new Promise((_, rej) => (fail = rej));
    useAppStore.getState().requestDeclExpand(PATH);
    await mount();
    expect(useAppStore.getState().pendingDeclExpand.has(PATH)).toBe(true);
    await act(async () => fail(new Error('boom')));
    await wait(0);
    await wait(0);
    expect(useAppStore.getState().pendingDeclExpand.size).toBe(0);
  });

  it('does nothing without a pending request', async () => {
    diff = async () => DIFF({});
    await mount();
    expect(useAppStore.getState().declFolds.get(PATH)).toBeUndefined();
  });
});
