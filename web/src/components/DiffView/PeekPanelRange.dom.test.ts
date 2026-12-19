// @vitest-environment happy-dom
//
// Ranges and line-number selections inside a peek card (Issue #1572, docs/design.md §10 "範囲と Suggest change"): the "+" drag
// and the line-number press are the diff's own gestures (`useRangeGestures`) with a card's lines as the rows — the end moves only
// to lines the same card draws, the selection belongs to that card, and the narrow screen's bar comments inside it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { resetNarrowUsesMouseForTest } from '../../lib/isNarrowScreen';
import { useClearLineSelectionOnEscape } from '../../lib/lineSelectionEscape';
import { resetReviewOnlyForTest } from '../../lib/reviewOnly';
import type { DeclRef, DiffRow, FileDiff } from '../../api/types';
import type { PeekChain } from '../../lib/peekChain';
import type { PeekCommentsContext } from '../../lib/peekComments';
import { peekCardId } from '../../lib/peekChain';
import { rawRowsSignature } from '../../lib/rowsSignature';
import { useAppStore } from '../../store';
import type { LineCommentDraft } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SearchProvider } from '../Search/SearchContext';
import { NarrowBarSlotContext } from './narrowBarSlot';
import { PeekPanel } from './PeekPanel';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));
vi.mock('../../lib/useJumpToRow', () => ({ useJumpToRow: () => vi.fn(async () => undefined) }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'src/big.ts';
const HOST = 'src/a.ts';
const STATUS = { enabled: true, languages: { typescript: { enabled: true, state: 'ready', reason: null, extensions: ['ts'] } } };
const decl = (over: Partial<DeclRef> = {}): DeclRef => ({
  path: PATH,
  key: 'func:a',
  name: 'a',
  kind: 'func',
  start_line: 2,
  end_line: 6,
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
  ...over,
});

// The card (declaration lines 2-5) draws the file rows 1-4:
//   card 0: context  left 1 / right 2    card 1: modified left 2 / right 3
//   card 2: modified left 3 / right 4    card 3: context  left 4 / right 5
//   card 4: added    left -  / right 6   (no base line: nothing to press on the left)
// The file row 0 (added line 1) and a removed row 5 (left 5) are the file's, not the card's.
const FILE_ROWS: DiffRow[] = [
  { kind: 'added', left: null, right: { number: 1, text: 'import x;' } },
  { kind: 'context', left: { number: 1, text: 'fn a() {' }, right: { number: 2, text: 'fn a() {' } },
  { kind: 'modified', left: { number: 2, text: '  old(x);' }, right: { number: 3, text: '  call(x);' } },
  { kind: 'modified', left: { number: 3, text: '  more();' }, right: { number: 4, text: '  more(y);' } },
  { kind: 'context', left: { number: 4, text: '}' }, right: { number: 5, text: '}' } },
  { kind: 'added', left: null, right: { number: 6, text: 'tail();' } },
];
const diff = (): FileDiff => ({ rows: diffRows, added: 2, removed: 1, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null });
/** The diff's scroll pane the cards scroll while a drag runs (`PeekCommentsContext.scrollElRef`): its box is 0..600 on screen. */
const pane = { current: null as HTMLElement | null };
const ctx = (over: Partial<PeekCommentsContext> = {}): PeekCommentsContext => ({
  scrollElRef: pane,
  headerHeight: 40,
  isPullRequest: true,
  commentsHeld: false,
  questionsOffered: true,
  sessionHeadSha: 'h',
  threads: { head_sha: 'h', threads: [] } as never,
  threadsFailed: false,
  ...over,
});

let container: HTMLDivElement;
let slot: HTMLDivElement;
let root: Root;
let qc: QueryClient;
/** What `document.elementsFromPoint` answers: the stack under the pointer. */
let under: Element[] = [];
/** The rows the mocked diff answers with (a big one for the window). */
let diffRows: DiffRow[] = FILE_ROWS;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const baseProps = {
  sessionId: 1,
  theme: 'dark',
  onOpenNested: vi.fn(),
  onCloseAt: vi.fn(),
  onExpandWindow: vi.fn(),
  onBodyChanged: vi.fn(),
  applyCloseAt: vi.fn(),
  hostPath: HOST,
  originRow: 0,
  originDeclKey: null,
  onBeforeViewedToggle: vi.fn(),
};

function EscHandler() {
  useClearLineSelectionOnEscape();
  return null;
}

async function mountPeek(chain: PeekChain, comments: PeekCommentsContext | null = ctx(), { grid = false, hostPath = HOST }: { grid?: boolean; hostPath?: string } = {}) {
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
            createElement(
              SearchProvider,
              { sessionId: 1 } as never,
              createElement(EscHandler),
              createElement('div', grid ? { 'data-diff-grid': '' } : {}, createElement(PeekPanel, { ...baseProps, hostPath, chain, depth: 0, comments } as never)),
            ),
          ),
        ),
      ),
    );
  });
  for (let i = 0; i < 5; i++) await wait(0);
}

