// @vitest-environment happy-dom
//
// Line selection and the selection bar on the narrow screen (docs/design.md §92): a tap on a line number selects, widens or lets go
// (no drag), the bar under the diff comments through the "+"'s own path, and Questions are not drawn. The desktop keeps its drag.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow, QuestionThread } from '../../api/types';
import { narrowUsesMouse, resetNarrowUsesMouseForTest } from '../../lib/isNarrowScreen';
import { tapSelection } from '../../lib/rangeDrag';
import { resetReviewOnlyForTest } from '../../lib/reviewOnly';
import { selectionRangeLabel } from '../../lib/selectionLabel';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { NarrowBarSlotContext } from './narrowBarSlot';
import { SplitDiff } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'src/a.ts';
const ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'removed', left: { number: 2, text: 'gone' }, right: null },
  { kind: 'added', left: null, right: { number: 2, text: 'fresh' } },
  { kind: 'context', left: { number: 3, text: 'b' }, right: { number: 3, text: 'b' } },
  { kind: 'context', left: { number: 4, text: 'c' }, right: { number: 4, text: 'c' } },
];
const QUESTION: QuestionThread = {
  id: 5,
  path: PATH,
  side: 'right',
  line: 2,
  start_line: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  is_current: true,
  created_at: '2026-10-14T06:10:00Z',
  turns: [
    { id: 50, question: 'Why is this here?', answer: 'Because.', answer_html: '<p>Because.</p>', contains_link: false, model: 'opus', status: 'done', error: null, started_at: '2026-10-14T06:10:00Z', finished_at: '2026-10-14T06:10:05Z' },
  ],
};

let container: HTMLDivElement;
let slot: HTMLDivElement;
let root: Root;
let qc: QueryClient;

Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(windowWidth: number, rowsToDraw: DiffRow[] = ROWS, over: Record<string, unknown> = {}) {
  useAppStore.setState({ windowWidth, diffLayout: windowWidth < 800 ? 'unified' : 'split' });
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: rowsToDraw,
    path: PATH,
    scrollElRef: scroll,
    contentRef: content,
    decls: null,
    onToggleDeclViewed: () => undefined,
    isPullRequest: true,
    commentsHeld: false,
    questionsAllowed: true,
    sessionHeadSha: 'h',
    sinceViewedByKey: undefined,
    ...over,
  };
  await act(async () => {
    root.render(
      createElement(
        NarrowBarSlotContext.Provider,
        { value: slot },
        createElement(
          QueryClientProvider,
          { client: qc },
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

/** The number cell of Unified's line showing `text` (the narrow screen has one per line). */
function numCellOf(text: string): HTMLElement {
  const textCell = [...container.querySelectorAll<HTMLElement>('[data-copy-side="unified"]')].find((c) => c.textContent === text)!;
  let cell = textCell.previousElementSibling;
  while (cell && !/\bnum\b|_num_/.test(cell.className)) cell = cell.previousElementSibling;
  return cell as HTMLElement;
}
function press(cell: HTMLElement, { dx = 0, dy = 0, cancel = false, shift = false } = {}) {
  const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20, shiftKey: shift });
  Object.defineProperties(down, { isPrimary: { value: true }, pointerId: { value: 1 } });
  act(() => {
    cell.dispatchEvent(down);
  });
  const end = new MouseEvent(cancel ? 'pointercancel' : 'pointerup', { bubbles: true, button: 0, clientX: 20 + dx, clientY: 20 + dy });
  Object.defineProperties(end, { isPrimary: { value: true }, pointerId: { value: 1 } });
  act(() => {
    document.dispatchEvent(end);
  });
}
const selection = () => useAppStore.getState().lineSelection;
const bar = () => slot.querySelector<HTMLElement>('[data-narrow-selection-bar]');

beforeEach(() => {
  // The jump to a line reads the diff through the real fetch otherwise.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') {
      return { id: 1, kind: { type: 'pull_request', number: 7 }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    }
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), hideComments: false, commentDraft: null, cardTabs: {}, lineSelection: null });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request', number: 7 }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', last_review_at: null, poll_interval_secs: 0, threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [QUESTION] });
  container = document.createElement('div');
  slot = document.createElement('div');
  document.body.append(container, slot);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  slot.remove();
  useAppStore.setState({ commentDraft: null, lineSelection: null, windowWidth: 1920 });
});

