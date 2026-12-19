// @vitest-environment happy-dom
//
// The Calls and Callers panels (Issue #55, docs/design.md §12 "呼び出し元", §13): each is
// one `CallsTree` (`direction` outgoing / incoming) with its own pin and expansion; the
// Callers tree is built from `lsp/callers`, its empty state, a header unit's file-name
// label, and the click. Same raw
// `createRoot` setup as `Markdown.dom.test.ts`; `apiGet` is routed by URL and
// `useJumpTo` is mocked.

import { QueryClient, QueryClientProvider, defaultScheduler, notifyManager } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { ApiError } from '../../api/client';
import type { CallRef, DeclRef } from '../../api/types';
import { FLASH_DURATION_MS } from '../../lib/useFlash';
import { useAppStore } from '../../store';
import { CallsTree } from './CallsTree';

const jumpTo = vi.fn();
const reveal = vi.fn();
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo, reveal, historyBack: () => false, historyForward: () => false }),
}));

// The real one loads an `<img>` (happy-dom would try to fetch it); its text is all that matters here.
vi.mock('../Sidebar/EmptyMark', () => ({
  EmptyMark: ({ text, title, action }: { text: string; title?: string; action?: { label: string; onClick: () => void } }) =>
    createElement(
      'div',
      { title },
      text,
      action && createElement('button', { type: 'button', onClick: action.onClick }, action.label),
    ),
}));

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function declRef(overrides: Partial<DeclRef>): DeclRef {
  return {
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
    ...overrides,
  };
}

/** `call()`'s one call site, as the peek marks it. */
const CALL_SITE = [{ start_line: 12, start_character: 2, end_line: 12, end_character: 5 }];

function call(decl: DeclRef, name = decl.name ?? ''): CallRef {
  return { decl, name, from_ranges: [{ start_line: 12, start_character: 2, end_line: 12, end_character: 5 }] };
}

const ROOT_PATH = 'src/root.ts';
const inDiffCaller = declRef({ path: 'src/near.ts', key: 'func:near', name: 'near', in_diff: true });
const outCaller = declRef({ path: 'src/far.ts', key: 'func:far', name: 'far', start_line: 30 });
const headerCaller = declRef({
  path: 'src/foo.test.ts',
  key: 'header',
  name: '',
  kind: 'header',
  name_span: null,
  start_line: 1,
  end_line: 3,
});
const externalCaller = declRef({ path: '/abs/lib.ts', key: null, name: 'ext', in_repo: false });
const grandCaller = declRef({ path: 'src/grand.ts', key: 'func:grand', name: 'grand' });

const childCaller = declRef({ path: 'src/child.ts', key: 'func:child', name: 'child', start_line: 40 });

// What `lsp/callers` and `lsp/calls` answer, by the queried file.
let callers: Record<string, CallRef[]> = {};
let callees: CallRef[] = [];
/** What `lsp/usages` answers, by the queried file (Issue #917). */
let usages: Record<string, CallRef[]> = {};
/** The `target` of `lsp/usages` (Issue #917). */
let usagesTarget: DeclRef = declRef({});
let tsState: 'ready' | 'starting' | 'untrusted' = 'ready';
let callersError: ApiError | null = null;
let usagesError: ApiError | null = null;
/** `lsp/calls` answers this for the given file (a stale cached error, Issue #293). */
let callsErrorFor: { path: string; error: ApiError } | null = null;
let rustState: 'ready' | 'untrusted' = 'ready';
let rootOver: Record<string, unknown> = {};
let diffPending = false;

