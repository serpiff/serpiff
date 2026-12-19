// @vitest-environment happy-dom
//
// The declaration name on a real `SplitDiff`'s gap rows (Issue #1031,
// docs/design.md §2 "gap の行の宣言の名前"): drawn for a gap inside a unit
// whose name row is above or inside the gap (also when it is directly above),
// in Split and Unified.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, DiffRow } from '../../api/types';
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

// 50 rows, a change at row 46, so the gap before it covers up to row 42
// (CONTEXT = 3) and there is no gap after it. One unit spans every row.
const ROWS: DiffRow[] = Array.from({ length: 50 }, (_, i) => {
  const n = i + 1;
  const text = `  line ${n}`;
  return i === 46
    ? { kind: 'modified', left: { number: n, text }, right: { number: n, text: `${text}!` } }
    : { kind: 'context', left: { number: n, text }, right: { number: n, text } };
});

/** A `header` unit for row 0 (`package a`), then `func Foo` over the rest, whose name is on head line `nameLine`; the anchor is its first row (1). */
function foo(nameLine: number): DeclEntry[] {
  const header = { key: 'header', kind: 'header', name: '', status: 'unchanged', segments: [{ start: 0, end: 1 }], viewed: false, collapsed: false, changed_since_viewed: false, name_span: null } as DeclEntry;
  const func = {
    key: 'func:Foo',
    kind: 'func',
    name: 'Foo',
    status: 'modified',
    segments: [{ start: 1, end: 50 }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    name_span: { line: nameLine, start_char: 0, end_char: 3 },
  } as DeclEntry;
  return [header, func];
}

function mk(kind: string, name: string, start: number, end: number, nameLine: number | null, status: string): DeclEntry {
  return {
    key: `${kind}:${name}`,
    kind,
    name,
    status,
    segments: [{ start, end }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    name_span: nameLine === null ? null : { line: nameLine, start_char: 0, end_char: name.length },
  } as DeclEntry;
}

/** 50 rows with a change at `changeRow` only. */
function rowsChangedAt(changeRow: number): DiffRow[] {
  return ROWS.map((_, i) => {
    const n = i + 1;
    const text = `  line ${n}`;
    return i === changeRow
      ? { kind: 'modified', left: { number: n, text }, right: { number: n, text: `${text}!` } }
      : { kind: 'context', left: { number: n, text }, right: { number: n, text } };
  });
}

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

async function mount(rows: DiffRow[], decls: DeclEntry[]) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows,
    path: 'pkg/a.go',
    scrollElRef: scroll,
    contentRef: content,
    decls,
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

/** Each gap's name element text (`null` when it has none), in DOM order. */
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

describe('SplitDiff gap declaration name', () => {
  it('no doc comment: the anchor row is the name row, and the gap right below it still shows the name', async () => {
    await mount(ROWS, foo(2));
    expect(gapPaths()).toEqual(['func Foo']);
  });

  it('with a doc comment: the name row is below the anchor, so the gap shows the name', async () => {
    await mount(ROWS, foo(3));
    expect(gapPaths()).toEqual(['func Foo']);
  });

  it('Unified: the gap right below the anchor shows the name', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount(ROWS, foo(2));
    expect(gapPaths()).toEqual(['func Foo']);
  });

  it('a gap that ends at the head of the next (changed) unit has no name, the gap inside it does', async () => {
    const decls = [mk('func', 'Foo', 0, 25, 1, 'unchanged'), mk('func', 'Bar', 25, 50, 26, 'modified')];
    await mount(rowsChangedAt(40), decls);
    expect(gapPaths()).toEqual([null, 'func Bar']);
  });

  it('the next change context reaching into the end of an unchanged unit names that unit', async () => {
    // Foo's doc comment is row 0, its name row 1. The change at row 27 pulls rows 24-26 in as context,
    // so the first gap ends at row 23, still inside Foo.
    const decls = [mk('func', 'Foo', 0, 25, 2, 'unchanged'), mk('func', 'Bar', 25, 50, 26, 'modified')];
    await mount(rowsChangedAt(27), decls);
    expect(gapPaths()[0]).toBe('func Foo');
  });

  it('changed header unit: no name on the gap inside the header', async () => {
    await mount(ROWS, [mk('header', 'package foo', 0, 50, null, 'modified')]);
    expect(gapPaths()).toEqual([null]);
  });
});
