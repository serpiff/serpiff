// @vitest-environment happy-dom
//
// The pending mark (docs/design.md §10 "待っている間の印"): a click that has no answer after
// `PENDING_MARK_DELAY_MS` underlines the clicked identifier (`.pendingMark`), in the main diff
// (Split and Unified) and in a peek card, and the mark goes when the click is answered. Real
// timers: only the delay tests fake `setTimeout`; the others show the mark by hand (`showMark`).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DeclRef } from '../../api/types';
import { nextDefinitionClick } from '../../lib/lspStartingText';
import { PENDING_MARK_DELAY_MS, useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { PeekPanel } from './PeekPanel';
import { SplitDiff } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body?: unknown) => apiPut(path, body),
}));

const jumpTo = vi.fn();
const onOpenNested = vi.fn();
const onCloseAt = vi.fn();
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo, reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'c'.repeat(40);
const PATH = 'src/a.ts';
const READY = { enabled: true, languages: { typescript: { enabled: true, state: 'ready', reason: null, extensions: ['ts'] } } };
const OFF = { enabled: false, languages: { typescript: { enabled: false, state: 'off', reason: null, extensions: ['ts'] } } };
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
const OUTSIDE = decl({ path: 'src/widget.ts', key: 'class:W', name: 'W', kind: 'class', resolved_line: 12, start_line: 10, end_line: 30 });
const IN_DIFF = decl({ path: 'src/widget.ts', key: 'class:W', name: 'W', kind: 'class', resolved_line: 12, start_line: 10, end_line: 30, in_diff: true });
/** A definition inside the clicked place itself: a flash instead of a peek. */
const SAME_PLACE = decl({ path: PATH, key: 'func:self', name: 'self', resolved_line: 1, start_line: 1, end_line: 3, in_diff: true });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let definition: () => Promise<unknown>;
let tokenKind: () => Promise<unknown>;
let status: unknown;
let sourceText = '';
let caretAt = 1;

const wait = (ms: number) =>
  act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
    else await new Promise((r) => setTimeout(r, ms));
  });
const settle = async () => {
  await wait(0);
  await wait(0);
};
/** What the store's delay timer does after `PENDING_MARK_DELAY_MS`, without waiting for it. */
const showMark = () =>
  act(async () => {
    const m = useAppStore.getState().pendingMark;
    if (m) useAppStore.setState({ pendingMark: { ...m, visible: true } });
  });
const marks = () => [...container.querySelectorAll('[class*="pendingMark"]')];
const markTexts = () => marks().map((m) => m.textContent);
const storeMark = () => useAppStore.getState().pendingMark;

/** A held answer: the request waits until `release` is called. */
function held() {
  const waiting: Array<(v: unknown) => void> = [];
  return {
    fn: () => new Promise<unknown>((r) => waiting.push(r)),
    release: async (i: number, v: unknown) => {
      waiting[i](v);
      await settle();
    },
    count: () => waiting.length,
  };
}

const rowsOf = (text: string) => [{ left: { number: 1, text }, right: { number: 1, text }, kind: 'context' }];

type Surface = {
  name: string;
  open: (text: string) => Promise<void>;
};

async function mountDiff(text: string, rows: unknown = rowsOf(text)) {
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
  await settle();
}

