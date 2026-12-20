// @vitest-environment happy-dom
//
// Ctrl/Cmd+click with several definitions (docs/design.md §10 「定義が複数あるとき」): the
// targets are narrowed, and two or more distinct declaration units open a `DefinitionPicker` at
// the click; choosing one continues the click (a peek) with that candidate.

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
import { PeekPanel } from './PeekPanel';
import { SplitDiff } from './SplitDiff';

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
let sourceText = 'function other() {}\nx\ny\n';

const urls = () => apiGet.mock.calls.map(([u]) => u);
const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const rowsOf = () => [{ left: { number: 1, text: 'foo(bar)' }, right: { number: 1, text: 'foo(bar)' }, kind: 'context' }];

async function mount(readOnly: boolean, commit: string | null, rows: unknown = rowsOf()) {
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
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly, commit } as never,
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

const A = decl({ path: 'src/types.ts', key: 'interface:W', name: 'W', kind: 'interface', resolved_line: 4 });
const B = decl({ path: 'src/widget.ts', key: 'class:W', name: 'W', kind: 'class', resolved_line: 12, start_line: 10, end_line: 30 });
const sourcePaths = () => urls().filter((u) => u.includes('/source/')).map((u) => u.replace('/api/sessions/1/source/', ''));
const picker = () => document.querySelector('[data-testid="definition-picker"]');
const key = (k: string) =>
  act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });

/** The files a click opened a peek of: a source read in the main diff, `onOpenNested` in a card. */
const openedInDiff = () => sourcePaths().map((p) => p.split('?')[0]);
const openedInCard = () => onOpenNested.mock.calls.map((c) => (c[2] as DeclRef).path);

describe.each([
  ['the main diff', () => mount(false, null), openedInDiff],
  ['a peek card', () => mountPeek(SHA), openedInCard],
])('in %s', (_name, open, opened) => {
  it('two candidates: a list at the click; choosing the second opens that one', async () => {
    definition = async () => ({ targets: [A, B] });
    await open();
    await metaClick(false);
    expect(picker()).not.toBeNull();
    expect(document.body.textContent).toContain('2 definitions');
    expect(opened()).toEqual([]);
    await key('ArrowDown');
    await key('Enter');
    await wait(0);
    expect(picker()).toBeNull();
    expect(opened()).toEqual(['src/widget.ts']);
  });

  it('Esc closes the list and opens nothing', async () => {
    definition = async () => ({ targets: [A, B] });
    await open();
    await metaClick(false);
    await key('Escape');
    await wait(0);
    expect(picker()).toBeNull();
    expect(opened()).toEqual([]);
  });

  it('the same declaration unit twice is not a list: it opens as is', async () => {
    definition = async () => ({ targets: [A, { ...A, resolved_line: 9 }] });
    await open();
    await metaClick(false);
    expect(picker()).toBeNull();
    expect(opened()).toEqual(['src/types.ts']);
  });

  it('a newer Ctrl/Cmd+click makes the list stale: choosing opens nothing', async () => {
    definition = async () => ({ targets: [A, B] });
    await open();
    await metaClick(false);
    nextDefinitionClick(); // a click in another file or card
    await key('Enter');
    await wait(0);
    expect(picker()).toBeNull();
    expect(opened()).toEqual([]);
  });
});

const lspUrls = (kind: string) => urls().filter((u) => u.includes(`/lsp/${kind}?`));

// docs/design.md §10 「実装へのピークとジャンプ」: Cmd+Option+click asks `lsp/implementation`.
describe.each([
  ['the main diff', () => mount(false, null), openedInDiff],
  ['a peek card', () => mountPeek(SHA), openedInCard],
])('implementation click in %s', (_name, open, opened) => {
  it('Cmd+Option+click asks lsp/implementation, not lsp/definition; one target opens as is', async () => {
    implementation = async () => ({ targets: [B] });
    await open();
    await metaClick(false, true);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toEqual([]);
    expect(opened()).toEqual(['src/widget.ts']);
  });

  it('a plain Cmd+click still asks lsp/definition', async () => {
    definition = async () => ({ targets: [B] });
    await open();
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
    expect(lspUrls('implementation')).toEqual([]);
    expect(opened()).toEqual(['src/widget.ts']);
  });

  it('two implementations: the list is headed "N implementations"', async () => {
    implementation = async () => ({ targets: [A, B] });
    await open();
    await metaClick(false, true);
    expect(picker()).not.toBeNull();
    expect(document.body.textContent).toContain('2 implementations');
    expect(document.body.textContent).not.toContain('definitions');
    await key('ArrowDown');
    await key('Enter');
    await wait(0);
    expect(opened()).toEqual(['src/widget.ts']);
  });

  it('no implementation: its own toast', async () => {
    await open();
    await metaClick(false, true);
    expect([useAppStore.getState().clickNote?.text].some((t) => t === 'No implementation found')).toBe(true);
    expect(opened()).toEqual([]);
  });

  it('only implementations outside the repository: the implementation toast', async () => {
    implementation = async () => ({ targets: [{ ...A, in_repo: false }] });
    await open();
    await metaClick(false, true);
    expect([useAppStore.getState().clickNote?.text].some((t) => t === "Implementation is outside the repository — can't peek")).toBe(true);
    expect(opened()).toEqual([]);
  });

  it('a newer Cmd+click (definition) makes the implementation list stale', async () => {
    implementation = async () => ({ targets: [A, B] });
    await open();
    await metaClick(false, true);
    expect(picker()).not.toBeNull();
    nextDefinitionClick(); // a definition click elsewhere shares the one "latest click"
    await key('Enter');
    await wait(0);
    expect(opened()).toEqual([]);
  });
});