const ROOT = (): PeekChain => [{ decl: decl(), fromLocalIndex: null }];
const NESTED = (): PeekChain => [
  { decl: decl(), fromLocalIndex: null },
  { decl: decl({ key: 'func:b', start_line: 4, end_line: 5 }), fromLocalIndex: 1 },
];

/** The line `i` of the card at `depth` (its own, never a nested card's). */
function line(i: number, depth = 0): HTMLElement {
  const body = container.querySelector(`[data-depth="${depth}"] > [data-peek-body]`)!;
  for (const wrapper of [...body.children]) {
    for (const el of [...wrapper.children]) {
      if ((el as HTMLElement).dataset?.peekLineRow === String(i)) return el as HTMLElement;
    }
  }
  throw new Error(`no line ${i} at depth ${depth}`);
}
/** The number cells of a line in order: Split has left then right, Unified (narrow) one. */
function numCells(el: HTMLElement): HTMLElement[] {
  return [...el.children].filter((c) => /(^|\s|_)num(_|\s|$)/.test(c.className)) as HTMLElement[];
}
const numCell = (i: number, side: 'left' | 'right', depth = 0) => numCells(line(i, depth))[side === 'left' ? 0 : 1]!;
const plusOf = (cell: HTMLElement) => cell.querySelector<HTMLElement>('button')!;
const tinted = (depth = 0) =>
  [...container.querySelectorAll(`[data-depth="${depth}"] > [data-peek-body] > div > [data-peek-line-row]`)]
    .filter((l) => numCells(l as HTMLElement).some((c) => /numRange/.test(c.className)))
    .map((l) => Number((l as HTMLElement).dataset.peekLineRow));

function fire(target: EventTarget, type: string, init: { x?: number; y?: number; buttons?: number; shift?: boolean; id?: number } = {}) {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: init.buttons ?? (type === 'pointerup' ? 0 : 1), clientX: init.x ?? 20, clientY: init.y ?? 20, shiftKey: init.shift ?? false });
  Object.defineProperties(e, { isPrimary: { value: true }, pointerId: { value: init.id ?? 1 } });
  act(() => {
    target.dispatchEvent(e);
  });
}
/** A press on `from`, a move over `over` (what is under the pointer there), a release. */
function drag(from: HTMLElement, over: Element[], { shift = false, esc = false } = {}) {
  fire(from, 'pointerdown', { shift });
  under = over;
  fire(document, 'pointermove', { x: 20, y: 60 });
  if (esc) act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  fire(document, 'pointerup', { x: 20, y: 60 });
}
const draft = () => useAppStore.getState().commentDraft as LineCommentDraft | null;
const selection = () => useAppStore.getState().lineSelection;

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  if (!document.elementsFromPoint) document.elementsFromPoint = () => [];
  vi.spyOn(document, 'elementsFromPoint').mockImplementation(() => under);
  under = [];
  diffRows = FILE_ROWS;
  pane.current = document.createElement('div');
  document.body.appendChild(pane.current);
  pane.current.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) });
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: true, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, status: 'modified', added: 2, removed: 1, generated: false, too_large: false, image: null, binary: false, viewed: false, changed_since_viewed: false }];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/call-marks')) return { state: 'ready', head_sha: 'h', marks: [] };
    if (url.includes('/diff/')) return diff();
    return {};
  });
  useAppStore.setState({ showWhitespace: false, selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split', windowWidth: 1920, hideComments: false, commentDraft: null, cardTabs: {}, lineSelection: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.lspStatus(1), STATUS);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  slot = document.createElement('div');
  document.body.appendChild(slot);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  slot.remove();
  pane.current?.remove();
  useAppStore.setState({ commentDraft: null, lineSelection: null, diffLayout: 'split', windowWidth: 1920 });
});