describe('tapSelection (pure)', () => {
  const sel = { path: PATH, side: 'right', anchorLine: 3, endLine: 3 } as const;
  it('selects the line alone without a selection, or on another file or side', () => {
    expect(tapSelection(null, PATH, 'right', 4)).toEqual({ path: PATH, side: 'right', anchorLine: 4, endLine: 4 });
    expect(tapSelection(sel, 'other.ts', 'right', 4)).toEqual({ path: 'other.ts', side: 'right', anchorLine: 4, endLine: 4 });
    expect(tapSelection(sel, PATH, 'left', 4)).toEqual({ path: PATH, side: 'left', anchorLine: 4, endLine: 4 });
  });
  it('widens from the anchor on a line outside the range, and lets go on one inside', () => {
    expect(tapSelection(sel, PATH, 'right', 6)).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 6 });
    expect(tapSelection({ ...sel, endLine: 6 }, PATH, 'right', 1)).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 1 });
    expect(tapSelection({ ...sel, endLine: 6 }, PATH, 'right', 5)).toBeNull();
    expect(tapSelection(sel, PATH, 'right', 3)).toBeNull();
  });
  it('labels the range, with a minus on the old side', () => {
    expect(selectionRangeLabel({ side: 'right', anchorLine: 12, endLine: 18 })).toBe('L12–L18');
    expect(selectionRangeLabel({ side: 'right', anchorLine: 12, endLine: 12 })).toBe('L12');
    expect(selectionRangeLabel({ side: 'left', anchorLine: 18, endLine: 12 })).toBe('-L12–-L18');
  });
});

