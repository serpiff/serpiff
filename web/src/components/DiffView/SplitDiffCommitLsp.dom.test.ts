// @vitest-environment happy-dom
//
// Hover and Ctrl/Cmd+click on a commit's diff (docs/design.md §28 "LSP",
// stage 4): a real `SplitDiff` under a commit DiffSource sends
// `lsp/hover` / `lsp/definition` with `commit=<sha>`, an `in_diff` target
// jumps within the commit view, an out-of-diff one opens a peek that reads
// `source/…?commit=<sha>`, and a definition answered 503 `preparing` is
// asked again until the worktree is ready (the same pending click completes).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { DeclRef } from '../../api/types';
import { nextDefinitionClick, PENDING_PREPARING_TIMEOUT_MS } from '../../lib/lspStartingText';
import { useAppStore } from '../../store';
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
let tokenKind: () => Promise<unknown>;

const urls = () => apiGet.mock.calls.map(([u]) => u);
const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(readOnly: boolean, commit: string | null) {
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: [{ left: { number: 1, text: 'foo(bar)' }, right: { number: 1, text: 'foo(bar)' }, kind: 'context' }],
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
          { readOnly, commit } as never,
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

/** A peek card (an out-of-diff declaration of the commit) instead of the main grid. */
async function mountPeek(commit: string) {
  const props = {
    sessionId: 1,
    chain: [{ decl: decl({ in_diff: false, status: 'unchanged' }), fromLocalIndex: null }],
    depth: 0,
    theme: 'dark',
    onOpenNested: vi.fn(),
    onCloseAt: vi.fn(),
    applyCloseAt: vi.fn(),
    hostPath: PATH,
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
          { readOnly: true, commit } as never,
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(PeekPanel, props as never)),
        ),
      ),
    );
  });
  await wait(0);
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

async function hover() {
  await act(async () => {
    cell().dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
  });
  await wait(700); // HOVER_DWELL_MS
  await wait(0); // token-kind answers first, then lsp/hover goes out
  await wait(0);
}

async function metaClick(shiftKey: boolean) {
  const init = { bubbles: true, button: 0, metaKey: true, shiftKey, clientX: 5, clientY: 5 };
  await act(async () => {
    cell().dispatchEvent(new MouseEvent('mousedown', init));
    cell().dispatchEvent(new MouseEvent('mouseup', init));
  });
  await wait(0);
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
  tokenKind = async () => ({ kind: 'identifier' });
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/lsp/hover')) return { signature: 'foo', language: 'typescript', doc: null };
    if (url.includes('/token-kind')) return tokenKind();
    if (url.includes('/lsp/definition')) return definition();
    if (url.includes('/source/')) return { path: 'src/other.ts', text: 'function other() {}\nx\ny\n', decls: null, unavailable: null };
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), toasts: [], clickNote: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.commitLspStatus(1, SHA), STATUS);
  qc.setQueryData(keys.lspStatus(1), STATUS);
  // Fetched through other client functions than the mocked `apiGet` (Changes only).
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  stubCaret();
});

afterEach(() => {
  vi.restoreAllMocks(); // the Date.now spy, even when a test failed
  act(() => root.unmount());
  container.remove();
});

