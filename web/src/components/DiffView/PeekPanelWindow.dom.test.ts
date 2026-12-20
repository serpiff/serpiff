// @vitest-environment happy-dom
//
// The window of a huge declaration's peek card (Issue #152, docs/design.md §10 "巨大な宣言の窓"): only
// the window's lines are in the DOM, the rest stand behind bands, a band's buttons ask `SplitDiff` to
// widen that card's window, and a Ctrl/Cmd+click resolving into the card's own declaration opens a nested
// peek only when the target is outside the window.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef } from '../../api/types';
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
const TOTAL = 600;
// Header line 300 is index 299; the window starts 10 above: lines 290..489 (indexes 289..488).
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
  resolved_line: 300,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let target: DeclRef;
let lineSuffix = '';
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

const lineRows = () => [...container.querySelectorAll<HTMLElement>('[data-depth="0"] > [data-peek-body] > * > [data-peek-line-row]')].map((e) => Number(e.dataset.peekLineRow));
const band = (side: string) => container.querySelector<HTMLElement>(`[data-peek-window-band="${side}"]`);

function stubCaret() {
  (document as unknown as { caretRangeFromPoint: () => Range }).caretRangeFromPoint = () => {
    const cell = container.querySelector('[data-side="right"]')!;
    const node = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(node, 1);
    range.setEnd(node, 1);
    return range;
  };
}

async function metaClick() {
  const cell = container.querySelector<HTMLElement>('[data-side="right"]')!;
  const init = { bubbles: true, button: 0, metaKey: true, ctrlKey: true, clientX: 5, clientY: 5 };
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', init));
    cell.dispatchEvent(new MouseEvent('mouseup', init));
  });
  for (let i = 0; i < 3; i++) await wait(0);
}

Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

beforeEach(() => {
  apiGet.mockReset();
  onOpenNested.mockReset();
  onExpandWindow.mockReset();
  target = decl({ resolved_line: 300 });
  lineSuffix = '';
  useAppStore.setState({ showWhitespace: false });
  const makeText = () => Array.from({ length: TOTAL }, (_, k) => `const line${k + 1} = ${k + 1};${lineSuffix}`).join('\n');
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/lsp/definition')) return { targets: [target] };
    if (url.includes('/source/')) return { path: 'src/big.ts', text: makeText(), decls: null, unavailable: null };
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split' });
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

describe('PeekPanel window (Issue #152)', () => {
  it('draws only the window, with bands for the rest', async () => {
    await mountPeek();
    const rows = lineRows();
    expect(rows).toHaveLength(200);
    expect(rows[0]).toBe(289);
    expect(rows[rows.length - 1]).toBe(488);
    expect(rows).not.toContain(0);
    expect(band('above')?.textContent).toContain('289 lines above');
    expect(band('below')?.textContent).toContain('111 lines below');
  });

  it('asks to widen one side by a step, or all of it', async () => {
    await mountPeek();
    const [step, all] = [...band('above')!.querySelectorAll('button')];
    await act(async () => step.click());
    expect(onExpandWindow).toHaveBeenLastCalledWith(0, 'above', 200);
    await act(async () => all.click());
    expect(onExpandWindow).toHaveBeenLastCalledWith(0, 'above', Infinity);
    const [bstep, ball] = [...band('below')!.querySelectorAll('button')];
    await act(async () => bstep.click());
    expect(onExpandWindow).toHaveBeenLastCalledWith(0, 'below', 200);
    await act(async () => ball.click());
    expect(onExpandWindow).toHaveBeenLastCalledWith(0, 'below', Infinity);
  });

  it('opens a nested peek for a Ctrl/Cmd+click resolving into a band', async () => {
    target = decl({ resolved_line: 50 });
    await mountPeek();
    await metaClick();
    expect(onOpenNested).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a Ctrl/Cmd+click resolving inside the window', async () => {
    target = decl({ resolved_line: 300 });
    await mountPeek();
    await metaClick();
    // The click did reach the definition lookup; the target was just already on screen.
    expect(apiGet.mock.calls.some(([u]) => u.includes('/lsp/definition'))).toBe(true);
    expect(onOpenNested).not.toHaveBeenCalled();
  });

  it('starts 10 lines above a header near the end and stops at the last line, with no band below', async () => {
    await mountPeek([{ decl: decl({ resolved_line: 595 }), fromLocalIndex: null }]);
    const rows = lineRows();
    expect(rows[0]).toBe(584); // line 595 is index 594; 10 above
    expect(rows[rows.length - 1]).toBe(599);
    expect(rows).toHaveLength(16);
    expect(band('below')).toBeNull();
    expect(band('above')?.textContent).toContain('584 lines above');
  });

  it('draws only the window in the Unified layout too', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mountPeek();
    const rows = lineRows();
    expect(rows).toHaveLength(200);
    expect(rows[0]).toBe(289);
    expect(rows).not.toContain(0);
    expect(band('above')).not.toBeNull();
    expect(band('below')).not.toBeNull();
  });

  it('draws the origin line of a child card that lies outside the initial window', async () => {
    const child = { decl: decl({ key: 'ns:Child', start_line: 1, end_line: 2, resolved_line: 1 }), fromLocalIndex: 4 };
    await mountPeek([{ decl: decl(), fromLocalIndex: null }, child]);
    const rows = lineRows();
    expect(rows).toContain(4);
    expect(rows).toContain(299);
    expect(rows).toContain(100); // the window grew continuously down from the origin line
    expect(rows).not.toContain(520); // and still stops at the end of the initial window
  });
});

describe('PeekPanel whitespace glyphs (Issue #201)', () => {
  it.each([
    [true, 200],
    [false, 0],
  ])('showWhitespace %s: trailing spaces get %i glyph spans', async (on, count) => {
    lineSuffix = '  ';
    useAppStore.setState({ showWhitespace: on });
    await mountPeek();
    expect(container.querySelectorAll('[data-ws]')).toHaveLength(count);
  });
});
