// @vitest-environment happy-dom
//
// Ctrl/Cmd+click on a call through an interface (docs/design.md §10 「interface 越しの呼び出しでは
// Cmd+クリックで実装を開く」, Issue #1315): a peek card asks `implementation` after `definition` and opens
// the implementation when there is one; a card cut from the diff, on a call that carries an implementations
// mark (§72, Issue #1334), asks `implementation` first and goes on to `definition` only when it does not switch.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { ApiError } from '../../api/client';
import type { CallMarksResponse, DeclRef, FileDiff } from '../../api/types';
import { nextDefinitionClick } from '../../lib/lspStartingText';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { PeekPanel } from './PeekPanel';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

const jumpTo = vi.fn();
const onOpenNested = vi.fn();
const onCloseAt = vi.fn();
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo, reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'c'.repeat(40);
const PATH = 'src/a.ts';
const STATUS = {
  enabled: true,
  languages: { typescript: { enabled: true, state: 'ready', reason: null, extensions: ['ts'] } },
};
const decl = (over: Partial<DeclRef>): DeclRef => ({
  path: 'src/other.ts',
  key: 'func:other',
  name: 'other',
  kind: 'func',
  start_line: 1,
  end_line: 3,
  in_repo: true,
  in_diff: false,
  status: null,
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: { line: 1, start_char: 9, end_char: 14 },
  resolved_line: 1,
  resolved_char: 9,
  narrowed: false,
  head_end_line: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let definition: () => Promise<unknown>;
let implementation: () => Promise<unknown>;
let tokenKind: (url: string) => Promise<unknown>;
let marksResponse: CallMarksResponse;
let diffResponse: FileDiff;
let sourceText = 'function other() {}\nx\ny\n';

// A card cut from the diff: its first row is a modified one whose `area` call carries an implementations mark.
const IMPL_MARK = {
  line: 1,
  start: 0,
  end: 4,
  target: { path: 'src/i.ts', key: 'iface:Shape.area', name: 'area' },
  kind: 'changed' as const,
  status: 'added' as const,
  viewed: false,
  changed_since_viewed: false,
  implementations: { changed: 2, not_viewed: 2, changed_since_viewed: 0 },
};
const DIFF: FileDiff = {
  rows: [
    { kind: 'modified', left: { number: 1, text: 'old(x);' }, right: { number: 1, text: 'area(x);' } },
    { kind: 'context', left: { number: 2, text: 'y' }, right: { number: 2, text: 'y' } },
  ],
  added: 1,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: 'h',
  decls: null,
  decls_unavailable: null,
};
const urls = () => apiGet.mock.calls.map(([u]) => u);
const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });


/** A peek card (an out-of-diff declaration of the commit) instead of the main grid. */
async function mountPeek(commit: string | null, withChild = false) {
  const base = decl({ in_diff: false, status: 'unchanged' });
  const props = {
    sessionId: 1,
    // `withChild`: a nested peek already opened from row 0 of this card.
    chain: [{ decl: base, fromLocalIndex: null }, ...(withChild ? [{ decl: decl({ path: 'src/child.ts', key: 'func:child', in_diff: false, status: 'unchanged' }), fromLocalIndex: 0 }] : [])],
    depth: 0,
    theme: 'dark',
    onOpenNested,
    onCloseAt,
    applyCloseAt: vi.fn(),
    onBodyChanged: vi.fn(),
    hostPath: PATH,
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
          { readOnly: true, commit } as never,
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(PeekPanel, props as never)),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
  await wait(0);
}