function route(url: string): Promise<unknown> {
  const u = new URL(url, 'http://x');
  const path = u.searchParams.get('path') ?? '';
  if (u.pathname.endsWith('/lsp/status')) {
    return Promise.resolve({
      enabled: true,
      languages: {
        typescript: { enabled: true, state: tsState, reason: null, extensions: ['ts'] },
        rust: { enabled: true, state: rustState, reason: null, extensions: ['rs'] },
      },
    });
  }
  if (u.pathname.endsWith('/lsp/usages')) {
    if (usagesError) return Promise.reject(usagesError);
    return Promise.resolve({ target: usagesTarget, usages: usages[path] ?? [] });
  }
  if (u.pathname.endsWith('/lsp/callers')) {
    if (callersError) return Promise.reject(callersError);
    return Promise.resolve({ target: declRef({}), callers: callers[path] ?? [] });
  }
  if (u.pathname.endsWith('/lsp/calls')) {
    if (callsErrorFor?.path === path) return Promise.reject(callsErrorFor.error);
  }
  if (u.pathname.endsWith('/lsp/calls')) return Promise.resolve({ from: declRef({}), to: callees });
  if (u.pathname.endsWith('/files')) return Promise.resolve([{ path: ROOT_PATH }]);
  if (u.pathname.includes('/diff/')) {
    if (diffPending) return new Promise(() => {});
    return Promise.resolve({
      decls: [{ key: 'func:root', kind: 'func', name: 'root', status: 'modified', segments: [], viewed: false,
        collapsed: false, changed_since_viewed: false, since_viewed: false,
        name_span: { line: 3, start_char: 9, end_char: 13 }, ...rootOver }],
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

/** Waits (event-loop rounds, up to a limit) until `done()` holds — each fetch chains the next query. */
async function waitFor(done: () => boolean, what: string) {
  for (let i = 0; i < 50 && !done(); i++) await flush();
  if (!done()) throw new Error(`timed out waiting for ${what}: ${container.textContent}`);
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(
    (b) => b.title === label || b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button ${label}: ${container.textContent}`);
  return found as HTMLButtonElement;
}

function row(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('[class*="nodeMain"]')].find(
    (b) => b.querySelector('[class*="nodeName"]')?.textContent?.trim() === name,
  );
  if (!found) throw new Error(`no row ${name}: ${container.textContent}`);
  return found as HTMLButtonElement;
}

/** The chevron of the row named `name` (it shows once that row's children are known to be non-empty). */
function chevron(name: string): HTMLButtonElement | null {
  return row(name).parentElement?.querySelector<HTMLButtonElement>('button[aria-label="Expand"]') ?? null;
}

async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
}

const text = () => container.textContent ?? '';
const asked = (route: string) => apiGet.mock.calls.filter(([url]) => url.includes(route)).length;

function render(direction: 'outgoing' | 'incoming', active = true) {
  act(() =>
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(CallsTree, { sessionId: 1, direction, active }))),
  );
}

/** Mounts the Callers panel in place of the Calls one. */
async function showCallers() {
  act(() => root.unmount());
  root = createRoot(container);
  render('incoming');
  await waitFor(() => text().includes('near'), 'callers');
}

beforeEach(async () => {
  // Query results are notified on `setTimeout(0)` by default, so whether one lands within a
  // `flush()` (itself one `setTimeout(0)`) shifts with wall-clock timer timing. A microtask
  // delivers it as soon as the fetch resolves, so one `flush()` is enough.
  notifyManager.setScheduler(queueMicrotask);
  apiGet.mockReset();
  apiPut.mockReset();
  apiPut.mockResolvedValue({});
  apiGet.mockImplementation((url) => (url.includes('/api/setup') ? Promise.reject(new Error('n/a')) : route(url)));
  jumpTo.mockReset();
  reveal.mockReset();
  tsState = 'ready';
  callersError = null;
  usagesError = null;
  callsErrorFor = null;
  rustState = 'ready';
  rootOver = {};
  diffPending = false;
  callers = {
    [ROOT_PATH]: [call(inDiffCaller), call(outCaller), call(headerCaller, ''), call(externalCaller)],
    'src/far.ts': [call(grandCaller)],
    'src/near.ts': [call(childCaller)],
  };
  callees = [call(declRef({ path: 'src/callee.ts', key: 'func:callee', name: 'callee' }))];
  usages = {};
  usagesTarget = declRef({});
  useAppStore.setState({
    selectedSessionId: 1,
    selection: { path: ROOT_PATH, decl: 'func:root', scroll: false, unfold: false, anchor: null, flash: false, nonce: 0 },
    callsPin: null,
    callersPin: null,
    peekRequest: null,
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render('outgoing');
  await waitFor(() => text().includes('callee'), 'the callees');
});

afterEach(() => {
  notifyManager.setScheduler(defaultScheduler); // keep the default outside these tests
  act(() => root.unmount());
  container.remove();
});

const pathOf = (name: string) => row(name).querySelector('[class*="nodePath"]')?.textContent;

describe('CallsTree row line (Issue #55)', () => {
  it('shows the callee name line for outgoing and the call line for incoming', async () => {
    expect(pathOf('callee')).toBe('src/callee.ts:11');
    await showCallers();
    expect(pathOf('near')).toBe('src/near.ts:12');
    expect(pathOf('foo.test.ts')).toBe('src/foo.test.ts:12');
  });

  it('shows no line when there is none (an incoming node without a call range)', async () => {
    callers[ROOT_PATH] = [{ ...call(outCaller), from_ranges: [] }];
    act(() => root.unmount());
    root = createRoot(container);
    render('incoming');
    await waitFor(() => text().includes('far'), 'callers');
    expect(pathOf('far')).toBe('src/far.ts');
  });
});

describe('CallsTree changed-since-viewed mark (Issue #580)', () => {
  const markOf = (name: string) => row(name).querySelector('[title="Changed since viewed"]');

  async function showCallee(over: Partial<DeclRef>) {
    callees = [call(declRef({ path: 'src/callee.ts', key: 'func:callee', name: 'callee', in_diff: true, ...over }))];
    act(() => root.unmount());
    qc.clear(); // the beforeEach answer is cached
    root = createRoot(container);
    render('outgoing');
    await waitFor(() => text().includes('callee'), 'the callees');
  }

  it('shows no ! for an unchanged declaration even if changed_since_viewed is true', async () => {
    await showCallee({ status: 'unchanged', viewed: false, changed_since_viewed: true });
    expect(markOf('callee')).toBe(null);
  });

  it('shows ! for a modified declaration with changed_since_viewed', async () => {
    await showCallee({ status: 'modified', viewed: false, changed_since_viewed: true });
    expect(markOf('callee')).not.toBe(null);
  });
});

describe('CallsTree viewed mark (Issue #606)', () => {
  const viewedOf = (name: string) => row(name).querySelector('[title="Viewed"]');

  async function showCallee(over: Partial<DeclRef>) {
    callees = [call(declRef({ path: 'src/callee.ts', key: 'func:callee', name: 'callee', in_diff: true, ...over }))];
    act(() => root.unmount());
    qc.clear();
    root = createRoot(container);
    render('outgoing');
    await waitFor(() => text().includes('callee'), 'the callees');
  }

  it('shows no check for an unchanged declaration even if viewed is true', async () => {
    await showCallee({ status: 'unchanged', viewed: true });
    expect(viewedOf('callee')).toBe(null);
  });

  it('shows a check for a modified declaration with viewed', async () => {
    await showCallee({ status: 'modified', viewed: true });
    expect(viewedOf('callee')).not.toBe(null);
  });
});

describe('Root row at depth 0 (Issue #56)', () => {
  const rootRow = () => row('root');
  const paddingOf = (el: Element) => (el.parentElement as HTMLElement).style.paddingLeft;

  it('shows the root as a depth-0 row with the children at depth 1', () => {
    expect(paddingOf(rootRow())).toBe('8px');
    expect(paddingOf(row('callee'))).toBe('22px');
    expect(rootRow().querySelector('[class*="nodePath"]')?.textContent).toBe('src/root.ts:3');
    expect(rootRow().parentElement?.querySelector('button[aria-label="Expand"]')).toBe(null);
    expect(container.querySelector('[class*="rootWord"]')).toBe(null);
    expect(container.querySelector('[class*="rootBar"]')).toBe(null);
  });

  it('shows the same row in the Callers panel', async () => {
    await showCallers();
    expect(paddingOf(rootRow())).toBe('8px');
    expect(paddingOf(row('near'))).toBe('22px');
  });

  it('jumps to the root declaration on click', async () => {
    await click(rootRow());
    expect(jumpTo).toHaveBeenCalledWith(ROOT_PATH, 'func:root');
  });

  it('returns to the pinned root after the cursor moved elsewhere', async () => {
    await click(button('Pin the root'));
    useAppStore.setState({
      selection: { path: 'src/other.ts', decl: 'func:other', scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
    });
    await flush();
    expect(rootRow().parentElement?.className).not.toContain('current');
    await click(rootRow());
    expect(jumpTo).toHaveBeenCalledWith(ROOT_PATH, 'func:root');
  });

  it('keeps the pin button on the row, as a sibling of the clickable part', async () => {
    const pin = button('Pin the root');
    expect(pin.parentElement).toBe(rootRow().parentElement);
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    await click(pin);
    expect(button('Unpin the root').getAttribute('aria-pressed')).toBe('true');
    await click(button('Unpin the root'));
    expect(button('Pin the root').getAttribute('aria-pressed')).toBe('false');
  });

  async function remount() {
    act(() => root.unmount());
    qc.clear();
    root = createRoot(container);
    render('outgoing');
  }
  const rowEl = () => rootRow().parentElement as HTMLElement;

  it('highlights the root row when the cursor is on it (unpinned)', () => {
    expect(rowEl().className).toContain('current');
  });

  it('has no clickable part and no highlight when the declaration left the diff', async () => {
    useAppStore.setState({ callsPin: { path: ROOT_PATH, key: 'func:gone', commit: null } });
    await waitFor(() => text().includes('Declaration is no longer in the diff'), 'the missing root');
    expect(container.querySelector('[class*="nodeMain"]')).toBe(null);
    expect(container.querySelector('[class*="current"]')).toBe(null);
  });

  it('shows only the pin, without the missing text, while the diff is loading', async () => {
    diffPending = true;
    await remount();
    await flush();
    expect(text()).not.toContain('Declaration is no longer in the diff');
    expect(container.querySelector('[class*="nodeMain"]')).toBe(null);
    expect(button('Pin the root')).toBeTruthy();
  });

  it('shows ! / check marks on the root row, and nothing for an unchanged root', async () => {
    rootOver = { viewed: true };
    await remount();
    await waitFor(() => text().includes('root'), 'the root');
    expect(rootRow().querySelector('[title="Viewed"]')).not.toBe(null);
    rootOver = { changed_since_viewed: true };
    await remount();
    await waitFor(() => text().includes('root'), 'the root');
    expect(rootRow().querySelector('[title="Changed since viewed"]')).not.toBe(null);
    rootOver = { status: 'unchanged', viewed: true, changed_since_viewed: true };
    await remount();
    await waitFor(() => text().includes('root'), 'the root');
    expect(rootRow().querySelector('[title="Viewed"]')).toBe(null);
    expect(rootRow().querySelector('[title="Changed since viewed"]')).toBe(null);
  });

  it('shows no :line for a root without a name span', async () => {
    rootOver = { name_span: null };
    await remount();
    await waitFor(() => text().includes('root'), 'the root');
    expect(rootRow().querySelector('[class*="nodePath"]')?.textContent).toBe('src/root.ts');
  });

  it('jumps on a click of the Callers root and pins only callersPin', async () => {
    await showCallers();
    await click(rootRow());
    expect(jumpTo).toHaveBeenCalledWith(ROOT_PATH, 'func:root');
    await click(button('Pin the root'));
    expect(useAppStore.getState().callersPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: null });
    expect(useAppStore.getState().callsPin).toBe(null);
  });

  it('says the declaration is gone, with the pin, when the root left the diff', async () => {
    useAppStore.setState({ callsPin: { path: ROOT_PATH, key: 'func:gone', commit: null } });
    await waitFor(() => text().includes('Declaration is no longer in the diff'), 'the missing root');
    expect(button('Unpin the root').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('Calls and Callers panels', () => {
  it('has no direction switch any more', () => {
    expect(container.querySelector('[aria-label="Show callers"]')).toBe(null);
    expect(container.querySelector('[aria-label="Show callees"]')).toBe(null);
  });

  it('Calls asks only lsp/calls, Callers only lsp/callers', async () => {
    expect(asked('/lsp/calls?')).toBeGreaterThan(0);
    expect(asked('/lsp/callers?')).toBe(0);
    apiGet.mockClear();
    await showCallers();
    await waitFor(() => chevron('far') !== null, 'far to be expandable'); // its own callers were asked
    expect(asked('/lsp/calls?')).toBe(0);
    expect(asked('/lsp/callers?')).toBeGreaterThan(0);
  });

  it('pins each panel on its own', async () => {
    await click(button('Pin the root'));
    expect(useAppStore.getState().callsPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: null });
    expect(useAppStore.getState().callersPin).toBe(null);
    await showCallers();
    // Pinned in Calls only: the Callers pin button still reads "Pin".
    expect(button('Pin the root').getAttribute('aria-pressed')).toBe('false');
    await click(button('Pin the root'));
    expect(useAppStore.getState().callersPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: null });
    await click(button('Unpin the root'));
    expect(useAppStore.getState().callersPin).toBe(null);
    expect(useAppStore.getState().callsPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: null });
  });

  it('builds the Callers tree from the callers, drops out-of-repo ones and names a header unit by its file', async () => {
    await showCallers();
    expect(text()).toContain('far');
    expect(text()).toContain('foo.test.ts');
    expect(text()).not.toContain('ext');
    expect(text()).not.toContain('callee');
    // A header unit has no name span (nor is it a function): no chevron for it.
    expect(chevron('foo.test.ts')).toBe(null);
  });

  it('expands a Callers node on its own', async () => {
    await showCallers();
    await waitFor(() => chevron('far') !== null, 'far to be expandable');
    expect(text()).not.toContain('grand');
    await click(chevron('far')!);
    expect(text()).toContain('grand');
  });

  it('says so when nothing calls the root', async () => {
    callers = {};
    act(() => root.unmount());
    root = createRoot(container);
    render('incoming');
    await waitFor(() => text().includes('Called from nowhere in this repository'), 'the empty state');
  });

  it('asks a failed callers query again once a language server becomes ready', async () => {
    tsState = 'starting';
    callersError = new ApiError(503, 'x', undefined, undefined, 'failed');
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.lspStatus(1) });
    });
    act(() => root.unmount());
    root = createRoot(container);
    render('incoming');
    await waitFor(() => text().includes('TypeScript language server failed'), 'the failure');
    tsState = 'ready';
    callersError = null;
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.lspStatus(1) });
    });
    await waitFor(() => text().includes('near'), 'the callers after ready');
  });
});

describe('CallsTree incoming click', () => {
  it('peeks an in-diff caller too (never jumps), anchored at the root name line', async () => {
    await showCallers();
    await click(row('near'));
    expect(jumpTo).not.toHaveBeenCalled();
    const req = useAppStore.getState().peekRequest;
    expect(req?.anchor).toEqual({ path: ROOT_PATH, key: 'func:root', line: 3 });
    expect(req?.chain).toEqual([{ decl: inDiffCaller, fromLocalIndex: null, callLine: 12, marks: CALL_SITE }]);
    expect(useAppStore.getState().callersPin).toBe(null);
  });

  it('anchors an in-diff grandchild at its ancestor, not at itself, pinning the root', async () => {
    const inDiffChild = declRef({ path: 'src/child.ts', key: 'func:child', name: 'child', in_diff: true });
    callers['src/near.ts'] = [call(inDiffChild)];
    await showCallers();
    await waitFor(() => chevron('near') !== null, 'near to be expandable');
    await click(chevron('near')!);
    await click(row('child'));
    expect(jumpTo).not.toHaveBeenCalled();
    const req = useAppStore.getState().peekRequest;
    expect(useAppStore.getState().callersPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: null });
    expect(req?.anchor).toEqual({ path: 'src/near.ts', key: 'func:near', line: 11 });
    expect(req?.chain).toEqual([{ decl: inDiffChild, fromLocalIndex: null, callLine: 12, marks: CALL_SITE }]);
  });

  it('opens one card for an out-of-diff caller, anchored at the root name line', async () => {
    await showCallers();
    await click(row('far'));
    const req = useAppStore.getState().peekRequest;
    expect(req?.anchor).toEqual({ path: ROOT_PATH, key: 'func:root', line: 3 });
    expect(req?.chain).toEqual([{ decl: outCaller, fromLocalIndex: null, callLine: 12, marks: CALL_SITE }]);
    expect(useAppStore.getState().callersPin).toBe(null);
  });

  it('pins the root and anchors at the in-diff middle node name line for a deeper out-of-diff caller', async () => {
    await showCallers();
    await waitFor(() => chevron('near') !== null, 'near to be expandable');
    await click(chevron('near')!);
    await click(row('child'));
    const req = useAppStore.getState().peekRequest;
    // The auto pin goes to the Callers panel's own pin; Calls' stays free.
    expect(useAppStore.getState().callersPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: null });
    expect(useAppStore.getState().callsPin).toBe(null);
    expect(req?.anchor).toEqual({ path: 'src/near.ts', key: 'func:near', line: 11 });
    expect(req?.chain).toEqual([{ decl: childCaller, fromLocalIndex: null, callLine: 12, marks: CALL_SITE }]);
  });
});

describe('CallsTree outgoing click', () => {
  it('peeks an in-diff callee (never jumps), after the call line in the root; the root row still jumps', async () => {
    const inDiffCallee = declRef({ path: 'src/callee.ts', key: 'func:callee', name: 'callee', in_diff: true });
    callees = [call(inDiffCallee)];
    act(() => root.unmount());
    qc.clear();
    root = createRoot(container);
    render('outgoing');
    await waitFor(() => text().includes('callee'), 'the callees');
    await click(row('callee'));
    expect(jumpTo).not.toHaveBeenCalled();
    const req = useAppStore.getState().peekRequest;
    expect(req?.anchor).toEqual({ path: ROOT_PATH, key: 'func:root', line: 12 });
    expect(req?.chain).toMatchObject([{ decl: inDiffCallee, fromLocalIndex: null, siteMarks: CALL_SITE }]);
    expect(useAppStore.getState().callsPin).toBe(null);
    await click(row('root'));
    expect(jumpTo).toHaveBeenCalledWith(ROOT_PATH, 'func:root');
  });
});

describe('both panels mounted together (Issue #55)', () => {
  function renderBoth(active = { calls: true, callers: true }) {
    act(() => root.unmount());
    root = createRoot(container);
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            'div',
            null,
            createElement('section', { id: 'calls' }, createElement(CallsTree, { sessionId: 1, direction: 'outgoing', active: active.calls })),
            createElement('section', { id: 'callers' }, createElement(CallsTree, { sessionId: 1, direction: 'incoming', active: active.callers })),
          ),
        ),
      ),
    );
  }
  const section = (id: string) => container.querySelector(`#${id}`) as HTMLElement;

  it("an out-of-diff click in Callers pins only Callers, and its selectDecl moves the unpinned Calls root", async () => {
    renderBoth();
    await waitFor(() => section('callers').textContent!.includes('near') && section('calls').textContent!.includes('callee'), 'both trees');
    const chevronOf = () => [...section('callers').querySelectorAll('[class*="node"]')].find((n) => n.textContent?.includes('near'))?.querySelector<HTMLButtonElement>('button[aria-label="Expand"]') ?? null;
    await waitFor(() => chevronOf() !== null, 'near to be expandable');
    await click(chevronOf()!);
    await waitFor(() => section('callers').textContent!.includes('child'), 'child');
    const child = [...section('callers').querySelectorAll('[class*="nodeMain"]')].find((b) => b.textContent?.includes('child'))!;
    await click(child);
    const st = useAppStore.getState();
    expect(st.callersPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: null });
    expect(st.callsPin).toBe(null);
    expect(st.selection.path).toBe('src/near.ts');
    // The unpinned Calls root followed the cursor to `near` (not in the mocked diff's decls).
    await waitFor(() => section('calls').textContent!.includes('no longer in the diff'), 'the Calls root to move');
    // The pinned Callers root did not.
    expect(section('callers').textContent).toContain('root');
  });

  it('a panel that is not active asks the language server for nothing', async () => {
    apiGet.mockClear();
    renderBoth({ calls: false, callers: false });
    await flush();
    await flush();
    expect(asked('/lsp/calls?')).toBe(0);
    expect(asked('/lsp/callers?')).toBe(0);
  });
});

describe('active (Issue #55): a collapsed panel asks for nothing, and asks again when reopened', () => {
  const rerender = (active: boolean) =>
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(CallsTree, { sessionId: 1, direction: 'incoming', active })),
      ),
    );
  const askedFor = (route: string, path: string) =>
    apiGet.mock.calls.filter(([url]) => url.includes(route) && url.includes(`path=${encodeURIComponent(path)}`)).length;

  it('requests the root and an expanded child when it becomes active after the answers were dropped', async () => {
    await showCallers(); // active, so the root's callers and each child's are fetched
    await waitFor(() => chevron('far') !== null, 'far to be expandable');
    await click(chevron('far')!);
    expect(text()).toContain('grand');

    rerender(false);
    qc.removeQueries({ queryKey: ['session', 1, 'lsp', 'callers'] });
    apiGet.mockClear();
    await flush();
    await flush();
    expect(asked('/lsp/callers?')).toBe(0); // still inactive: nothing asked

    rerender(true);
    await waitFor(() => askedFor('/lsp/callers', ROOT_PATH) > 0 && askedFor('/lsp/callers', 'src/far.ts') > 0, 'the requests');
    await waitFor(() => text().includes('grand'), 'the expanded child again'); // the expansion survived
  });

  it('mounted inactive it asks for nothing, then requests once active', async () => {
    act(() => root.unmount());
    root = createRoot(container);
    apiGet.mockClear();
    rerender(false);
    await flush();
    await flush();
    expect(asked('/lsp/callers?')).toBe(0);
    rerender(true);
    await waitFor(() => asked('/lsp/callers?') > 0, 'the root request');
  });
});