describe('the "+" drag in a card', () => {
  it('opens a range draft owned by the card, ending where it let go', async () => {
    await mountPeek(ROOT());
    drag(plusOf(numCell(1, 'right')), [line(3)]);
    expect(draft()).toMatchObject({ side: 'right', line: 5, startLine: 3, path: PATH, card: { hostPath: HOST, originRow: 0, depth: 0 } });
    expect(container.querySelectorAll('[data-peek-body] textarea')).toHaveLength(1);
  });

  it('drags up too: the range is the same, ending at the lower line', async () => {
    await mountPeek(ROOT());
    drag(plusOf(numCell(3, 'right')), [line(1)]);
    expect(draft()).toMatchObject({ side: 'right', line: 5, startLine: 3 });
  });

  it('drags the other side: the base lines, the whole range by line numbers', async () => {
    await mountPeek(ROOT());
    drag(plusOf(numCell(1, 'left')), [line(2)]);
    // Left numbers of two modified rows (a context row takes no base "+").
    expect(draft()).toMatchObject({ side: 'left', line: 3, startLine: 2 });
  });

  it('a release back on the pressed line is the single-line click path', async () => {
    await mountPeek(ROOT());
    drag(plusOf(numCell(1, 'right')), [line(1)]);
    expect(draft()).toMatchObject({ line: 3, startLine: null, card: { depth: 0 } });
  });

  it('stays at the previous end over a nested card\'s line, or the diff\'s own row', async () => {
    await mountPeek(NESTED());
    const nestedLine = line(0, 1);
    const stray = document.createElement('div');
    stray.setAttribute('data-row', '9');
    document.body.appendChild(stray);
    for (const over of [[nestedLine], [stray]]) {
      useAppStore.setState({ commentDraft: null });
      drag(plusOf(numCell(1, 'right')), over);
      expect(draft()).toMatchObject({ line: 3, startLine: null });
    }
    // Moved to a line of its own first, then over a nested card's line: it keeps that line.
    useAppStore.setState({ commentDraft: null });
    fire(plusOf(numCell(1, 'right')), 'pointerdown');
    under = [line(2)];
    fire(document, 'pointermove', { y: 40 });
    under = [nestedLine];
    fire(document, 'pointermove', { y: 60 });
    fire(document, 'pointerup', { y: 60 });
    expect(draft()).toMatchObject({ line: 4, startLine: 3 });
    stray.remove();
  });

  it('stays at the previous end over a real comment bundle under a line', async () => {
    const info = { head_sha: 'h', threads: [{ id: 'T', path: PATH, subject: 'line', side: 'right', line: 4, start_line: null, original_line: 4, outdated: false, resolved: false, resolved_by: null, can_resolve: true, comments: [{ id: 'T-c', author: { login: 'mika', avatar_url: '', bot: false }, created_at: '2026-10-01T00:00:00Z', body: 'remark', body_rendered: { segments: [{ type: 'html', html: '<p>remark</p>' }] }, pending: false, published_at: null, review_id: null, url: 'https://x/y', mine: false }] }] };
    await mountPeek(ROOT(), ctx({ threads: info as never }));
    const bundle = container.querySelector<HTMLElement>('[data-thread-id="T"]')!;
    expect(bundle).not.toBeNull();
    drag(plusOf(numCell(1, 'right')), [bundle]);
    expect(draft()).toMatchObject({ line: 3, startLine: null });
  });

  it('stays at the previous end over a real window band', async () => {
    diffRows = Array.from({ length: 400 }, (_, k): DiffRow => ({ kind: 'context', left: { number: k + 1, text: `l${k + 1}` }, right: { number: k + 1, text: `l${k + 1}` } }));
    diffRows[299] = { kind: 'added', left: null, right: { number: 300, text: 'new' } };
    await mountPeek([{ decl: decl({ start_line: 1, end_line: 400, resolved_line: 300 }), fromLocalIndex: null }]);
    const band = container.querySelector<HTMLElement>('[data-peek-window-band="above"]')!;
    expect(band).not.toBeNull();
    drag(plusOf(numCell(299, 'right')), [band]);
    expect(draft()).toMatchObject({ line: 300, startLine: null });
  });

  it('Esc drops the drag: nothing opens', async () => {
    await mountPeek(ROOT());
    drag(plusOf(numCell(1, 'right')), [line(3)], { esc: true });
    expect(draft()).toBeNull();
  });

  it('a press that does not move is left to the click (the plain "+")', async () => {
    await mountPeek(ROOT());
    const plus = plusOf(numCell(1, 'right'));
    fire(plus, 'pointerdown');
    fire(document, 'pointerup', { x: 21, y: 21 });
    await act(async () => plus.click());
    expect(draft()).toMatchObject({ line: 3, startLine: null, card: { depth: 0 } });
  });

  it('lights this card\'s number cells and the drag line while it runs, and no other part', async () => {
    await mountPeek(NESTED());
    fire(plusOf(numCell(0, 'right')), 'pointerdown');
    under = [line(2)];
    fire(document, 'pointermove', { y: 60 });
    expect(tinted(0)).toEqual([0, 1, 2]);
    expect(tinted(1)).toEqual([]);
    expect(numCell(0, 'right').className).toMatch(/dragLine/);
    fire(document, 'pointerup', { y: 60 });
    expect(tinted(1)).toEqual([]);
  });

  it('lights the range of the card\'s new draft, also when its start line is not drawn', async () => {
    await mountPeek(ROOT());
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 4, { startLine: 1, mode: 'comment', card: { hostPath: HOST, originRow: 0, depth: 0, cardId: peekCardId(ROOT(), 0), rowsSig: rawRowsSignature(FILE_ROWS) } }));
    await wait(0);
    // Line 1 is above the declaration: the rows it does have are lit.
    expect(tinted()).toEqual([0, 1, 2]);
  });
});

