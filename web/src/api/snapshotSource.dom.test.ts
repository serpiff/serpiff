// @vitest-environment happy-dom
//
// The diff hooks over a Develop worktree snapshot (docs/design.md §69): with a `snapshot` the context sends files /
// diff / rendered / diffs to `worktree-changes/{base}/{tree}/...` under `['snapshot', id, base, tree, ...]` (outside
// `['session', id]` and `['commit', id]`, keyed by the pair of SHAs: the same pair reads nothing again), blobs go to
// `blob/{base|head}`, and the LSP positional requests stay on head with `snapshot_base` / `snapshot_tree` added (their
// keys carry the pair), while status, source and token-kind are head's own. Same raw `createRoot` setup as
// `commitSource.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffSourceProvider } from '../components/DiffSourceProvider/DiffSourceProvider';
import { DevelopScopeProvider } from '../lib/developScope';
import { SESSION_SOURCE } from '../lib/diffSource';
import { useAppStore } from '../store';
import { blobUrl } from './client';
import {
  fileDiffQueryOptions,
  keys,
  lspScopeOf,
  scopedKeys,
  useAllDiffs,
  useCalls,
  useDefinition,
  useFileDiff,
  useFiles,
  useHover,
  useLspStatus,
  useRenderedDiff,
  useSetFileState,
  useResetFoldsForLayoutSwitch,
  useSource,
  useThreads,
} from './queries';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const getThreads = vi.fn<(id: number) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
  getThreads: (id: number) => getThreads(id),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const TREE2 = 'd'.repeat(40);
const SNAP = { base: BASE, tree: TREE };
const SHA = 'a'.repeat(40);
const FILE = { path: 'src/a b.ts', collapsed: false, viewed: false };
const ROOT = `/api/sessions/7/worktree-changes/${BASE}/${TREE}`;
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const handle: { setFileState: ReturnType<typeof useSetFileState>['mutate']; resetFolds: () => void } = { setFileState: () => undefined, resetFolds: () => undefined };

function Harness() {
  useFiles(7);
  useFileDiff(7, 'src/a b.ts');
  useRenderedDiff(7, 'doc.md', true);
  useAllDiffs(7, true);
  useHover(7, 'src/a b.ts', 1, 2, true);
  useDefinition(7, 'src/a b.ts', 1, 2, true, 'definition');
  useCalls(7, 'src/a b.ts', 1, 2, true);
  useSource(7, 'src/a b.ts');
  useLspStatus(7);
  useThreads(7, true);
  const { mutate } = useSetFileState(7);
  const resetFolds = useResetFoldsForLayoutSwitch(7);
  useEffect(() => {
    handle.setFileState = mutate;
    handle.resetFolds = resetFolds;
  }, [mutate, resetFolds]);
  return null;
}

function FilesProbe() {
  const files = useFiles(7);
  return createElement('output', { 'data-collapsed': String(files.data?.[0]?.collapsed) });
}

beforeEach(() => {
  apiGet.mockReset();
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  getThreads.mockReset();
  getThreads.mockResolvedValue({ head_sha: 'h', last_review_at: null, threads: [], poll_interval_secs: 30 });
  apiGet.mockImplementation(async (path) => {
    if (path.endsWith('/files')) return [FILE];
    if (path.endsWith('/diffs')) return { files: [{ path: 'src/a b.ts', diff: { head_sha: TREE, rows: [] }, rendered: null }] };
    return { head_sha: TREE, rows: [] };
  });
  qc = new QueryClient();
  useAppStore.setState({ commitCollapsed: {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mount(props: { readOnly: boolean; commit: string | null; snapshot: { base: string; tree: string } | null }, child: ReactNode = createElement(Harness)) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DiffSourceProvider, props as ComponentProps<typeof DiffSourceProvider>, child)));
  });
  await settle();
}

const calls = () => apiGet.mock.calls.map((c) => c[0]);

