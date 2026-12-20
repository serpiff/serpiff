// @vitest-environment happy-dom
//
// Option+click on an identifier (docs/design.md §12 「Option+クリックで根を指定する」): in the main
// diff and in a peek card it pins the Usages root at the clicked position (`callersPin`), opens
// the Usages panel and the sidebar, and never asks for a definition; Cmd+click and
// Cmd+Option+click are unchanged; a click that is not on an identifier does nothing.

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
let tokenKind: () => Promise<unknown>;
let sourceText = 'function other() {}\nx\ny\n';
let caretOffset = 1;

const urls = () => apiGet.mock.calls.map(([u]) => u);
const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const rowsOf = () => [{ left: { number: 1, text: 'foo(bar)' }, right: { number: 1, text: 'foo(bar)' }, kind: 'context' }];

async function mount(readOnly: boolean, commit: string | null, rows: unknown = rowsOf(), extra: Record<string, unknown> = {}) {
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
    ...extra,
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
    range.setStart(node, caretOffset);
    range.setEnd(node, caretOffset);
    return range;
  };
}

const cell = () => container.querySelector<HTMLElement>('[data-side="right"]')!;

async function clickWith(mods: { metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }) {
  const init = { bubbles: true, button: 0, clientX: 5, clientY: 5, ...mods };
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
  caretOffset = 1;
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/lsp/hover')) return { signature: 'foo', language: 'typescript', doc: null };
    if (url.includes('/token-kind')) return tokenKind();
    if (url.includes('/lsp/definition')) return definition();
    if (url.includes('/lsp/implementation')) return implementation();
    if (url.includes('/source/')) return { path: 'src/other.ts', text: sourceText, decls: null, unavailable: null };
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), callersPin: null, sidebarPanel: null });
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


const pinOf = () => useAppStore.getState().callersPin;
const asked = (route: string) => urls().filter((u) => u.includes(route));

describe('Option+click in the main diff', () => {
  it('pins the Usages root at the identifier, opens the panel, asks no definition and does not move the cursor', async () => {
    await mount(false, null);
    const selectionBefore = useAppStore.getState().selection;
    await clickWith({ altKey: true });
    expect(useAppStore.getState().selection).toBe(selectionBefore);
    expect(pinOf()).toEqual({ kind: 'position', path: PATH, line: 1, character: 0, text: 'foo', commit: null });
    expect(useAppStore.getState().sidebarPanel).toBe('callers'); // switched to Usages
    expect(useAppStore.getState().sidebarLastPanel).toBe('callers');
    expect(asked('/lsp/definition')).toEqual([]);
    expect(asked('/lsp/implementation')).toEqual([]);
  });

  it('carries the commit of a Commits scope', async () => {
    await mount(true, SHA);
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position', path: PATH, commit: SHA });
  });

  it('does nothing on a place that is not an identifier', async () => {
    caretOffset = 2;
    await mount(false, null, [{ left: { number: 1, text: '(  )' }, right: { number: 1, text: '(  )' }, kind: 'context' }]);
    await clickWith({ altKey: true });
    expect(pinOf()).toBeNull();
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });

  it('leaves Cmd+click (a peek) and Cmd+Option+click (implementations) as they were', async () => {
    definition = async () => ({ targets: [decl({})] });
    implementation = async () => ({ targets: [decl({})] });
    await mount(false, null);
    await clickWith({ metaKey: true });
    expect(asked('/lsp/definition').length).toBeGreaterThan(0);
    await clickWith({ metaKey: true, altKey: true });
    expect(asked('/lsp/implementation').length).toBeGreaterThan(0);
    expect(pinOf()).toBeNull();
  });
});

// The other two places of the main diff that handle the click: a `since_viewed` unit's rows
// (`SinceViewedRow`) and the one-column layout (`useLineClick`).
describe('Option+click in the other rows of the main diff', () => {
  it('pins the root from a since_viewed row', async () => {
    const svRow = { kind: 'added', left: null, right: { number: 1, text: 'foo(bar)' } };
    const decls = [
      {
        key: 'func:a', kind: 'func', name: 'a', status: 'modified', segments: [{ start: 0, end: 1 }], viewed: true,
        collapsed: false, changed_since_viewed: true, since_viewed: true, name_span: null,
      },
    ];
    await mount(false, null, rowsOf(), {
      decls,
      sinceViewedByKey: new Map([['func:a', { key: 'func:a', rows: [svRow] }]]),
    });
    expect(container.textContent).toContain('from viewed'); // the since_viewed unit is really shown
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position', path: PATH, line: 1, text: 'foo' });
  });

  it('pins the root from a unified line', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    const selectionBefore = useAppStore.getState().selection;
    await mount(false, null);
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position', path: PATH, line: 1, text: 'foo' });
    expect(useAppStore.getState().selection).toBe(selectionBefore);
    useAppStore.setState({ diffLayout: 'split' });
  });
});

describe('Option+click in a peek card', () => {
  it('pins the Usages root at the identifier of the card file', async () => {
    sourceText = 'foo(bar)\nx\n';
    await mountPeek(SHA);
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position', path: 'src/other.ts', line: 1, text: 'foo', commit: SHA });
    expect(useAppStore.getState().sidebarPanel).toBe('callers');
    expect(asked('/lsp/definition')).toEqual([]);
    expect(onOpenNested).not.toHaveBeenCalled();
  });

  it('does nothing on a place that is not an identifier', async () => {
    sourceText = '(  )\nx\n';
    caretOffset = 2;
    await mountPeek(SHA);
    await clickWith({ altKey: true });
    expect(pinOf()).toBeNull();
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });

  it('leaves Cmd+click (a peek) as it was', async () => {
    definition = async () => ({ targets: [decl({ path: 'src/next.ts', key: 'func:next' })] });
    await mountPeek(SHA);
    await clickWith({ metaKey: true });
    expect(asked('/lsp/definition').length).toBeGreaterThan(0);
    expect(pinOf()).toBeNull();
  });
});