describe('a drag scrolling the pane (the diff\'s own auto-scroll, limited to the card)', () => {
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: 800, width: 800, height: bottom - top, x: 0, y: top, toJSON: () => ({}) });
  /** The card's box on screen, and its header's height (what `topInset` adds to the file header's 40px). */
  function place(body: [number, number], header = 24) {
    const bodyEl = container.querySelector<HTMLElement>('[data-depth="0"] > [data-peek-body]')!;
    bodyEl.getBoundingClientRect = () => rect(body[0], body[1]) as DOMRect;
    container.querySelector<HTMLElement>('[data-depth="0"] > [data-peek-header]')!.getBoundingClientRect = () => rect(0, header) as DOMRect;
  }
  const tick = () => act(async () => void (await new Promise((r) => setTimeout(r, 60))));

  it('scrolls down near the pane\'s bottom edge while the card goes on below it, and stops at the card\'s bottom', async () => {
    await mountPeek(ROOT());
    place([100, 900]);
    pane.current!.scrollTop = 0;
    fire(plusOf(numCell(1, 'right')), 'pointerdown');
    under = [line(2)];
    fire(document, 'pointermove', { y: 595 });
    await tick();
    expect(pane.current!.scrollTop).toBeGreaterThan(0);
    // The card's bottom is inside the pane now: nothing of it lies further down.
    place([100, 500]);
    const stopped = pane.current!.scrollTop;
    await tick();
    expect(pane.current!.scrollTop).toBe(stopped);
    fire(document, 'pointerup', { y: 595 });
  });

  it('scrolls up near the top edge, and stops once the card\'s top is under the file header and its own header (40 + 24)', async () => {
    await mountPeek(ROOT());
    place([50, 900]);
    pane.current!.scrollTop = 500;
    fire(plusOf(numCell(1, 'right')), 'pointerdown');
    under = [line(0)];
    fire(document, 'pointermove', { y: 5 });
    await tick();
    expect(pane.current!.scrollTop).toBeLessThan(500);
    // At 70 the card's top is below 40 + 24: all of it is in view.
    place([70, 900]);
    const stopped = pane.current!.scrollTop;
    await tick();
    expect(pane.current!.scrollTop).toBe(stopped);
    fire(document, 'pointerup', { y: 5 });
  });

  it('does not scroll at all without the diff\'s pane (a card outside the grid)', async () => {
    await mountPeek(ROOT(), ctx({ scrollElRef: undefined }));
    place([100, 900]);
    pane.current!.scrollTop = 0;
    fire(plusOf(numCell(1, 'right')), 'pointerdown');
    fire(document, 'pointermove', { y: 595 });
    await tick();
    expect(pane.current!.scrollTop).toBe(0);
    fire(document, 'pointerup', { y: 595 });
  });

  it('marks the grid while a drag runs, so no hover "+" shows anywhere in it, and takes the mark off after', async () => {
    await mountPeek(ROOT(), ctx(), { grid: true });
    const grid = container.querySelector('[data-diff-grid]')!;
    fire(plusOf(numCell(1, 'right')), 'pointerdown');
    under = [line(2)];
    fire(document, 'pointermove', { y: 60 });
    expect(grid.hasAttribute('data-card-range-drag')).toBe(true);
    fire(document, 'pointerup', { y: 60 });
    expect(grid.hasAttribute('data-card-range-drag')).toBe(false);
  });
});

