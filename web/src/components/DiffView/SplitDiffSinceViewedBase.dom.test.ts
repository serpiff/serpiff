// @vitest-environment happy-dom
//
// The since-viewed heading's "N lines changed on base" note (Issue #1430, docs/design.md §6 「前回 Viewed
// 時点との差分」「表示」): the heading row on its own (separator rule), and a real `SplitDiff` whose
// since-viewed response carries `base_changed_lines`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, DiffRow, SinceViewedDecl } from '../../api/types';
import { translator } from '../../i18n';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SinceViewedHeaderRow, SplitDiff } from './SplitDiff';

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

function unit(status = 'modified'): DeclEntry[] {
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
      since_viewed: true,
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

async function mount(decls: DeclEntry[], sinceViewedByKey: Map<string, SinceViewedDecl> | undefined) {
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
    sinceViewedByKey,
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


async function renderHeading(item: Partial<ComponentProps<typeof SinceViewedHeaderRow>['item']>) {
  const props: ComponentProps<typeof SinceViewedHeaderRow> = {
    item: { type: 'since-viewed-header', path: 'pkg/a.go', key: 'func:Foo', baseCommentCount: 0, baseChangedLines: 0, ...item },
    entry: undefined,
    path: 'pkg/a.go',
    columns: '1fr',
    style: {},
    onToggleFold: () => undefined,
    onToggleDeclViewed: () => undefined,
    sinceViewedToggle: { vsBase: false, onToggle: () => undefined },
    unitAnchorRowIndex: 0,
  };
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DiffSourceProvider, { readOnly: false, commit: null } as never, createElement(SinceViewedHeaderRow, props))));
  });
}

const headingText = () => container.querySelector('[data-row-kind="since-viewed-header"]')?.textContent ?? '';
const notes = () => [...container.querySelectorAll('[class*="sinceViewedHeaderComments"]')].map((e) => e.textContent);

describe('since-viewed heading note for lines changed on base (#1430)', () => {
  it('words it in English', () => {
    expect(translator('en')('diff.split.baseChangedLines', { n: 3 })).toBe('3 lines changed on base');
  });

  it('puts no separator before the note when it is the only one', async () => {
    await renderHeading({ baseChangedLines: 3 });
    expect(notes()).toEqual(['3 lines changed on base']);
    expect(headingText()).not.toContain('·  ');
    expect(headingText()).not.toContain('now ·');
  });

  it('separates it from the comment count with a middle dot when both show', async () => {
    await renderHeading({ baseCommentCount: 2, baseChangedLines: 3 });
    expect(notes()).toEqual(['2 comments on base side', '· 3 lines changed on base']);
  });

  it('shows no note when the count is 0', async () => {
    await renderHeading({ baseChangedLines: 0 });
    expect(notes()).toEqual([]);
  });
});

describe('SplitDiff since-viewed heading reads base_changed_lines (#1430)', () => {
  const svRow = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: `  line ${n}` }, right: { number: n, text: `  line ${n}` } });
  const response = (base_changed_lines: number) => new Map<string, SinceViewedDecl>([['func:Foo', { key: 'func:Foo', rows: [svRow(1), svRow(2)], base_changed_lines }]]);

  it('shows the count from the since-viewed response', async () => {
    await mount(unit(), response(2));
    expect(notes()).toEqual(['2 lines changed on base']);
  });

  it('shows nothing for 0', async () => {
    await mount(unit(), response(0));
    expect(container.querySelector('[data-row-kind="since-viewed-header"]')).not.toBeNull();
    expect(notes()).toEqual([]);
  });
});
