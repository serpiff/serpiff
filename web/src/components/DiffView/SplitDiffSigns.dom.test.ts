// @vitest-environment happy-dom
//
// The `+` / `-` sign cells of a real `SplitDiff` (Issue #489, docs/design.md
// §2 "色覚への配慮" "記号"): each changed side shows its sign, context /
// whitespace / an empty half stay blank, and turning `showDiffSigns` off
// removes the cells.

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

async function mount() {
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

/** Each row's sign cells' texts, in DOM order. */
function signsByRow(): string[][] {
  return [...container.querySelectorAll('[data-row]')].map((r) =>
    [...r.querySelectorAll('[aria-hidden="true"][class*="sign"]')].map((c) => c.textContent ?? ''),
  );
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

describe('SplitDiff sign cells', () => {
  it('Split: one sign cell per side, `-` left / `+` right of a changed row, blank elsewhere', async () => {
    await mount();
    expect(signsByRow()).toEqual([
      ['', ''], // context
      ['-', '+'], // modified
      ['-', ''], // removed: the right half is empty
      ['', '+'], // added: the left half is empty
      ['', ''], // whitespace
    ]);
  });

  it('Unified: a `-` line, a `+` line, blank for the context / whitespace line', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mount();
    const lines = [...container.querySelectorAll('[data-uline-side]')].map((r) => [
      r.getAttribute('data-uline-side'),
      [...r.querySelectorAll('[aria-hidden="true"][class*="sign"]')].map((c) => c.textContent ?? ''),
    ]);
    expect(lines).toEqual([
      ['both', ['']], // context
      // A run of changed rows: every `-` line, then every `+` line.
      ['left', ['-']], // modified
      ['left', ['-']], // removed
      ['right', ['+']], // modified
      ['right', ['+']], // added
      ['both', ['']], // whitespace
    ]);
  });

  it('removes the sign cells when the setting is turned off while mounted', async () => {
    await mount();
    expect(container.querySelectorAll('[aria-hidden="true"][class*="sign"]').length).toBeGreaterThan(0);
    await act(async () => {
      useAppStore.setState({ showDiffSigns: false });
    });
    await wait(0);
    expect(container.querySelectorAll('[data-row]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[aria-hidden="true"][class*="sign"]').length).toBe(0);
  });

  it('draws no sign cell at all while the setting is off', async () => {
    useAppStore.setState({ showDiffSigns: false });
    await mount();
    expect(container.querySelectorAll('[data-row]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[aria-hidden="true"][class*="sign"]').length).toBe(0);
  });
});
