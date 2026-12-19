// @vitest-environment happy-dom
//
// A tap on code opens the peek on the narrow screen (docs/design.md §92, §10): the Cmd/Ctrl+click's request, with no modifier, from a
// finger that has not moved, with no text selected, never from a line number, and not on an external connection (`remote`). No hover there.
// The desktop's plain click opens nothing.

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

const urls = () => apiGet.mock.calls.map(([u]) => u);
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
  vi.stubGlobal('fetch', () => new Promise(() => {}));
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
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});


const lspUrls = (kind: string) => urls().filter((u) => u.includes(`/lsp/${kind}?`));
const opened = () => urls().filter((u) => u.includes('/source/')).map((u) => u.replace('/api/sessions/1/source/', '').split('?')[0]);
const TARGET = decl({ path: 'src/other.ts', key: 'func:other', name: 'other', resolved_line: 1, start_line: 1, end_line: 3 });

async function tap({ dx = 0, target = cell() }: { dx?: number; target?: HTMLElement } = {}) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 5 + dx, clientY: 5 }));
  });
  await wait(0);
  await wait(0);
}

describe('narrow', () => {
  beforeEach(() => {
    definition = async () => ({ targets: [TARGET] });
    useAppStore.setState({ windowWidth: 390, diffLayout: 'unified', lineSelection: null });
  });
  afterEach(() => {
    useAppStore.setState({ windowWidth: 1920 });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens the peek by a tap: the definition is asked, as for a Cmd+click', async () => {
    await mount();
    await tap();
    expect(lspUrls('definition').length).toBeGreaterThan(0);
    expect(opened()).toContain('src/other.ts');
  });

  it('has no "open the whole file" button in the peek heading (there is no full-file pane here), but keeps the jump', async () => {
    await mount();
    await tap();
    await wait(0);
    expect(container.querySelector('[data-peek-body]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Open full file"]')).toBeNull();
  });

  it('takes a finger\'s small movement (under 10px) as a tap, and a larger one as not', async () => {
    await mount();
    await tap({ dx: 8 });
    expect(lspUrls('definition').length).toBeGreaterThan(0);
    apiGet.mockClear();
    await tap({ dx: 15 });
    expect(lspUrls('definition')).toHaveLength(0);
  });

  it('opens nothing while text is selected', async () => {
    await mount();
    vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false, removeAllRanges: () => undefined } as unknown as Selection);
    await tap();
    expect(lspUrls('definition')).toHaveLength(0);
  });

  it('opens nothing for a tap on a line number (which selects the line)', async () => {
    await mount();
    const num = cell().previousElementSibling as HTMLElement;
    await tap({ target: num });
    expect(lspUrls('definition')).toHaveLength(0);
  });

  it('opens the peek on an external connection too (a `.ts.net` host, §96)', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    await mount();
    await tap();
    expect(lspUrls('definition').length).toBeGreaterThan(0);
    expect(opened()).toContain('src/other.ts');
  });

  it('does not start the hover (the dwell after the compatibility mousemove of a tap)', async () => {
    await mount();
    await act(async () => {
      cell().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
    });
    await wait(600);
    expect(urls().filter((u) => u.includes('/lsp/hover') || u.includes('/token-kind'))).toHaveLength(0);
  });
});

describe('desktop', () => {
  beforeEach(() => {
    definition = async () => ({ targets: [TARGET] });
    useAppStore.setState({ windowWidth: 1920, diffLayout: 'split' });
  });

  it('opens nothing for a plain click, and the Cmd+click still does', async () => {
    await mount();
    await tap();
    expect(lspUrls('definition')).toHaveLength(0);
    await metaClick(false);
    expect(lspUrls('definition').length).toBeGreaterThan(0);
  });

  it('keeps the "open the whole file" button in the peek heading', async () => {
    await mount();
    await metaClick(false);
    await wait(0);
    expect(container.querySelector('button[aria-label="Open full file"]')).not.toBeNull();
  });

  it('keeps the 3px click: a 5px move is not a click', async () => {
    await mount();
    await act(async () => {
      cell().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, metaKey: true, clientX: 5, clientY: 5 }));
      cell().dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, metaKey: true, clientX: 10, clientY: 5 }));
    });
    await wait(0);
    expect(lspUrls('definition')).toHaveLength(0);
  });
});
