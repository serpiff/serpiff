// @vitest-environment happy-dom
//
// The narrow screen's selection bar for a selection made in a peek card (Issue #1572, docs/design.md §92, §10 "範囲と Suggest change"):
// drawn by the host file (so it lasts while the selection does, also with the card unmounted by the virtual scroll), reading the
// card's file like the card does, and opening the editor in the card — bringing the line in first when the card is not drawn.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef, DiffRow, FileDiff } from '../../api/types';
import type { PeekChain } from '../../lib/peekChain';
import { peekCardId } from '../../lib/peekChain';
import type { PeekCommentsContext } from '../../lib/peekComments';
import { rawRowsSignature } from '../../lib/rowsSignature';
import { useAppStore } from '../../store';
import type { LineSelection } from '../../lib/rangeDrag';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { CardSelectionBar } from './CardSelectionBar';
import { NarrowBarSlotContext } from './narrowBarSlot';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
const jumpToRow = vi.fn<(path: string, side: 'left' | 'right', line: number) => Promise<void>>();
vi.mock('../../lib/useJumpToRow', () => ({ useJumpToRow: () => jumpToRow }));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'src/big.ts';
const HOST = 'src/a.ts';
const decl: DeclRef = {
  path: PATH,
  key: 'func:a',
  name: 'a',
  kind: 'func',
  start_line: 2,
  end_line: 5,
  in_repo: true,
  in_diff: true,
  status: 'modified',
  viewed: false,
  changed_since_viewed: false,
  is_definition_site: true,
  name_span: null,
  resolved_line: 2,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
};
// Card rows: 0 context (l1/r2), 1 modified (l2/r3), 2 context (l3/r4), 3 context (l4/r5).
const ROWS: DiffRow[] = [
  { kind: 'added', left: null, right: { number: 1, text: 'import x;' } },
  { kind: 'context', left: { number: 1, text: 'fn a() {' }, right: { number: 2, text: 'fn a() {' } },
  { kind: 'modified', left: { number: 2, text: '  old(x);' }, right: { number: 3, text: '  call(x);' } },
  { kind: 'modified', left: { number: 3, text: '  more();' }, right: { number: 4, text: '  more(y);' } },
  { kind: 'context', left: { number: 4, text: '}' }, right: { number: 5, text: '}' } },
];
const CHAIN: PeekChain = [{ decl, fromLocalIndex: null }];
const HOST_ROWS: DiffRow[] = [{ kind: 'context', left: { number: 7, text: 'call();' }, right: { number: 7, text: 'call();' } }];
let diffHead = 'h';
const ctx = (over: Partial<PeekCommentsContext> = {}): PeekCommentsContext => ({
  isPullRequest: true,
  commentsHeld: false,
  questionsOffered: false,
  sessionHeadSha: 'h',
  threads: { head_sha: 'h', threads: [] } as never,
  threadsFailed: false,
  ...over,
});
const selection = (over: Partial<LineSelection> = {}): LineSelection & { card: NonNullable<LineSelection['card']> } => ({
  path: PATH,
  side: 'right',
  anchorLine: 4,
  endLine: 4,
  card: { hostPath: HOST, originRow: 0, depth: 0, cardId: peekCardId(CHAIN, 0), rowsSig: rawRowsSignature(ROWS) },
  ...over,
});

let container: HTMLDivElement;
let slot: HTMLDivElement;
let gridEl: HTMLDivElement;
let paneEl: HTMLDivElement;
let root: Root;
let qc: QueryClient;
const gridRef = { current: null as HTMLElement | null };
const paneRef = { current: null as HTMLElement | null };
const scrollToPeek = vi.fn<(originRow: number) => boolean>();
// What the bar is given: a test swaps it for another function while Comment is waiting.
let scrollProp: (originRow: number) => boolean = scrollToPeek;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 800, width: 800, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

/** What the card draws for its line `i`, at `top`..`bottom` on screen (the card "mounted", or "back from the virtual scroll"). */
function drawCard(i: number, top: number, bottom: number) {
  gridEl.innerHTML = `<div data-peek-row="0"><div data-depth="0"><div data-peek-body><div><div data-peek-line-row="${i}"></div></div></div></div></div>`;
  const el = gridEl.querySelector<HTMLElement>('[data-peek-line-row]')!;
  el.getBoundingClientRect = () => rect(top, bottom);
  el.scrollIntoView = vi.fn();
  return el;
}