async function mountPeek(text: string, depth = 0, chainPath = PATH) {
  sourceText = `${text}\nx\ny\n`;
  const base = decl({ in_diff: false, status: 'unchanged', start_line: 1, end_line: 3 });
  const props = {
    sessionId: 1,
    chain: [{ decl: base, fromLocalIndex: null }],
    depth,
    theme: 'dark',
    onOpenNested,
    onCloseAt,
    applyCloseAt: vi.fn(),
    onBodyChanged: vi.fn(),
    hostPath: chainPath,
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
  await settle();
  await wait(0);
}

const cell = () => container.querySelector<HTMLElement>('[data-side="right"]')!;

function stubCaret() {
  (document as unknown as { caretRangeFromPoint: () => Range }).caretRangeFromPoint = () => {
    const node = document.createTreeWalker(cell(), NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(node, caretAt);
    range.setEnd(node, caretAt);
    return range;
  };
}

async function click(mods: { metaKey?: boolean; altKey?: boolean; shiftKey?: boolean } = { metaKey: true }) {
  const init = { bubbles: true, button: 0, clientX: 5, clientY: 5, ...mods };
  await act(async () => {
    cell().dispatchEvent(new MouseEvent('mousedown', init));
    cell().dispatchEvent(new MouseEvent('mouseup', init));
  });
}

// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

beforeEach(() => {
  // Anything outside the mocked `apiGet` (the other `client` helpers) must not reach the network.
  vi.stubGlobal('fetch', () => new Promise(() => undefined));
  apiGet.mockReset();
  apiPut.mockReset();
  jumpTo.mockReset();
  onOpenNested.mockReset();
  onCloseAt.mockReset();
  definition = async () => ({ targets: [] });
  tokenKind = async () => ({ kind: 'identifier' });
  status = READY;
  sourceText = 'function other() {}\nx\ny\n';
  caretAt = 1;
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    if (url.includes('/lsp/status')) return status;
    if (url.includes('/lsp/hover')) return { signature: 'foo', language: 'typescript', doc: null };
    if (url.includes('/token-kind')) return tokenKind();
    if (url.includes('/lsp/definition') || url.includes('/lsp/implementation')) return definition();
    if (url.includes('/source/')) return { path: 'src/other.ts', text: sourceText, decls: null, unavailable: null };
    return {};
  });
  nextDefinitionClick();
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), pendingMark: null, toasts: [], clickNote: null, callersPin: null, diffLayout: 'split' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.commitLspStatus(1, SHA), READY);
  qc.setQueryData(keys.lspStatus(1), READY);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  stubCaret();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
});

const surfaces: Surface[] = [
  { name: 'the main diff (Split)', open: (t) => mountDiff(t) },
  {
    name: 'the main diff (Unified)',
    open: async (t) => {
      useAppStore.setState({ diffLayout: 'unified' });
      await mountDiff(t);
    },
  },
  { name: 'a peek card (Split)', open: (t) => mountPeek(t) },
  {
    name: 'a peek card (Unified)',
    open: async (t) => {
      useAppStore.setState({ diffLayout: 'unified' });
      await mountPeek(t);
    },
  },
];

