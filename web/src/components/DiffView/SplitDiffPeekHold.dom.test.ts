// @vitest-environment happy-dom
//
// Issue #1686 (docs/design.md §10 「閉じたら、画面外の行をヘッダの直下に合わせる」): a peek open / close
// keeps the line it acted on in place. happy-dom has no layout, so `getBoundingClientRect` is replaced by a
// model that puts each line at a document position depending on the store's chain, as a card window shift does.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { isAligning } from '../../lib/scrollAlign';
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

vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'c'.repeat(40);
const HEADER = 40;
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

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const ROWS = [{ left: { number: 1, text: 'foo(bar)' }, right: { number: 1, text: 'foo(bar)' }, kind: 'context' }];

async function mount() {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: ROWS,
    path: PATH,
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    headerHeight: HEADER,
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

/** Makes the caret APIs answer "inside the first identifier of the cell last pressed". */
let pressed: HTMLElement;
function stubCaret() {
  (document as unknown as { caretRangeFromPoint: () => Range }).caretRangeFromPoint = () => {
    const node = document.createTreeWalker(pressed, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(node, 1);
    range.setEnd(node, 1);
    return range;
  };
}

async function metaClick(cell: HTMLElement) {
  pressed = cell;
  const init = { bubbles: true, button: 0, metaKey: true, clientX: 5, clientY: 5 };
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', init));
    cell.dispatchEvent(new MouseEvent('mouseup', init));
  });
  for (let i = 0; i < 4; i++) await wait(0);
}

const mainCell = () => container.querySelector<HTMLElement>('[data-index="0"] [data-side="right"]')!;
const cardLine = (depth: number, localIndex: number) =>
  container.querySelector<HTMLElement>(`[data-depth="${depth}"] > [data-peek-body] > * > [data-peek-line-row="${localIndex}"]`)!;
const pane = () => container.firstElementChild as HTMLDivElement;
const chainLength = () => [...useAppStore.getState().peeksByPath.values()][0]?.chains.get(0)?.length ?? 0;

/** Document positions of the lines under test; each test sets them. */
let lineY: () => number;
let rowY: () => number;
/** Where the diff's grid ends in the document. */
let sectionEnd: number;
const topOfLine = (depth: number, localIndex: number) => cardLine(depth, localIndex).getBoundingClientRect().top;
const topOfRow = () => container.querySelector('[data-index="0"]')!.getBoundingClientRect().top;

const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON() {} }) as DOMRect;

function stubLayout() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this === pane()) return rect(0, 600);
    if (this.hasAttribute('data-peek-header')) return rect(0, 29);
    const local = this.getAttribute('data-peek-line-row');
    if (local !== null) return rect(lineY() - pane().scrollTop, 20);
    if (this.getAttribute('data-index') === '0') return rect(rowY() - pane().scrollTop, 20);
    if (this.querySelector(':scope > [data-index="0"]')) return rect(-pane().scrollTop, sectionEnd);
    return rect(0, 0);
  });
}

/** Runs no animation frame, so only the synchronous corrections move the pane. */
const noFrames = () => vi.stubGlobal('requestAnimationFrame', () => 0);

const TARGET = decl({});
const CHILD = decl({ path: 'src/child.ts', key: 'func:child', name: 'child' });

/** Opens the root peek on the main row, then (unless `rootOnly`) a nested one from the root card's line 1. */
async function openChain({ rootOnly = false, root: rootDecl = TARGET, child = CHILD } = {}) {
  definition = async () => ({ targets: [rootDecl] });
  await mount();
  await metaClick(mainCell());
  if (rootOnly) return;
  definition = async () => ({ targets: [child] });
  await metaClick(cardLine(0, 1).querySelector<HTMLElement>('[data-side="right"]')!);
  expect(chainLength()).toBe(2);
}

/** A pointerdown on the pane, as before any real click there: it ends the watch still running. */
const press = (el: Element) => el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));

