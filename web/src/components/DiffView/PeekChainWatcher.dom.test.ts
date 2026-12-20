// @vitest-environment happy-dom
//
// `PeekChainWatcher` (docs/design.md §10「読み終えたら閉じる」, Issue #612): a link's Viewed is read from
// its file's `FileDiff`, then the file list, and is "unknown" when neither has it — never from the
// `DeclRef`'s frozen value. Only a real `false → true` closes the chain, so the real value replacing
// an unknown (or stale frozen) one does not close a card the reader just opened.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FILES } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { DeclRef, DeclSummary, FileEntry } from '../../api/types';
import type { PeekChain } from '../../lib/peekChain';
import { PeekChainWatcher } from './SplitDiff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = 7;
const PATH = 'src/a.ts';
const KEY = 'func:x';

const decl = (viewed: boolean | null): DeclRef => ({
  path: PATH,
  key: KEY,
  name: 'x',
  kind: 'func',
  start_line: 1,
  end_line: 3,
  in_repo: true,
  in_diff: true,
  status: 'modified',
  viewed,
  changed_since_viewed: false,
  is_definition_site: true,
  name_span: { line: 1, start_char: 5, end_char: 6 },
  resolved_line: 1,
  resolved_char: 5,
  narrowed: false,
  head_end_line: null,
});

// A stale, frozen `viewed: false` from the Calls response.
const CHAIN: PeekChain = [{ decl: decl(false), fromLocalIndex: null }];

const diffWith = (viewed: boolean) => ({
  head_sha: 'h',
  rows: [],
  decls: [{ key: KEY, kind: 'func', name: 'x', status: 'modified', viewed, changed_since_viewed: false }],
});
const summary = (viewed: boolean): DeclSummary => ({
  key: KEY,
  kind: 'func',
  name: 'x',
  status: 'modified',
  viewed,
  changed_since_viewed: false,
  since_viewed: false,
});
const filesWith = (viewed: boolean): FileEntry[] => [{ ...FILES[0]!, path: PATH, decls: [summary(viewed)] }];

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let fetchMock: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<Response>>>;
let onCloseAt: ReturnType<typeof vi.fn<(row: number, depth: number) => void>>;

function mount(chain: PeekChain = CHAIN) {
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(PeekChainWatcher, { sessionId: SESSION, row: 4, chain, onCloseAt }),
      ),
    ),
  );
}

// The query observers notify React on a later tick (TanStack's notifyManager), so wait it out inside act.
const put = (key: readonly unknown[], data: unknown) =>
  act(async () => {
    qc.setQueryData(key, data);
    await new Promise((r) => setTimeout(r, 5));
  });

beforeEach(() => {
  fetchMock = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal('fetch', fetchMock);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onCloseAt = vi.fn<(row: number, depth: number) => void>();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

describe('PeekChainWatcher', () => {
  it('does not close when the FileDiff arrives with the real value true over a stale frozen false', async () => {
    mount();
    await put(keys.fileDiff(SESSION, PATH), diffWith(true));
    expect(onCloseAt).not.toHaveBeenCalled();
  });

  it('does not close when the file list arrives with true over a stale frozen false', async () => {
    mount();
    await put(keys.files(SESSION), filesWith(true));
    expect(onCloseAt).not.toHaveBeenCalled();
  });

  it('reads the file list\'s value from the start, with no FileDiff', async () => {
    await put(keys.files(SESSION), filesWith(true));
    mount();
    // Real true, then a real untick and tick of it through the file list: the tick closes.
    await put(keys.files(SESSION), filesWith(false));
    expect(onCloseAt).not.toHaveBeenCalled();
    await put(keys.files(SESSION), filesWith(true));
    expect(onCloseAt).toHaveBeenCalledWith(4, 0);
  });

  it('still closes on a real false → true in the FileDiff', async () => {
    await put(keys.fileDiff(SESSION, PATH), diffWith(false));
    mount();
    await put(keys.fileDiff(SESSION, PATH), diffWith(true));
    expect(onCloseAt).toHaveBeenCalledTimes(1);
    expect(onCloseAt).toHaveBeenCalledWith(4, 0);
  });

  it('closes on a real false → true in the file list alone', async () => {
    await put(keys.files(SESSION), filesWith(false));
    mount();
    await put(keys.files(SESSION), filesWith(true));
    expect(onCloseAt).toHaveBeenCalledWith(4, 0);
  });

  it('prefers the FileDiff over the file list', async () => {
    await put(keys.files(SESSION), filesWith(true));
    await put(keys.fileDiff(SESSION, PATH), diffWith(false));
    mount();
    await put(keys.fileDiff(SESSION, PATH), diffWith(true));
    expect(onCloseAt).toHaveBeenCalledWith(4, 0);
  });

  it('closes only the inner link when the outer one is unknown and the inner one is really ticked', async () => {
    const OTHER = 'src/b.ts';
    const inner = { ...decl(false), path: OTHER };
    await put(keys.fileDiff(SESSION, OTHER), diffWith(false));
    const two: PeekChain = [
      { decl: decl(false), fromLocalIndex: null },
      { decl: inner, fromLocalIndex: 0 },
    ];
    mount(two);
    await put(keys.fileDiff(SESSION, OTHER), diffWith(true));
    expect(onCloseAt).toHaveBeenCalledWith(4, 1);
  });

  it('does not fetch the file list when it is already cached', () => {
    qc.setQueryData(keys.files(SESSION), filesWith(true));
    mount();
    expect(fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.endsWith('/files'))).toEqual([]);
  });

  it('fetches the file list once when it is not cached', () => {
    mount();
    expect(fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.endsWith('/files'))).toHaveLength(1);
  });
});