describe('selecting line numbers in a card', () => {
  it('a click selects the line, as the card\'s; Shift+click widens from the anchor', async () => {
    await mountPeek(ROOT());
    drag(numCell(1, 'right'), [line(1)]);
    expect(selection()).toMatchObject({ path: PATH, side: 'right', anchorLine: 3, endLine: 3, card: { hostPath: HOST, originRow: 0, depth: 0 } });
    expect(tinted()).toEqual([1]);
    drag(numCell(3, 'right'), [line(3)], { shift: true });
    expect(selection()).toMatchObject({ anchorLine: 3, endLine: 5 });
    expect(tinted()).toEqual([1, 2, 3]);
  });

  it('a drag selects the lines it covers', async () => {
    await mountPeek(ROOT());
    drag(numCell(0, 'right'), [line(2)]);
    expect(selection()).toMatchObject({ side: 'right', anchorLine: 2, endLine: 4, card: { depth: 0 } });
  });

  it('Shift+click does not widen the diff\'s selection, nor another card\'s', async () => {
    await mountPeek(NESTED());
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 2 }));
    drag(numCell(3, 'right'), [line(3)], { shift: true });
    expect(selection()).toMatchObject({ anchorLine: 5, endLine: 5, card: { depth: 0 } });
    // The nested card: its own place.
    drag(numCell(0, 'right', 1), [line(0, 1)], { shift: true });
    expect(selection()).toMatchObject({ anchorLine: 4, endLine: 4, card: { depth: 1 } });
  });

  it('the diff\'s selection of the same file and side does not light the card, and a card\'s does not light another', async () => {
    await mountPeek(NESTED());
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 3, endLine: 5 }));
    expect(tinted(0)).toEqual([]);
    useAppStore.setState({ lineSelection: null });
    drag(numCell(1, 'right'), [line(1)]);
    expect(tinted(0)).toEqual([1]);
    expect(tinted(1)).toEqual([]);
  });

  it('the "+" of the last line makes the range, spends the selection, and the draft is the card\'s', async () => {
    await mountPeek(ROOT());
    drag(numCell(1, 'right'), [line(3)]);
    expect(selection()).toMatchObject({ anchorLine: 3, endLine: 5 });
    const plus = plusOf(numCell(3, 'right'));
    expect(plus.className).toMatch(/plusDragEnd/);
    await act(async () => plus.click());
    expect(draft()).toMatchObject({ line: 5, startLine: 3, card: { depth: 0 } });
    expect(selection()).toBeNull();
  });

  it('the "+" of any other line is a single line, and keeps nothing of the selection', async () => {
    await mountPeek(ROOT());
    drag(numCell(1, 'right'), [line(3)]);
    await act(async () => plusOf(numCell(0, 'right')).click());
    expect(draft()).toMatchObject({ line: 2, startLine: null, card: { depth: 0 } });
  });

  it('a press with Ctrl/Cmd is not a selection (the peek modifier)', async () => {
    await mountPeek(ROOT());
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 20, clientY: 20 });
    Object.defineProperties(down, { isPrimary: { value: true }, pointerId: { value: 1 } });
    act(() => void numCell(1, 'right').dispatchEvent(down));
    fire(document, 'pointerup');
    expect(selection()).toBeNull();
  });

  it('a press on a side with no line is nothing: no selection, no drag', async () => {
    await mountPeek(ROOT());
    // Card 4 is an added line: its base cell is empty.
    expect(numCell(4, 'left').textContent).toBe('');
    drag(numCell(4, 'left'), [line(4)]);
    expect(selection()).toBeNull();
    expect(tinted()).toEqual([]);
  });

  it('Esc lets go (the app-wide handler, a real keydown, works on a card\'s selection too)', async () => {
    await mountPeek(ROOT());
    drag(numCell(1, 'right'), [line(1)]);
    expect(selection()).not.toBeNull();
    act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(selection()).toBeNull();
    expect(tinted()).toEqual([]);
  });

  it('a press made in one card and released after the card became another place is void (a click and a drag alike)', async () => {
    await mountPeek(ROOT());
    fire(numCell(1, 'right'), 'pointerdown');
    await mountPeek(ROOT(), ctx(), { hostPath: 'src/other.ts' });
    fire(document, 'pointerup');
    expect(selection()).toBeNull();
    fire(plusOf(numCell(1, 'right')), 'pointerdown');
    under = [line(3)];
    fire(document, 'pointermove', { y: 60 });
    await mountPeek(ROOT(), ctx(), { hostPath: HOST });
    fire(document, 'pointerup', { y: 60 });
    expect(draft()).toBeNull();
  });

  it('a selection whose last line the card does not draw (outside the window) is dropped', async () => {
    diffRows = Array.from({ length: 400 }, (_, k): DiffRow => ({ kind: 'context', left: { number: k + 1, text: `l${k + 1}` }, right: { number: k + 1, text: `l${k + 1}` } }));
    const big = [{ decl: decl({ start_line: 1, end_line: 400, resolved_line: 300 }), fromLocalIndex: null }] as PeekChain;
    await mountPeek(big);
    expect(line(299, 0)).toBeDefined();
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 20, endLine: 20, card: { hostPath: HOST, originRow: 0, depth: 0, cardId: peekCardId(big, 0), rowsSig: rawRowsSignature(diffRows) } }));
    await wait(0);
    expect(selection()).toBeNull();
    // A line it does draw stays.
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 300, endLine: 300, card: { hostPath: HOST, originRow: 0, depth: 0, cardId: peekCardId(big, 0), rowsSig: rawRowsSignature(diffRows) } }));
    await wait(0);
    expect(selection()).not.toBeNull();
  });

  it('is dropped when the card reads another text of its file', async () => {
    await mountPeek(ROOT());
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 3, endLine: 3, card: { hostPath: HOST, originRow: 0, depth: 0, cardId: peekCardId(ROOT(), 0), rowsSig: 'an older text' } }));
    await wait(0);
    expect(selection()).toBeNull();
  });

  it('is dropped when its card closes', async () => {
    await mountPeek(ROOT());
    useAppStore.getState().setPeeksForPath(HOST, rawRowsSignature(FILE_ROWS), () => new Map([[0, ROOT()]]));
    drag(numCell(1, 'right'), [line(1)]);
    expect(selection()).not.toBeNull();
    act(() => useAppStore.getState().setPeeksForPath(HOST, rawRowsSignature(FILE_ROWS), () => new Map()));
    expect(selection()).toBeNull();
  });
});