// docs/design.md §10 「クリックの対象」: `token-kind` is asked first; only an identifier goes on.
describe.each([
  ['the main diff', () => mount(false, null)],
  ['a peek card', () => mountPeek(SHA)],
] as const)('the click target in %s', (_name, open) => {
  const toasts = () => useAppStore.getState().toasts;
  const clicks = [
    ['Cmd+click', { metaKey: true }],
    ['Cmd+Shift+click', { metaKey: true, shiftKey: true }],
    ['Cmd+Option+click', { metaKey: true, altKey: true }],
    ['Option+click', { altKey: true }],
  ] as const;

  for (const kind of ['keyword', 'string', 'comment']) {
    it.each(clicks)(`${kind}: %s asks nothing, toasts nothing and pins nothing`, async (_c, mods) => {
      tokenKind = async () => ({ kind });
      useAppStore.setState({ toasts: [] });
      await open();
      await clickWith(mods);
      expect(asked('/token-kind').length).toBe(1);
      expect(asked('/lsp/definition')).toEqual([]);
      expect(asked('/lsp/implementation')).toEqual([]);
      expect(pinOf()).toBeNull();
      expect(toasts()).toEqual([]);
      expect(onOpenNested).not.toHaveBeenCalled();
    });
  }

  it('an identifier goes on as before', async () => {
    await open();
    await clickWith({ metaKey: true });
    expect(asked('/token-kind').length).toBe(1);
    expect(asked('/lsp/definition').length).toBeGreaterThan(0);
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position' });
  });

  it('a failed check lets the click through', async () => {
    tokenKind = async () => {
      throw new Error('boom');
    };
    await open();
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position' });
  });

  it('drops the older click when a newer one came while token-kind was pending', async () => {
    let release: () => void = () => undefined;
    tokenKind = () => new Promise((r) => (release = () => r({ kind: 'identifier' })));
    await open();
    await clickWith({ altKey: true });
    nextDefinitionClick(); // a newer click elsewhere
    release();
    await wait(0);
    await wait(0);
    expect(pinOf()).toBeNull();
  });
});

// docs/design.md §8 「座標」: `character` is a Unicode scalar index. On this line `greet` starts at
// UTF-16 index 19 but scalar index 17 (the two emoji count one each, two UTF-16 units each).
describe('positions on a line with emoji before the word', () => {
  const EMOJI_LINE = 'const s = "😀😀" + greet(name);';
  const emojiRows = () => [{ left: { number: 1, text: EMOJI_LINE }, right: { number: 1, text: EMOJI_LINE }, kind: 'context' }];
  const characterOf = (url: string) => new URLSearchParams(url.split('?')[1]).get('character');

  beforeEach(() => {
    expect(EMOJI_LINE.indexOf('greet')).toBe(19);
    caretOffset = 21; // inside `greet`
  });

  it('pins the Usages root at the scalar index', async () => {
    await mount(false, null, emojiRows());
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position', line: 1, character: 17, text: 'greet' });
    expect(asked('/token-kind').map(characterOf)).toEqual(['17']);
  });

  it('asks token-kind and definition at the scalar index', async () => {
    await mount(false, null, emojiRows());
    await clickWith({ metaKey: true });
    expect(asked('/token-kind').map(characterOf)).toEqual(['17']);
    expect(asked('/lsp/definition').map(characterOf)).toEqual(['17']);
  });

  it('asks implementation at the scalar index', async () => {
    await mount(false, null, emojiRows());
    await clickWith({ metaKey: true, altKey: true });
    expect(asked('/lsp/implementation').map(characterOf)).toEqual(['17']);
  });

  it('asks token-kind and hover at the scalar index', async () => {
    await mount(false, null, emojiRows());
    await act(async () => {
      cell().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
    });
    await wait(700); // HOVER_DWELL_MS
    await wait(0);
    await wait(0);
    expect(asked('/token-kind').map(characterOf)).toEqual(['17']);
    expect(asked('/lsp/hover').map(characterOf)).toEqual(['17']);
  });

  it('treats a definition on the clicked word as the click site (scalar resolved_char)', async () => {
    definition = async () => ({ targets: [decl({ path: PATH, in_diff: true, resolved_line: 1, resolved_char: 17 })] });
    await mount(false, null, emojiRows());
    await clickWith({ metaKey: true });
    expect(useAppStore.getState().clickNote?.text ?? '').not.toBe('');
  });

  it('does not treat resolved_char == charEnd as the clicked word', async () => {
    // [17, 22) in scalars; 22 is just past the word (the UTF-16 end would be 24).
    definition = async () => ({ targets: [decl({ path: PATH, in_diff: true, resolved_line: 1, resolved_char: 22 })] });
    await mount(false, null, emojiRows());
    await clickWith({ metaKey: true });
    expect(useAppStore.getState().clickNote).toBeNull();
  });
});

describe('positions in a peek card on a line with emoji before the word', () => {
  const EMOJI_LINE = 'const s = "😀😀" + greet(name);';
  const characterOf = (url: string) => new URLSearchParams(url.split('?')[1]).get('character');

  it('pins the Usages root and asks token-kind at the scalar index', async () => {
    sourceText = EMOJI_LINE + '\nx\n';
    caretOffset = 21;
    await mountPeek(SHA);
    await clickWith({ altKey: true });
    expect(pinOf()).toMatchObject({ kind: 'position', path: 'src/other.ts', line: 1, character: 17, text: 'greet' });
    expect(asked('/token-kind').map(characterOf)).toEqual(['17']);
  });
});