/** A peek card of an in-diff declaration (not a commit): its body is the diff's rows, which draw call marks. */
async function mountDiffPeek({ inDiff = true, withChild = false }: { inDiff?: boolean; withChild?: boolean } = {}) {
  const base = decl({ path: PATH, key: 'func:a', in_diff: inDiff, status: inDiff ? 'modified' : 'unchanged', start_line: 1, end_line: 2 });
  const props = {
    sessionId: 1,
    // `withChild`: a nested peek already opened from row 0 of this card.
    chain: [{ decl: base, fromLocalIndex: null }, ...(withChild ? [{ decl: decl({ path: 'src/child.ts', key: 'func:child', in_diff: false, status: 'unchanged' }), fromLocalIndex: 0 }] : [])],
    depth: 0,
    theme: 'dark',
    onOpenNested,
    onCloseAt,
    applyCloseAt: vi.fn(),
    onBodyChanged: vi.fn(),
    hostPath: PATH,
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
          { readOnly: false, commit: null } as never,
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(PeekPanel, props as never)),
        ),
      ),
    );
  });
  for (let i = 0; i < 6; i++) await wait(0);
}

/** Makes the caret APIs answer "inside the first identifier of the cell under the point". */
function stubCaret() {
  (document as unknown as { caretRangeFromPoint: () => Range }).caretRangeFromPoint = () => {
    const cell = container.querySelector('[data-side="right"]')!;
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    const node = walker.nextNode()!;
    const range = document.createRange();
    range.setStart(node, 1);
    range.setEnd(node, 1);
    return range;
  };
}

const cell = () => container.querySelector<HTMLElement>('[data-side="right"]')!;

async function metaClick(shiftKey: boolean, altKey = false) {
  const init = { bubbles: true, button: 0, metaKey: true, shiftKey, altKey, clientX: 5, clientY: 5 };
  await act(async () => {
    cell().dispatchEvent(new MouseEvent('mousedown', init));
    cell().dispatchEvent(new MouseEvent('mouseup', init));
  });
  await wait(0);
  await wait(0);
}


// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

beforeEach(() => {
  apiGet.mockReset();
  apiPut.mockReset();
  jumpTo.mockReset();
  onOpenNested.mockReset();
  onCloseAt.mockReset();
  definition = async () => ({ targets: [] });
  implementation = async () => ({ targets: [] });
  tokenKind = async () => ({ kind: 'identifier' });
  sourceText = 'function other() {}\nx\ny\n';
  marksResponse = { state: 'ready', head_sha: 'h', marks: [IMPL_MARK] };
  diffResponse = DIFF;
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/call-marks')) return marksResponse;
    if (url.includes('/diff/')) return diffResponse;
    if (url.includes('/lsp/hover')) return { signature: 'foo', language: 'typescript', doc: null };
    if (url.includes('/token-kind')) return tokenKind(url);
    if (url.includes('/lsp/definition')) return definition();
    if (url.includes('/lsp/implementation')) return implementation();
    if (url.includes('/source/')) return { path: 'src/other.ts', text: sourceText, decls: null, unavailable: null };
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map() });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.commitLspStatus(1, SHA), STATUS);
  qc.setQueryData(keys.lspStatus(1), STATUS);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  stubCaret();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const IFACE = decl({ path: 'src/i.ts', key: 'iface:Shape.area', name: 'area', kind: 'func', narrowed: true, resolved_line: 2, start_line: 2, end_line: 2 });
const IMPL1 = decl({ path: 'src/circle.ts', key: 'class:Circle.area', name: 'area', narrowed: false, resolved_line: 5, start_line: 5, end_line: 8 });
const IMPL2 = decl({ path: 'src/square.ts', key: 'class:Square.area', name: 'area', narrowed: false, resolved_line: 6, start_line: 6, end_line: 9 });
/** A promise the test settles by hand, to hold an answer back. */
function deferred() {
  let resolve!: (v: unknown) => void;
  const promise = new Promise<unknown>((r) => (resolve = r));
  return { promise, resolve };
}
const lspUrls = (kind: string) => urls().filter((u) => u.includes(`/lsp/${kind}?`));
const opened = () => onOpenNested.mock.calls.map((c) => (c[2] as DeclRef).path);
const key = (k: string) =>
  act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });


