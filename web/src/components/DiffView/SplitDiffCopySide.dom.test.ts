// @vitest-environment happy-dom
//
// The text cells of a real `SplitDiff` carry the markers `lib/copySide.ts`
// reads (docs/design.md §2「選択とコピー」, Issue #958): `data-copy-side` per
// column, `data-copy-empty` on the blank half of a one-sided row.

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

const ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'modified', left: { number: 2, text: 'old line here' }, right: { number: 2, text: 'new line here' } },
  { kind: 'removed', left: { number: 3, text: 'gone' }, right: null },
  { kind: 'added', left: null, right: { number: 3, text: 'fresh' } },
  { kind: 'whitespace', left: { number: 4, text: '  x' }, right: { number: 4, text: '\tx' } },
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
  useAppStore.setState({ showDiffSigns: true, diffLayout: 'split', windowWidth: 1920 });
});


function cells(): [string | null, boolean][] {
  return [...container.querySelectorAll('[data-copy-side]')].map((c) => [c.getAttribute('data-copy-side'), c.hasAttribute('data-copy-empty')]);
}

describe('SplitDiff copy-side markers', () => {
  it('Split: a left and a right text cell per row, the empty half marked', async () => {
    await mount();
    expect(cells()).toEqual([
      ['left', false], ['right', false], // context
      ['left', false], ['right', false], // modified
      ['left', false], ['right', true], // removed
      ['left', true], ['right', false], // added
      ['left', false], ['right', false], // whitespace
    ]);
  });

  it('Unified: one `unified` text cell per line', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount();
    const c = cells();
    expect(c.length).toBe(6);
    expect(c.every(([side, empty]) => side === 'unified' && !empty)).toBe(true);
  });

  describe('on a from-viewed replacement row (§6)', () => {
    const unit = { key: 'func:f', kind: 'func', name: 'f', status: 'modified', segments: [{ start: 2, end: 3 }], viewed: true, collapsed: false, changed_since_viewed: true, since_viewed: true, name_span: null };
    const svRows: DiffRow[] = [{ kind: 'modified', left: { number: 3, text: 'old' }, right: { number: 3, text: 'new' } }];
    const sv = () => ({ decls: [unit], sinceViewedByKey: new Map([['func:f', { key: 'func:f', rows: svRows }]]) });

    it('Split: the replacement row has a left and a right text cell', async () => {
      await mount(sv());
      const row = container.querySelector('[data-row-kind="since-viewed-row"]');
      expect(row).not.toBeNull();
      expect([...row!.querySelectorAll('[data-copy-side]')].map((c) => [c.getAttribute('data-copy-side'), c.textContent])).toEqual([
        ['left', 'old'],
        ['right', 'new'],
      ]);
    });

    it('Unified: the replacement lines have unified text cells', async () => {
      useAppStore.setState({ diffLayout: 'unified' });
      await mount(sv());
      const texts = [...container.querySelectorAll('[data-copy-side="unified"]')].map((c) => c.textContent);
      expect(texts).toContain('old');
      expect(texts).toContain('new');
    });
  });
});