describe('Calls panel in Commits (docs/design.md §28)', () => {
  const SHA = 'c'.repeat(40);
  const OTHER = 'd'.repeat(40);
  const urls = () => apiGet.mock.calls.map(([url]) => url);

  /** Remounts the panel under a commit's DiffSource, with a fresh cache and no request recorded. */
  async function inCommit(direction: 'outgoing' | 'incoming' = 'outgoing', commit: string = SHA) {
    act(() => root.unmount());
    root = createRoot(container);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiGet.mockClear();
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(DiffSourceProvider, { readOnly: true, commit } as never, createElement(CallsTree, { sessionId: 1, direction })),
        ),
      ),
    );
    await flush();
  }

  it('follows the cursor and asks only the commit\'s routes (commit=<sha>)', async () => {
    await inCommit();
    await waitFor(() => text().includes('callee'), 'the commit\'s callees');
    const lsp = urls().filter((u) => u.includes('/lsp/'));
    expect(lsp.length).toBeGreaterThan(0);
    for (const u of lsp) expect(u, u).toContain(`commit=${SHA}`);
    expect(urls().some((u) => u.includes('/lsp/calls?') && u.includes(`commit=${SHA}`))).toBe(true);
    // The root's own diff is the commit's.
    expect(urls()).toContain(`/api/sessions/1/commits/${SHA}/diff/src/root.ts`);
    expect(urls().filter((u) => !u.includes('/commits/') && !u.includes('commit=') && u !== '/api/setup')).toEqual([]);
    // Cached under the commit's keys, never head's.
    expect(qc.getQueryCache().findAll({ queryKey: ['session', 1, 'lsp'] })).toHaveLength(0);
  });

  it('asks callers with commit=<sha> too', async () => {
    await inCommit('incoming');
    await waitFor(() => text().includes('near'), 'the commit\'s callers');
    expect(urls().some((u) => u.includes('/lsp/callers?') && u.includes(`commit=${SHA}`))).toBe(true);
    expect(urls().some((u) => u.includes('/lsp/callers?') && !u.includes('commit='))).toBe(false);
  });

  it('shows no head result of the same position', async () => {
    // Head already answered for the same root; the commit must not show it.
    qc.setQueryData(keys.lspCalls(1, ROOT_PATH, 3, 9), { from: declRef({}), to: [call(declRef({ name: 'headOnly', key: 'func:headOnly' }))] });
    callees = [call(declRef({ path: 'src/callee.ts', key: 'func:callee', name: 'callee' }))];
    await inCommit();
    await waitFor(() => text().includes('callee'), 'the commit\'s callees');
    expect(text()).not.toContain('headOnly');
  });

  it('ignores a pin made in another scope (head, or another commit)', async () => {
    useAppStore.setState({ callsPin: { path: 'src/pinned.ts', key: 'func:pinned', commit: null } });
    await inCommit();
    await waitFor(() => text().includes('callee'), 'the callees');
    expect(urls().some((u) => u.includes('pinned.ts'))).toBe(false);
    expect(button('Pin the root').getAttribute('aria-pressed')).toBe('false');
    useAppStore.setState({ callsPin: { path: 'src/pinned.ts', key: 'func:pinned', commit: OTHER } });
    await flush();
    expect(urls().some((u) => u.includes('pinned.ts'))).toBe(false);
    expect(button('Pin the root').getAttribute('aria-pressed')).toBe('false');
  });

  it('pins with the commit it was made in', async () => {
    await inCommit();
    await waitFor(() => text().includes('callee'), 'the callees');
    await click(button('Pin the root'));
    expect(useAppStore.getState().callsPin).toEqual({ path: ROOT_PATH, key: 'func:root', commit: SHA });
    expect(button('Unpin the root').getAttribute('aria-pressed')).toBe('true');
  });

  it('peeks in place on a node click: the view stays Commits and nothing is written to the session', async () => {
    callees = [call(declRef({ path: 'src/callee.ts', key: 'func:callee', name: 'callee', in_diff: true }))];
    useAppStore.setState({ view: 'commits' });
    await inCommit();
    await waitFor(() => text().includes('callee'), 'the callees');
    apiPut.mockClear();
    await click(row('callee'));
    expect(jumpTo).not.toHaveBeenCalled();
    expect(useAppStore.getState().peekRequest?.anchor).toMatchObject({ path: ROOT_PATH, key: 'func:root' });
    expect(useAppStore.getState().view).toBe('commits');
    expect(apiPut).not.toHaveBeenCalled();
    useAppStore.setState({ view: 'changes' });
  });

  it('shows the worktree note while the commit\'s worktree is being prepared', async () => {
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((url) => {
      if (url.includes('/lsp/calls')) {
        return Promise.reject(new ApiError(503, 'worktree is being prepared', undefined, undefined, 'starting', undefined, undefined, 'worktree'));
      }
      return original(url);
    });
    await inCommit();
    await waitFor(() => text().includes('Preparing worktree'), 'the preparing note');
    expect(text()).not.toContain('Language server starting');
    // The failed request nudged the commit's status query.
    expect(urls().some((u) => u.includes('/lsp/status?commit='))).toBe(true);
  });

  it('shows the plain starting text when only a language is starting', async () => {
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((url) => {
      if (url.includes('/lsp/calls')) {
        return Promise.reject(new ApiError(503, 'starting', undefined, undefined, 'starting'));
      }
      return original(url);
    });
    await inCommit();
    await waitFor(() => text().includes('Language server starting'), 'the starting note');
    expect(text()).not.toContain('Preparing worktree');
  });
});

