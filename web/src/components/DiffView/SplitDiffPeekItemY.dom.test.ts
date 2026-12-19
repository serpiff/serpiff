// @vitest-environment happy-dom
//
// Issue #1456 (docs/design.md §10 "ピークのヘッダーの追従"): the virtualised item around a peek card is placed
// with `translateY`, which sticky does not see, so the item carries its offset as `--peek-item-y` for the
// card header's `top` to subtract.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef } from '../../api/types';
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

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const rowsOf = (kind = 'context') => [{ left: { number: 1, text: 'foo(bar)' }, right: { number: 1, text: 'foo(bar)' }, kind }];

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

const TARGET = decl({ path: 'src/other.ts', key: 'func:other', name: 'other', start_line: 1, end_line: 3 });

describe('the peek item wrapper', () => {
  it('carries its translateY offset as --peek-item-y, and only the peek item does', async () => {
    definition = async () => ({ targets: [TARGET] });
    await mount();
    await metaClick(false);
    await wait(0);
    const wrap = container.querySelector<HTMLElement>('[data-peek-row]');
    expect(wrap).not.toBeNull();
    const y = /translateY\((-?[\d.]+)px\)/.exec(wrap!.style.transform)?.[1];
    expect(y).toBeDefined();
    expect(wrap!.style.getPropertyValue('--peek-item-y')).toBe(`${y}px`);
    const row = container.querySelector<HTMLElement>('[data-index]:not([data-peek-row])');
    expect(row?.style.getPropertyValue('--peek-item-y')).toBe('');
  });
});
