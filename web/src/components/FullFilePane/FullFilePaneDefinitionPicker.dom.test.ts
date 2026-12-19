// @vitest-environment happy-dom
//
// Ctrl/Cmd+click inside the full-file pane with several definitions (docs/design.md §10
// 「定義が複数あるとき」, §36): a list at the click; choosing one moves the pane to it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef } from '../../api/types';
import { currentFullFile } from '../../lib/fullFile';
import { nextDefinitionClick } from '../../lib/lspStartingText';
import { useAppStore } from '../../store';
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
let sourceText = 'foo(bar)\nx\n';

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
const text = () => container.querySelector<HTMLElement>('[data-line="1"] span:nth-child(2)')!;
const picker = () => document.querySelector('[data-testid="definition-picker"]');
const key = (k: string) =>
  act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });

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

async function metaClick(altKey = false, shiftKey = false) {
  const init = { bubbles: true, button: 0, metaKey: true, altKey, shiftKey, clientX: 5, clientY: 5 };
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
  sourceText = 'foo(bar)\nx\n';
  useAppStore.setState({ showWhitespace: false });
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/token-kind')) return { kind: 'identifier' };
    if (url.includes('/lsp/definition')) return definition();
    if (url.includes('/lsp/implementation')) return implementation();
    if (url.includes('/source/')) return { path: PATH, text: sourceText, decls: null, unavailable: null };
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, fullFile: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), STATUS);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  (document as unknown as { caretRangeFromPoint: () => Range }).caretRangeFromPoint = () => {
    const node = document.createTreeWalker(text(), NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(node, 1);
    range.setEnd(node, 1);
    return range;
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('FullFilePane with several definitions', () => {
  it('lists them at the click; choosing one moves the pane to it', async () => {
    definition = async () => ({ targets: [A, B] });
    await mount();
    await metaClick();
    expect(picker()).not.toBeNull();
    expect(document.body.textContent).toContain('2 definitions');
    expect(currentFullFile(useAppStore.getState().fullFile)!.path).toBe(PATH);
    await key('ArrowDown');
    await key('Enter');
    expect(picker()).toBeNull();
    expect(currentFullFile(useAppStore.getState().fullFile)!.path).toBe('src/widget.ts');
  });

  it('Esc closes the list and the pane stays (the key is kept from the pane)', async () => {
    definition = async () => ({ targets: [A, B] });
    await mount();
    await metaClick();
    // Sent from inside the pane, where the focus is: without the picker stopping it, the pane's
    // own Esc handler would close the pane.
    await act(async () => {
      text().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(picker()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(currentFullFile(useAppStore.getState().fullFile)!.path).toBe(PATH);
  });

  it('a mousedown on a row is prevented (the pane keeps the focus)', async () => {
    definition = async () => ({ targets: [A, B] });
    await mount();
    await metaClick();
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      document.querySelector('[role="option"]')!.dispatchEvent(down);
    });
    expect(down.defaultPrevented).toBe(true);
  });

  it('a candidate holding the clicked line is dropped; the one left opens as is', async () => {
    const self = decl({ path: PATH, key: 'class:W', start_line: 1, end_line: 5, resolved_line: 2 });
    definition = async () => ({ targets: [self, B] });
    await mount();
    await metaClick();
    expect(picker()).toBeNull();
    expect(currentFullFile(useAppStore.getState().fullFile)!.path).toBe('src/widget.ts');
  });
});

describe('FullFilePane implementation click (docs/design.md §10 「実装へのピークとジャンプ」)', () => {
  const calls = (kind: string) => apiGet.mock.calls.map(([u]) => u).filter((u) => u.includes(`/lsp/${kind}?`));

  it('Cmd+Option+click asks lsp/implementation and heads the list "N implementations"', async () => {
    implementation = async () => ({ targets: [A, B] });
    await mount();
    await metaClick(true);
    expect(calls('implementation')).toHaveLength(1);
    expect(calls('definition')).toEqual([]);
    expect(document.body.textContent).toContain('2 implementations');
    await key('ArrowDown');
    await key('Enter');
    expect(currentFullFile(useAppStore.getState().fullFile)!.path).toBe('src/widget.ts');
  });

  it('a plain Cmd+click still asks lsp/definition', async () => {
    definition = async () => ({ targets: [B] });
    await mount();
    await metaClick();
    expect(calls('definition')).toHaveLength(1);
    expect(calls('implementation')).toEqual([]);
  });

  it('Cmd+Option+Shift+click jumps to the implementation in the diff', async () => {
    const inDiff = decl({ path: 'src/widget.ts', key: 'class:W', in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false });
    implementation = async () => ({ targets: [inDiff] });
    await mount();
    await metaClick(true, true);
    expect(calls('implementation')).toHaveLength(1);
    expect(calls('definition')).toEqual([]);
    expect(jumpTo).toHaveBeenCalledWith('src/widget.ts', 'class:W');
  });

  it('only implementations outside the repository: the implementation toast', async () => {
    implementation = async () => ({ targets: [{ ...A, in_repo: false }] });
    await mount();
    await metaClick(true);
    expect([useAppStore.getState().clickNote?.text].some((t) => t === "Implementation is outside the repository — can't peek")).toBe(true);
  });

  it('no implementation: its own toast', async () => {
    await mount();
    await metaClick(true);
    expect([useAppStore.getState().clickNote?.text].some((t) => t === 'No implementation found')).toBe(true);
  });
});

// docs/design.md §10 「interface 越しの呼び出しでは Cmd+クリックで実装を開く」 (Issue #1315).
describe('FullFilePane Cmd+click on an interface call', () => {
  const calls = (kind: string) => apiGet.mock.calls.map(([u]) => u).filter((u) => u.includes(`/lsp/${kind}?`));
  const IFACE = decl({ path: 'src/i.ts', key: 'iface:Shape.area', name: 'area', narrowed: true, start_line: 2, end_line: 2, resolved_line: 2 });
  const IMPL1 = decl({ path: 'src/circle.ts', key: 'class:Circle.area', start_line: 5, end_line: 8, resolved_line: 5 });
  const IMPL2 = decl({ path: 'src/square.ts', key: 'class:Square.area', start_line: 6, end_line: 9, resolved_line: 6 });
  const pane = () => currentFullFile(useAppStore.getState().fullFile)!.path;

  it('definition narrowed in the repo: implementation is asked and the pane moves to it', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick();
    expect(calls('definition')).toHaveLength(1);
    expect(calls('implementation')).toHaveLength(1);
    expect(pane()).toBe('src/circle.ts');
  });

  it('two implementations: the list is headed "2 implementations"', async () => {
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1, IMPL2] });
    await mount();
    await metaClick();
    expect(document.body.textContent).toContain('2 implementations');
    await key('ArrowDown');
    await key('Enter');
    expect(pane()).toBe('src/square.ts');
  });

  it.each([
    ['an empty answer', async () => ({ targets: [] })],
    ['an error', async () => Promise.reject(new Error('boom'))],
  ])('%s: the definition opens, no toast', async (_n, impl) => {
    useAppStore.setState({ toasts: [], clickNote: null });
    definition = async () => ({ targets: [IFACE] });
    implementation = impl;
    await mount();
    await metaClick();
    expect(pane()).toBe('src/i.ts');
    expect(useAppStore.getState().clickNote).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('a definition that is not narrowed does not ask implementation', async () => {
    definition = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick();
    expect(calls('implementation')).toEqual([]);
    expect(pane()).toBe('src/circle.ts');
  });

  it('Cmd+Shift+click switches and jumps to the implementation in the diff', async () => {
    const inDiff = decl({ path: 'src/circle.ts', key: 'class:Circle.area', in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false });
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [inDiff] });
    await mount();
    await metaClick(false, true);
    expect(jumpTo).toHaveBeenCalledWith('src/circle.ts', 'class:Circle.area');
  });

  it('the pending mark stays while implementation is in flight; a newer click drops the answer', async () => {
    useAppStore.setState({ toasts: [], clickNote: null });
    let resolve!: (v: unknown) => void;
    const held = new Promise<unknown>((r) => (resolve = r));
    definition = async () => ({ targets: [IFACE] });
    implementation = () => held;
    await mount();
    await metaClick();
    expect(calls('implementation')).toHaveLength(1);
    expect(useAppStore.getState().pendingMark).not.toBeNull();
    nextDefinitionClick();
    await act(async () => resolve({ targets: [IMPL1] }));
    await wait(0);
    await wait(0);
    expect(pane()).toBe(PATH);
    expect(useAppStore.getState().clickNote).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('a cached empty implementation is asked again; the click waits for it', async () => {
    qc.setQueryData(keys.lspImplementation(1, PATH, 1, 0), { targets: [] });
    definition = async () => ({ targets: [IFACE] });
    implementation = async () => ({ targets: [IMPL1] });
    await mount();
    await metaClick();
    expect(pane()).toBe('src/circle.ts');
    expect(qc.getQueryData(keys.lspImplementation(1, PATH, 1, 0))).toEqual({ targets: [IMPL1] });
  });
});

describe('FullFilePane whitespace glyphs (Issue #201)', () => {
  it.each([
    [true, 1],
    [false, 0],
  ])('showWhitespace %s: a line with trailing spaces gets %i glyph span', async (on, count) => {
    sourceText = 'foo(bar)  \nx\n';
    useAppStore.setState({ showWhitespace: on });
    await mount();
    expect(container.querySelectorAll('[data-ws]')).toHaveLength(count);
  });
});