// Issue #293 (docs/design.md §8 「Calls の空状態」): the untrusted empty state reads the same with
// or without Keep off, and its `Turn on…` clears Keep off and raises the header's open request.
describe('CallsTree untrusted empty state (Issue #293)', () => {
  async function untrusted() {
    tsState = 'untrusted';
    // The header would show a trust row (TypeScript installed), so there is something to open.
    apiGet.mockImplementation((url) =>
      url.includes('/api/setup')
        ? Promise.resolve({ ready: true, languages: { typescript: { state: 'ok', name: 'TypeScript', server: 'tsserver' } } })
        : route(url),
    );
    await act(async () => {
      await qc.invalidateQueries();
    });
    await waitFor(() => text().includes('features are off'), 'the untrusted message');
  }

  afterEach(() => {
    useAppStore.setState({ lspTrustKeptOff: new Set(), lspTrustOpenRequest: null });
  });

  it('offers Turn on… (and no Show trust options), asking the header to open the trust popover', async () => {
    await untrusted();
    expect(text()).toContain('TypeScript features are off for this PR.');
    expect(text()).not.toContain('Show trust options');

    await click(button('Turn on…'));

    expect(useAppStore.getState().lspTrustOpenRequest).toEqual({ sessionId: 1 });
  });

  // `CallsStatusLine`, the stale-cache fallback of a child node. Whenever `lsp/status` says the
  // child's language is `untrusted`, `canQuery` closes the node and the line never renders; while
  // it says anything else, nothing in the header could be opened (`installMissing`), so the line
  // has no `Turn on…`. (`CallsRootStatus` is the same: with the root's language `untrusted`,
  // `callsEmptyMessage` takes over first.) The link in the two fallbacks is therefore dormant.
  it('shows a child node\'s stale untrusted error without Turn on… (nothing to open)', async () => {
    const rustCallee = declRef({ path: 'src/lib.rs', key: 'func:rcallee', name: 'rcallee' });
    callees = [call(rustCallee)];
    apiGet.mockImplementation((url) =>
      url.includes('/api/setup')
        ? Promise.resolve({
            ready: true,
            languages: {
              typescript: { state: 'ok', name: 'TypeScript', server: 'tsserver' },
              rust: { state: 'ok', name: 'Rust', server: 'rust-analyzer' },
            },
          })
        : url.includes('/files')
          ? Promise.resolve([{ path: ROOT_PATH }, { path: 'src/lib.rs' }])
          : route(url),
    );
    await act(async () => {
      await qc.invalidateQueries();
    });
    await waitFor(() => text().includes('rcallee'), 'the Rust callee');
    await waitFor(() => chevron('rcallee') !== null, 'rcallee to be expandable');
    await click(chevron('rcallee')!);

    callsErrorFor = { path: 'src/lib.rs', error: new ApiError(503, 'x', undefined, undefined, 'untrusted') };
    await act(async () => {
      await qc.invalidateQueries({ predicate: (q) => JSON.stringify(q.queryKey).toLowerCase().includes('calls') });
    });
    await waitFor(() => text().includes('Rust features are off for this PR.'), 'the stale untrusted line');

    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Turn on…')).toBe(false);
  });

  it('clears Keep off before asking, when the session was kept off', async () => {
    useAppStore.setState({ lspTrustKeptOff: new Set([1]) });
    await untrusted();
    expect(text()).toContain('TypeScript features are off for this PR.');

    await click(button('Turn on…'));

    expect(useAppStore.getState().lspTrustKeptOff.has(1)).toBe(false);
    expect(useAppStore.getState().lspTrustOpenRequest).toEqual({ sessionId: 1 });
  });
});

