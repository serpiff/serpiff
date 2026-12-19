// @vitest-environment happy-dom
//
// The call / use sites a Calls / Usages peek was opened for (docs/design.md §10 / §12): the card draws
// their lines (`.rowRef`) and identifier ranges (`.refMark`) while `PeekLink.marks` is set, from `char`
// columns that stay right on lines with Japanese text and astral characters.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef, DiffRow } from '../../api/types';
import type { PeekChain } from '../../lib/peekChain';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { PeekPanel } from './PeekPanel';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'c'.repeat(40);
const STATUS = {
  enabled: true,
  languages: { typescript: { enabled: true, state: 'ready', reason: null, extensions: ['ts'] } },
};
const TOTAL = 12;
const decl = (over: Partial<DeclRef> = {}): DeclRef => ({
  path: 'src/big.ts',
  key: 'ns:Big',
  name: 'Big',
  kind: 'namespace',
  start_line: 1,
  end_line: TOTAL,
  in_repo: true,
  in_diff: false,
  status: 'unchanged',
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: null,
  resolved_line: 1,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const onOpenNested = vi.fn();
const onExpandWindow = vi.fn();

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mountPeek(chain: PeekChain = [{ decl: decl(), fromLocalIndex: null }]) {
  const props = {
    sessionId: 1,
    chain,
    depth: 0,
    theme: 'dark',
    onOpenNested,
    onCloseAt: vi.fn(),
    onExpandWindow,
    onBodyChanged: vi.fn(),
    applyCloseAt: vi.fn(),
    hostPath: 'src/a.ts',
    originRow: 0,
    originDeclKey: null,
    onBeforeViewedToggle: vi.fn(),
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: true, commit: SHA } as never,
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(PeekPanel, props as never)),
        ),
      ),
    );
  });
  for (let i = 0; i < 4; i++) await wait(0);
}

const rangeOf = (line: number, start: number, end: number) => ({ start_line: line, start_character: start, end_line: line, end_character: end });
const refRows = () => [...container.querySelectorAll<HTMLElement>('[data-peek-line-row]')].filter((e) => /rowRef/.test(e.className)).map((e) => Number(e.dataset.peekLineRow) + 1);
const refTexts = () => [...container.querySelectorAll('mark')].map((m) => m.textContent);

// An in-diff declaration's body is cut from the file's diff rows (§10): context, modified, added.
const DIFF_ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'fn a() {' }, right: { number: 1, text: 'fn a() {' } },
  { kind: 'modified', left: { number: 2, text: '  old(x);' }, right: { number: 2, text: '  call(x);' } },
  { kind: 'added', left: null, right: { number: 3, text: '  call(y);' } },
  { kind: 'context', left: { number: 4, text: '}' }, right: { number: 4, text: '}' } },
];

const TEXTS = [
  'const a = 1;',
  'const b = foo(a);',
  '// 日本語のコメント foo()',
  'const s = "😀😀" + foo();',
  'foo(); foo();',
];

beforeEach(() => {
  apiGet.mockReset();
  useAppStore.setState({ showWhitespace: false, selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split' });
  const text = Array.from({ length: TOTAL }, (_, k) => TEXTS[k] ?? `const line${k + 1} = ${k + 1};`).join('\n');
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/diff/')) return { path: 'src/big.ts', rows: DIFF_ROWS, decls: [], binary: false, too_large: false };
    if (url.includes('/source/')) return { path: 'src/big.ts', text, decls: null, unavailable: null };
    return {};
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.commitLspStatus(1, SHA), STATUS);
  qc.setQueryData(keys.lspStatus(1), STATUS);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('PeekPanel call-site marks (docs/design.md §10)', () => {
  it('marks the line and the identifier range of each call site', async () => {
    await mountPeek([{ decl: decl(), fromLocalIndex: null, callLine: 2, marks: [rangeOf(2, 10, 13)] }]);
    expect(refRows()).toEqual([2]);
    expect(refTexts()).toEqual(['foo']);
  });

  it('marks several call sites, in one line and in different lines', async () => {
    await mountPeek([{ decl: decl(), fromLocalIndex: null, callLine: 2, marks: [rangeOf(2, 10, 13), rangeOf(5, 0, 3), rangeOf(5, 7, 10)] }]);
    expect(refRows()).toEqual([2, 5]);
    expect(refTexts()).toEqual(['foo', 'foo', 'foo']);
  });

  it('stays on the identifier on a line with Japanese text and with astral characters', async () => {
    await mountPeek([{ decl: decl(), fromLocalIndex: null, callLine: 3, marks: [rangeOf(3, 12, 15), rangeOf(4, 17, 20)] }]);
    expect(refRows()).toEqual([3, 4]);
    expect(refTexts()).toEqual(['foo', 'foo']);
  });

  it('draws nothing once the link has no marks (the peek was closed or opened another way)', async () => {
    await mountPeek([{ decl: decl(), fromLocalIndex: null, callLine: 2 }]);
    expect(refRows()).toEqual([]);
    expect(refTexts()).toEqual([]);
  });

  it('draws them in the Unified layout too', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mountPeek([{ decl: decl(), fromLocalIndex: null, callLine: 2, marks: [rangeOf(2, 10, 13)] }]);
    expect(refRows()).toEqual([2]);
    expect(refTexts()).toEqual(['foo']);
  });

  it('in an in-diff declaration, marks the modified and the added line (Split), and only the `+` lines in Unified', async () => {
    const inDiff = decl({ in_diff: true, end_line: 4 });
    const marks = [rangeOf(2, 2, 6), rangeOf(3, 2, 6)];
    await mountPeek([{ decl: inDiff, fromLocalIndex: null, callLine: 2, marks }]);
    expect(refRows()).toEqual([2, 3]);
    expect(refTexts()).toEqual(['call', 'call']);
    act(() => root.unmount());
    root = createRoot(container);
    useAppStore.setState({ diffLayout: 'unified' });
    await mountPeek([{ decl: inDiff, fromLocalIndex: null, callLine: 2, marks }]);
    // The `-` line of the modified row (old(x)) stays plain.
    expect(container.querySelectorAll('[class*="rowRef"]')).toHaveLength(2);
    expect(refTexts()).toEqual(['call', 'call']);
  });

  it('a nested card is marked from its own child, and the parent only while that child is open', async () => {
    const parent = decl();
    const child = decl({ path: 'src/big.ts', key: 'func:child', name: 'child' });
    const at = (depth: number) =>
      [...container.querySelectorAll<HTMLElement>(`[data-depth="${depth}"] > [data-peek-body] > * > [data-peek-line-row]`)].filter((e) => /rowRef/.test(e.className)).map((e) => Number(e.dataset.peekLineRow) + 1);
    await mountPeek([
      { decl: parent, fromLocalIndex: null },
      { decl: child, fromLocalIndex: 1, siteMarks: [rangeOf(2, 10, 13)] },
      { decl: child, fromLocalIndex: 1, siteMarks: [rangeOf(5, 0, 3)] },
    ]);
    expect(at(0)).toEqual([2]);
    expect(at(1)).toEqual([5]);
    expect(at(2)).toEqual([]);
    act(() => root.unmount());
    root = createRoot(container);
    await mountPeek([{ decl: parent, fromLocalIndex: null }]);
    expect(at(0)).toEqual([]);
  });
});
