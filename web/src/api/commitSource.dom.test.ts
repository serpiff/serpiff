// @vitest-environment happy-dom
//
// The diff hooks over a commit (docs/design.md §28): with `readOnly` the
// context sends files / diff / rendered / diffs to the commit routes under
// `['commit', id, sha, ...]` (outside `invalidateSession`'s `['session', id]`),
// the LSP / source queries carry `commit=<sha>` and key under the commit (stage
// 4), and the review queries stay off — nothing positional is ever asked of
// head for a commit's code. Same raw `createRoot` setup as `useCallers.dom.test.ts`.

import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, createElement, useEffect } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffSourceProvider } from '../components/DiffSourceProvider/DiffSourceProvider';
import { useChainViewed } from '../lib/useChainViewed';
import { useAppStore } from '../store';
import { OFFLINE_TEST_DEFAULT_OPTIONS } from './queryDefaults';
import {
  invalidateSession,
  keys,
  useAllDiffs,
  useCalls,
  useCallers,
  useUsages,
  useDefinition,
  useFileDiff,
  useFiles,
  useHover,
  useLspStatus,
  useRenderedDiff,
  useSetFileState,
  useSinceViewedDiff,
  useSource,
  useResetFoldsForLayoutSwitch,
  useStorybookStatus,
  useQuestions,
  useSuggestions,
  useThreads,
} from './queries';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'a'.repeat(40);
const FILE = { path: 'src/a b.ts', collapsed: false, viewed: false };
let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const handle: { setFileState: ReturnType<typeof useSetFileState>['mutate'] } = { setFileState: () => undefined };

function Harness() {
  useFiles(7);
  useFileDiff(7, 'src/a b.ts');
  useRenderedDiff(7, 'doc.md', true);
  useAllDiffs(7, true);
  useSinceViewedDiff(7, 'src/a b.ts', true);
  useHover(7, 'src/a b.ts', 1, 2, true);
  useDefinition(7, 'src/a b.ts', 1, 2, true, 'definition');
  useCalls(7, 'src/a b.ts', 1, 2, true);
  useCallers(7, 'src/a b.ts', 1, 2, true);
  useUsages(7, 'src/a b.ts', 1, 2, true);
  useSource(7, 'src/a b.ts');
  useLspStatus(7);
  useThreads(7, true);
  useSuggestions(7);
  useStorybookStatus(7, 'src/a b.ts', true);
  const { mutate } = useSetFileState(7);
  useEffect(() => {
    handle.setFileState = mutate;
  }, [mutate]);
  return null;
}

function SessionHarness() {
  useFiles(7);
  useAllDiffs(7, true);
  useHover(7, 'src/a b.ts', 1, 2, true);
  return null;
}

function Files() {
  const files = useFiles(7);
  return createElement('output', { 'data-collapsed': String(files.data?.[0]?.collapsed) });
}

beforeEach(() => {
  apiGet.mockReset();
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  apiGet.mockImplementation(async (path) => {
    if (path.endsWith('/files')) return [FILE];
    if (path.endsWith('/diffs')) return { files: [{ path: 'src/a b.ts', diff: { head_sha: SHA, rows: [] }, rendered: null }] };
    return { head_sha: SHA, rows: [] };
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

async function mount(readOnly: boolean, commit: string | null, child: ReactNode = createElement(Harness)) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DiffSourceProvider, { readOnly, commit } as ComponentProps<typeof DiffSourceProvider>, child)));
  });
  await settle();
}
async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}


const probed: Record<string, unknown> = {};

function Probe() {
  const seen: Record<string, unknown> = {};
  seen.threads = useThreads(7, true).data;
  seen.suggestions = useSuggestions(7).data;
  seen.questions = useQuestions(7).data;
  seen.source = useSource(7, 'src/a b.ts').data;
  seen.sinceViewed = useSinceViewedDiff(7, 'src/a b.ts', true).data;
  seen.hover = useHover(7, 'src/a b.ts', 1, 2, true).data;
  seen.definition = useDefinition(7, 'src/a b.ts', 1, 2, true, 'definition').data;
  seen.calls = useCalls(7, 'src/a b.ts', 1, 2, true).data;
  seen.callers = useCallers(7, 'src/a b.ts', 1, 2, true).data;
  seen.usages = useUsages(7, 'src/a b.ts', 1, 2, true).data;
  seen.lspStatus = useLspStatus(7).data;
  seen.storybook = useStorybookStatus(7, 'src/a b.ts', true).data;
  seen.diff = useFileDiff(7, 'src/a b.ts').data;
  seen.rendered = useRenderedDiff(7, 'src/a b.ts', true).data;
  seen.allDiffs = useAllDiffs(7, true).data;
  useEffect(() => {
    Object.assign(probed, seen);
  });
  return null;
}