describe('SplitDiff in a commit (docs/design.md §28)', () => {
  it('sends the hover with commit=<sha>', async () => {
    await mount(true, SHA);
    await hover();
    const hovers = urls().filter((u) => u.includes('/lsp/hover'));
    expect(hovers).toHaveLength(1);
    expect(hovers[0]).toContain(`commit=${SHA}`);
    expect(urls().filter((u) => u.includes('/lsp/') && !u.includes('commit='))).toEqual([]);
  });

  it('still sends no commit= in Changes', async () => {
    await mount(false, null);
    await hover();
    const hovers = urls().filter((u) => u.includes('/lsp/hover'));
    expect(hovers).toHaveLength(1);
    expect(hovers[0]).not.toContain('commit=');
  });

  it('jumps within the commit for an in_diff target (Ctrl/Cmd+Shift+click)', async () => {
    definition = async () => ({ targets: [decl({ in_diff: true })] });
    await mount(true, SHA);
    await metaClick(true);
    expect(urls().some((u) => u.includes('/lsp/definition') && u.includes(`commit=${SHA}`))).toBe(true);
    expect(jumpTo).toHaveBeenCalledWith('src/other.ts', 'func:other', expect.anything());
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('opens a peek reading source?commit=<sha> for an out-of-diff target (Ctrl/Cmd+click)', async () => {
    definition = async () => ({ targets: [decl({ in_diff: false, status: 'unchanged' })] });
    await mount(true, SHA);
    await metaClick(false);
    expect(jumpTo).not.toHaveBeenCalled();
    const sources = urls().filter((u) => u.includes('/source/'));
    expect(sources.length).toBeGreaterThan(0);
    for (const u of sources) expect(u).toBe(`/api/sessions/1/source/src/other.ts?commit=${SHA}`);
  });

  it('asks the definition again while the worktree is preparing, and the same click then completes', async () => {
    let calls = 0;
    definition = async () => {
      calls += 1;
      if (calls < 3) throw new ApiError(503, 'preparing', undefined, undefined, 'starting', undefined, undefined, 'worktree');
      return { targets: [decl({ in_diff: true })] };
    };
    await mount(true, SHA);
    await metaClick(true);
    expect(jumpTo).not.toHaveBeenCalled(); // still preparing: no silent give-up
    await wait(1100);
    await wait(1100);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(jumpTo).toHaveBeenCalledTimes(1);
  });

  describe('a click waiting for the worktree is dropped silently', () => {
    const preparing = () => new ApiError(503, 'preparing', undefined, undefined, 'starting', undefined, undefined, 'worktree');

    const defCalls = () => urls().filter((u) => u.includes('/lsp/definition')).length;

    /** Click while preparing, jump past the timeout, check polling stopped, then make the server ready. */
    async function expireThenReady(mountIt: () => Promise<void>, click: () => Promise<void>, state: { ready: boolean }) {
      await mountIt();
      const realNow = Date.now();
      const now = vi.spyOn(Date, 'now').mockReturnValue(realNow);
      await click();
      now.mockReturnValue(realNow + PENDING_PREPARING_TIMEOUT_MS + 1000);
      await wait(1100); // the next ask is still preparing: dropped
      const after = defCalls();
      await wait(2200);
      expect(defCalls()).toBe(after); // polling stopped with the pending click
      state.ready = true;
      await wait(1200);
      expect(defCalls()).toBe(after);
    }

    it('after the timeout, even if the answer arrives later (main grid)', async () => {
      const state = { ready: false };
      definition = async () => {
        if (!state.ready) throw preparing();
        return { targets: [decl({ in_diff: true })] };
      };
      await expireThenReady(() => mount(true, SHA), () => metaClick(true), state);
      expect(jumpTo).not.toHaveBeenCalled();
    });

    it('after the timeout, a click inside a peek card is dropped too (PeekPanel)', async () => {
      const state = { ready: false };
      definition = async () => {
        if (!state.ready) throw preparing();
        return { targets: [decl({ in_diff: true, path: 'src/third.ts', key: 'func:third' })] };
      };
      await expireThenReady(() => mountPeek(SHA), () => metaClick(true), state);
      expect(jumpTo).not.toHaveBeenCalled();
    });

    it('a click inside a peek card completes inside the timeout (PeekPanel)', async () => {
      const state = { ready: false };
      definition = async () => {
        if (!state.ready) throw preparing();
        return { targets: [decl({ in_diff: true, path: 'src/third.ts', key: 'func:third' })] };
      };
      await mountPeek(SHA);
      await metaClick(true);
      await wait(1100);
      state.ready = true;
      await wait(1200);
      expect(jumpTo).toHaveBeenCalledTimes(1);
    });

    it('still completes inside the timeout', async () => {
      let ready = false;
      definition = async () => {
        if (!ready) throw preparing();
        return { targets: [decl({ in_diff: true })] };
      };
      await mount(true, SHA);
      await metaClick(true);
      await wait(1100);
      ready = true;
      await wait(1200);
      expect(jumpTo).toHaveBeenCalledTimes(1);
    });

    it('when a newer click happened elsewhere', async () => {
      let ready = false;
      definition = async () => {
        if (!ready) throw preparing();
        return { targets: [decl({ in_diff: true })] };
      };
      await mount(true, SHA);
      await metaClick(true);
      nextDefinitionClick(); // a Ctrl/Cmd+click in another file or peek card
      await wait(1100);
      ready = true;
      await wait(1200);
      expect(jumpTo).not.toHaveBeenCalled();
    });
  });
});

describe('a head click waiting for a file the server has not loaded yet (503 starting, no preparing)', () => {
  const starting = () => new ApiError(503, 'starting', undefined, undefined, 'starting');
  const defCalls = () => urls().filter((u) => u.includes('/lsp/definition')).length;

  it('asks again and the same click completes', async () => {
    let ready = false;
    definition = async () => {
      if (!ready) throw starting();
      return { targets: [decl({ in_diff: true })] };
    };
    await mount(false, null);
    await metaClick(true);
    expect(jumpTo).not.toHaveBeenCalled();
    await wait(1100);
    ready = true;
    await wait(1200);
    expect(jumpTo).toHaveBeenCalledTimes(1);
  });

  it('is dropped after the timeout, and polling stops', async () => {
    let ready = false;
    definition = async () => {
      if (!ready) throw starting();
      return { targets: [decl({ in_diff: true })] };
    };
    await mount(false, null);
    const realNow = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    await metaClick(true);
    now.mockReturnValue(realNow + PENDING_PREPARING_TIMEOUT_MS + 1000);
    await wait(1100);
    expect(defCalls()).toBeGreaterThanOrEqual(2); // it did ask again before the deadline
    const after = defCalls();
    ready = true;
    await wait(2200);
    expect(defCalls()).toBe(after);
    expect(jumpTo).not.toHaveBeenCalled();
  });
});

// Issue #281 (docs/design.md §8 「出ない理由を見せる」): why a peek did not open, and the
// flash for a target that is already on screen.
describe('why a Ctrl/Cmd+click did not open a peek (Issue #281)', () => {
  // The click's answers are shown at the click point (`clickNote`), not as toasts (docs/design.md §8 「出ない理由を見せる」 ピーク).
  const toasts = () => {
    const n = useAppStore.getState().clickNote;
    return n ? [[n.text, n.tone]] : [];
  };
  const starting = () => new ApiError(503, 'starting', undefined, undefined, 'starting');

  it('tells once that the peek opens when the server is ready, then gives up with the still-starting toast', async () => {
    definition = async () => {
      throw starting();
    };
    await mount(false, null);
    const realNow = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(realNow);
    await metaClick(false);
    await wait(1100);
    expect(toasts()).toEqual([["TypeScript language server starting… — the peek opens when it's ready", 'info']]);
    now.mockReturnValue(realNow + PENDING_PREPARING_TIMEOUT_MS + 1000);
    await wait(1100);
    // The give-up replaces the starting note at the same point.
    expect(toasts()).toEqual([['TypeScript language server is still starting — Ctrl+Click again later', 'info']]);
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('says nothing more when a newer click replaced the waiting one', async () => {
    definition = async () => {
      throw starting();
    };
    await mount(false, null);
    await metaClick(false);
    expect(toasts()).toHaveLength(1);
    nextDefinitionClick();
    await wait(1100);
    // The superseded click says nothing more, and its starting note goes with it.
    expect(toasts()).toEqual([]);
  });

  it('toasts the reason of a server error, and the message of a Rejected one in danger', async () => {
    definition = async () => {
      throw new ApiError(503, 'x', undefined, undefined, 'ready', 'broken pipe');
    };
    await mount(false, null);
    await metaClick(false);
    expect(toasts()).toEqual([['Language server error', 'info']]);
    useAppStore.setState({ toasts: [], clickNote: null });
    qc.clear();
    // The gate is read after token-kind answers, so the status the clear dropped is put back.
    qc.setQueryData(keys.lspStatus(1), STATUS);
    definition = async () => {
      throw new ApiError(422, 'not on an identifier');
    };
    await metaClick(false);
    await wait(0);
    expect(toasts()).toEqual([['Failed to resolve definition: not on an identifier', 'danger']]);
  });

  it('toasts the table text for an untrusted session instead of doing nothing', async () => {
    const untrusted = { enabled: true, languages: { typescript: { enabled: true, state: 'untrusted', reason: null, extensions: ['ts'] } } };
    qc.setQueryData(keys.lspStatus(1), untrusted);
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.includes('/lsp/status') ? untrusted : original(url)));
    await mount(false, null);
    await metaClick(false);
    expect(toasts()).toEqual([['TypeScript features are off for this PR', 'info']]);
    expect(urls().some((u) => u.includes('/lsp/definition'))).toBe(false);
  });

  it('says only the keyword note for a keyword click while the gate is closed (token-kind comes before the reason)', async () => {
    const untrusted = { enabled: true, languages: { typescript: { enabled: true, state: 'untrusted', reason: null, extensions: ['ts'] } } };
    qc.setQueryData(keys.lspStatus(1), untrusted);
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.includes('/lsp/status') ? untrusted : original(url)));
    tokenKind = async () => ({ kind: 'keyword' });
    await mount(false, null);
    await metaClick(false);
    expect(toasts()).toEqual([['Keyword — nothing to open', 'info']]);
    expect(urls().some((u) => u.includes('/lsp/definition'))).toBe(false);
  });

  it('flashes the resolved line, with no toast, when the target is the declaration the reader is in', async () => {
    definition = async () => ({ targets: [decl({ path: PATH, in_diff: true, start_line: 1, end_line: 1, resolved_line: 1 })] });
    await mount(false, null);
    await metaClick(false);
    expect(toasts()).toEqual([]);
    expect(jumpTo).not.toHaveBeenCalled();
    expect(container.querySelector('[class*="rowFlash"]')).not.toBeNull();
  });
});