/** A promise the test settles by hand, to hold an answer back while another click happens. */
function deferred() {
  let resolve!: (v: unknown) => void;
  const promise = new Promise<unknown>((r) => (resolve = r));
  return { promise, resolve };
}

describe.each([
  ['the main diff', () => mount(false, null), openedInDiff],
  ['a peek card', () => mountPeek(SHA), openedInCard],
])('a click superseded by one of the other kind in %s', (_name, open, opened) => {
  it('an implementation answer arriving after a newer Cmd+click opens nothing', async () => {
    const held = deferred();
    implementation = () => held.promise;
    definition = async () => ({ targets: [B] });
    await open();
    await metaClick(false, true); // implementation: still in flight
    await metaClick(false); // definition: opens
    expect(opened()).toEqual(['src/widget.ts']);
    await act(async () => held.resolve({ targets: [A] }));
    await wait(0);
    await wait(0);
    expect(opened()).toEqual(['src/widget.ts']);
  });

  it('a definition answer arriving after a newer Cmd+Option+click opens nothing', async () => {
    const held = deferred();
    definition = () => held.promise;
    implementation = async () => ({ targets: [A] });
    await open();
    await metaClick(false); // definition: still in flight
    await metaClick(false, true); // implementation: opens
    expect(opened()).toEqual(['src/types.ts']);
    await act(async () => held.resolve({ targets: [B] }));
    await wait(0);
    await wait(0);
    expect(opened()).toEqual(['src/types.ts']);
  });
});

describe('Cmd+Option+click on a row whose peek is open', () => {
  it('main diff: replaces the peek with the implementation instead of closing it', async () => {
    definition = async () => ({ targets: [B] });
    implementation = async () => ({ targets: [A] });
    await mount(false, null);
    await metaClick(false);
    expect(openedInDiff()).toEqual(['src/widget.ts']);
    await metaClick(false, true);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(openedInDiff()).toEqual(['src/widget.ts', 'src/types.ts']);
  });

  it('a peek card: a plain Cmd+click on the opening row closes the child, Cmd+Option+click replaces it', async () => {
    definition = async () => ({ targets: [B] });
    implementation = async () => ({ targets: [A] });
    await mountPeek(SHA, true);
    await metaClick(false);
    expect(onCloseAt).toHaveBeenCalledWith(1, 'right');
    expect(onOpenNested).not.toHaveBeenCalled();
    onCloseAt.mockReset();
    await metaClick(false, true);
    expect(onCloseAt).not.toHaveBeenCalled();
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(onOpenNested.mock.calls.map((c) => (c[2] as DeclRef).path)).toEqual(['src/types.ts']);
  });

  it('a peek card: Cmd+Option+Shift+click jumps to the implementation', async () => {
    const inDiff = decl({ path: 'src/widget.ts', key: 'class:W', in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false });
    implementation = async () => ({ targets: [inDiff] });
    await mountPeek(SHA);
    await metaClick(true, true);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toEqual([]);
    expect(jumpTo).toHaveBeenCalledWith('src/widget.ts', 'class:W', expect.anything());
  });
});