describe.each(surfaces)('in $name', ({ name, open }) => {
  /** The clicked place's own path: the diff's file, or the peek card's declaration. */
  const here = name.startsWith('a peek card') ? 'src/other.ts' : PATH;
  it('shows no mark when the answer comes before the delay, and one after it', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await open('foo(bar)');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await click();
    await wait(PENDING_MARK_DELAY_MS / 2);
    expect(marks()).toHaveLength(0);
    expect(storeMark()?.visible).toBe(false);
    await wait(PENDING_MARK_DELAY_MS / 2 + 10);
    expect(markTexts()).toEqual(['foo']);
    vi.useRealTimers();
    await tk.release(0, { kind: 'identifier' });
    await settle();
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('an answer inside the delay never shows one', async () => {
    await open('foo(bar)');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await click();
    await settle();
    expect(storeMark()).toBeNull();
    await wait(PENDING_MARK_DELAY_MS * 2);
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
    vi.useRealTimers();
  });

  it('a keyword ends the mark', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await open('foo(bar)');
    await click();
    await showMark();
    expect(markTexts()).toEqual(['foo']);
    await tk.release(0, { kind: 'keyword' });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
    expect(useAppStore.getState().clickNote?.text).toBe('Keyword — nothing to open');
  });

  it.each([
    ['string', 'Inside a string — nothing to open'],
    ['comment', 'Inside a comment — nothing to open'],
  ] as const)('a %s ends the mark and says so at the click point', async (kind, text) => {
    const tk = held();
    tokenKind = tk.fn;
    await open('foo(bar)');
    await click();
    await tk.release(0, { kind });
    expect(storeMark()).toBeNull();
    expect(useAppStore.getState().clickNote?.text).toBe(text);
    expect(useAppStore.getState().clickNote?.busy).toBe(false);
  });

  it('a stale click\'s keyword answer leaves no note', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await open('foo(bar)');
    await click();
    await click();
    await tk.release(0, { kind: 'keyword' });
    expect(useAppStore.getState().clickNote).toBeNull();
  });

  it('stays while the language server is slow, and goes with its empty answer (a toast)', async () => {
    const def = held();
    definition = def.fn;
    await open('foo(bar)');
    await click();
    await settle();
    await showMark();
    expect(markTexts()).toEqual(['foo']);
    await def.release(0, { targets: [] });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
    expect(useAppStore.getState().clickNote?.text).toBe('No definition found');
  });

  it('goes when the peek opens', async () => {
    const def = held();
    definition = def.fn;
    await open('foo(bar)');
    await click();
    await settle();
    await showMark();
    expect(marks()).toHaveLength(1);
    await def.release(0, { targets: [OUTSIDE] });
    await settle();
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('goes with a jump', async () => {
    const def = held();
    definition = def.fn;
    await open('foo(bar)');
    await click({ metaKey: true, shiftKey: true });
    await settle();
    await showMark();
    expect(marks()).toHaveLength(1);
    await def.release(0, { targets: [IN_DIFF] });
    expect(jumpTo).toHaveBeenCalled();
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('goes with a flash of the line already on screen', async () => {
    const def = held();
    definition = def.fn;
    await open('foo(bar)');
    await click();
    await settle();
    await showMark();
    expect(marks()).toHaveLength(1);
    await def.release(0, { targets: [SAME_PLACE] });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('shows "This is the definition" instead of a flash when the target is the clicked word', async () => {
    const def = held();
    definition = def.fn;
    await open('foo(bar)');
    await click();
    await settle();
    await def.release(0, { targets: [{ ...SAME_PLACE, path: here, resolved_char: 1 }] });
    expect(storeMark()).toBeNull();
    expect(useAppStore.getState().clickNote?.text).toBe('This is the definition');
  });

  it('says "This is the implementation" for an Option+click on the clicked word', async () => {
    const def = held();
    definition = def.fn;
    await open('foo(bar)');
    await click({ metaKey: true, altKey: true });
    await settle();
    await def.release(0, { targets: [{ ...SAME_PLACE, path: here, resolved_char: 0, is_definition_site: false }] });
    expect(useAppStore.getState().clickNote?.text).toBe('This is the implementation');
  });

  it('goes with the list of several definitions', async () => {
    const def = held();
    definition = def.fn;
    await open('foo(bar)');
    await click();
    await settle();
    await showMark();
    await def.release(0, { targets: [OUTSIDE, decl({ path: 'src/types.ts', key: 'interface:W', kind: 'interface', resolved_line: 4 })] });
    expect(document.querySelector('[data-testid="definition-picker"]')).not.toBeNull();
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('a newer click replaces the mark; the older answer arriving later does not clear the newer one', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await open('foo(bar)');
    await click();
    await click();
    expect(tk.count()).toBe(2);
    const second = storeMark()!.seq;
    await showMark();
    expect(markTexts()).toEqual(['foo']);
    await tk.release(0, { kind: 'keyword' }); // the first click's answer: dropped
    expect(storeMark()?.seq).toBe(second);
    expect(markTexts()).toEqual(['foo']);
    await tk.release(1, { kind: 'keyword' });
    expect(marks()).toHaveLength(0);
  });

  it('an Option+click keeps the mark for the Usages root to end', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await open('foo(bar)');
    await click({ altKey: true });
    await showMark();
    await tk.release(0, { kind: 'identifier' });
    expect(useAppStore.getState().callersPin?.kind).toBe('position');
    expect(storeMark()?.waitingUsages).toBe(true);
    expect(markTexts()).toEqual(['foo']);
  });

  it.each([
    ['422', 422],
    ['504', 504],
  ])('goes with the toast of a %s error', async (_n, code) => {
    const tk = held();
    tokenKind = tk.fn;
    definition = async () => {
      throw new ApiError(code, 'nope');
    };
    await open('foo(bar)');
    await click();
    await showMark();
    expect(marks()).toHaveLength(1);
    await tk.release(0, { kind: 'identifier' });
    await settle();
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
    expect(useAppStore.getState().clickNote).not.toBeNull();
  });

  describe('a language server that is not ready', () => {
    const starting = () => new ApiError(503, 'starting', undefined, undefined, 'starting');
    const refetch = async () => {
      await act(async () => {
        await qc.invalidateQueries({ predicate: (q) => JSON.stringify(q.queryKey).includes('efinition') });
      });
      await settle();
    };

    it('keeps the mark through the start toast and loses it with the answer', async () => {
      definition = async () => {
        throw starting();
      };
      await open('foo(bar)');
      await click();
      await settle();
      await showMark();
      expect(useAppStore.getState().clickNote).not.toBeNull();
      expect(markTexts()).toEqual(['foo']);
      definition = async () => ({ targets: [] });
      await refetch();
      expect(marks()).toHaveLength(0);
      expect(storeMark()).toBeNull();
    });

    it('goes when the wait is given up (its toast)', async () => {
      definition = async () => {
        throw starting();
      };
      await open('foo(bar)');
      await click();
      await settle();
      await showMark();
      expect(markTexts()).toEqual(['foo']);
      const before = useAppStore.getState().clickNote?.text;
      const now = Date.now();
      const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 20_000);
      try {
        await refetch();
      } finally {
        spy.mockRestore();
      }
      expect(useAppStore.getState().clickNote?.text).not.toBe(before);
      expect(useAppStore.getState().clickNote).not.toBeNull();
      expect(marks()).toHaveLength(0);
      expect(storeMark()).toBeNull();
    });
  });

  it('works for each of the four clicks', async () => {
    for (const mods of [{ metaKey: true }, { metaKey: true, altKey: true }, { metaKey: true, shiftKey: true }, { altKey: true }]) {
      const tk = held();
      tokenKind = tk.fn;
      useAppStore.setState({ pendingMark: null });
      await open('foo(bar)');
      await click(mods);
      await showMark();
      expect(markTexts()).toEqual(['foo']);
      await tk.release(0, { kind: 'keyword' });
      expect(marks()).toHaveLength(0);
    }
  });

  it.each([
    ['multibyte characters before it', 'あい foo(bar)', 4],
    ['a surrogate pair before it', '😀 foo(bar)', 4],
    ['an astral identifier-adjacent line', 'a😀😀 foo(bar)', 7],
  ])('marks exactly the clicked identifier with %s', async (_n, text, at) => {
    const tk = held();
    tokenKind = tk.fn;
    caretAt = at;
    await open(text);
    await click();
    await showMark();
    expect(markTexts()).toEqual(['foo']);
    const mark = marks()[0] as HTMLElement;
    const line = cell().textContent!;
    expect(line).toBe(text);
    // The text before the mark is everything up to the identifier's UTF-16 index.
    expect(line.slice(0, line.indexOf('foo'))).toBe(text.slice(0, text.indexOf('foo')));
    expect(mark.textContent).toBe('foo');
    await tk.release(0, { kind: 'keyword' });
  });
});

describe('the main diff', () => {
  it('drops a click whose rows are redrawn while it waits for token-kind', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await mountDiff('foo(bar)');
    await click();
    await mountDiff('foo(bar)', rowsOf('foo(bar)'));
    expect(storeMark()).toBeNull();
    await tk.release(0, { kind: 'identifier' });
    await settle();
    expect(apiGet.mock.calls.filter(([u]) => u.includes('/lsp/definition'))).toEqual([]);
    expect(storeMark()).toBeNull();
  });

  it('goes when the rows are redrawn', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await mountDiff('foo(bar)');
    await click();
    await showMark();
    expect(marks()).toHaveLength(1);
    await mountDiff('foo(bar)', rowsOf('foo(bar)')); // a new rows array
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('goes when the diff is unmounted', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await mountDiff('foo(bar)');
    await click();
    await showMark();
    expect(storeMark()).not.toBeNull();
    act(() => root.render(createElement('div')));
    await settle();
    expect(storeMark()).toBeNull();
  });

  it('goes with the gate toast', async () => {
    const tk = held();
    tokenKind = tk.fn;
    status = OFF;
    qc.setQueryData(keys.lspStatus(1), OFF);
    await mountDiff('foo(bar)');
    await click();
    await showMark();
    expect(marks()).toHaveLength(1);
    await tk.release(0, { kind: 'identifier' });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('goes when a second Cmd+click closes the row\'s open peek', async () => {
    await mountDiff('foo(bar)');
    definition = async () => ({ targets: [OUTSIDE] });
    await click();
    await settle();
    await wait(0);
    const tk = held();
    tokenKind = tk.fn;
    await click();
    await showMark();
    expect(marks()).toHaveLength(1);
    await tk.release(0, { kind: 'identifier' });
    expect(marks()).toHaveLength(0);
    expect(storeMark()).toBeNull();
  });

  it('is drawn only on the line, side, commit and surface it was made on', async () => {
    await mountDiff('foo(bar)');
    const put = (over: object) =>
      act(() => {
        useAppStore.setState({
          pendingMark: { seq: 1, surface: 'diff', path: PATH, line: 1, side: 'right', start: 0, end: 3, commit: null, visible: true, waitingUsages: false, ...over },
        });
      });
    await put({});
    expect(markTexts()).toEqual(['foo']);
    for (const over of [{ line: 2 }, { side: 'left' }, { commit: SHA }, { surface: 'peek' }, { path: 'src/b.ts' }, { visible: false }, { cardKey: 'x' }]) {
      await put(over);
      expect(marks()).toHaveLength(0);
    }
  });
});

describe('a peek card', () => {
  it('drops a click whose body is reloaded while it waits for token-kind, and loses its mark', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await mountPeek('foo(bar)');
    await click();
    await showMark();
    expect(marks()).toHaveLength(1);
    sourceText = 'function other() {}\nz\nz\nz\n';
    await act(async () => {
      await qc.invalidateQueries();
    });
    await settle();
    expect(storeMark()).toBeNull();
    expect(marks()).toHaveLength(0);
    await tk.release(0, { kind: 'identifier' });
    await settle();
    expect(apiGet.mock.calls.filter(([u]) => u.includes('/lsp/definition'))).toEqual([]);
  });

  it('is drawn only in the card it was made in', async () => {
    await mountPeek('foo(bar)', 0);
    const put = (cardKey: string) =>
      act(() => {
        useAppStore.setState({
          pendingMark: { seq: 1, surface: 'peek', path: 'src/other.ts', line: 1, side: 'right', start: 0, end: 3, commit: SHA, cardKey, visible: true, waitingUsages: false },
        });
      });
    await put(`${PATH}\u00000\u00000`);
    expect(markTexts()).toEqual(['foo']);
    await put(`${PATH}\u00000\u00001`); // the same file one depth down
    expect(marks()).toHaveLength(0);
    await put(`${PATH}\u00003\u00000`); // another chain
    expect(marks()).toHaveLength(0);
  });

  it('goes when the card unmounts', async () => {
    const tk = held();
    tokenKind = tk.fn;
    await mountPeek('foo(bar)');
    await click();
    await showMark();
    expect(marks()).toHaveLength(1);
    act(() => root.render(createElement('div')));
    await settle();
    expect(storeMark()).toBeNull();
  });
});
