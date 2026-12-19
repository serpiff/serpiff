// @vitest-environment happy-dom
//
// Ctrl/Cmd+click on a call through an interface (docs/design.md §10 「interface 越しの呼び出しでは
// Cmd+クリックで実装を開く」, Issue #1315): the main diff asks `implementation` after (or, at a call
// mark, before) `definition` and opens the implementation when there is one.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef } from '../../api/types';
import { nextDefinitionClick } from '../../lib/lspStartingText';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SplitDiff } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

const jumpTo = vi.fn();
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
let sourceText = 'function other() {}\nx\ny\n';

const urls = () => apiGet.mock.calls.map(([u]) => u);
const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const rowsOf = (kind = 'context') => [{ left: { number: 1, text: 'foo(bar)' }, right: { number: 1, text: 'foo(bar)' }, kind }];
const marks = () => new Map([[1, [{ line: 1, start: 0, end: 3, kind: 'changed', implementations: { changed: 1, not_viewed: 1, changed_since_viewed: 0 } }]]]);

async function mount(rows: unknown = rowsOf(), callMarksByLine?: Map<number, unknown>) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows,
    path: PATH,
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    isPullRequest: false,
    commentsHeld: false,
    sessionHeadSha: 'h',
    sinceViewedByKey: undefined,
    callMarksByLine,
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
  definition = async () => ({ targets: [] });
  implementation = async () => ({ targets: [] });
  tokenKind = async () => ({ kind: 'identifier' });
  sourceText = 'function other() {}\nx\ny\n';
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    if (url.includes('/lsp/status')) return STATUS;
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
const opened = () => urls().filter((u) => u.includes('/source/')).map((u) => u.replace('/api/sessions/1/source/', '').split('?')[0]);
const picker = () => document.querySelector('[data-testid="definition-picker"]');
const key = (k: string) =>
  act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
const peekCount = () => [...useAppStore.getState().peeksByPath.values()].reduce((n, e) => n + e.chains.size, 0);

describe('Cmd+click at a position without a mark', () => {
  it('definition narrowed in the repo: implementation is asked and its peek opens', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('two implementations: the list is headed "2 implementations"', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1, IMPL2] });
    await mount();
    await metaClick(false);
    expect(picker()).not.toBeNull();
    expect(document.body.textContent).toContain('2 implementations');
    await key('ArrowDown');
    await key('Enter');
    await wait(0);
    expect(opened()).toEqual(['src/square.ts']);
  });

  it.each([
    ['an empty answer', async () => ({ targets: [] })],
    ['an error', async () => Promise.reject(new Error('boom'))],
    ['only the interface member and out-of-repo ones', async () => ({ targets: [IFACE, { ...IMPL1, in_repo: false }] })],
  ])('%s: the definition peek opens, no toast', async (_n, impl) => {
    useAppStore.setState({ toasts: [], clickNote: null });
    definition = async () => ({ targets: [IFACE] });
    implementation = impl;
    await mount();
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/i.ts']);
    expect(useAppStore.getState().clickNote).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('a not ready implementation does not wait: the definition opens', async () => {
    const { ApiError } = await import('../../api/client');
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => {
      throw new ApiError(503, 'starting', undefined, undefined, 'starting');
    };
    await mount();
    await metaClick(false);
    expect(opened()).toEqual(['src/i.ts']);
    expect(useAppStore.getState().clickNote).toBeNull();
  });

  it('a definition that is not narrowed does not ask implementation', async () => {
    definition = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick(false);
    expect(lspUrls('implementation')).toEqual([]);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('click again on the row with the peek closes it, asking nothing more', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick(false);
    expect(peekCount()).toBe(1);
    await metaClick(false);
    expect(peekCount()).toBe(0);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toHaveLength(1);
  });

  it('Cmd+Shift+click switches too and jumps to the implementation', async () => {
    const inDiff = { ...IMPL1, in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false };
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [inDiff] });
    await mount();
    await metaClick(true);
    expect(jumpTo).toHaveBeenCalledWith('src/circle.ts', 'class:Circle.area', {
      origin: { path: PATH, decl: null, anchor: { kind: 'row', rowIndex: 0 } },
    });
  });

  it('a Cmd+Option+click is unchanged: implementation only', async () => {
    implementation = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick(false, true);
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual(['src/circle.ts']);
  });
});