describe('a Develop worktree snapshot as the diff source', () => {
  it('sends files, diff, rendered and diffs to the worktree-changes routes, and keys them by the pair of SHAs', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP });
    expect(calls()).toContain(`${ROOT}/files`);
    expect(calls()).toContain(`${ROOT}/diff/src/a%20b.ts`);
    expect(calls()).toContain(`${ROOT}/rendered/doc.md`);
    expect(calls()).toContain(`${ROOT}/diffs`);
    expect(qc.getQueryData(scopedKeys.files(7, SNAP))).toEqual([FILE]);
    expect(qc.getQueryData(keys.snapshotFiles(7, SNAP))).toEqual([FILE]);
    expect(qc.getQueryData(keys.snapshotDiff(7, SNAP, 'src/a b.ts'))).toBeDefined();
    expect(qc.getQueryData(keys.snapshotRendered(7, SNAP, 'doc.md'))).toBeDefined();
    expect(qc.getQueryData(keys.snapshotAllDiffs(7, SNAP))).toBeDefined();
    // Not the session's own caches, nor a commit's.
    expect(qc.getQueryData(keys.files(7))).toBeUndefined();
    expect(qc.getQueryData(keys.fileDiff(7, 'src/a b.ts'))).toBeUndefined();
    expect(calls().some((p) => p.includes('/commits/'))).toBe(false);
  });

  it('seeds the per-file caches from /diffs under the snapshot\'s keys', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP });
    expect(qc.getQueryData(keys.snapshotDiff(7, SNAP, 'src/a b.ts'))).toEqual({ head_sha: TREE, rows: [] });
  });

  it('does not read again for a snapshot made again with the same pair, and reads the new pair\'s', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP });
    const before = calls().length;
    await mount({ readOnly: true, commit: null, snapshot: { ...SNAP } });
    expect(calls().length).toBe(before);
    await mount({ readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE2 } });
    expect(calls()).toContain(`/api/sessions/7/worktree-changes/${BASE}/${TREE2}/files`);
  });

  it('waits (reads nothing of the diff) while no snapshot is made yet', async () => {
    await mount({ readOnly: true, commit: null, snapshot: null });
    expect(calls().filter((p) => p.includes('/files') || p.includes('/diff'))).toEqual([]);
    expect(calls().some((p) => p.includes('/lsp/hover'))).toBe(false);
  });

  it('keeps the LSP on head: the positional requests add snapshot_base / snapshot_tree, status and source take no pair', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP });
    const pair = `&snapshot_base=${BASE}&snapshot_tree=${TREE}`;
    const hover = calls().find((p) => p.startsWith('/api/sessions/7/lsp/hover?'));
    expect(hover).toBeDefined();
    expect(hover).toContain(pair);
    expect(hover).not.toContain('commit=');
    expect(calls().find((p) => p.startsWith('/api/sessions/7/lsp/definition?'))).toContain(pair);
    expect(calls().find((p) => p.startsWith('/api/sessions/7/lsp/calls?'))).toContain(pair);
    expect(calls()).toContain('/api/sessions/7/lsp/status');
    expect(calls().find((p) => p.startsWith('/api/sessions/7/source'))).not.toContain('snapshot_');
    // Keyed under head's lsp prefix with the pair after the position, so a snapshot's `in_diff` never lands on another's.
    expect(qc.getQueryCache().find({ queryKey: [...keys.lspHover(7, 'src/a b.ts', 1, 2), 'snapshot', BASE, TREE] })).toBeDefined();
  });

  it('leaves the review queries off', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP });
    expect(calls().some((p) => p.endsWith('/threads') || p.includes('/since-viewed/'))).toBe(false);
  });

  it('reads no line threads inside the diff (outside the Develop scope), but does in the Develop scope\'s own cache', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP });
    expect(getThreads).not.toHaveBeenCalled();
    function Scoped() {
      return createElement(DevelopScopeProvider, { value: true }, createElement(Harness));
    }
    await mount({ readOnly: true, commit: null, snapshot: SNAP }, createElement(Scoped));
    expect(getThreads).toHaveBeenCalledWith(7);
    expect(qc.getQueryData(keys.developThreads(7))).toBeDefined();
    expect(qc.getQueryData(keys.threads(7))).toBeUndefined();
  });

  it('keeps a file fold in the store (keyed by the left side), sends nothing, and drops every other patch', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP }, createElement('div', null, createElement(Harness), createElement(FilesProbe)));
    act(() => handle.setFileState({ path: 'src/a b.ts', patch: { collapsed: true } }));
    expect(useAppStore.getState().commitCollapsed[`snapshot:7:${BASE}`]).toEqual({ 'src/a b.ts': true });
    act(() => handle.setFileState({ path: 'src/a b.ts', patch: { viewed: true } }));
    expect(useAppStore.getState().commitCollapsed[`snapshot:7:${BASE}`]).toEqual({ 'src/a b.ts': true });
    await settle();
    // The fold is laid over the file list by `useFiles`' select.
    expect(container.querySelector('output')?.getAttribute('data-collapsed')).toBe('true');
    // A snapshot of the same left side made again keeps the fold.
    await mount({ readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE2 } }, createElement(FilesProbe));
    expect(container.querySelector('output')?.getAttribute('data-collapsed')).toBe('true');
  });
});