describe('an empty answer in the main diff', () => {
  it('an empty implementation is asked again on the next click (the index may have been built since)', async () => {
    useAppStore.setState({ toasts: [], clickNote: null });
    await mount(false, null);
    await metaClick(false, true);
    expect(useAppStore.getState().clickNote?.text).toBe('No implementation found');
    implementation = async () => ({ targets: [B] });
    await metaClick(false, true);
    expect(lspUrls('implementation')).toHaveLength(2);
    expect(openedInDiff()).toEqual(['src/widget.ts']);
    // The next click cleared the note and its answer (a peek) shows none.
    expect(useAppStore.getState().clickNote).toBeNull();
  });

  it('an empty definition stays cached', async () => {
    await mount(false, null);
    await metaClick(false);
    await metaClick(false);
    expect(lspUrls('definition')).toHaveLength(1);
  });
});

describe('the main diff', () => {
  it('Cmd+Option+Shift+click resolves as a jump with the implementation', async () => {
    const inDiff = decl({ path: 'src/widget.ts', key: 'class:W', in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false });
    implementation = async () => ({ targets: [inDiff] });
    await mount(false, null);
    await metaClick(true, true);
    expect(lspUrls('implementation')).toHaveLength(1);
    expect(lspUrls('definition')).toEqual([]);
    expect(jumpTo).toHaveBeenCalledWith('src/widget.ts', 'class:W', {
      origin: { path: PATH, decl: null, anchor: { kind: 'row', rowIndex: 0 } },
    });
  });

  it('a 422 on lsp/implementation says "Failed to resolve implementation"', async () => {
    const { ApiError } = await import('../../api/client');
    implementation = async () => {
      throw new ApiError(422, 'not supported');
    };
    await mount(false, null);
    await metaClick(false, true);
    expect([useAppStore.getState().clickNote?.text].some((t) => t === 'Failed to resolve implementation: not supported')).toBe(true);
  });

  it('a candidate holding the clicked line is dropped; the one left opens as is', async () => {
    // The click is on line 1 of src/a.ts: the merged declaration's other half.
    const self = decl({ path: PATH, key: 'class:W', start_line: 1, end_line: 5, resolved_line: 2 });
    definition = async () => ({ targets: [self, B] });
    await mount(false, null);
    await metaClick(false);
    expect(picker()).toBeNull();
    expect(openedInDiff()).toEqual(['src/widget.ts']);
  });

  it('Ctrl+Shift+click: choosing a candidate jumps to it', async () => {
    const inDiff = decl({ path: 'src/widget.ts', key: 'class:W', in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false });
    definition = async () => ({ targets: [A, inDiff] });
    await mount(false, null);
    await metaClick(true);
    expect(picker()).not.toBeNull();
    await key('Enter'); // the marked row is listed first (§10), so it is the one chosen
    expect(jumpTo).toHaveBeenCalledWith('src/widget.ts', 'class:W', {
      origin: { path: PATH, decl: null, anchor: { kind: 'row', rowIndex: 0 } },
    });
  });

  it('Ctrl+Shift+click: Down then Enter goes to the row without a mark (src/types.ts), listed after the marked one', async () => {
    const inDiff = decl({ path: 'src/widget.ts', key: 'class:W', in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false });
    definition = async () => ({ targets: [A, inDiff] });
    await mount(false, null);
    await metaClick(true);
    await key('ArrowDown');
    await key('Enter');
    expect(jumpTo).not.toHaveBeenCalled(); // A is not in the diff: no jump, it opens in the full-file pane (§36)
    expect(useAppStore.getState().fullFile?.entries.at(-1)?.path).toBe('src/types.ts');
  });

  it('only candidates outside the repository: no list', async () => {
    definition = async () => ({ targets: [{ ...A, in_repo: false }, { ...B, in_repo: false }] });
    await mount(false, null);
    await metaClick(false);
    expect(picker()).toBeNull();
    expect((useAppStore.getState().clickNote?.text ?? '').includes('outside the repository')).toBe(true);
  });
});

describe('the list closes or keeps the focus', () => {
  it('a mousedown on the list is prevented, so the focus stays where it was', async () => {
    definition = async () => ({ targets: [A, B] });
    await mount(false, null);
    await metaClick(false);
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      document.querySelector('[role="option"]')!.dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);
    expect(picker()).not.toBeNull(); // a mousedown inside is not an "outside" click
  });

  it('main diff: new rows close the list (its rowIndex would point at another row)', async () => {
    definition = async () => ({ targets: [A, B] });
    await mount(false, null);
    await metaClick(false);
    expect(picker()).not.toBeNull();
    await mount(false, null, rowsOf());
    await wait(0);
    expect(picker()).toBeNull();
  });

  it('a scroll of something not holding the clicked cell keeps it; one holding it closes it', async () => {
    definition = async () => ({ targets: [A, B] });
    await mount(false, null);
    await metaClick(false);
    const unrelated = document.createElement('div');
    document.body.appendChild(unrelated);
    await act(async () => {
      unrelated.dispatchEvent(new Event('scroll'));
    });
    expect(picker()).not.toBeNull();
    await act(async () => {
      container.dispatchEvent(new Event('scroll'));
    });
    expect(picker()).toBeNull();
    unrelated.remove();
  });
});