async function mountBar(sel = selection(), comments: PeekCommentsContext | null = ctx()) {
  await act(async () => {
    root.render(
      createElement(
        NarrowBarSlotContext.Provider,
        { value: slot },
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(
            DiffSourceProvider,
            { readOnly: false, commit: null } as never,
            createElement(CardSelectionBar, { sessionId: 1, selection: sel, chain: CHAIN, comments, hostPath: HOST, hostRows: HOST_ROWS, gridRef, scrollElRef: paneRef, scrollToPeek: scrollProp }),
          ),
        ),
      ),
    );
  });
  for (let i = 0; i < 5; i++) await wait(0);
}
const bars = () => slot.querySelectorAll<HTMLElement>('[data-narrow-selection-bar]');
const commentButton = () => slot.querySelector<HTMLButtonElement>('[data-narrow-selection-bar] button')!;
const draft = () => useAppStore.getState().commentDraft;

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  diffHead = 'h';
  apiGet.mockReset();
  jumpToRow.mockReset();
  scrollToPeek.mockReset();
  scrollProp = scrollToPeek;
  scrollToPeek.mockReturnValue(false);
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: true, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, status: 'modified', added: 2, removed: 1, generated: false, too_large: false, image: null, binary: false, viewed: false, changed_since_viewed: false }];
    if (url.includes('/diff/')) return { rows: ROWS, added: 2, removed: 1, binary: false, too_large: false, head_sha: diffHead, decls: null, decls_unavailable: null } satisfies FileDiff;
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, windowWidth: 400, diffLayout: 'unified', commentDraft: null, lineSelection: null, peeksByPath: new Map() });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  container = document.createElement('div');
  slot = document.createElement('div');
  gridEl = document.createElement('div');
  paneEl = document.createElement('div');
  paneEl.getBoundingClientRect = () => rect(0, 600);
  paneEl.scrollTop = 0;
  gridRef.current = gridEl;
  paneRef.current = paneEl;
  document.body.append(container, slot, paneEl);
  paneEl.appendChild(gridEl);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  slot.remove();
  paneEl.remove();
  useAppStore.setState({ commentDraft: null, lineSelection: null, windowWidth: 1920, diffLayout: 'split' });
});

describe('the bar of a card\'s selection', () => {
  it('draws one bar with the range, also with no card drawn', async () => {
    const sel = selection({ anchorLine: 3, endLine: 5 });
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    expect(bars()).toHaveLength(1);
    expect(bars()[0].textContent).toContain('L3');
    expect(commentButton().disabled).toBe(false);
  });

  it('keeps the end line above the bar when the bar covers it, once', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    drawCard(2, 590, 610); // 10px of it under the pane's bottom edge
    await mountBar(sel);
    await wait(30);
    expect(paneEl.scrollTop).toBe(14); // 10px hidden + 4
  });

  it('does not scroll the pane when the card comes back from the virtual scroll far below the screen', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel); // the card is not drawn: nothing to keep in view
    expect(bars()).toHaveLength(1);
    // The card is drawn again, 820..840 on screen: the bar and the selection are the same, nothing runs.
    drawCard(2, 820, 840);
    await mountBar(sel);
    await wait(30);
    expect(paneEl.scrollTop).toBe(0);
    expect(bars()).toHaveLength(1);
  });

  it('a line cut off by a few px at the bottom becomes fully visible (as in the main diff)', async () => {
    drawCard(2, 612, 632); // 32px under the pane's bottom edge
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    await wait(30);
    expect(paneEl.scrollTop).toBe(36);
  });

  it('× lets go of the selection while the card is not drawn', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    await act(async () => slot.querySelector<HTMLButtonElement>('[data-narrow-selection-bar] button[aria-label]')!.click());
    expect(useAppStore.getState().lineSelection).toBeNull();
  });
});

describe('a selection of a card whose file was read again meanwhile', () => {
  it('goes when the text of the file is not the one it was made on', async () => {
    const sel = selection({ card: { hostPath: HOST, originRow: 0, depth: 0, cardId: peekCardId(CHAIN, 0), rowsSig: 'another-text' } });
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    expect(useAppStore.getState().lineSelection).toBeNull();
  });

  it('stays while the file is still being read', async () => {
    apiGet.mockImplementation(() => new Promise(() => {}));
    const sel = selection({ card: { hostPath: HOST, originRow: 0, depth: 0, cardId: peekCardId(CHAIN, 0), rowsSig: 'another-text' } });
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    expect(useAppStore.getState().lineSelection).toBe(sel);
  });
});