describe('Cmd+click in a peek card', () => {
  it('definition narrowed in the repo: implementation is asked and its peek opens', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mountPeek(SHA);
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('two implementations: the list is headed "2 implementations"', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1, IMPL2] });
    await mountPeek(SHA);
    await metaClick(false);
    expect(document.body.textContent).toContain('2 implementations');
    await key('ArrowDown');
    await key('Enter');
    await wait(0);
    expect(opened()).toEqual(['src/square.ts']);
  });

  it.each([
    ['an empty answer', async () => ({ targets: [] })],
    ['an error', async () => Promise.reject(new Error('boom'))],
  ])('%s: the definition opens, no toast', async (_n, impl) => {
    useAppStore.setState({ toasts: [], clickNote: null });
    definition = async () => ({ targets: [IFACE] });
    implementation = impl;
    await mountPeek(SHA);
    await metaClick(false);
    expect(opened()).toEqual(['src/i.ts']);
    expect(useAppStore.getState().clickNote).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('a definition that is not narrowed does not ask implementation', async () => {
    definition = async () => ({ targets: [IMPL1] });
    await mountPeek(SHA);
    await metaClick(false);
    expect(lspUrls('implementation')).toEqual([]);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('Cmd+Shift+click switches and jumps to the implementation', async () => {
    const inDiff = { ...IMPL1, in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false };
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [inDiff] });
    await mountPeek(SHA);
    await metaClick(true);
    expect(jumpTo).toHaveBeenCalledWith('src/circle.ts', 'class:Circle.area', expect.anything());
  });

  it('the pending mark stays while implementation is in flight; a newer click drops the answer', async () => {
    useAppStore.setState({ toasts: [], clickNote: null });
    const held = deferred();
    definition = async () => ({ targets: [IFACE] });
    implementation = () => held.promise;
    await mountPeek(SHA);
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(useAppStore.getState().pendingMark).not.toBeNull();
    nextDefinitionClick();
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await wait(0);
    await wait(0);
    expect(opened()).toEqual([]);
    expect(useAppStore.getState().clickNote).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('a cached empty implementation is asked again; the click waits for it', async () => {
    qc.setQueryData(keys.commitLspImplementation(1, SHA, 'src/other.ts', 1, 0), { targets: [] });
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mountPeek(SHA);
    await metaClick(false);
    expect(opened()).toEqual(['src/circle.ts']);
    expect(qc.getQueryData(keys.commitLspImplementation(1, SHA, 'src/other.ts', 1, 0))).toEqual({ targets: [IMPL1] });
  });

  it('click again on the opening row closes the child, asking nothing', async () => {
    definition = async () => ({ targets: [IFACE] });
    await mountPeek(SHA, true);
    await metaClick(false);
    expect(onCloseAt).toHaveBeenCalledWith(1, 'right');
    expect(lspUrls('definition')).toEqual([]);
  });
});

// docs/design.md §10 「カードの中の呼び出しの印」 / 「interface 越しの呼び出しでは Cmd+クリックで実装を開く」: on a call with an
// implementations mark, a card cut from the diff asks `implementation` first, like the diff body.
describe('Cmd+click on an implementations mark in a peek card', () => {
  const marksDrawn = () => container.querySelectorAll('[data-call-mark]').length;

  it('asks implementation first, never definition, and opens the implementation', async () => {
    implementation = async () => ({ targets: [IMPL1] });
    await mountDiffPeek();
    expect(marksDrawn()).toBe(1);
    await metaClick(false);
    expect(lspUrls('definition')).toEqual([]);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('several implementations: the list is headed "2 implementations"', async () => {
    implementation = async () => ({ targets: [IMPL1, IMPL2] });
    await mountDiffPeek();
    await metaClick(false);
    expect(lspUrls('definition')).toEqual([]);
    expect(document.body.textContent).toContain('2 implementations');
  });

  it('Cmd+Shift+click jumps to the implementation', async () => {
    const inDiff = { ...IMPL1, in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false };
    implementation = async () => ({ targets: [inDiff] });
    await mountDiffPeek();
    await metaClick(true);
    expect(lspUrls('definition')).toEqual([]);
    expect(jumpTo).toHaveBeenCalledWith('src/circle.ts', 'class:Circle.area', expect.anything());
  });

  it.each([
    ['an empty answer', async () => ({ targets: [] })],
    ['an error', async () => Promise.reject(new Error('boom'))],
    ['a server that is not ready', async () => Promise.reject(new ApiError(503, 'starting'))],
    ['only another interface method', async () => ({ targets: [IFACE] })],
  ])('%s: goes on to definition, once, and opens it without probing again', async (_n, impl) => {
    useAppStore.setState({ toasts: [], clickNote: null });
    definition = async () => ({ targets: [IFACE] });
    implementation = impl;
    await mountDiffPeek();
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(opened()).toEqual(['src/i.ts']);
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('Cmd+Option+click is unchanged: only implementation, no definition', async () => {
    implementation = async () => ({ targets: [IMPL1] });
    await mountDiffPeek();
    await metaClick(false, true);
    expect(lspUrls('definition')).toEqual([]);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('a position without the mark is a normal Cmd+click: definition first, then implementation', async () => {
    marksResponse = { state: 'ready', head_sha: 'h', marks: [{ ...IMPL_MARK, implementations: undefined }] };
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mountDiffPeek();
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('marks of another head are not drawn: definition first', async () => {
    marksResponse = { state: 'ready', head_sha: 'old', marks: [IMPL_MARK] };
    definition = async () => ({ targets: [IMPL1] });
    await mountDiffPeek();
    expect(marksDrawn()).toBe(0);
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toEqual([]);
  });

  it('a card read from source (outside the diff) is unchanged: definition first, no marks asked', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mountDiffPeek({ inDiff: false });
    expect(urls().some((u) => u.includes('/call-marks'))).toBe(false);
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('on the row that opened the child, a click closes it and asks nothing', async () => {
    await mountDiffPeek({ withChild: true });
    await metaClick(false);
    expect(onCloseAt).toHaveBeenCalledWith(1, 'right');
    expect(lspUrls('implementation')).toEqual([]);
    expect(lspUrls('definition')).toEqual([]);
  });

  it('a newer click while implementation is in flight drops the click silently: definition is never asked', async () => {
    useAppStore.setState({ toasts: [], clickNote: null });
    const held = deferred();
    implementation = () => held.promise;
    definition = async () => ({ targets: [IFACE] });
    await mountDiffPeek();
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    nextDefinitionClick();
    await act(async () => held.resolve({ targets: [] })); // would have fallen back to definition
    await wait(0);
    await wait(0);
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual([]);
    expect(useAppStore.getState().clickNote).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('the pending mark stays through implementation and the definition that follows, until it is answered', async () => {
    const held = deferred();
    implementation = async () => ({ targets: [] });
    definition = () => held.promise;
    await mountDiffPeek();
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(useAppStore.getState().pendingMark).not.toBeNull();
    await act(async () => held.resolve({ targets: [IFACE] }));
    await wait(0);
    await wait(0);
    expect(opened()).toEqual(['src/i.ts']);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('a mark the response puts on a context row is not drawn: definition first (the card decides by its drawn marks)', async () => {
    diffResponse = { ...DIFF, rows: [{ kind: 'context', left: { number: 1, text: 'area(x);' }, right: { number: 1, text: 'area(x);' } }, DIFF.rows[1]] };
    definition = async () => ({ targets: [IMPL1] });
    await mountDiffPeek();
    expect(marksDrawn()).toBe(0);
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toEqual([]);
    expect(opened()).toEqual(['src/circle.ts']);
  });
});