describe('Cmd+click on a call mark with implementations', () => {
  it('asks implementation first and not definition when switching', async () => {
    implementation = async () => ({ targets: [IMPL1] });
    await mount(rowsOf('added'), marks());
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('an empty implementation: definition is asked and opened, no probe of implementation again', async () => {
    definition = async () => ({ targets: [IFACE] });
    await mount(rowsOf('added'), marks());
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(opened()).toEqual(['src/i.ts']);
    expect(useAppStore.getState().clickNote).toBeNull();
  });

  it('a ring (no changed implementation, Issue #1367) is a position with no mark: definition first', async () => {
    definition = async () => ({ targets: [IMPL1] });
    const ring = new Map([[1, [{ line: 1, start: 0, end: 3, kind: 'unchanged', implementations: { changed: 0, not_viewed: 0, changed_since_viewed: 0 } }]]]);
    await mount(rowsOf('added'), ring);
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toEqual([]);
  });

  it('a context row has no mark: definition first', async () => {
    definition = async () => ({ targets: [IMPL1] });
    await mount(rowsOf('context'), marks());
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toEqual([]);
  });
});

describe('the two queries are one click', () => {
  it('the pending mark stays while implementation is in flight and ends with its answer', async () => {
    const held = deferred();
    definition = async () => ({ targets: [IFACE] });
    implementation = () => held.promise;
    await mount();
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual([]);
    expect(useAppStore.getState().pendingMark).not.toBeNull();
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await wait(0);
    await wait(0);
    expect(opened()).toEqual(['src/circle.ts']);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('a newer click while implementation is in flight drops the old one: nothing opens, no toast', async () => {
    useAppStore.setState({ toasts: [], clickNote: null });
    const held = deferred();
    definition = async () => ({ targets: [IFACE] });
    implementation = () => held.promise;
    await mount();
    await metaClick(false);
    nextDefinitionClick(); // a click elsewhere
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await wait(0);
    await wait(0);
    expect(opened()).toEqual([]);
    expect(useAppStore.getState().clickNote).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('a cached empty implementation is asked again; the click waits for it', async () => {
    qc.setQueryData(keys.lspImplementation(1, PATH, 1, 0), { targets: [] });
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(opened()).toEqual(['src/circle.ts']);
    expect(qc.getQueryData(keys.lspImplementation(1, PATH, 1, 0))).toEqual({ targets: [IMPL1] });
  });
});

describe('a call mark whose implementation does not switch', () => {
  it('a 503 starting: the definition opens, without waiting or a toast', async () => {
    const { ApiError } = await import('../../api/client');
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => {
      throw new ApiError(503, 'starting', undefined, undefined, 'starting');
    };
    await mount(rowsOf('added'), marks());
    await metaClick(false);
    expect(opened()).toEqual(['src/i.ts']);
    expect(useAppStore.getState().clickNote).toBeNull();
  });

  it('an error: the definition opens', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => Promise.reject(new Error('boom'));
    await mount(rowsOf('added'), marks());
    await metaClick(false);
    expect(opened()).toEqual(['src/i.ts']);
  });

  it('Cmd+Shift+click switches and jumps', async () => {
    const inDiff = { ...IMPL1, in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false };
    implementation = async () => ({ targets: [inDiff] });
    await mount(rowsOf('added'), marks());
    await metaClick(true);
    expect(lspUrls('definition')).toEqual([]);
    expect(jumpTo).toHaveBeenCalledWith('src/circle.ts', 'class:Circle.area', {
      origin: { path: PATH, decl: null, anchor: { kind: 'row', rowIndex: 0 } },
    });
  });
});