describe('a peek card', () => {
  const self = decl({ path: 'src/other.ts', key: 'func:other', start_line: 1, end_line: 3, resolved_line: 2 });

  it('drops the candidate resolving inside the card; the one left opens as is', async () => {
    definition = async () => ({ targets: [self, B] });
    await mountPeek(SHA);
    await metaClick(false);
    expect(picker()).toBeNull();
    expect(openedInCard()).toEqual(['src/widget.ts']);
  });

  it('drops it and lists the rest when two remain', async () => {
    definition = async () => ({ targets: [self, A, B] });
    await mountPeek(SHA);
    await metaClick(false);
    expect(document.body.textContent).toContain('2 definitions');
    expect(openedInCard()).toEqual([]);
  });

  it('a refetched body closes the list (its localIndex counts the old body)', async () => {
    definition = async () => ({ targets: [A, B] });
    await mountPeek(SHA);
    await metaClick(false);
    expect(picker()).not.toBeNull();
    sourceText = 'function other() {}\nz\nz\nz\n';
    await act(async () => {
      await qc.invalidateQueries();
    });
    await wait(0);
    await wait(0);
    expect(picker()).toBeNull();
  });
});

// docs/design.md §10 "クリックの対象と待っている間の印": the check comes first and does not disturb an open peek.
describe('token-kind in front of a Cmd+click', () => {
  const tokenUrls = () => urls().filter((u) => u.includes('/token-kind?'));
  const query = (u: string) => new URLSearchParams(u.split('?')[1]);

  it.each([
    ['the main diff', () => mount(true, SHA)],
    ['a peek card', () => mountPeek(SHA)],
  ])('asks with the same position and commit as lsp/definition in %s', async (_name, open) => {
    definition = async () => ({ targets: [B] });
    await open();
    await metaClick(false);
    expect(tokenUrls()).toHaveLength(1);
    const def = lspUrls('definition');
    expect(def).toHaveLength(1);
    const [t, d] = [query(tokenUrls()[0]), query(def[0])];
    for (const key of ['path', 'line', 'character', 'commit']) expect(t.get(key)).toBe(d.get(key));
    expect(t.get('commit')).toBe(SHA);
  });

  it('main diff: a keyword Cmd+click does not close the row\'s open peek', async () => {
    definition = async () => ({ targets: [B] });
    await mount(false, null);
    await metaClick(false);
    const open = () => [...useAppStore.getState().peeksByPath.values()].reduce((n, e) => n + e.chains.size, 0);
    expect(open()).toBe(1);
    tokenKind = async () => ({ kind: 'keyword' });
    await metaClick(false);
    expect(open()).toBe(1);
    tokenKind = async () => ({ kind: 'identifier' });
    await metaClick(false); // an identifier toggles it closed as before
    expect(open()).toBe(0);
  });

  it('a peek card: a keyword Cmd+click on the opening row does not close the child', async () => {
    definition = async () => ({ targets: [B] });
    tokenKind = async () => ({ kind: 'keyword' });
    await mountPeek(SHA, true);
    await metaClick(false);
    expect(onCloseAt).not.toHaveBeenCalled();
    expect(lspUrls('definition')).toEqual([]);
    tokenKind = async () => ({ kind: 'identifier' });
    await metaClick(false); // an identifier closes it as before (the contrast)
    expect(onCloseAt).toHaveBeenCalledWith(1, 'right');
  });

  it.each([
    ['the main diff', () => mount(false, null)],
    ['a peek card', () => mountPeek(SHA)],
  ])('in %s, a second real click drops the first one still waiting for token-kind', async (_name, open) => {
    definition = async () => ({ targets: [B] });
    const held: Array<() => void> = [];
    tokenKind = () => new Promise((r) => held.push(() => r({ kind: 'identifier' })));
    await open();
    await metaClick(false);
    await metaClick(false);
    expect(held).toHaveLength(2);
    held[0](); // the older answer arrives first and is dropped
    await wait(0);
    await wait(0);
    expect(lspUrls('definition')).toEqual([]);
    held[1]();
    await wait(0);
    await wait(0);
    expect(lspUrls('definition')).toHaveLength(1);
  });
});