describe('the hover reason (Issue #281)', () => {
  it('shows the reason on a dwelled identifier when the server is untrusted, without asking', async () => {
    const untrusted = { enabled: true, languages: { typescript: { enabled: true, state: 'untrusted', reason: null, extensions: ['ts'] } } };
    qc.setQueryData(keys.lspStatus(1), untrusted);
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.includes('/lsp/status') ? untrusted : original(url)));
    await mount(false, null);
    await hover();
    expect(document.querySelector('[data-hover-reason]')?.textContent).toBe('TypeScript features are off for this PR');
    expect(urls().some((u) => u.includes('/lsp/hover'))).toBe(false);
  });

  it('shows the starting reason with a spinner, then the real hover once ready', async () => {
    let ready = false;
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/lsp/hover')) {
        if (!ready) throw new ApiError(503, 'starting', undefined, undefined, 'starting');
        return { signature: 'foo', language: 'typescript', doc: null, suppressed: null, target: null };
      }
      return original(url);
    });
    await mount(false, null);
    await hover();
    await wait(100);
    expect(document.querySelector('[data-hover-reason]')?.textContent).toBe('TypeScript language server starting…');
    expect(document.querySelector('[data-hover-reason] svg')).not.toBeNull();
    ready = true;
    await wait(1200);
    expect(document.querySelector('[data-hover-reason]')).toBeNull();
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  });

  it('shows the reason, not a cached hover, once the gate closes on the same position', async () => {
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) =>
      url.includes('/lsp/hover') ? { signature: 'foo', language: 'typescript', doc: null, suppressed: null, target: null } : original(url),
    );
    await mount(false, null);
    await hover();
    await wait(100);
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    expect(document.querySelector('[data-hover-reason]')).toBeNull();
    // The server fails: the gate closes, the cached answer stays in the query cache.
    const failed = { enabled: true, languages: { typescript: { enabled: true, state: 'failed', reason: 'boom', extensions: ['ts'] } } };
    await act(async () => {
      qc.setQueryData(keys.lspStatus(1), failed);
    });
    // Leave and dwell on the same identifier again.
    await act(async () => {
      cell().dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      cell().dispatchEvent(new MouseEvent('mouseleave'));
    });
    await hover();
    await wait(100);
    expect(document.querySelector('[data-hover-reason]')?.textContent).toBe('TypeScript language server failed');
  });

  it('shows nothing for a Rejected 422', async () => {
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/lsp/hover')) throw new ApiError(422, 'not an identifier');
      return original(url);
    });
    await mount(false, null);
    await hover();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });
});