describe('Comment from the bar', () => {
  it('opens the editor in the card at once when its line is in view', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    drawCard(2, 100, 120);
    await mountBar(sel);
    await act(async () => commentButton().click());
    expect(draft()).toMatchObject({ path: PATH, side: 'right', line: 4, card: { hostPath: HOST, originRow: 0, depth: 0 } });
    expect(scrollToPeek).not.toHaveBeenCalled();
    expect(useAppStore.getState().lineSelection).toBeNull();
  });

  it('makes the range of a many-line selection (the "+" of its last line)', async () => {
    const sel = selection({ anchorLine: 3, endLine: 5 });
    useAppStore.setState({ lineSelection: sel });
    drawCard(3, 100, 120);
    await mountBar(sel);
    await act(async () => commentButton().click());
    expect(draft()).toMatchObject({ line: 5, startLine: 3, card: { depth: 0 } });
  });

  it('a card scrolled away: brings the chain in, waits for the line, shows it, then opens', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    let line: HTMLElement | null = null;
    let asked = false;
    scrollToPeek.mockImplementation(() => {
      if (!asked) setTimeout(() => (line = drawCard(2, 100, 120)), 20);
      asked = true;
      return true;
    });
    await act(async () => {
      commentButton().click();
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(scrollToPeek).toHaveBeenCalledWith(0);
    expect((line as HTMLElement | null)?.scrollIntoView).toHaveBeenCalled();
    expect(draft()).toMatchObject({ line: 4, card: { depth: 0 } });
  });

  it('a file that is asleep: the same jump as the diff\'s own selection (to the host\'s origin row), then the chain', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    scrollToPeek.mockReturnValue(false);
    jumpToRow.mockImplementation(async () => {
      scrollToPeek.mockReturnValue(true);
      drawCard(2, 100, 120);
    });
    await act(async () => {
      commentButton().click();
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(jumpToRow).toHaveBeenCalledWith(HOST, 'right', 7);
    expect(draft()).toMatchObject({ line: 4, card: { depth: 0 } });
  });

  it('uses the scroll function it is given later, not the one of the press (the file woke up while it waited)', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    const later = vi.fn<(originRow: number) => boolean>(() => {
      drawCard(2, 100, 120);
      return true;
    });
    jumpToRow.mockImplementation(async () => {
      scrollProp = later;
      await mountBar(sel);
    });
    await act(async () => {
      commentButton().click();
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(scrollToPeek).toHaveBeenCalled();
    expect(later).toHaveBeenCalledWith(0);
    expect(draft()).toMatchObject({ line: 4, card: { depth: 0 } });
  });

  it('gives up, opening nothing, when the selection changed while it waited', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    scrollToPeek.mockImplementation(() => {
      useAppStore.getState().clearLineSelection();
      return true;
    });
    await act(async () => {
      commentButton().click();
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(draft()).toBeNull();
  });

  it('gives up, opening nothing, when the card never comes back', async () => {
    const sel = selection();
    useAppStore.setState({ lineSelection: sel });
    await mountBar(sel);
    scrollToPeek.mockReturnValue(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = Date.now();
    vi.setSystemTime(now);
    const spy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      now += 1000;
      vi.setSystemTime(now);
      cb(0);
      return 0;
    });
    await act(async () => {
      commentButton().click();
      await new Promise((r) => setTimeout(r, 20));
    });
    spy.mockRestore();
    vi.useRealTimers();
    expect(draft()).toBeNull();
  });
});

describe('when a comment cannot be written', () => {
  const blockedWith = async (comments: PeekCommentsContext, sel = selection()) => {
    useAppStore.setState({ lineSelection: sel });
    drawCard(2, 100, 120);
    await mountBar(sel, comments);
    expect(bars()).toHaveLength(1);
    return commentButton();
  };

  it('a held head: Comment is off, saying so', async () => {
    const button = await blockedWith(ctx({ commentsHeld: true }));
    expect(button.disabled).toBe(true);
    expect(bars()[0].textContent).toContain('Waiting for GitHub to catch up');
  });

  it('a failing threads read: Comment is off', async () => {
    const button = await blockedWith(ctx({ threadsFailed: true }));
    expect(button.disabled).toBe(true);
  });

  it('the card\'s diff is of another head than the session\'s: Comment is off, as the "+" is withheld', async () => {
    diffHead = 'old';
    const button = await blockedWith(ctx());
    expect(button.disabled).toBe(true);
    expect(bars()[0].textContent).toContain('This diff is not of the latest head');
    await act(async () => button.click());
    expect(draft()).toBeNull();
  });

  it('a line that takes no comment (a base-side context line): Comment is off, saying so', async () => {
    // Card row 0 is a context line: its base line 1 cannot take a comment.
    const button = await blockedWith(ctx(), selection({ side: 'left', anchorLine: 1, endLine: 1 }));
    expect(button.disabled).toBe(true);
    expect(bars()[0].textContent).toContain('This line cannot take a comment');
  });
});