// Issue #281 (docs/design.md §8 「出ない理由を見せる」): the reason a Calls / Callers request
// failed, on the root and on a child.
describe('CallsTree unavailable reasons (Issue #281)', () => {
  const remount = (direction: 'outgoing' | 'incoming') => {
    act(() => root.unmount());
    root = createRoot(container);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(direction);
  };
  const titleOf = (needle: string) =>
    [...container.querySelectorAll<HTMLElement>('[title]')].find((el) => el.textContent?.includes(needle))?.title;

  it('says the file is not in the adopted Swift package, not that it calls nothing (Calls and Callers)', async () => {
    const notServed = new ApiError(422, 'not served', undefined, undefined, undefined, 'Sources/App', 'not_served');
    callsErrorFor = { path: ROOT_PATH, error: notServed };
    callersError = notServed;
    remount('outgoing');
    await waitFor(() => text().includes('Not in the Swift package the language server opened (Sources/App)'), 'the outgoing reason');
    expect(text()).not.toContain('Calls nothing in this repository');
    remount('incoming');
    await waitFor(() => text().includes('Not in the Swift package the language server opened (Sources/App)'), 'the incoming reason');
    expect(text()).not.toContain('Called from nowhere');
  });

  it('shows a ready server\'s 503 as a server error with the reason as the title, not as starting', async () => {
    callsErrorFor = { path: ROOT_PATH, error: new ApiError(503, 'x', undefined, undefined, 'ready', 'connection closed') };
    remount('outgoing');
    await waitFor(() => text().includes('Language server error'), 'the server error');
    expect(text()).not.toContain('starting');
    expect(titleOf('Language server error')).toBe('connection closed');
  });

  it('does not ask a ready server\'s 503 again', async () => {
    callersError = new ApiError(503, 'x', undefined, undefined, 'ready', 'broken pipe');
    remount('incoming');
    await waitFor(() => text().includes('Language server error'), 'the server error');
    apiGet.mockClear();
    await new Promise((r) => setTimeout(r, 1800));
    await flush();
    expect(apiGet.mock.calls.some(([u]) => String(u).includes('/lsp/callers'))).toBe(false);
  });

  it('puts the reason on a child node\'s status line too', async () => {
    callees = [call(declRef({ path: 'src/child2.ts', key: 'func:child2', name: 'child2' }))];
    remount('outgoing');
    await waitFor(() => text().includes('child2'), 'child2');
    await waitFor(() => chevron('child2') !== null, 'child2 to be expandable');
    callsErrorFor = { path: 'src/child2.ts', error: new ApiError(503, 'x', undefined, undefined, 'ready', 'io error') };
    await act(async () => {
      await qc.invalidateQueries({ predicate: (q) => JSON.stringify(q.queryKey).toLowerCase().includes('calls') });
    });
    await click(chevron('child2')!);
    await waitFor(() => text().includes('Language server error'), 'the child line');
    expect(titleOf('Language server error')).toBe('io error');
  });
});

