// @vitest-environment happy-dom
//
// The YAML parent key path on a real `SplitDiff`'s gap rows (Issue #850,
// docs/design.md §2 "YAML の親キーのパス"): drawn for a YAML file only, from
// the first line after the gap, and not for a gap at the end of the file.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow } from '../../api/types';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SplitDiff } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Rows 0-1 `spec:` / `  list:`, 2-37 under `spec.list`, row 38 `  other:`, 39-41
// under `spec.other`, a change at row 42, then 40 more lines. The gap before the
// change ends at row 39 (CONTEXT = 3), whose path is `spec.other`: a lookup of
// any neighbouring row (38 is `spec`, 37 is `spec.list`) gives another value.
// A second gap follows the change, at the end of the file.
const lines = [
  'spec:',
  '  list:',
  ...Array.from({ length: 36 }, (_, i) => `    k${i}: ${i}`),
  '  other:',
  ...Array.from({ length: 3 }, (_, i) => `    o${i}: ${i}`),
  '    z: 1',
  ...Array.from({ length: 40 }, (_, i) => `    m${i}: ${i}`),
];
const ROWS: DiffRow[] = lines.map((text, i) => {
  const n = i + 1;
  return text === '    z: 1'
    ? { kind: 'modified', left: { number: n, text }, right: { number: n, text: '    z: 2' } }
    : { kind: 'context', left: { number: n, text }, right: { number: n, text } };
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(path: string) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: ROWS,
    path,
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    isPullRequest: false,
    commentsHeld: false,
    sessionHeadSha: 'h',
    sinceViewedByKey: undefined,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: true, commit: null } as never,
          createElement(
            SearchProvider,
            { sessionId: 1 } as never,
            createElement('div', { ref: scroll }, createElement('div', { ref: content }, createElement(SplitDiff, props as never))),
          ),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

/** Each gap's key path element text (`null` when it has none), in DOM order. */
function gapPaths(): (string | null)[] {
  return [...container.querySelectorAll('[data-row-kind="gap"]')].map((g) => g.querySelector('[class*="gapPath"]')?.textContent ?? null);
}

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'src/a.ts', collapsed: false, viewed: false }];
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ diffLayout: 'split' });
});

describe('SplitDiff YAML gap path', () => {
  it('a YAML file: the path of the row after the gap, none for the gap at the end of the file', async () => {
    await mount('deploy/a.yaml');
    expect(gapPaths()).toEqual(['spec.other', null]);
  });

  it('Unified draws the same path', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount('deploy/a.yaml');
    expect(gapPaths()).toEqual(['spec.other', null]);
  });

  it('a non-YAML file: no path on any gap', async () => {
    await mount('package.json');
    expect(gapPaths()).toEqual([null, null]);
  });
});