describe('the narrow screen', () => {
  it('selects by a tap, widens on another line of the same side, lets go inside the range, and picks again on the other side', async () => {
    await mount(390);
    press(numCellOf('b'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 3 });
    press(numCellOf('c'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 4 });
    press(numCellOf('c'));
    expect(selection()).toBeNull();
    press(numCellOf('b'));
    press(numCellOf('gone')); // a `-` line is the old side: a new one-line selection
    expect(selection()).toEqual({ path: PATH, side: 'left', anchorLine: 2, endLine: 2 });
  });

  it('does not start a drag: a pointer that moved far (a scroll) or was cancelled selects nothing', async () => {
    await mount(390);
    press(numCellOf('b'), { dy: 40 });
    expect(selection()).toBeNull();
    press(numCellOf('b'), { cancel: true });
    expect(selection()).toBeNull();
    expect(document.body.style.cursor).toBe('');
  });

  it('shows the bar with the range while selected, opens the editor with Comment and lets go with the cross', async () => {
    await mount(390);
    expect(bar()).toBeNull();
    press(numCellOf('b'));
    press(numCellOf('c'));
    expect(bar()!.textContent).toContain('L3–L4 selected');
    const buttons = [...bar()!.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.map((b) => b.disabled)).toEqual([false, false]);
    expect(buttons[0]!.dataset.variant).toBe('primary'); // the shared primary Button, like the editor's Comment
    act(() => buttons[0]!.click());
    const draft = useAppStore.getState().commentDraft;
    expect(draft).toMatchObject({ subject: 'line', path: PATH, side: 'right', line: 4, startLine: 3 });
    expect(selection()).toBeNull();
    expect(bar()).toBeNull();
    press(numCellOf('b'));
    act(() => bar()!.querySelectorAll<HTMLButtonElement>('button')[1]!.click());
    expect(selection()).toBeNull();
  });

  it('brings an out-of-view line into view before the editor opens (a jump lands on it), and opens it right away when it is in view', async () => {
    await mount(390);
    press(numCellOf('b'));
    const nonce = useAppStore.getState().selection.nonce;
    const original = HTMLElement.prototype.getBoundingClientRect;
    // The pane shows y 0..100; the selected row is at 500.
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const rect = this.hasAttribute('data-row') ? { top: 500, bottom: 520 } : { top: 0, bottom: 100 };
      return { left: 0, right: 100, width: 100, height: rect.bottom - rect.top, x: 0, y: rect.top, toJSON() {}, ...rect } as DOMRect;
    };
    try {
      await act(async () => {
        bar()!.querySelectorAll<HTMLButtonElement>('button')[0]!.click();
      });
      await wait(0);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
    expect(useAppStore.getState().selection.nonce).toBeGreaterThan(nonce);
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: PATH, side: 'right', line: 3 });
  });

  it('measures the line of the selected SIDE: a `+` line selected next to its `-` line is the one looked at', async () => {
    const MODIFIED: DiffRow[] = [
      { kind: 'modified', left: { number: 2, text: 'old two' }, right: { number: 2, text: 'new two' } },
      { kind: 'modified', left: { number: 3, text: 'old three' }, right: { number: 3, text: 'new three' } },
    ];
    await mount(390, MODIFIED);
    press(numCellOf('new two'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 2, endLine: 2 });
    const nonce = useAppStore.getState().selection.nonce;
    const original = HTMLElement.prototype.getBoundingClientRect;
    // The pane shows y 0..100. The `-` line (data-row-base) comes first in the DOM and is far below; the `+` line (data-row) is in view.
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const rect = this.hasAttribute('data-row-base') ? { top: 500, bottom: 520 } : this.hasAttribute('data-row') ? { top: 10, bottom: 30 } : { top: 0, bottom: 100 };
      return { left: 0, right: 100, width: 100, height: rect.bottom - rect.top, x: 0, y: rect.top, toJSON() {}, ...rect } as DOMRect;
    };
    try {
      await act(async () => {
        bar()!.querySelectorAll<HTMLButtonElement>('button')[0]!.click();
      });
      await wait(0);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
    expect(useAppStore.getState().selection.nonce).toBe(nonce); // no jump: the `+` line is in view
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: PATH, side: 'right', line: 2 });
  });

  it('opens the editor without a jump when the line is in view', async () => {
    await mount(390);
    press(numCellOf('b'));
    const nonce = useAppStore.getState().selection.nonce;
    await act(async () => {
      bar()!.querySelectorAll<HTMLButtonElement>('button')[0]!.click();
    });
    expect(useAppStore.getState().selection.nonce).toBe(nonce);
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: PATH, line: 3 });
  });

  it('leaves no document listener behind when it goes away between press and release', async () => {
    await mount(390);
    const cell = numCellOf('b');
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20 });
    Object.defineProperties(down, { isPrimary: { value: true }, pointerId: { value: 1 } });
    act(() => {
      cell.dispatchEvent(down);
    });
    act(() => root.unmount());
    const up = new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 20, clientY: 20 });
    Object.defineProperty(up, 'pointerId', { value: 1 });
    document.dispatchEvent(up);
    expect(selection()).toBeNull();
    root = createRoot(container);
  });

  it('lets a line be chosen while the head is held, and says why it cannot be commented on', async () => {
    await mount(390, ROWS, { commentsHeld: true });
    press(numCellOf('b'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 3 });
    expect(bar()!.textContent).toContain('Waiting for GitHub to catch up');
    expect(bar()!.querySelectorAll<HTMLButtonElement>('button')[0]!.disabled).toBe(true);
  });

  it('marks a `-` selection with a minus', async () => {
    await mount(390);
    press(numCellOf('gone'));
    expect(bar()!.textContent).toContain('-L2 selected');
  });

  it('draws no Question thread', async () => {
    await mount(390);
    expect(container.textContent).not.toContain('Why is this here?');
  });

  it('has the CSS that hides the "+" (the DOM still has the button)', () => {
    const css = readFileSync('src/components/DiffView/SplitDiff.module.css', 'utf8');
    expect(css).toMatch(/:root\[data-narrow\]\) \.plus,[\s\S]*display: none !important/);
  });
});