describe('a new draft in a card: Suggest change and the range hint', () => {
  it('offers Suggest change over a range (every line found in the file\'s rows), and the range hint', async () => {
    await mountPeek(ROOT());
    drag(plusOf(numCell(1, 'right')), [line(3)]);
    const suggest = container.querySelector<HTMLButtonElement>('[data-peek-body] button[aria-label="Suggest change"]');
    expect(suggest).not.toBeNull();
    expect(container.textContent).toContain('select line numbers to change the range');
  });

  it('offers none for a base-side range (a base line cannot be applied)', async () => {
    await mountPeek(ROOT());
    drag(plusOf(numCell(1, 'left')), [line(2)]);
    expect(container.querySelector('[data-peek-body] textarea')).not.toBeNull();
    expect(container.querySelector('[data-peek-body] button[aria-label="Suggest change"]')).toBeNull();
  });
});

describe('the narrow screen', () => {
  const narrow = () => useAppStore.setState({ windowWidth: 400, diffLayout: 'unified' });
  const bars = () => slot.querySelectorAll('[data-narrow-selection-bar]');

  it('a tap on a number selects it as the card\'s (the bar is the host file\'s: the card draws none)', async () => {
    narrow();
    await mountPeek(ROOT());
    fire(numCells(line(2))[0]!, 'pointerdown');
    fire(document, 'pointerup', { x: 22, y: 22 });
    expect(selection()).toMatchObject({ path: PATH, side: 'right', anchorLine: 4, endLine: 4, card: { depth: 0, hostPath: HOST } });
    expect(bars()).toHaveLength(0);
    expect(tinted()).toEqual([2]);
  });

  it('a second tap widens, one inside lets go; a finger scroll changes nothing', async () => {
    narrow();
    await mountPeek(ROOT());
    fire(numCells(line(0))[0]!, 'pointerdown');
    fire(document, 'pointerup');
    fire(numCells(line(2))[0]!, 'pointerdown');
    fire(document, 'pointerup');
    expect(selection()).toMatchObject({ anchorLine: 2, endLine: 4 });
    fire(numCells(line(3))[0]!, 'pointerdown');
    fire(document, 'pointerup', { y: 60 });
    expect(selection()).toMatchObject({ anchorLine: 2, endLine: 4 });
    fire(numCells(line(1))[0]!, 'pointerdown');
    fire(document, 'pointerup');
    expect(selection()).toBeNull();
    expect(bars()).toHaveLength(0);
  });

  it('a cancelled touch (the browser took it for a scroll) selects nothing', async () => {
    narrow();
    await mountPeek(ROOT());
    fire(numCells(line(1))[0]!, 'pointerdown');
    fire(document, 'pointercancel');
    expect(selection()).toBeNull();
  });

  it('Unified, one number cell: a `-` line\'s number is the base side, a `+` line\'s the head side', async () => {
    narrow();
    await mountPeek(ROOT());
    const body = container.querySelector('[data-depth="0"] > [data-peek-body]')!;
    const minus = body.querySelector<HTMLElement>('[data-peek-line-base="1"]')!;
    expect(numCells(minus)).toHaveLength(1);
    fire(numCells(minus)[0]!, 'pointerdown');
    fire(document, 'pointerup');
    expect(selection()).toMatchObject({ side: 'left', anchorLine: 2, endLine: 2 });
    useAppStore.setState({ lineSelection: null });
    fire(numCells(line(1))[0]!, 'pointerdown');
    fire(document, 'pointerup');
    expect(selection()).toMatchObject({ side: 'right', anchorLine: 3, endLine: 3 });
  });

  it('a body tap stays the nested peek: mouse down and up on code asks for the definition and selects nothing', async () => {
    narrow();
    (document as unknown as { caretRangeFromPoint: () => Range }).caretRangeFromPoint = () => {
      const walker = document.createTreeWalker(line(1).querySelector('[data-side]')!, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode()!;
      while (node && !node.textContent!.includes('call')) node = walker.nextNode()!;
      const range = document.createRange();
      range.setStart(node, node.textContent!.indexOf('call') + 1);
      range.setEnd(node, node.textContent!.indexOf('call') + 1);
      return range;
    };
    const other = decl({ path: 'src/other.ts', key: 'func:z', start_line: 1, end_line: 3, resolved_line: 1 });
    const prev = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.includes('/lsp/definition') ? { targets: [other] } : prev(url)));
    baseProps.onOpenNested.mockClear();
    await mountPeek(ROOT());
    const text = line(1).querySelector<HTMLElement>('[data-side]')!;
    await act(async () => {
      text.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
      text.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
    });
    for (let i = 0; i < 3; i++) await wait(0);
    expect(apiGet.mock.calls.some(([u]) => u.includes('/lsp/definition'))).toBe(true);
    expect(baseProps.onOpenNested).toHaveBeenCalledTimes(1);
    expect(selection()).toBeNull();
  });

  it('lets a line be chosen while the head is held (the host file\'s bar says why it cannot be commented on)', async () => {
    narrow();
    await mountPeek(ROOT(), ctx({ commentsHeld: true }));
    fire(numCells(line(1))[0]!, 'pointerdown');
    fire(document, 'pointerup');
    expect(selection()).toMatchObject({ card: { depth: 0 } });
  });

  it('offers no line-number selection where a comment cannot be written (not a pull request)', async () => {
    narrow();
    await mountPeek(ROOT(), ctx({ isPullRequest: false, questionsOffered: false }));
    fire(numCells(line(1))[0]!, 'pointerdown');
    fire(document, 'pointerup');
    expect(selection()).toBeNull();
  });
});