describe('a layout switch over a snapshot', () => {
  it('sends no fold request (the folds are the reader\'s own, in the store)', async () => {
    await mount({ readOnly: true, commit: null, snapshot: SNAP });
    act(() => handle.resetFolds());
    await settle();
    expect(apiPut).not.toHaveBeenCalled();
  });
});

describe('the pure source helpers', () => {
  it('builds the three flavours of diff query: session, commit, snapshot', () => {
    expect(fileDiffQueryOptions(7, 'a.ts').queryKey).toEqual(keys.fileDiff(7, 'a.ts'));
    expect(fileDiffQueryOptions(7, 'a.ts', SHA).queryKey).toEqual(keys.commitDiff(7, SHA, 'a.ts'));
    expect(fileDiffQueryOptions(7, 'a.ts', SNAP).queryKey).toEqual(['snapshot', 7, BASE, TREE, 'diff', 'a.ts']);
    expect(fileDiffQueryOptions(7, 'a.ts', SNAP, true).queryKey).toEqual(['snapshot', 7, BASE, TREE, 'diff', 'a.ts', 'force']);
    expect(fileDiffQueryOptions(7, 'a.ts', SHA, true).queryKey).toEqual(keys.commitDiffForce(7, SHA, 'a.ts'));
  });

  it('builds the blob URLs of the three flavours', () => {
    expect(blobUrl(7, 'base', 'x y.png')).toBe('/api/sessions/7/blob/base/x%20y.png');
    expect(blobUrl(7, 'base', 'x.png', undefined, SHA)).toBe(`/api/sessions/7/commits/${SHA}/blob/parent/x.png`);
    expect(blobUrl(7, 'head', 'x.png', undefined, SHA)).toBe(`/api/sessions/7/commits/${SHA}/blob/commit/x.png`);
    expect(blobUrl(7, 'base', 'x y.png', undefined, SNAP)).toBe(`${ROOT}/blob/base/x%20y.png`);
    expect(blobUrl(7, 'head', 'x.png', undefined, SNAP)).toBe(`${ROOT}/blob/head/x.png`);
  });

  it('scopes the LSP: head, a commit\'s worktree, or head with the snapshot pair', () => {
    expect(lspScopeOf(SESSION_SOURCE)).toEqual({ available: true, commit: null, snapshot: null, param: '' });
    expect(lspScopeOf({ readOnly: true, commit: SHA, snapshot: null })).toEqual({ available: true, commit: SHA, snapshot: null, param: `&commit=${SHA}` });
    expect(lspScopeOf({ readOnly: true, commit: null, snapshot: SNAP })).toEqual({
      available: true,
      commit: null,
      snapshot: SNAP,
      param: `&snapshot_base=${BASE}&snapshot_tree=${TREE}`,
    });
    expect(lspScopeOf({ readOnly: true, commit: null, snapshot: null }).available).toBe(false);
  });
});
