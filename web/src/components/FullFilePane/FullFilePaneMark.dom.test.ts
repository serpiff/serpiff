// @vitest-environment happy-dom
//
// The pending mark in the full-file pane (docs/design.md §10 "待っている間の印", §36): the clicked
// identifier is underlined after `PENDING_MARK_DELAY_MS` and the mark goes with the click's answer.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef } from '../../api/types';
import { currentFullFile } from '../../lib/fullFile';
import { nextDefinitionClick } from '../../lib/lspStartingText';
import { PENDING_MARK_DELAY_MS, useAppStore } from '../../store';
import { FullFilePane } from './FullFilePane';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
const jumpTo = vi.fn();
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo, reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  start_line: 10,
  end_line: 30,
  in_repo: true,
  in_diff: false,
  status: null,
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: null,
  resolved_line: 10,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
  ...over,
});
const A = decl({ path: 'src/types.ts', key: 'interface:W', kind: 'interface', name: 'W' });
const B = decl({ path: 'src/widget.ts', key: 'class:W', kind: 'class', name: 'W' });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let definition: () => Promise<unknown>;
let implementation: () => Promise<unknown>;
let tokenKind: () => Promise<unknown>;
let definitionHeld: Array<(v: unknown) => void> = [];
let tokenHeld: Array<(v: unknown) => void> = [];
let sourceText = 'foo(bar)\nx\n';
let caretOffset = 1;

const wait = (ms: number) =>
  act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
    else await new Promise((r) => setTimeout(r, ms));
  });
const text = () => container.querySelector<HTMLElement>('[data-line="1"] span:nth-child(2)')!;

const onClose = vi.fn();

async function mount() {
  useAppStore.getState().openFullFile({ path: PATH, line: 1, start: 1, end: 1, scope: null });
  const target = currentFullFile(useAppStore.getState().fullFile)!;
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(FullFilePane, { sessionId: 1, target, width: 600, covered: false, onClose }),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

async function clickWith(mods: { metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }) {
  const init = { bubbles: true, button: 0, clientX: 5, clientY: 5, ...mods };
  await act(async () => {
    text().dispatchEvent(new MouseEvent('mousedown', init));
    text().dispatchEvent(new MouseEvent('mouseup', init));
  });
  await wait(0);
  await wait(0);
}

// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

beforeEach(() => {
  apiGet.mockReset();
  onClose.mockReset();
  jumpTo.mockReset();
  definition = async () => ({ targets: [] });
  implementation = async () => ({ targets: [] });
  tokenKind = async () => ({ kind: 'identifier' });
  sourceText = 'foo(bar)\nx\n';
  caretOffset = 1;
  useAppStore.setState({ showWhitespace: false });
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/token-kind')) return tokenKind();
    if (url.includes('/lsp/definition')) return definition();
    if (url.includes('/lsp/implementation')) return implementation();
    if (url.includes('/source/')) return { path: PATH, text: sourceText, decls: null, unavailable: null };
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, fullFile: null, callersPin: null, sidebarPanel: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), STATUS);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  (document as unknown as { caretRangeFromPoint: () => Range }).caretRangeFromPoint = () => {
    const node = document.createTreeWalker(text(), NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(node, caretOffset);
    range.setEnd(node, caretOffset);
    return range;
  };
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
});

/** What the store's delay timer does after `PENDING_MARK_DELAY_MS`, without waiting for it. */
const showMark = () =>
  act(async () => {
    const m = useAppStore.getState().pendingMark;
    if (m) useAppStore.setState({ pendingMark: { ...m, visible: true } });
  });
const marks = () => [...container.querySelectorAll('[class*="pendingMark"]')];
const storeMark = () => useAppStore.getState().pendingMark;
const holdTokenKind = () => {
  tokenKind = () => new Promise((r) => tokenHeld.push(r));
};
const holdDefinition = () => {
  definition = () => new Promise((r) => definitionHeld.push(r));
};
const release = async (list: Array<(v: unknown) => void>, i: number, v: unknown) => {
  list[i](v);
  await wait(0);
  await wait(0);
};