describe('the narrow Review-only page used with a mouse (docs/design.md §107)', () => {
  beforeEach(() => {
    resetReviewOnlyForTest(true);
    resetNarrowUsesMouseForTest();
  });
  afterEach(() => {
    resetReviewOnlyForTest();
    resetNarrowUsesMouseForTest();
  });

  it('chooses line numbers the desktop way and draws no bar', async () => {
    await mount(390);
    expect(narrowUsesMouse()).toBe(true);
    press(numCellOf('b'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 3 });
    // Not the tap's widening: a plain click on another line picks that line alone (Shift+click widens, as on the desktop).
    press(numCellOf('c'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 4, endLine: 4 });
    expect(bar()).toBeNull();
    // Shift+click widens from the anchor, as on the desktop.
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20, shiftKey: true });
    Object.defineProperties(down, { isPrimary: { value: true }, pointerId: { value: 1 } });
    act(() => {
      numCellOf('b').dispatchEvent(down);
    });
    const up = new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 20, clientY: 20 });
    Object.defineProperties(up, { isPrimary: { value: true }, pointerId: { value: 1 } });
    act(() => {
      document.dispatchEvent(up);
    });
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 4, endLine: 3 });
    expect(bar()).toBeNull();
  });

  // Issue #1589: the single number column wires a context line's number to the RIGHT side only; a Shift press on it widens a LEFT
  // selection as the base number does on the desktop's two columns.
  it('widens a LEFT selection with a Shift press on a context line (the base line), and selects the right line without Shift', async () => {
    await mount(390);
    press(numCellOf('gone'));
    expect(selection()).toEqual({ path: PATH, side: 'left', anchorLine: 2, endLine: 2 });
    press(numCellOf('b'), { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'left', anchorLine: 2, endLine: 3 });
    // A new left selection, then Shift on a context line two rows down: widens to its base line.
    press(numCellOf('gone'));
    press(numCellOf('c'), { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'left', anchorLine: 2, endLine: 4 });
    // Without Shift the press selects the RIGHT line, as before.
    press(numCellOf('b'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 3 });
  });

  it('keeps Shift on a context line widening a RIGHT selection on the right, and with no selection selects the right line', async () => {
    await mount(390);
    press(numCellOf('b'), { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 3 });
    press(numCellOf('c'), { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 4 });
  });

  it('widens with a Shift press on an indent-only (whitespace) row, drawn as one line', async () => {
    const WS: DiffRow[] = [
      { kind: 'removed', left: { number: 2, text: 'gone' }, right: null },
      { kind: 'whitespace', left: { number: 3, text: 'x' }, right: { number: 7, text: '  x' } },
    ];
    await mount(390, WS);
    press(numCellOf('gone'));
    const wsNum = container.querySelector<HTMLElement>('[data-row="1"]')!.querySelector<HTMLElement>('[class*="num"]')!;
    press(wsNum, { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'left', anchorLine: 2, endLine: 3 });
  });

  it('does not switch to the base side on a since-viewed line (its base text is the Viewed-time one): a new right line, as on the desktop', async () => {
    const SV: DiffRow[] = ROWS.map((r, i) => (i === 4 ? { kind: 'modified', left: { number: 4, text: 'c0' }, right: { number: 4, text: 'cc' } } : r));
    await mount(390, ROWS, { sinceViewedFile: { rows: SV, base_changed_lines: 0 }, isPullRequest: true });
    expect(container.querySelector('[data-row-kind="since-viewed-header"]')).not.toBeNull();
    act(() => useAppStore.getState().setLineSelection({ path: PATH, side: 'left', anchorLine: 2, endLine: 2 }));
    press(numCellOf('cc'), { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 4, endLine: 4 });
  });

  it('does not widen the left selection of another file', async () => {
    await mount(390);
    useAppStore.getState().setLineSelection({ path: 'other.ts', side: 'left', anchorLine: 2, endLine: 2 });
    press(numCellOf('b'), { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 3 });
  });

  it('follows the held head like the desktop: no line can be chosen where no comment can be written', async () => {
    await mount(390, ROWS, { commentsHeld: true, questionsAllowed: false });
    press(numCellOf('b'));
    expect(selection()).toBeNull();
  });

  it('keeps the tap and the bar where the pointer cannot hover', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q }));
    await mount(390);
    // The finger's tap is unchanged (it ignores Shift): a tap on a context line after a left selection is a new right line.
    press(numCellOf('gone'));
    press(numCellOf('b'), { shift: true });
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 3 });
    press(numCellOf('b'));
    press(numCellOf('b'));
    press(numCellOf('c'));
    expect(selection()).toEqual({ path: PATH, side: 'right', anchorLine: 3, endLine: 4 });
    expect(bar()).not.toBeNull();
  });
});

describe('the desktop', () => {
  it('keeps the "+" and the press that starts a drag, draws no bar, and the Question thread', async () => {
    await mount(1600);
    expect(container.querySelectorAll('button[aria-label="Add a comment"]').length).toBeGreaterThan(0);
    expect(container.textContent).toContain('Why is this here?');
    expect(bar()).toBeNull();
    // A press and release on a number is a click: it selects (the drag loop's own), and a drag loop sets the body cursor while it runs.
    const cell = container.querySelector<HTMLElement>('[class*="numRight"]')!;
    const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20 });
    Object.defineProperties(down, { isPrimary: { value: true }, pointerId: { value: 1 } });
    act(() => {
      cell.dispatchEvent(down);
    });
    const up = new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 20, clientY: 20 });
    Object.defineProperties(up, { isPrimary: { value: true }, pointerId: { value: 1 } });
    act(() => {
      document.dispatchEvent(up);
    });
    expect(selection()).not.toBeNull();
    expect(bar()).toBeNull();
  });
});
