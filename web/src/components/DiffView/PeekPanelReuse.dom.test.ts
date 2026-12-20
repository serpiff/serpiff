// @vitest-environment happy-dom
//
// One PeekPanel instance reused for another declaration (docs/design.md §10 「カードが別の宣言になったら、
// 待っているクリックを捨てる」, Issue #1338): a click waiting for token-kind / definition / implementation, the
// list of several definitions, the flashed line and the pending mark are dropped; the chain is not closed.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { ApiError } from '../../api/client';
import type { CallMarksResponse, DeclRef, FileDiff } from '../../api/types';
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

async function metaClick(shiftKey: boolean, altKey = false, metaKey = true) {
  const init = { bubbles: true, button: 0, metaKey, shiftKey, altKey, clientX: 5, clientY: 5 };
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
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split', callersPin: null });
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

const applyCloseAt = vi.fn();

type Link = { decl: DeclRef; fromLocalIndex: number | null };
/** Renders (or re-renders into the same root, so the same PeekPanel instance) a card of `chain` at `depth`. */
async function renderCard(chain: Link[], { depth = 0, commit = SHA as string | null, readOnly = true }: { depth?: number; commit?: string | null; readOnly?: boolean } = {}) {
  const props = {
    sessionId: 1,
    chain,
    depth,
    theme: 'dark',
    onOpenNested,
    onCloseAt,
    applyCloseAt,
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
          { readOnly, commit } as never,
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(PeekPanel, props as never)),
        ),
      ),
    );
  });
  for (let i = 0; i < 6; i++) await wait(0);
}
const one = (d: DeclRef): Link[] => [{ decl: d, fromLocalIndex: null }];

const A = decl({ path: 'src/other.ts', key: 'func:a', name: 'a', in_diff: false, status: 'unchanged' });
const B = decl({ path: 'src/b.ts', key: 'func:b', name: 'b', in_diff: false, status: 'unchanged' });
// Same file as A, another declaration on other lines.
const C = decl({ path: 'src/other.ts', key: 'func:c', name: 'c', in_diff: false, status: 'unchanged', start_line: 2, end_line: 4, resolved_line: 2 });
const IMPL1 = decl({ path: 'src/circle.ts', key: 'class:Circle.area', name: 'area', narrowed: false, resolved_line: 5, start_line: 5, end_line: 8 });
const IMPL2 = decl({ path: 'src/square.ts', key: 'class:Square.area', name: 'area', narrowed: false, resolved_line: 6, start_line: 6, end_line: 9 });
// A card cut from the diff, whose first call carries an implementations mark.
const D1 = decl({ path: PATH, key: 'func:a', in_diff: true, status: 'modified', start_line: 1, end_line: 2 });
const D2 = decl({ path: 'src/z.ts', key: 'func:z', in_diff: true, status: 'modified', start_line: 1, end_line: 2 });
const STARTING = new ApiError(503, 'starting', undefined, undefined, 'starting');
const flashed = () => container.querySelectorAll('[class*="rowFlash"]').length;
const pickerShown = () => document.body.textContent?.includes('definitions') === true;
const mark = () => useAppStore.getState().pendingMark;
const note = () => useAppStore.getState().clickNote;
const settle = async () => {
  await wait(0);
  await wait(0);
  await wait(0);
};

beforeEach(() => {
  applyCloseAt.mockReset();
  useAppStore.setState({ clickNote: null, pendingMark: null });
});

