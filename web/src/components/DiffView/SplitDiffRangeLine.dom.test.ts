// @vitest-environment happy-dom
//
// The range line of a real `SplitDiff` (Issue #1134, docs/design.md §7
// 「範囲線」): it runs through a hunk gap row when the unit continues on both
// sides, and is not drawn for an unchanged unit or in a read-only diff.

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

// 50 rows, changes at rows 4 and 45: the context between them folds into one
// gap, and one modified unit spans every row.
const ROWS: DiffRow[] = Array.from({ length: 50 }, (_, i) => {
  const n = i + 1;
  const text = `  line ${n}`;
  return i === 4 || i === 45
    ? { kind: 'modified', left: { number: n, text }, right: { number: n, text: `${text}!` } }
    : { kind: 'context', left: { number: n, text }, right: { number: n, text } };
});

function unit(status: string): DeclEntry[] {
  return [
    {
      key: 'func:Foo',
      kind: 'func',
      name: 'Foo',
      status,
      segments: [{ start: 0, end: 50 }],
      viewed: false,
      collapsed: false,
      changed_since_viewed: false,
      name_span: null,
    } as DeclEntry,
  ];
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(decls: DeclEntry[], readOnly: boolean) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: ROWS,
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
          { readOnly, commit: readOnly ? 'abc' : null } as never,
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

const lineEls = () => [...container.querySelectorAll('[aria-hidden="true"][class*="rangeLine"]')];
const gapLine = () => container.querySelector('[data-row-kind="gap"] [aria-hidden="true"][class*="rangeLine"]');

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'pkg/a.go', collapsed: false, viewed: false }];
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

describe('SplitDiff range line through a hunk gap (#1134)', () => {
  for (const layout of ['split', 'unified'] as const) {
    it(`draws one flat line through the gap row (${layout})`, async () => {
      useAppStore.setState({ diffLayout: layout });
      await mount(unit('modified'), false);
      expect(container.querySelector('[data-row-kind="gap"]')).not.toBeNull();
      const line = gapLine();
      expect(line).not.toBeNull();
      expect(line!.className).not.toContain('rangeTop');
      expect(line!.className).not.toContain('rangeBottomBall');
      expect(container.querySelector('[class*="gapCellRange"]')).not.toBeNull();
    });

    it(`draws no line for an unchanged unit (${layout})`, async () => {
      useAppStore.setState({ diffLayout: layout });
      await mount(unit('unchanged'), false);
      expect(container.querySelector('[data-row-kind="gap"]')).not.toBeNull();
      expect(lineEls()).toHaveLength(0);
    });

    it(`draws no line at all in a read-only diff (${layout})`, async () => {
      useAppStore.setState({ diffLayout: layout });
      await mount(unit('modified'), true);
      expect(container.querySelector('[data-row-kind="gap"]')).not.toBeNull();
      expect(lineEls()).toHaveLength(0);
    });
  }
});