describe('the word kind before the hover (Issue #1028, docs/design.md §10)', () => {
  const untrusted = { enabled: true, languages: { typescript: { enabled: true, state: 'untrusted', reason: null, extensions: ['ts'] } } };
  const hoverUrls = () => urls().filter((u) => u.includes('/lsp/hover'));
  const hasTooltip = () => document.querySelector('[role="tooltip"]') !== null || document.querySelector('[data-hover-reason]') !== null;

  it('a keyword: no hover request, no hover, no reason (even with the gate closed)', async () => {
    tokenKind = async () => ({ kind: 'keyword' });
    qc.setQueryData(keys.lspStatus(1), untrusted);
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.includes('/lsp/status') ? untrusted : original(url)));
    await mount(false, null);
    await hover();
    expect(urls().some((u) => u.includes('/token-kind'))).toBe(true);
    expect(hoverUrls()).toHaveLength(0);
    expect(hasTooltip()).toBe(false);
  });

  it('a keyword with the gate open: no hover request and no tooltip', async () => {
    tokenKind = async () => ({ kind: 'keyword' });
    await mount(false, null);
    await hover();
    expect(hoverUrls()).toHaveLength(0);
    expect(hasTooltip()).toBe(false);
  });

  it('an identifier: the hover goes out as before', async () => {
    await mount(false, null);
    await hover();
    expect(hoverUrls()).toHaveLength(1);
    expect(urls().some((u) => u.includes('/token-kind'))).toBe(true);
  });

  it('a token-kind failure counts as an identifier', async () => {
    tokenKind = async () => {
      throw new ApiError(500, 'boom');
    };
    await mount(false, null);
    await hover();
    expect(hoverUrls()).toHaveLength(1);
  });

  it('while token-kind is pending: nothing is asked or shown', async () => {
    tokenKind = () => new Promise(() => {});
    qc.setQueryData(keys.lspStatus(1), untrusted);
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.includes('/lsp/status') ? untrusted : original(url)));
    await mount(false, null);
    await hover();
    expect(hoverUrls()).toHaveLength(0);
    expect(hasTooltip()).toBe(false);
  });

  it('a head update that turns the word into a keyword drops the shown hover', async () => {
    const original = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) =>
      url.includes('/lsp/hover') ? { signature: 'foo', language: 'typescript', doc: null, suppressed: null, target: null } : original(url),
    );
    await mount(false, null);
    await hover();
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    tokenKind = async () => ({ kind: 'keyword' });
    await act(async () => {
      void qc.invalidateQueries({ queryKey: keys.session(1) });
    });
    await wait(50);
    await wait(0);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('a keyword in a peek card: no hover request and no tooltip (PeekPanel)', async () => {
    tokenKind = async () => ({ kind: 'keyword' });
    await mountPeek(SHA);
    await hover();
    expect(urls().some((u) => u.includes('/token-kind'))).toBe(true);
    expect(hoverUrls()).toHaveLength(0);
    expect(hasTooltip()).toBe(false);
  });

  it('an identifier in a peek card still hovers (PeekPanel)', async () => {
    await mountPeek(SHA);
    await hover();
    expect(hoverUrls()).toHaveLength(1);
  });
});