describe('the pending mark in the full-file pane', () => {
  beforeEach(() => {
    definitionHeld = [];
    tokenHeld = [];
    nextDefinitionClick();
    useAppStore.setState({ pendingMark: null, toasts: [], fullFile: null, callersPin: null, sidebarPanel: null });
  });

  it('shows nothing for a quick answer, and the identifier underlined after the delay', async () => {
    holdTokenKind();
    await mount();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await clickWith({ metaKey: true });
    await wait(PENDING_MARK_DELAY_MS / 2);
    expect(marks()).toHaveLength(0);
    await wait(PENDING_MARK_DELAY_MS / 2 + 10);
    expect(marks().map((m) => m.textContent)).toEqual(['foo']);
    vi.useRealTimers();
    await release(tokenHeld, 0, { kind: 'keyword' });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('an answer inside the delay never shows one', async () => {
    await mount();
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await clickWith({ metaKey: true });
    expect(storeMark()).toBeNull();
    await wait(PENDING_MARK_DELAY_MS * 2);
    expect(marks()).toHaveLength(0);
    vi.useRealTimers();
  });

  it.each([
    ['Cmd+click', { metaKey: true }],
    ['Cmd+Shift+click', { metaKey: true, shiftKey: true }],
    ['Cmd+Option+click', { metaKey: true, altKey: true }],
  ])('%s: stays while the language server is slow and goes with its answer', async (_n, mods) => {
    holdDefinition();
    implementation = definition;
    await mount();
    await clickWith(mods);
    await showMark();
    expect(marks().map((m) => m.textContent)).toEqual(['foo']);
    await release(definitionHeld, 0, { targets: [] });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('goes with the pane moving to the definition', async () => {
    holdDefinition();
    await mount();
    await clickWith({ metaKey: true });
    await showMark();
    expect(marks()).toHaveLength(1);
    await release(definitionHeld, 0, { targets: [B] });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('goes with the list of several definitions', async () => {
    holdDefinition();
    await mount();
    await clickWith({ metaKey: true });
    await showMark();
    await release(definitionHeld, 0, { targets: [A, B] });
    expect(document.querySelector('[data-testid="definition-picker"]')).not.toBeNull();
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('an Option+click keeps the mark for the Usages root to end', async () => {
    holdTokenKind();
    await mount();
    await clickWith({ altKey: true });
    await showMark();
    await release(tokenHeld, 0, { kind: 'identifier' });
    expect(useAppStore.getState().callersPin?.kind).toBe('position');
    expect(storeMark()?.waitingUsages).toBe(true);
    expect(marks().map((m) => m.textContent)).toEqual(['foo']);
  });

  it('a newer click replaces the mark; the older answer arriving later does not clear it', async () => {
    holdTokenKind();
    await mount();
    await clickWith({ metaKey: true });
    await clickWith({ metaKey: true });
    await showMark();
    await release(tokenHeld, 0, { kind: 'keyword' });
    expect(marks()).toHaveLength(1);
    await release(tokenHeld, 1, { kind: 'keyword' });
    expect(marks()).toHaveLength(0);
  });

  it.each([
    ['multibyte characters before it', 'あい foo(bar)\nx\n', 4],
    ['a surrogate pair before it', '😀 foo(bar)\nx\n', 4],
  ])('marks exactly the identifier with %s', async (_n, text, at) => {
    holdTokenKind();
    sourceText = text;
    caretOffset = at;
    await mount();
    await clickWith({ metaKey: true });
    await showMark();
    expect(marks().map((m) => m.textContent)).toEqual(['foo']);
    expect(container.querySelector('[data-line="1"] span:nth-child(2)')!.textContent).toBe(text.split('\n')[0]);
  });

  it('drops a click whose pane moves on while it waits for token-kind', async () => {
    holdTokenKind();
    await mount();
    await clickWith({ metaKey: true });
    await mount(); // the pane opens again: a new nonce
    expect(storeMark()).toBeNull();
    await release(tokenHeld, 0, { kind: 'identifier' });
    expect(apiGet.mock.calls.some(([u]) => u.includes('/lsp/definition'))).toBe(false);
    expect(storeMark()).toBeNull();
  });

  it('goes, with the click waiting for the language server, when the file is read again with other content', async () => {
    holdDefinition();
    await mount();
    await clickWith({ metaKey: true });
    await showMark();
    expect(marks()).toHaveLength(1);
    await act(async () => {
      qc.setQueryData(keys.source(1, PATH), { path: PATH, text: 'changed(bar)\nx\n', decls: null, unavailable: null });
    });
    await wait(0);
    expect(storeMark()).toBeNull();
    expect(marks()).toHaveLength(0);
    // The old answer arrives later: the pane does not move.
    await release(definitionHeld, 0, { targets: [B] });
    expect(currentFullFile(useAppStore.getState().fullFile)!.path).toBe(PATH);
  });

  it('goes when the pane unmounts', async () => {
    holdTokenKind();
    await mount();
    await clickWith({ metaKey: true });
    await showMark();
    expect(storeMark()).not.toBeNull();
    act(() => root.render(createElement('div')));
    await wait(0);
    expect(storeMark()).toBeNull();
  });
});

describe('the hover in the full-file pane asks token-kind first (Issue #1028)', () => {
  const urls = () => apiGet.mock.calls.map((c) => c[0]);
  const hoverUrls = () => urls().filter((u) => u.includes('/lsp/hover'));
  const dwell = async () => {
    await act(async () => {
      text().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
    });
    await wait(700); // HOVER_DWELL_MS
    await wait(0);
    await wait(0);
  };

  it('a keyword: no hover request', async () => {
    tokenKind = async () => ({ kind: 'keyword' });
    await mount();
    await dwell();
    expect(urls().some((u) => u.includes('/token-kind'))).toBe(true);
    expect(hoverUrls()).toHaveLength(0);
  });

  it('an identifier: the hover goes out', async () => {
    await mount();
    await dwell();
    expect(hoverUrls()).toHaveLength(1);
  });
});