describe('a card reused for another declaration drops what it waits for', () => {
  it.each([
    ['another file', B],
    ['another declaration of the same file', C],
  ])('m1/m2 definition wait -> %s: no more questions, no peek, no mark', async (_n, next) => {
    const held = deferred();
    definition = () => held.promise;
    await renderCard(one(A));
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(mark()).not.toBeNull();
    await renderCard(one(next));
    expect(mark()).toBeNull();
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await settle();
    expect(lspUrls('definition')).toHaveLength(1);
    expect(opened()).toEqual([]);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it('m1 a server still starting: the "opens when ready" note goes too, and nothing is asked again', async () => {
    definition = () => Promise.reject(STARTING);
    await renderCard(one(A));
    await metaClick(false);
    expect(note()?.busy).toBe(true);
    expect(mark()).not.toBeNull();
    const asked = lspUrls('definition').length;
    await renderCard(one(B));
    await settle();
    expect(note()).toBeNull();
    expect(mark()).toBeNull();
    expect(lspUrls('definition')).toHaveLength(asked);
    expect(opened()).toEqual([]);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it('m3 the list of several definitions is closed', async () => {
    definition = async () => ({ targets: [IMPL1, IMPL2] });
    await renderCard(one(A));
    await metaClick(false);
    expect(pickerShown()).toBe(true);
    await renderCard(one(B));
    expect(pickerShown()).toBe(false);
    await key('Enter');
    expect(opened()).toEqual([]);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it('m4 token-kind wait -> another declaration: definition is never asked', async () => {
    const held = deferred();
    tokenKind = () => held.promise;
    await renderCard(one(A));
    await metaClick(false);
    expect(mark()).not.toBeNull();
    await renderCard(one(B));
    expect(mark()).toBeNull();
    await act(async () => held.resolve({ kind: 'identifier' }));
    await settle();
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual([]);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it.each([
    ['another file', B],
    ['another declaration of the same file', C],
  ])('m5 a flashed line is not flashed in %s', async (_n, next) => {
    sourceText = 'function other() {}\nx\ny\nz\n';
    definition = async () => ({ targets: [decl({ path: 'src/other.ts', key: 'func:a', start_line: 1, end_line: 3, resolved_line: 2, resolved_char: 0 })] });
    await renderCard(one(A));
    await metaClick(false);
    expect(flashed()).toBeGreaterThan(0);
    await renderCard(one(next));
    expect(flashed()).toBe(0);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it('m6 an implementation-first click on a card cut from the diff: nothing more is asked after the card changes', async () => {
    const held = deferred();
    implementation = () => held.promise;
    await renderCard(one(D1), { commit: null, readOnly: false });
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    await renderCard(one(D2), { commit: null, readOnly: false });
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await settle();
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual([]);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it('m6 an implementation answered empty would go on to definition: not after the card changes', async () => {
    const held = deferred();
    implementation = () => held.promise;
    await renderCard(one(D1), { commit: null, readOnly: false });
    await metaClick(false);
    await renderCard(one(D2), { commit: null, readOnly: false });
    await act(async () => held.resolve({ targets: [] }));
    await settle();
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual([]);
  });

  it('m6 Cmd+Option+click (implementation from the start): the same', async () => {
    const held = deferred();
    implementation = () => held.promise;
    await renderCard(one(A));
    await metaClick(false, true);
    expect(lspUrls('implementation')).toHaveLength(1);
    await renderCard(one(B));
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await settle();
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual([]);
  });

  it('m7 only the depth changes (same declaration): a definition wait and a token-kind wait are dropped', async () => {
    const held = deferred();
    definition = () => held.promise;
    await renderCard(one(A));
    await metaClick(false);
    await renderCard([...one(B), { decl: A, fromLocalIndex: 0 }], { depth: 1 });
    expect(mark()).toBeNull();
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await settle();
    expect(lspUrls('definition')).toHaveLength(1);
    expect(opened()).toEqual([]);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it('m7 depth only, token-kind wait', async () => {
    const held = deferred();
    tokenKind = () => held.promise;
    await renderCard(one(A));
    await metaClick(false);
    await renderCard([...one(B), { decl: A, fromLocalIndex: 0 }], { depth: 1 });
    await act(async () => held.resolve({ kind: 'identifier' }));
    await settle();
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual([]);
  });

  it('m8 the same declaration as a new object keeps the definition wait', async () => {
    const held = deferred();
    definition = () => held.promise;
    await renderCard(one(A));
    await metaClick(false);
    await renderCard(one({ ...A, viewed: true, status: 'modified' }));
    expect(mark()).not.toBeNull();
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await settle();
    expect(opened()).toEqual(['src/circle.ts']);
    expect(applyCloseAt).not.toHaveBeenCalled();
  });

  it('m8 the same declaration as a new object keeps the token-kind wait', async () => {
    const held = deferred();
    tokenKind = () => held.promise;
    definition = async () => ({ targets: [IMPL1] });
    await renderCard(one(A));
    await metaClick(false);
    await renderCard(one({ ...A, viewed: true }));
    expect(mark()).not.toBeNull();
    await act(async () => held.resolve({ kind: 'identifier' }));
    await settle();
    expect(opened()).toEqual(['src/circle.ts']);
  });

  it('m8 the same declaration as a new object keeps the list', async () => {
    definition = async () => ({ targets: [IMPL1, IMPL2] });
    await renderCard(one(A));
    await metaClick(false);
    await renderCard(one({ ...A, viewed: true }));
    expect(pickerShown()).toBe(true);
    await key('Enter');
    await wait(0);
    expect(opened()).toEqual(['src/circle.ts']);
  });

  // A removed row (no right line) is not drawn in a card (`sliceDeclBodyRows`), so it cannot flash either.
  describe('r1 a flash does not carry over to a card cut from a diff with a removed row', () => {
    const REMOVED_DIFF: FileDiff = {
      ...DIFF,
      rows: [
        { kind: 'context', left: { number: 1, text: 'x' }, right: { number: 1, text: 'x' } },
        { kind: 'removed', left: { number: 2, text: 'old(x);' }, right: null },
        { kind: 'context', left: { number: 3, text: 'y' }, right: { number: 2, text: 'y' } },
      ],
      added: 0,
    };
    it.each(['split', 'unified'] as const)('%s: after a flash, a card with a removed row does not flash it, at once or during the fade', async (layout) => {
      useAppStore.setState({ diffLayout: layout });
      diffResponse = REMOVED_DIFF;
      sourceText = 'function other() {}\nx\ny\nz\n';
      definition = async () => ({ targets: [decl({ path: 'src/other.ts', key: 'func:a', start_line: 1, end_line: 3, resolved_line: 2, resolved_char: 0 })] });
      await renderCard(one(A));
      await metaClick(false);
      expect(flashed()).toBeGreaterThan(0);
      await renderCard(one(D1), { commit: null, readOnly: false });
      expect(container.textContent).toContain('y');
      expect(flashed()).toBe(0);
      await wait(0);
      expect(flashed()).toBe(0);
      await wait(100);
      expect(flashed()).toBe(0);
    });
  });

  describe('r2 a pending mark of another place is left alone', () => {
    const markOf = (surface: 'diff' | 'peek' | 'fullFile', cardKey: string | undefined) =>
      useAppStore.getState().beginPendingMark({ seq: 999, surface, path: 'src/other.ts', line: 1, side: 'right', start: 0, end: 1, commit: SHA, cardKey });
    it('another card key (same surface)', async () => {
      await renderCard(one(A));
      markOf('peek', 'elsewhere\u00000\u00000');
      await renderCard(one(B));
      expect(mark()?.seq).toBe(999);
    });
    it('the same card key on another surface', async () => {
      await renderCard(one(A));
      markOf('diff', `${PATH}\u00000\u00000`);
      await renderCard(one(B));
      expect(mark()?.seq).toBe(999);
    });
  });

  it('r3 Option+click (Usages) waiting for token-kind: not pinned after the card changes; pinned when it does not', async () => {
    const held = deferred();
    tokenKind = () => held.promise;
    await renderCard(one(A));
    await metaClick(false, true, false);
    await renderCard(one(B));
    await act(async () => held.resolve({ kind: 'identifier' }));
    await settle();
    expect(useAppStore.getState().callersPin).toBeNull();
    // Control: the same click on a card that stays pins the root.
    const held2 = deferred();
    tokenKind = () => held2.promise;
    await metaClick(false, true, false);
    await act(async () => held2.resolve({ kind: 'identifier' }));
    await settle();
    expect(useAppStore.getState().callersPin).not.toBeNull();
  });

  it('r3 the implementation probe after a definition answer: not opened and not asked again after the card changes', async () => {
    const held = deferred();
    definition = async () => ({ targets: [decl({ path: 'src/i.ts', key: 'iface:Shape.area', name: 'area', narrowed: true, resolved_line: 2, start_line: 2, end_line: 2 })] });
    implementation = () => held.promise;
    await renderCard(one(A));
    await metaClick(false);
    expect(lspUrls('implementation')).toHaveLength(1);
    await renderCard(one(B));
    await act(async () => held.resolve({ targets: [IMPL1] }));
    await settle();
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(opened()).toEqual([]);
    expect(mark()).toBeNull();
  });

  it('r3 unmounting while the "opens when ready" note shows removes the note and the mark', async () => {
    definition = () => Promise.reject(STARTING);
    await renderCard(one(A));
    await metaClick(false);
    expect(note()?.busy).toBe(true);
    await act(async () => root.unmount());
    expect(note()).toBeNull();
    expect(mark()).toBeNull();
    root = createRoot(container);
  });

  describe('m10 a declaration without a key is told apart by its start line; a nested one by the resolved position', () => {
    it('key null, another start_line', async () => {
      const held = deferred();
      definition = () => held.promise;
      const k1 = decl({ key: null, start_line: 1, end_line: 3 });
      const k2 = decl({ key: null, start_line: 2, end_line: 4 });
      await renderCard(one(k1));
      await metaClick(false);
      await renderCard(one(k2));
      expect(mark()).toBeNull();
      await act(async () => held.resolve({ targets: [IMPL1] }));
      await settle();
      expect(opened()).toEqual([]);
    });

    it('key null, same start_line (a rebuilt object): kept', async () => {
      const held = deferred();
      definition = () => held.promise;
      await renderCard(one(decl({ key: null, start_line: 1, end_line: 3 })));
      await metaClick(false);
      await renderCard(one(decl({ key: null, start_line: 1, end_line: 3, viewed: true })));
      await act(async () => held.resolve({ targets: [IMPL1] }));
      await settle();
      expect(opened()).toEqual(['src/circle.ts']);
    });

    it('the same enclosing key, not a definition site, another resolved_line', async () => {
      const held = deferred();
      definition = () => held.promise;
      const n1 = decl({ key: 'func:outer', is_definition_site: false, resolved_line: 1, start_line: 1, end_line: 3 });
      const n2 = decl({ key: 'func:outer', is_definition_site: false, resolved_line: 2, start_line: 1, end_line: 3 });
      await renderCard(one(n1));
      await metaClick(false);
      await renderCard(one(n2));
      expect(mark()).toBeNull();
      await act(async () => held.resolve({ targets: [IMPL1] }));
      await settle();
      expect(opened()).toEqual([]);
      expect(applyCloseAt).not.toHaveBeenCalled();
    });
  });
});
