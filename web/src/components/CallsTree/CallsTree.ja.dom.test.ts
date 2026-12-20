// @vitest-environment happy-dom
//
// The Calls panel in Japanese (Issue #854, docs/design.md §44 "差分の画面の文言"): the empty states built in
// `lib/callsTree.ts`, the pin button, the marks of a row and the "calls nothing" line read the dictionary's
// `ja` side. The English side is in `CallsTree.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CallRef, DeclRef } from '../../api/types';
import { useAppStore } from '../../store';
import { CallsTree } from './CallsTree';

vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));
// The real one loads an `<img>`; its text is all that matters here.
vi.mock('../Sidebar/EmptyMark', () => ({
  EmptyMark: ({ text, title }: { text: string; title?: string }) => createElement('div', { title }, text),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const declRef = (over: Partial<DeclRef>): DeclRef => ({
  path: 'src/x.ts',
  key: 'func:x',
  name: 'x',
  kind: 'func',
  start_line: 10,
  end_line: 20,
  in_repo: true,
  in_diff: false,
  status: null,
  viewed: null,
  changed_since_viewed: null,
  is_definition_site: true,
  name_span: { line: 11, start_char: 9, end_char: 10 },
  resolved_line: 11,
  resolved_char: 9,
  narrowed: false,
  head_end_line: null,
  ...over,
});
const call = (decl: DeclRef): CallRef => ({ decl, name: decl.name ?? '', from_ranges: [{ start_line: 12, start_character: 2, end_line: 12, end_character: 5 }] });

let callees: CallRef[] = [];
let tsState: 'ready' | 'untrusted' = 'ready';

function route(url: string): Promise<unknown> {
  const u = new URL(url, 'http://x');
  if (u.pathname.endsWith('/lsp/status')) {
    return Promise.resolve({ enabled: true, languages: { typescript: { enabled: true, state: tsState, reason: null, extensions: ['ts'] } } });
  }
  if (u.pathname.endsWith('/lsp/calls')) return Promise.resolve({ from: declRef({}), to: callees });
  if (u.pathname.endsWith('/files')) return Promise.resolve([{ path: 'src/root.ts' }]);
  if (u.pathname.includes('/diff/')) {
    return Promise.resolve({
      decls: [
        { key: 'func:root', kind: 'func', name: 'root', status: 'modified', segments: [], viewed: false, collapsed: false, changed_since_viewed: false, since_viewed: false, name_span: { line: 3, start_char: 9, end_char: 13 } },
      ],
    });
  }
  return Promise.reject(new Error(`unexpected ${url}`));
}

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
async function waitFor(done: () => boolean, what: string) {
  for (let i = 0; i < 50 && !done(); i++) await flush();
  if (!done()) throw new Error(`timed out waiting for ${what}: ${container.textContent}`);
}
const text = () => container.textContent ?? '';
const select = (path: string | null, decl: string | null) =>
  useAppStore.setState({ selection: { path, decl, scroll: false, unfold: false, anchor: null, flash: false, nonce: 0 } as never });

beforeEach(() => {
  apiGet.mockReset().mockImplementation((url) => (url.includes('/api/setup') ? Promise.reject(new Error('n/a')) : route(url)));
  tsState = 'ready';
  callees = [];
  useAppStore.setState({ language: 'ja', selectedSessionId: 1, callsPin: null, callersPin: null, peekRequest: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

const render = () => act(() => root.render(createElement(QueryClientProvider, { client: qc }, createElement(CallsTree, { sessionId: 1 }))));

describe('CallsTree in Japanese', () => {
  it('asks to select a declaration while there is none', async () => {
    select(null, null);
    render();
    await waitFor(() => text().includes('宣言を選んでください（n / p）'), 'the empty state');
  });

  it('words the pin button and the line of a root that calls nothing', async () => {
    select('src/root.ts', 'func:root');
    render();
    await waitFor(() => text().includes('このリポジトリ内のものを何も呼び出していません'), 'the empty line');
    expect(container.querySelector('button[aria-label="ルートを固定"]')).not.toBeNull();
  });

  it('words the viewed mark of a row', async () => {
    callees = [call(declRef({ path: 'src/callee.ts', key: 'func:callee', name: 'callee', in_diff: true, status: 'modified', viewed: true, changed_since_viewed: false }))];
    select('src/root.ts', 'func:root');
    render();
    await waitFor(() => text().includes('callee'), 'the callees');
    expect(container.querySelector('[title="Viewed"]')).not.toBeNull();
  });

  it('words an untrusted language and its link', async () => {
    tsState = 'untrusted';
    select('src/root.ts', 'func:root');
    render();
    await waitFor(() => text().includes('TypeScriptの機能はこのPRでオフです'), 'the untrusted message');
  });
});