describe('CallsTree usages (Issue #917)', () => {
  const usedBy = declRef({ path: 'src/user.ts', key: 'func:user', name: 'user' });
  const mount = async (direction: 'outgoing' | 'incoming') => {
    act(() => root.unmount());
    root = createRoot(container);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }); // The root's diff is cached.
    render(direction);
    await flush();
  };

  it('asks lsp/usages, not lsp/callers, for a constant root, and callers for the usage rows that are functions', async () => {
    rootOver = { kind: 'const', name: 'LIMIT' };
    usages = { [ROOT_PATH]: [call(usedBy)] };
    callers = { 'src/user.ts': [call(grandCaller)] };
    apiGet.mockClear();
    await mount('incoming');
    await waitFor(() => text().includes('user'), 'the usages');
    expect(asked('/lsp/usages')).toBeGreaterThan(0);
    expect(asked('/lsp/callers')).toBeGreaterThan(0); // the func row's own children
    expect(apiGet.mock.calls.some(([url]) => url.includes('/lsp/callers') && url.includes(ROOT_PATH))).toBe(false);
    await waitFor(() => chevron('user') !== null, 'the chevron');
    await click(chevron('user')!);
    expect(text()).toContain('grand');
  });

  it('expands a usage row that is a type through lsp/usages again', async () => {
    rootOver = { kind: 'const', name: 'LIMIT' };
    const typeUser = declRef({ path: 'src/t.ts', key: 'type:T', name: 'T', kind: 'type' });
    usages = { [ROOT_PATH]: [call(typeUser)], 'src/t.ts': [call(usedBy)] };
    await mount('incoming');
    await waitFor(() => text().includes('src/t.ts') && chevron('T') !== null, 'the chevron');
    await click(chevron('T')!);
    expect(text()).toContain('user');
  });

  it('still asks lsp/callers for a function root', async () => {
    apiGet.mockClear();
    await mount('incoming');
    await waitFor(() => text().includes('near'), 'callers');
    expect(asked('/lsp/usages')).toBe(0);
  });

  it('shows the Usages empty state and asks nothing for a root kind with no usages', async () => {
    rootOver = { kind: 'namespace', name: 'N' };
    apiGet.mockClear();
    await mount('incoming');
    expect(text()).toContain('Usages are shown for functions, types, constants, and variables');
    expect(asked('/lsp/usages')).toBe(0);
    expect(asked('/lsp/callers')).toBe(0);
  });

  it('keeps the Calls wording and does not ask usages for a constant root in the Calls panel', async () => {
    rootOver = { kind: 'const', name: 'LIMIT' };
    apiGet.mockClear();
    await mount('outgoing');
    expect(text()).toContain('Calls are shown for functions and methods');
    expect(asked('/lsp/usages')).toBe(0);
  });

  it('says so when a constant is used nowhere, and drops external rows', async () => {
    rootOver = { kind: 'const', name: 'LIMIT' };
    usages = { [ROOT_PATH]: [call(externalCaller)] };
    await mount('incoming');
    await waitFor(() => text().includes('Used nowhere in this repository'), 'the empty usages');
  });

  it('reports the number of rows under the root', async () => {
    rootOver = { kind: 'const', name: 'LIMIT' };
    usages = { [ROOT_PATH]: [call(usedBy), call(outCaller), call(externalCaller)] };
    const counts: (number | null)[] = [];
    const onCount = (n: number | null) => counts.push(n);
    act(() => root.unmount());
    root = createRoot(container);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(CallsTree, { sessionId: 1, direction: 'incoming', onCount })),
      ),
    );
    await waitFor(() => counts.includes(2), 'the count');
    expect(counts[counts.length - 1]).toBe(2);
  });

  it('reports null for a root kind that is not asked (namespace)', async () => {
    rootOver = { kind: 'namespace', name: 'N' };
    const counts: (number | null)[] = [];
    act(() => root.unmount());
    root = createRoot(container);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(CallsTree, { sessionId: 1, direction: 'incoming', onCount: (n: number | null) => counts.push(n) }),
        ),
      ),
    );
    await waitFor(() => text().includes('Usages are shown for'), 'the empty state');
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.every((n) => n === null)).toBe(true);
  });

  it('words the unsupported-language state as Usages in the Usages panel and Calls in the Calls panel', async () => {
    rootOver = { kind: 'const', name: 'LIMIT' };
    useAppStore.setState({
      selection: { path: 'README.md', decl: 'func:root', scroll: false, unfold: false, anchor: null, flash: false, nonce: 0 },
    });
    await mount('incoming');
    await waitFor(() => text().includes('declarations'), 'the unsupported message');
    expect(text()).toContain('Usages are shown for');
    await mount('outgoing');
    await waitFor(() => text().includes('declarations'), 'the unsupported message');
    expect(text()).toContain('Calls are shown for');
  });
});

