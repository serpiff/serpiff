// @vitest-environment happy-dom
//
// Option+click inside the full-file pane (docs/design.md §12 「Option+クリックで根を指定する」, §36):
// the identifier's position becomes the Usages root; Cmd+click still moves the pane.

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
let tokenKind: () => Promise<unknown>;
let sourceText = 'foo(bar)\nx\n';
let caretOffset = 1;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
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
  act(() => root.unmount());
  container.remove();
});

describe('Option+click in the full-file pane', () => {
  it('pins the Usages root at the scalar index on a line with emoji before the word', async () => {
    sourceText = 'const s = "😀😀" + greet(name);\nx\n';
    caretOffset = 21; // inside `greet` (UTF-16 19..24, scalars 17..22)
    await mount();
    await clickWith({ altKey: true });
    expect(useAppStore.getState().callersPin).toEqual({ kind: 'position', path: PATH, line: 1, character: 17, text: 'greet', commit: null });
    const tk = apiGet.mock.calls.map(([u]) => u).filter((u) => u.includes('/token-kind'));
    expect(tk.map((u) => new URLSearchParams(u.split('?')[1]).get('character'))).toEqual(['17']);
  });

  it('pins the Usages root at the identifier, switches the sidebar to Usages and asks no definition', async () => {
    await mount();
    await clickWith({ altKey: true });
    expect(useAppStore.getState().callersPin).toEqual({ kind: 'position', path: PATH, line: 1, character: 0, text: 'foo', commit: null });
    expect(useAppStore.getState().sidebarPanel).toBe('callers'); // switched to Usages
    expect(apiGet.mock.calls.some(([u]) => u.includes('/lsp/definition'))).toBe(false);
  });

  it('does nothing on a place that is not an identifier', async () => {
    sourceText = '(  )\nx\n';
    caretOffset = 2;
    await mount();
    await clickWith({ altKey: true });
    expect(useAppStore.getState().callersPin).toBeNull();
    expect(useAppStore.getState().sidebarPanel).toBeNull();
  });

  it('leaves Cmd+click and Cmd+Option+click as they were', async () => {
    definition = async () => ({ targets: [A] });
    implementation = async () => ({ targets: [B] });
    await mount();
    await clickWith({ metaKey: true });
    expect(apiGet.mock.calls.some(([u]) => u.includes('/lsp/definition'))).toBe(true);
    await clickWith({ metaKey: true, altKey: true });
    expect(apiGet.mock.calls.some(([u]) => u.includes('/lsp/implementation'))).toBe(true);
    expect(useAppStore.getState().callersPin).toBeNull();
  });
});

// docs/design.md §10 「クリックの対象」: `token-kind` is asked first; only an identifier goes on.
describe('the click target in the full-file pane', () => {
  const asked = (route: string) => apiGet.mock.calls.map(([u]) => u).filter((u) => u.includes(route));
  const clicks = [
    ['Cmd+click', { metaKey: true }],
    ['Cmd+Shift+click', { metaKey: true, shiftKey: true }],
    ['Cmd+Option+click', { metaKey: true, altKey: true }],
    ['Option+click', { altKey: true }],
  ] as const;

  const notes = {
    keyword: 'Keyword — nothing to open',
    string: 'Inside a string — nothing to open',
    comment: 'Inside a comment — nothing to open',
  } as const;
  for (const kind of ['keyword', 'string', 'comment'] as const) {
    it.each(clicks)(`${kind}: %s asks nothing, pins nothing and says why in a note`, async (_c, mods) => {
      tokenKind = async () => ({ kind });
      useAppStore.setState({ toasts: [], clickNote: null });
      await mount();
      await clickWith(mods);
      expect(asked('/token-kind').length).toBe(1);
      expect(asked('/lsp/definition')).toEqual([]);
      expect(asked('/lsp/implementation')).toEqual([]);
      expect(useAppStore.getState().callersPin).toBeNull();
      expect(useAppStore.getState().clickNote?.text).toBe(notes[kind]);
      expect(useAppStore.getState().clickNote?.busy).toBe(false);
      expect(useAppStore.getState().toasts).toEqual([]);
    });
  }

  it('an identifier goes on as before', async () => {
    await mount();
    await clickWith({ metaKey: true });
    expect(asked('/token-kind').length).toBe(1);
    expect(asked('/lsp/definition').length).toBeGreaterThan(0);
  });

  it('drops the older click when a newer one came while token-kind was pending', async () => {
    let release: () => void = () => undefined;
    tokenKind = () => new Promise((r) => (release = () => r({ kind: 'identifier' })));
    await mount();
    await clickWith({ altKey: true });
    nextDefinitionClick();
    release();
    await wait(0);
    await wait(0);
    expect(useAppStore.getState().callersPin).toBeNull();
  });

  it('says only the keyword note for a keyword click while the gate is closed', async () => {
    const untrusted = { enabled: true, languages: { typescript: { enabled: true, state: 'untrusted', reason: null, extensions: ['ts'] } } };
    qc.setQueryData(keys.lspStatus(1), untrusted);
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.includes('/lsp/status') ? untrusted : original(url)));
    tokenKind = async () => ({ kind: 'keyword' });
    useAppStore.setState({ toasts: [], clickNote: null });
    await mount();
    await clickWith({ metaKey: true });
    expect(useAppStore.getState().clickNote?.text).toBe('Keyword — nothing to open');
    expect(useAppStore.getState().toasts).toEqual([]);
    // an identifier gets the reason, as before
    tokenKind = async () => ({ kind: 'identifier' });
    await clickWith({ metaKey: true });
    expect(useAppStore.getState().clickNote?.text).toBe('TypeScript features are off for this PR');
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('asks with the same position as lsp/definition', async () => {
    definition = async () => ({ targets: [A] });
    await mount();
    await clickWith({ metaKey: true });
    const [t] = asked('/token-kind').map((u) => new URLSearchParams(u.split('?')[1]));
    const [d] = asked('/lsp/definition').map((u) => new URLSearchParams(u.split('?')[1]));
    for (const key of ['path', 'line', 'character']) expect(t.get(key)).toBe(d.get(key));
  });

  it('a second real click drops the first one still waiting for token-kind', async () => {
    const held: Array<() => void> = [];
    tokenKind = () => new Promise((r) => held.push(() => r({ kind: 'identifier' })));
    await mount();
    await clickWith({ metaKey: true });
    await clickWith({ metaKey: true });
    held[0]();
    await wait(0);
    await wait(0);
    expect(asked('/lsp/definition')).toEqual([]);
    held[1]();
    await wait(0);
    await wait(0);
    expect(asked('/lsp/definition')).toHaveLength(1);
  });
});
