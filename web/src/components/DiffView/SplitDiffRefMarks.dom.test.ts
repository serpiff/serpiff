// @vitest-environment happy-dom
//
// The call sites of a Calls peek opened from a main-diff row (docs/design.md §10 / §12): while the
// chain's first link has `siteMarks`, the rows holding them get the line film (`.rowRef`) and the
// identifier mark, in Split and Unified; with the chain closed, nothing is left.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef, DiffRow } from '../../api/types';
import { rawRowsSignature } from '../../lib/rowsSignature';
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

const ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'context', left: { number: 2, text: '// 日本語 call(x)' }, right: { number: 2, text: '// 日本語 call(x)' } },
  { kind: 'added', left: null, right: { number: 3, text: 'call(); call();' } },
];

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

async function mount(over: Record<string, unknown> = {}) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: ROWS,
    path: 'src/a.ts',
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    isPullRequest: false,
    commentsHeld: false,
    sessionHeadSha: 'h',
    sinceViewedByKey: undefined,
    ...over,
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

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'src/a.ts', collapsed: false, viewed: false }];
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), showDiffSigns: true, diffLayout: 'split', windowWidth: 1920 });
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
  useAppStore.setState({ diffLayout: 'split', windowWidth: 1920 });
});

const range = (line: number, s: number, e: number) => ({ start_line: line, start_character: s, end_line: line, end_character: e });
const decl: DeclRef = {
  path: 'src/callee.ts', key: 'func:callee', name: 'callee', kind: 'func', start_line: 1, end_line: 3, in_repo: true, in_diff: false,
  status: null, viewed: null, changed_since_viewed: null, is_definition_site: true, name_span: null, resolved_line: 1, resolved_char: 0, narrowed: false,
  head_end_line: null,
};
function openPeek(siteMarks?: ReturnType<typeof range>[]) {
  useAppStore.getState().setPeeksForPath('src/a.ts', rawRowsSignature(ROWS), () => new Map([[2, [{ decl, fromLocalIndex: null, siteMarks }]]]));
}
const refRows = () => [...container.querySelectorAll('[data-row], [data-row-base]')].filter((r) => /rowRef/.test(r.className)).map((r) => Number(r.getAttribute('data-row')));
const refTexts = () => [...container.querySelectorAll('[data-row] mark, [data-uline-side] mark')].map((m) => m.textContent);

describe('SplitDiff call-site marks of an open Calls peek', () => {
  it('Split: marks the lines and identifiers named by the first link, Japanese text included', async () => {
    openPeek([range(2, 7, 11), range(3, 0, 4), range(3, 8, 12)]);
    await mount();
    expect(refRows()).toEqual([1, 2]);
    expect(refTexts()).toEqual(['call', 'call', 'call']);
  });

  it('Unified: the same', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    openPeek([range(2, 7, 11), range(3, 0, 4)]);
    await mount();
    expect(refRows()).toEqual([1, 2]);
    expect(refTexts()).toEqual(['call', 'call']);
  });

  it('marks nothing without siteMarks', async () => {
    openPeek(undefined);
    await mount();
    expect(refRows()).toEqual([]);
    expect(refTexts()).toEqual([]);
  });

  it('marks while the peek is open and nothing once it is closed', async () => {
    openPeek([range(3, 0, 4)]);
    await mount();
    expect(refRows()).toEqual([2]);
    expect(refTexts()).toEqual(['call']);
    act(() => useAppStore.getState().setPeeksForPath('src/a.ts', rawRowsSignature(ROWS), () => new Map()));
    await wait(0);
    expect(refRows()).toEqual([]);
    expect(refTexts()).toEqual([]);
  });

  describe('on a from-viewed replacement row', () => {
    // The last row's unit shows its `viewed_text` diff instead (docs/design.md §6): HEAD line 3 is still its right side.
    const unit = { key: 'func:f', kind: 'func', name: 'f', status: 'modified', segments: [{ start: 2, end: 3 }], viewed: true, collapsed: false, changed_since_viewed: true, since_viewed: true, name_span: null };
    const svRows: DiffRow[] = [{ kind: 'modified', left: { number: 3, text: 'call(old)' }, right: { number: 3, text: 'call(); call();' } }];
    const sv = () => ({ decls: [unit], sinceViewedByKey: new Map([['func:f', { key: 'func:f', rows: svRows }]]) });

    it('Split: marks the HEAD side', async () => {
      openPeek([range(3, 0, 4), range(3, 8, 12)]);
      await mount(sv());
      expect(container.querySelector('[data-row-kind="since-viewed-row"], [data-row-kind="row"][data-row="2"]')).not.toBeNull();
      expect(refRows()).toEqual([2]);
      expect(refTexts()).toEqual(['call', 'call']);
    });

    it('Unified: the same', async () => {
      useAppStore.setState({ diffLayout: 'unified' });
      openPeek([range(3, 0, 4)]);
      await mount(sv());
      // The `+` line of the replacement (no `data-row` there): the `-` line stays plain.
      expect(container.querySelectorAll('[class*="rowRef"]')).toHaveLength(1);
      expect(refTexts()).toEqual(['call']);
    });
  });
});