describe('cached head data never shows on a commit (docs/design.md §28)', () => {
  const p = 'src/a b.ts';
  function seed() {
    qc.setQueryData(keys.threads(7), { threads: [1] });
    qc.setQueryData(keys.suggestions(7), { suggestions: [1] });
    qc.setQueryData(keys.questions(7), { threads: [1] });
    qc.setQueryData(keys.source(7, p), { text: 'x' });
    qc.setQueryData(keys.sinceViewed(7, p), { decls: [1] });
    qc.setQueryData(keys.lspHover(7, p, 1, 2), { signature: 'x' });
    qc.setQueryData(keys.lspDefinition(7, p, 1, 2), { targets: [1] });
    qc.setQueryData(keys.lspCalls(7, p, 1, 2), { to: [1] });
    qc.setQueryData(keys.lspCallers(7, p, 1, 2), { callers: [1] });
    qc.setQueryData(keys.lspUsages(7, p, 1, 2), { usages: [1] });
    qc.setQueryData(keys.lspStatus(7), { enabled: true, languages: { head: 1 } });
    qc.setQueryData(keys.storybook(7, p), { base: { state: 'ready' }, head: { state: 'ready' }, stories: [1] });
    qc.setQueryData(keys.fileDiff(7, p), { rows: [1] });
    qc.setQueryData(keys.renderedDiff(7, p), { rows: [1] });
    qc.setQueryData(keys.allDiffs(7), { files: [1] });
  }

  const REVIEW_ONLY = ['threads', 'suggestions', 'questions', 'sinceViewed', 'storybook'];
  const COMMIT_SCOPED = ['source', 'hover', 'definition', 'calls', 'callers', 'usages', 'lspStatus'];

  it('returns no review data for a chosen commit, and the commit\'s own LSP answers rather than head\'s', async () => {
    seed();
    apiGet.mockImplementation(async (path) =>
      path.includes('commit=') ? { from: 'commit', rows: [], files: [] } : { head_sha: SHA, rows: [], files: [] },
    );
    await mount(true, SHA, createElement(Probe));
    for (const key of REVIEW_ONLY) expect(probed[key], key).toBeUndefined();
    for (const key of COMMIT_SCOPED) {
      expect(JSON.stringify(probed[key] ?? null), key).not.toContain('[1]');
      expect(JSON.stringify(probed[key] ?? null), key).not.toContain('"head"');
      expect(probed[key], key).toMatchObject({ from: 'commit' });
    }
    // The diff hooks read the commit's own cache (or nothing), never the session's.
    for (const key of ['diff', 'rendered', 'allDiffs']) {
      expect(JSON.stringify(probed[key] ?? null), key).not.toContain('[1]');
    }
  });

  it('returns no data at all while no commit is chosen, and sends nothing', async () => {
    seed();
    await mount(true, null, createElement(Probe));
    for (const key of [...REVIEW_ONLY, ...COMMIT_SCOPED]) expect(probed[key], key).toBeUndefined();
    for (const key of ['diff', 'rendered', 'allDiffs']) {
      expect(JSON.stringify(probed[key] ?? null), key).not.toContain('[1]');
    }
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('never shows the commit\'s answers in Changes (and vice versa)', async () => {
    qc.setQueryData(keys.commitLspHover(7, SHA, p, 1, 2), { signature: 'commit' });
    qc.setQueryData(keys.commitSource(7, SHA, p), { text: 'commit' });
    qc.setQueryData(keys.commitLspStatus(7, SHA), { enabled: true, languages: { commit: 1 } });
    // Fetched through other client functions than the mocked `apiGet`.
    qc.setQueryData(keys.threads(7), { threads: [] });
    qc.setQueryData(keys.suggestions(7), { suggestions: [] });
    qc.setQueryData(keys.questions(7), { threads: [] });
    apiGet.mockImplementation(async () => ({ signature: 'head', base: { state: 'ready' }, head: { state: 'ready' }, rows: [], files: [] }));
    await mount(false, null, createElement(Probe));
    expect(probed.hover).toMatchObject({ signature: 'head' });
    expect(JSON.stringify(probed.source)).not.toContain('commit');
    expect(JSON.stringify(probed.lspStatus)).not.toContain('commit');
  });

  it('still reads the cache in Changes', async () => {
    seed();
    apiGet.mockImplementation(async () => ({ base: { state: 'ready' }, head: { state: 'ready' }, rows: [], files: [] }));
    await mount(false, null, createElement(Probe));
    expect(probed.threads).toEqual({ threads: [1] });
    expect(probed.hover).toEqual({ signature: 'x' });
  });
});

describe('a layout switch made in Commits (docs/design.md §28)', () => {
  const trigger: { run: () => void } = { run: () => undefined };
  let switcherId = 7;
  function Switcher() {
    const run = useResetFoldsForLayoutSwitch(switcherId);
    useEffect(() => {
      trigger.run = run;
    }, [run]);
    return null;
  }

  it('sends nothing while the commit shows and folds the session\'s files once Changes is back', async () => {
    qc.setQueryData(keys.files(7), [{ path: 'a.ts', viewed: true, generated: false, collapsed: false }]);
    await mount(true, SHA, createElement(Switcher));
    await act(async () => {
      trigger.run();
    });
    expect(apiPut).not.toHaveBeenCalled();
    await mount(false, null, createElement(Switcher));
    expect(apiPut).toHaveBeenCalledTimes(1);
    expect(apiPut.mock.calls[0]![0]).toBe('/api/sessions/7/state/a.ts');
  });

  it('drops the pending switch when another session is opened before Changes is back', async () => {
    qc.setQueryData(keys.files(7), [{ path: 'a.ts', viewed: true, generated: false, collapsed: false }]);
    qc.setQueryData(keys.files(8), [{ path: 'b.ts', viewed: true, generated: false, collapsed: false }]);
    switcherId = 7;
    await mount(true, SHA, createElement(Switcher));
    await act(async () => {
      trigger.run();
    });
    // Same instance, another session, Changes: the switch made on 7 is not 8's.
    switcherId = 8;
    await mount(false, null, createElement(Switcher));
    expect(apiPut).not.toHaveBeenCalled();
    // And it does not come back when 7 is opened again.
    switcherId = 7;
    await mount(false, null, createElement(Switcher));
    expect(apiPut).not.toHaveBeenCalled();
    switcherId = 7;
  });
});

describe('a peek chain\'s viewed state (docs/design.md §28)', () => {
  const p = 'src/a b.ts';
  const seen: { viewed: Array<boolean | null | 'unknown'> } = { viewed: [] };
  const frozen = { path: p, key: 'func:x', in_diff: true, viewed: false } as never;
  function ChainProbe() {
    const viewed = useChainViewed(7, [{ decl: frozen, fromLocalIndex: null, callLine: 1 }] as never);
    useEffect(() => {
      seen.viewed = viewed;
    });
    return null;
  }
  const entry = (viewed: boolean) => ({ decls: [{ key: 'func:x', viewed, status: 'changed', changed_since_viewed: false }] });

  it('reads the chosen commit\'s own diff, not the session\'s', async () => {
    qc.setQueryData(keys.fileDiff(7, p), entry(true));
    apiGet.mockImplementation(async (path: string) => (path.endsWith('/files') ? [] : { head_sha: SHA, rows: [], ...entry(false) }));
    await mount(true, SHA, createElement(ChainProbe));
    expect(apiGet.mock.calls.map((c) => c[0])).toContain(`/api/sessions/7/commits/${SHA}/diff/src/a%20b.ts`);
    expect(seen.viewed).toEqual([false]);
  });

  it('reads nothing of the session\'s cache while no commit is chosen', async () => {
    qc.setQueryData(keys.fileDiff(7, p), entry(true));
    await mount(true, null, createElement(ChainProbe));
    // Not the session's `true`, and not the frozen `false` either (Issue #612): not known yet.
    expect(seen.viewed).toEqual(['unknown']);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('still reads the session\'s diff in Changes', async () => {
    qc.setQueryData(keys.fileDiff(7, p), entry(true));
    await mount(false, null, createElement(ChainProbe));
    expect(seen.viewed).toEqual([true]);
  });
});

describe('a commit as the diff source', () => {
  it('asks the commit routes and caches under [commit, id, sha, ...]', async () => {
    await mount(true, SHA);
    const asked = apiGet.mock.calls.map((c) => c[0]);
    expect(asked).toContain(`/api/sessions/7/commits/${SHA}/files`);
    expect(asked).toContain(`/api/sessions/7/commits/${SHA}/diff/src/a%20b.ts`);
    expect(asked).toContain(`/api/sessions/7/commits/${SHA}/rendered/doc.md`);
    expect(asked).toContain(`/api/sessions/7/commits/${SHA}/diffs`);
    expect(qc.getQueryData(keys.commitFiles(7, SHA))).toEqual([FILE]);
    expect(keys.commitDiff(7, SHA, 'p')).toEqual(['commit', 7, SHA, 'diff', 'p']);
    // The all-diffs response seeds the commit's own diff cache, not the session's.
    expect(qc.getQueryData(keys.commitDiff(7, SHA, 'src/a b.ts'))).toBeDefined();
    expect(qc.getQueryData(keys.fileDiff(7, 'src/a b.ts'))).toBeUndefined();
  });

  it('asks the commit\'s LSP and source routes with commit=<sha>, under the commit\'s keys', async () => {
    await mount(true, SHA);
    const asked = apiGet.mock.calls.map((c) => c[0]);
    const q = 'path=src%2Fa+b.ts&line=1&character=2';
    expect(asked).toContain(`/api/sessions/7/lsp/hover?${q}&commit=${SHA}`);
    expect(asked).toContain(`/api/sessions/7/lsp/definition?${q}&commit=${SHA}`);
    expect(asked).toContain(`/api/sessions/7/lsp/calls?${q}&commit=${SHA}`);
    expect(asked).toContain(`/api/sessions/7/lsp/callers?${q}&commit=${SHA}`);
    expect(asked).toContain(`/api/sessions/7/lsp/usages?${q}&commit=${SHA}`);
    expect(asked).toContain(`/api/sessions/7/lsp/status?commit=${SHA}`);
    expect(asked).toContain(`/api/sessions/7/source/src/a%20b.ts?commit=${SHA}`);
    const p = 'src/a b.ts';
    expect(qc.getQueryState(keys.commitLspHover(7, SHA, p, 1, 2))?.status).toBe('success');
    expect(qc.getQueryState(keys.commitLspDefinition(7, SHA, p, 1, 2))?.status).toBe('success');
    expect(qc.getQueryState(keys.commitLspCalls(7, SHA, p, 1, 2))?.status).toBe('success');
    expect(qc.getQueryState(keys.commitLspCallers(7, SHA, p, 1, 2))?.status).toBe('success');
    expect(qc.getQueryState(keys.commitLspUsages(7, SHA, p, 1, 2))?.status).toBe('success');
    expect(qc.getQueryState(keys.commitLspStatus(7, SHA))?.status).toBe('success');
    expect(qc.getQueryState(keys.commitSource(7, SHA, p))?.status).toBe('success');
    // Nothing of head's LSP / source keys was created.
    expect(qc.getQueryCache().findAll({ queryKey: ['session', 7, 'lsp'] })).toEqual([]);
    expect(qc.getQueryCache().findAll({ queryKey: ['session', 7, 'source'] })).toEqual([]);
  });

  it('never asks head (no commit=) for LSP or source, and never reaches the review routes', async () => {
    await mount(true, SHA);
    const asked = apiGet.mock.calls.map((c) => c[0]);
    for (const scoped of ['/lsp/', '/source/']) {
      expect(asked.filter((p) => p.includes(scoped) && !p.includes(`commit=${SHA}`)), scoped).toEqual([]);
    }
    for (const forbidden of ['/threads', '/suggestions', '/storybook/', '/since-viewed/']) {
      expect(asked.filter((p) => p.includes(forbidden)), forbidden).toEqual([]);
    }
    // And nothing else went to the session's own routes.
    expect(asked.filter((p) => !p.includes('/commits/') && !p.includes('commit='))).toEqual([]);
  });

  it('a push (invalidateSession) leaves the commit\'s LSP answers and source alone', async () => {
    await mount(true, SHA);
    await act(async () => {
      await invalidateSession(qc, 7);
    });
    for (const q of qc.getQueryCache().findAll({ queryKey: ['commit', 7, SHA, 'lsp'] })) expect(q.state.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.commitSource(7, SHA, 'src/a b.ts'))?.isInvalidated).toBe(false);
  });

  it('asks nothing until a commit is chosen', async () => {
    await mount(true, null);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('keeps the session routes for the session\'s own diff', async () => {
    await mount(false, null, createElement(SessionHarness));
    const asked = apiGet.mock.calls.map((c) => c[0]);
    expect(asked).toContain('/api/sessions/7/files');
    expect(asked).toContain('/api/sessions/7/diffs');
    expect(asked).toContain('/api/sessions/7/lsp/hover?path=src%2Fa+b.ts&line=1&character=2');
    expect(asked.some((p) => p.includes('commit='))).toBe(false);
    expect(asked.some((p) => p.includes('/commits/'))).toBe(false);
  });

  it('a push (invalidateSession) leaves the commit\'s files and diffs alone', async () => {
    await mount(true, SHA);
    await act(async () => {
      await invalidateSession(qc, 7);
    });
    expect(qc.getQueryState(keys.commitFiles(7, SHA))?.isInvalidated).toBe(false);
    expect(qc.getQueryState(keys.commitAllDiffs(7, SHA))?.isInvalidated).toBe(false);
  });

  it('folds a file locally and sends nothing to the server', async () => {
    await mount(true, SHA, createElement(Files));
    expect(container.querySelector('output')?.getAttribute('data-collapsed')).toBe('false');
    await mount(true, SHA, createElement('div', null, createElement(Harness), createElement(Files)));
    apiGet.mockClear();
    await act(async () => {
      handle.setFileState({ path: 'src/a b.ts', patch: { collapsed: true } });
    });
    expect(container.querySelector('output')?.getAttribute('data-collapsed')).toBe('true');
    // A Viewed patch is dropped entirely.
    await act(async () => {
      handle.setFileState({ path: 'src/a b.ts', patch: { viewed: true, collapsed: true } });
    });
    expect(useAppStore.getState().commitCollapsed).toEqual({ [SHA]: { 'src/a b.ts': true } });
    expect(apiGet).not.toHaveBeenCalled();
    // Nothing is written to the session either.
    expect(apiPut).not.toHaveBeenCalled();
  });
});

// A Viewed save is sent while the OS says offline too (the app-wide mutation `networkMode: 'always'`, docs/design.md §108);
// with `'online'` the PUT would stay `paused` and the checkbox would stay "sending".
function SaveOnly() {
  const { mutate } = useSetFileState(7);
  useEffect(() => {
    handle.setFileState = mutate;
  }, [mutate]);
  return null;
}

describe('the Viewed save while the OS says offline', () => {
  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: OFFLINE_TEST_DEFAULT_OPTIONS });
  });
  afterEach(() => {
    // Unmount first: going back online with the tree mounted would resume work outside the test.
    // `finally`: a throwing unmount must not leave the next tests offline.
    try {
      act(() => root.unmount());
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('PUTs the state', async () => {
    onlineManager.setOnline(false);
    await mount(false, null, createElement(SaveOnly));
    await act(async () => {
      handle.setFileState({ path: 'src/a b.ts', patch: { viewed: true } });
    });
    await settle();
    expect(apiPut).toHaveBeenCalledWith('/api/sessions/7/state/src/a%20b.ts', expect.objectContaining({ viewed: true }));
  });
});
