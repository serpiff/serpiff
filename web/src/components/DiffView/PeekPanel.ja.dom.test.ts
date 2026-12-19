// @vitest-environment happy-dom
//
// The peek card in Japanese (Issue #854, docs/design.md §44 "差分の画面の文言"): the header buttons, the
// bands of a huge declaration's window and the line a Ctrl/Cmd+click toast shows read the dictionary's `ja`
// side. The English side is in `PeekPanelWindow.dom.test.ts`, whose harness this file copies.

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
  useAppStore.setState({ showWhitespace: false, language: 'ja' });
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
  useAppStore.setState({ language: 'en' });
});

describe('PeekPanel in Japanese', () => {
  it('words the bands of the window', async () => {
    await mountPeek();
    expect(band('above')?.textContent).toContain('上に289行');
    expect(band('below')?.textContent).toContain('下に111行');
    const [step, all] = [...band('above')!.querySelectorAll('button')];
    expect(step.getAttribute('title')).toBe('上の200行を展開');
    expect(all.getAttribute('aria-label')).toBe('上の289行をすべて展開');
    expect(all.textContent).toBe('すべて');
    expect([...band('below')!.querySelectorAll('button')][1].getAttribute('title')).toBe('下の111行をすべて展開');
  });

  it('words the header buttons', async () => {
    await mountPeek();
    const labels = [...container.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label'));
    expect(labels).toEqual(expect.arrayContaining(['全文を開く', 'ピークを閉じる']));
    expect(container.querySelector('button[title="閉じる"]')).not.toBeNull();
  });

  it('words the toast of a definition outside the repository', async () => {
    target = decl({ resolved_line: 50, in_repo: false });
    await mountPeek();
    await metaClick();
    expect(useAppStore.getState().clickNote?.text).toBe('定義がリポジトリの外にあるためピークできません');
  });
});