describe('without a context (Commits / Develop Changes)', () => {
  it('a card offers no "+" and no selection', async () => {
    await mountPeek(ROOT(), null);
    expect(container.querySelectorAll('[data-peek-body] button[aria-label]')).toHaveLength(0);
    fire(numCell(1, 'right'), 'pointerdown');
    fire(document, 'pointerup');
    expect(selection()).toBeNull();
  });
});

// Issue #1589 (docs/design.md §107): the narrow Review-only page used with a mouse draws the single number column but takes the
// desktop's gestures; a Shift press on a context line widens a LEFT selection of the same card on its base line.
describe('the narrow screen used with a mouse', () => {
  beforeEach(() => {
    resetReviewOnlyForTest(true);
    resetNarrowUsesMouseForTest();
    useAppStore.setState({ windowWidth: 400, diffLayout: 'unified' });
  });
  afterEach(() => {
    resetReviewOnlyForTest();
    resetNarrowUsesMouseForTest();
  });
  const press = (el: HTMLElement, shift = false) => {
    fire(el, 'pointerdown', { shift });
    fire(document, 'pointerup', { x: 20, y: 20 });
  };

  it('widens the card\'s LEFT selection with a Shift press on a context line, and selects its right line without Shift', async () => {
    await mountPeek(ROOT());
    const body = container.querySelector('[data-depth="0"] > [data-peek-body]')!;
    const minus = body.querySelector<HTMLElement>('[data-peek-line-base="1"]')!;
    press(numCells(minus)[0]!);
    expect(selection()).toMatchObject({ side: 'left', anchorLine: 2, endLine: 2, card: { depth: 0 } });
    expect(numCells(line(3))).toHaveLength(1);
    press(numCells(line(3))[0]!, true);
    expect(selection()).toMatchObject({ side: 'left', anchorLine: 2, endLine: 4, card: { depth: 0 } });
    press(numCells(line(3))[0]!);
    expect(selection()).toMatchObject({ side: 'right', anchorLine: 5, endLine: 5 });
  });

  it('does not widen a left selection of the main diff (another card): a Shift press makes a new right line', async () => {
    await mountPeek(ROOT());
    useAppStore.getState().setLineSelection({ path: PATH, side: 'left', anchorLine: 2, endLine: 2 });
    press(numCells(line(3))[0]!, true);
    expect(selection()).toMatchObject({ side: 'right', anchorLine: 5, endLine: 5, card: { depth: 0 } });
  });

  it('keeps a RIGHT selection widening on the right', async () => {
    await mountPeek(ROOT());
    press(numCells(line(0))[0]!);
    press(numCells(line(3))[0]!, true);
    expect(selection()).toMatchObject({ side: 'right', anchorLine: 2, endLine: 5 });
  });
});