describe('CallsTree position root (Option+click, Issue #917)', () => {
  const usedBy = declRef({ path: 'src/user.ts', key: 'func:user', name: 'user' });
  const pin = { path: 'src/field.ts', line: 7, character: 4, text: 'limit' };
  const mountIncoming = async () => {
    act(() => root.unmount());
    root = createRoot(container);
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render('incoming');
    await flush();
  };

  it('asks lsp/usages at the clicked position, not lsp/callers, whatever the declaration there is', async () => {
    usagesTarget = declRef({ path: 'src/field.ts', key: 'func:f', kind: 'func', narrowed: false });
    usages = { 'src/field.ts': [call(usedBy)] };
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    apiGet.mockClear();
    await mountIncoming();
    await waitFor(() => text().includes('user'), 'the usages');
    const url = apiGet.mock.calls.map(([u]) => u).find((u) => u.includes('/lsp/usages'))!;
    expect(url).toContain('path=src%2Ffield.ts');
    expect(url).toContain('line=7');
    expect(url).toContain('character=4');
    expect(asked('/lsp/callers')).toBeGreaterThan(0); // the func usage row's own callers
    expect(apiGet.mock.calls.some(([u]) => u.includes('/lsp/callers') && u.includes('field.ts'))).toBe(false);
  });

  it('names the root after the clicked text, not the response; path:line is the click', async () => {
    usagesTarget = declRef({ path: 'src/field.ts', key: 'type:S', name: 'Server', kind: 'type', narrowed: false });
    usages = { 'src/field.ts': [call(usedBy)] };
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('user'), 'the usages');
    expect(pathOf('limit')).toBe('src/field.ts:7');
    expect(text()).not.toContain('Server');
    useAppStore.getState().pinUsagesAt({ ...pin, line: 8, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('user'), 'the usages');
    expect(pathOf('limit')).toBe('src/field.ts:8');
  });

  it('says so when the position is used nowhere', async () => {
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('Used nowhere in this repository'), 'the empty usages');
  });

  // docs/design.md §10 "待っている間の印": the Usages root's answer ends an Option+click's pending mark.
  const markWaiting = () =>
    useAppStore.setState({
      pendingMark: { seq: 7, surface: 'diff', path: 'src/field.ts', line: 7, side: 'right', start: 4, end: 9, commit: null, visible: true, waitingUsages: true },
    });

  it('ends the pending mark when the Usages root answers', async () => {
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    markWaiting();
    await mountIncoming();
    await waitFor(() => useAppStore.getState().pendingMark === null, 'the mark gone');
  });

  it('ends the pending mark when the Usages root fails too', async () => {
    usagesError = new ApiError(500, 'boom');
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    markWaiting();
    await mountIncoming();
    await waitFor(() => useAppStore.getState().pendingMark === null, 'the mark gone');
  });

  it('keeps the pending mark while the Usages root is still waiting', async () => {
    apiGet.mockImplementation((url) => (url.includes('/lsp/usages') ? new Promise(() => {}) : route(url)));
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    markWaiting();
    await mountIncoming();
    expect(useAppStore.getState().pendingMark?.seq).toBe(7);
  });

  it('keeps the pending mark while the Usages root is still preparing (503 starting)', async () => {
    usagesError = new ApiError(503, 'starting', undefined, undefined, 'starting');
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    markWaiting();
    await mountIncoming();
    await flush();
    expect(useAppStore.getState().pendingMark?.seq).toBe(7);
  });

  it('ends the pending mark at once when the Usages panel is not active (it never asks the root)', async () => {
    apiGet.mockImplementation((url) => (url.includes('/lsp/usages') ? new Promise(() => {}) : route(url)));
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    markWaiting();
    act(() => root.unmount());
    root = createRoot(container);
    render('incoming', false);
    await flush();
    expect(useAppStore.getState().pendingMark).toBeNull();
    expect(asked('/lsp/usages')).toBe(0);
  });

  it('ends the pending mark at once for the same root clicked again (cached)', async () => {
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('Used nowhere'), 'loaded');
    markWaiting();
    await act(async () => {
      useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    });
    await flush();
    expect(useAppStore.getState().pendingMark).toBeNull();
  });

  it('ignores a click on the root row until the response has arrived', async () => {
    usagesTarget = declRef({ path: 'src/field.ts', key: 'type:S', kind: 'type', in_diff: true });
    apiGet.mockImplementation((url) => (url.includes('/lsp/usages') ? new Promise(() => {}) : route(url)));
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    useAppStore.setState({ fullFile: null });
    await click(row('limit'));
    expect(jumpTo).not.toHaveBeenCalled();
    expect(useAppStore.getState().fullFile).toBeNull();
  });

  it('jumps to the declaration for a root in the diff', async () => {
    usagesTarget = declRef({ path: 'src/field.ts', key: 'type:S', kind: 'type', in_diff: true });
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('Used nowhere'), 'loaded');
    await click(row('limit'));
    expect(jumpTo).toHaveBeenCalledWith('src/field.ts', 'type:S');
  });

  it('opens the full-file pane at the position for a root outside the diff', async () => {
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('Used nowhere'), 'loaded');
    useAppStore.setState({ fullFile: null });
    await click(row('limit'));
    const history = useAppStore.getState().fullFile;
    expect(history?.entries[history.index]).toMatchObject({ path: 'src/field.ts', line: 7, start: 7, end: 7, scope: null });
  });

  it('is pinned; unpinning returns to following the cursor', async () => {
    usages = { 'src/field.ts': [call(usedBy)] };
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('user'), 'the usages');
    expect(button('Unpin the root').getAttribute('aria-pressed')).toBe('true');
    await click(button('Unpin the root'));
    expect(useAppStore.getState().callersPin).toBe(null);
    await waitFor(() => text().includes('near'), 'the cursor root again');
    expect(text()).not.toContain('limit');
  });

  it('is ignored in a commit scope other than the one it was made in', async () => {
    useAppStore.getState().pinUsagesAt({ ...pin, commit: 'a'.repeat(40) });
    await mountIncoming();
    await waitFor(() => text().includes('near'), 'the cursor root');
    expect(text()).not.toContain('limit');
  });

  describe('clicking a usage row', () => {
    const near = declRef({ path: 'src/near.ts', key: 'func:near', name: 'near', in_diff: true });
    const far = declRef({ path: 'src/far.ts', key: 'func:far', name: 'far', start_line: 30, end_line: 40 });

    it('with no in-diff declaration anywhere, opens the full-file pane on the call line, lighting up the declaration', async () => {
      usages = { 'src/field.ts': [call(far)] }; // from_ranges[0] is line 12
      useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
      useAppStore.setState({ fullFile: null, peekRequest: null });
      await mountIncoming();
      await waitFor(() => text().includes('far'), 'the usages');
      await click(row('far'));
      const history = useAppStore.getState().fullFile;
      expect(history?.entries[history.index]).toMatchObject({ path: 'src/far.ts', line: 12, start: 30, end: 40, scope: null });
      expect(useAppStore.getState().peekRequest).toBeNull();
    });

    it('with the root declaration in the diff, peeks the usage anchored at that declaration', async () => {
      usagesTarget = declRef({ path: 'src/field.ts', key: 'type:S', kind: 'type', in_diff: true });
      usages = { 'src/field.ts': [call(far)] };
      useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
      useAppStore.setState({ fullFile: null, peekRequest: null });
      await mountIncoming();
      await waitFor(() => text().includes('far'), 'the usages');
      await click(row('far'));
      expect(useAppStore.getState().fullFile).toBeNull();
      expect(useAppStore.getState().peekRequest).toMatchObject({ anchor: { path: 'src/field.ts', key: 'type:S', line: 7 } });
    });

    it('peeks an in-diff usage row too, at the in-diff root declaration (no jump)', async () => {
      usagesTarget = declRef({ path: 'src/field.ts', key: 'type:S', kind: 'type', in_diff: true });
      usages = { 'src/field.ts': [call(near)] };
      useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
      useAppStore.setState({ fullFile: null, peekRequest: null });
      await mountIncoming();
      await waitFor(() => text().includes('near'), 'the usages');
      await click(row('near'));
      expect(jumpTo).not.toHaveBeenCalled();
      expect(useAppStore.getState().peekRequest).toMatchObject({
        anchor: { path: 'src/field.ts', key: 'type:S', line: 7 },
        chain: [{ decl: near }],
      });
    });

    it('with an in-diff ancestor on the route, peeks at that ancestor', async () => {
      usages = { 'src/field.ts': [call(near)] }; // near is a function: its children are its callers (child)
      useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
      useAppStore.setState({ fullFile: null, peekRequest: null });
      await mountIncoming();
      await waitFor(() => chevron('near') !== null, 'the chevron');
      await click(chevron('near')!);
      await click(row('child'));
      expect(useAppStore.getState().peekRequest).toMatchObject({ anchor: { path: 'src/near.ts', key: 'func:near' } });
    });
  });

  it('says "Failed to load usages" when lsp/usages fails, and keeps "calls" for the Calls panel', async () => {
    usagesError = new ApiError(500, 'boom');
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('Failed to load usages'), 'the usages error');
    expect(text()).not.toContain('Failed to load calls');
  });

  it('shows the file name for a usage that fits no unit (empty name, no key)', async () => {
    const unplaced = declRef({ path: 'src/loose.ts', key: null, name: null, kind: null, name_span: null, is_definition_site: false });
    usages = { 'src/field.ts': [call(unplaced, '')] };
    useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
    await mountIncoming();
    await waitFor(() => text().includes('loose.ts'), 'the file name');
    expect(pathOf('loose.ts')).toBe('src/loose.ts:12');
  });

  describe('root row flash', () => {
    const flashing = () => /rootFlash/.test(row('limit').parentElement?.className ?? '');
    // These rely on `usagesPinNonce` only ever increasing across tests: `useFlash`'s module-level
    // `consumed` map outlives each test, so resetting the nonce to 0 would make a later test not flash.
    const pass = () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, FLASH_DURATION_MS + 100));
      });

    it('flashes on an Option+click, fades, and flashes again for the same identifier', async () => {
      useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
      await mountIncoming();
      await waitFor(() => text().includes('limit'), 'the root');
      expect(flashing()).toBe(true);
      await pass();
      expect(flashing()).toBe(false);
      act(() => useAppStore.getState().pinUsagesAt({ ...pin, commit: null }));
      expect(flashing()).toBe(true);
    });

    it('does not flash again on a remount for a nonce it already flashed, nor for a pin set without pinUsagesAt', async () => {
      useAppStore.getState().pinUsagesAt({ ...pin, commit: null });
      await mountIncoming();
      await waitFor(() => text().includes('limit'), 'the root');
      await mountIncoming();
      await waitFor(() => text().includes('limit'), 'the root');
      expect(flashing()).toBe(false);
      act(() => useAppStore.getState().setCallersPin({ kind: 'position', ...pin, text: 'other', commit: null }));
      await waitFor(() => text().includes('other'), 'the new root');
      expect(/rootFlash/.test(row('other').parentElement?.className ?? '')).toBe(false);
    });
  });
});