const closeButton = (depth: number) =>
  container.querySelector<HTMLButtonElement>(`[data-depth="${depth}"] > [data-peek-header] [aria-label="Close peek"]`)!;

// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

beforeEach(() => {
  apiGet.mockReset();
  apiPut.mockReset();
  definition = async () => ({ targets: [] });
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/lsp/hover')) return { signature: 'foo', language: 'typescript', doc: null };
    if (url.includes('/token-kind')) return { kind: 'identifier' };
    if (url.includes('/lsp/definition')) return definition();
    if (url.includes('/lsp/implementation')) return { targets: [] };
    if (url.includes('/source/')) return { path: 'src/other.ts', text: 'function other() {}\nx\ny\n', decls: null, unavailable: null };
    if (url.includes('/diff/')) return diffOf(url.split('?')[0]!.split('/diff/')[1]!);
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
  rowY = () => 600;
  lineY = () => 800;
  sectionEnd = 10_000;
  stubLayout();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The diff of a reviewable target: three added lines, its declaration `func:<name>`. */
const viewedPaths = new Set<string>();
const diffOf = (path: string) => ({
  head_sha: 'h',
  rows: [1, 2, 3].map((n) => ({ kind: 'added', left: null, right: { number: n, text: `call${n}(x);` } })),
  added: 3,
  removed: 0,
  binary: false,
  too_large: false,
  decls: [{ key: `func:${path.slice(4, -3)}`, kind: 'func', name: path.slice(4, -3), status: 'added', viewed: viewedPaths.has(path), changed_since_viewed: false }],
  decls_unavailable: null,
});

describe('opening a nested peek', () => {
  it('keeps the clicked line where it was when the open moves it', async () => {
    await openChain({ rootOnly: true });
    lineY = () => (chainLength() > 1 ? 600 : 800);
    pane().scrollTop = 500;
    definition = async () => ({ targets: [CHILD] });
    await metaClick(cardLine(0, 1).querySelector<HTMLElement>('[data-side="right"]')!);
    expect(chainLength()).toBe(2);
    expect(topOfLine(0, 1)).toBe(300);
    expect(pane().scrollTop).toBe(300);
  });

  it('keeps it even when it was off screen', async () => {
    await openChain({ rootOnly: true });
    lineY = () => (chainLength() > 1 ? 1000 : 1200);
    pane().scrollTop = 500;
    definition = async () => ({ targets: [CHILD] });
    await metaClick(cardLine(0, 1).querySelector<HTMLElement>('[data-side="right"]')!);
    expect(topOfLine(0, 1)).toBe(700);
  });

  it('is put back in the commit itself, before any frame', async () => {
    await openChain({ rootOnly: true });
    lineY = () => (chainLength() > 1 ? 600 : 800);
    pane().scrollTop = 500;
    definition = async () => ({ targets: [CHILD] });
    noFrames();
    await metaClick(cardLine(0, 1).querySelector<HTMLElement>('[data-side="right"]')!);
    expect(topOfLine(0, 1)).toBe(300);
  });

  it('leaves the pane alone once the whole diff is above it', async () => {
    await openChain({ rootOnly: true });
    lineY = () => (chainLength() > 1 ? 600 : 800);
    pane().scrollTop = 500;
    sectionEnd = 500;
    definition = async () => ({ targets: [CHILD] });
    await metaClick(cardLine(0, 1).querySelector<HTMLElement>('[data-side="right"]')!);
    expect(chainLength()).toBe(2);
    expect(pane().scrollTop).toBe(500);
    expect(isAligning()).toBe(false); // DiffView's scrollCompensation stays on.
  });
});

describe('closing with ×', () => {
  async function close(before: number, after: number) {
    await openChain();
    lineY = () => (chainLength() > 1 ? before : after);
    pane().scrollTop = 500;
    await act(async () => {
      press(closeButton(1));
      closeButton(1).click();
    });
    await wait(20);
    expect(chainLength()).toBe(1);
  }

  it('keeps a line that was in view', async () => {
    await close(800, 700);
    expect(topOfLine(0, 1)).toBe(300);
  });

  it('keeps it rather than jumping to the header when the close pushes it off screen', async () => {
    await close(900, 1900);
    expect(topOfLine(0, 1)).toBe(400);
  });

  it('puts a line that was off screen under the headers', async () => {
    await close(300, 300);
    expect(topOfLine(0, 1)).toBe(HEADER + 29);
  });

  it('leaves a line that only the close brought into view', async () => {
    await close(300, 800);
    expect(pane().scrollTop).toBe(500);
  });

  it('puts the line back in the commit itself, before any frame', async () => {
    noFrames();
    await close(800, 700);
    expect(topOfLine(0, 1)).toBe(300);
  });

  it('keeps the root row in view when the whole chain closes', async () => {
    await openChain({ rootOnly: true });
    rowY = () => (chainLength() > 0 ? 800 : 1900);
    pane().scrollTop = 500;
    await act(async () => closeButton(0).click());
    await wait(20);
    expect(chainLength()).toBe(0);
    expect(topOfRow()).toBe(300);
  });

  it('puts the line back once it is drawn, when the commit does not have it', async () => {
    await openChain();
    lineY = () => (chainLength() > 1 ? 800 : 700);
    pane().scrollTop = 500;
    const line = cardLine(0, 1);
    await act(async () => {
      closeButton(1).click();
      line.removeAttribute('data-peek-line-row'); // before the commit
    });
    expect(pane().scrollTop).toBe(500);
    line.setAttribute('data-peek-line-row', '1');
    await wait(50);
    expect(topOfLine(0, 1)).toBe(300);
  });
});

describe('closing by ticking Viewed', () => {
  const reviewable = (name: string) => decl({ path: `src/${name}.ts`, key: `func:${name}`, name, in_diff: true, status: 'added', viewed: false, changed_since_viewed: false });

  it('puts the root row back, then holds the line that opened the closed level', async () => {
    viewedPaths.clear();
    await openChain({ root: reviewable('other'), child: reviewable('child') });
    // The tick folds 50px above both; the close then moves the parent card's line by another 70px.
    const fold = () => (qc.getQueryData<{ decls: { viewed: boolean }[] }>(keys.fileDiff(1, 'src/child.ts'))?.decls[0]?.viewed ? 50 : 0);
    rowY = () => 600 - fold();
    lineY = () => 800 - fold() + (chainLength() > 1 ? 0 : 70);
    pane().scrollTop = 500;
    apiPut.mockImplementation(async () => {
      viewedPaths.add('src/child.ts');
      return {};
    });
    noFrames();
    const box = container.querySelector<HTMLInputElement>('[data-depth="1"] > [data-peek-header] input[type="checkbox"]')!;
    await act(async () => box.click());
    for (let i = 0; i < 4; i++) await wait(0);
    expect(chainLength()).toBe(1);
    expect(topOfLine(0, 1)).toBe(300);
  });

  it('does not move the pane when something else than the card checkbox marked it viewed', async () => {
    viewedPaths.clear();
    await openChain({ root: reviewable('other'), child: reviewable('child') });
    press(pane());
    lineY = () => (chainLength() > 1 ? 800 : 870);
    pane().scrollTop = 500;
    // As the `v` key or a file-level Viewed would: the cache flips, no card checkbox was ticked.
    await act(async () => {
      qc.setQueryData(keys.fileDiff(1, 'src/child.ts'), (old: ReturnType<typeof diffOf>) => ({ ...old, decls: old.decls.map((d) => ({ ...d, viewed: true })) }));
    });
    for (let i = 0; i < 4; i++) await wait(0);
    expect(chainLength()).toBe(1);
    expect(pane().scrollTop).toBe(500);
  });
});
