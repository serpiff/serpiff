// @vitest-environment happy-dom
//
// A jump from a list outside the diff (`useJumpToRow`) lands on the unit covering the line and
// opens its popover when the unit has a thread, suggestion or Question (#800, docs/design.md §24
// "ジャンプはカードが見える状態で着地する"). The anchor is the raw `'row'` one with the jumped-to
// `line`; a search landing (`'renderedRow'` / `'thread'`, §20 s6) opens nothing. A line in no unit
// (a fence, a table delimiter row, a blank line between blocks) lands on the nearest rendered row
// (`nearestRenderedRow`, #810) and opens nothing, unfolding the run of unchanged rows it may sit in.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, FileDiff, QuestionThread, RenderedBlock, RenderedRow } from '../../api/types';
import { declDomId } from '../../lib/domId';
import { renderedUnitKey } from '../../lib/renderedComments';
import type { ScrollAnchor } from '../../lib/history';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';

vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: async (url: string) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: 'notes.md', collapsed: false, viewed: false }];
    return {};
  },
  apiPut: async () => ({}),
}));

// Records the element each landing aligns to; calls the real implementation otherwise.
const aligned: Array<() => unknown> = [];
vi.mock('../../lib/scrollAlign', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/scrollAlign')>();
  return {
    ...real,
    alignUnderHeader: (...args: Parameters<typeof real.alignUnderHeader>) => {
      aligned.push(args[1]);
      return real.alignUnderHeader(...args);
    },
  };
});

class TestHighlight extends Set<Range> {
  priority = 0;
}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
Object.defineProperty(globalThis, 'CSS', { value: Object.assign({}, CSS, { highlights: new Map() }), configurable: true, writable: true });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { RenderedDiff } = await import('./RenderedDiff');

const PATH = 'notes.md';
const para = (text: string, line: number): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${line}:1-${line}:9">${text}</p>`,
  start_line: line,
  end_line: line,
  units: [{ start_line: line, end_line: line }],
});
// Two rows: the paragraph on line 1 and the one on line 3.
const ROW1: RenderedRow = { base: para('the quick brown fox', 1), head: para('the quick brown dog', 1), status: 'modified', added: 1, removed: 1 };
const ROW3: RenderedRow = { base: para('jumps over', 3), head: para('jumps under', 3), status: 'modified', added: 1, removed: 1 };
// The same paragraph on both sides: drawn once in Unified.
const SAME1: RenderedRow = { base: para('the quick brown fox', 1), head: para('the quick brown fox', 1), status: 'unchanged', added: 0, removed: 0 };
const diffRow = (n: number) => ({ kind: 'modified', left: { number: n, text: 'x' }, right: { number: n, text: 'y' } });
const DIFF = { rows: [diffRow(1), diffRow(3)], added: 2, removed: 2, binary: false } as unknown as FileDiff;

const question: QuestionThread = {
  id: 5,
  path: PATH,
  side: 'right',
  line: 1,
  start_line: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  is_current: true,
  created_at: '2026-10-14T06:10:00Z',
  turns: [
    {
      id: 50,
      question: 'Why this sentence?',
      answer: 'Because.',
      answer_html: '<p>Because.</p>',
      contains_link: false,
      model: 'opus',
      status: 'done',
      error: null,
      started_at: '2026-10-14T06:10:00Z',
      finished_at: '2026-10-14T06:10:05Z',
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount() {
  // The scroll container outlives the file in the app; a parent's ref isn't set yet when this child's layout effect runs.
  const scroll = { current: document.createElement('div') };
  const props = {
    sessionId: 1,
    path: PATH,
    enabled: true,
    isPullRequest: false,
    commentsHeld: false,
    questionsAllowed: true,
    sessionHeadSha: 'h',
    repo: null,
    baseSha: 'm',
    onToggleDeclViewed: () => undefined,
    onStickyUnitChange: () => undefined,
    headerHeight: 0,
    scrollElRef: scroll,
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
            createElement(RenderedDiff, props as never),
          ),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

const jumpTo = (anchor: ScrollAnchor, flash = true) =>
  act(async () => {
    useAppStore.getState().selectDecl(PATH, null, { unfold: true, anchor, flash });
  });
const rowAnchor = (side: 'left' | 'right', line: number): ScrollAnchor => ({ kind: 'row', rowIndex: 0, side, line });
const openKey = () => useAppStore.getState().renderedOpenPopover.get(PATH)?.key ?? null;

beforeEach(() => {
  useAppStore.setState({
    selectedSessionId: 1,
    showDiffSigns: true,
    diffLayout: 'split',
    commentDraft: null,
    hideComments: false,
    cardTabs: {},
    renderedOpenPopover: new Map(),
    landedNonce: null,
    selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 100 },
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [ROW1, ROW3] });
  qc.setQueryData(keys.fileDiff(1, PATH), DIFF);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [question] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

describe('RenderedDiff jump reveal', () => {
  it('opens the popover of the unit covering the line, with its Question (Split)', async () => {
    await mount();
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
    await jumpTo(rowAnchor('right', 1));
    await wait(0);
    expect(openKey()).toBe(renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 }));
    expect(container.querySelector('[data-question-thread-id="5"]')?.textContent).toContain('Why this sentence?');
  });

  it('opens it in Unified through the unit that is drawn (a base-side line of a row drawn once)', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    // Row 0 is the same on both sides (drawn once, as head); the Question is keyed on the right.
    qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [SAME1, ROW3] });
    await mount();
    await jumpTo(rowAnchor('left', 1));
    await wait(0);
    expect(openKey()).toBe(renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 }));
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
  });

  it('opens it once the file mounts after the jump', async () => {
    useAppStore.setState({
      selection: { path: PATH, decl: null, scroll: true, unfold: true, anchor: rowAnchor('right', 1), flash: true, nonce: 101 },
    });
    await mount();
    await wait(0);
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
  });

  it('lands without opening when the unit has nothing', async () => {
    await mount();
    await jumpTo(rowAnchor('right', 3));
    await wait(0);
    expect(openKey()).toBeNull();
    expect(useAppStore.getState().landedNonce).toBe(useAppStore.getState().selection.nonce);
  });

  it('lands without opening when a draft forces another unit open', async () => {
    useAppStore.setState({
      commentDraft: { path: PATH, subject: 'line', sessionId: null, side: 'right', line: 3, text: '', commentId: null, startLine: null, replyToThreadId: null, editThreadId: null, refreshedSinceOpened: false, mode: 'comment', openedNonce: 1 },
    });
    await mount();
    await jumpTo(rowAnchor('right', 1));
    await wait(0);
    expect(openKey()).toBeNull();
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
  });

  it('does not open for a search landing', async () => {
    await mount();
    await jumpTo({ kind: 'renderedRow', rowIndex: 0, side: 'right', start: 0 });
    await wait(0);
    expect(openKey()).toBeNull();
  });

  it('leaves the popover open when the jump follows an outside mousedown (the sidebar row click)', async () => {
    await mount();
    await jumpTo(rowAnchor('right', 1)); // Setup: a manual popover is open, so the outside-mousedown listener is live.
    await wait(0);
    expect(openKey()).not.toBeNull();
    // The real order: the mousedown (closing the old popover) comes first, the async jump after it.
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    await jumpTo(rowAnchor('right', 1));
    await wait(0);
    expect(openKey()).not.toBeNull();
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
  });

  it('does not open for a restored selection (flash off, as setView brings it back)', async () => {
    await mount();
    await jumpTo(rowAnchor('right', 1), false);
    await wait(0);
    expect(openKey()).toBeNull();
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
  });

  it('opens after hideComments is turned off, in the order useJumpToRow does it', async () => {
    useAppStore.setState({ hideComments: true });
    await mount();
    expect(container.querySelector('[data-rendered-mark]')).toBeNull();
    await act(async () => {
      useAppStore.getState().setHideComments(false);
    });
    await jumpTo(rowAnchor('right', 1));
    await wait(0);
    expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
  });

  it('lands on the nearest row and opens nothing for a line in no unit', async () => {
    await mount();
    await jumpTo(rowAnchor('right', 2));
    await wait(0);
    expect(openKey()).toBeNull();
    expect(container.querySelector('[data-question-thread-id]')).toBeNull();
    expect(useAppStore.getState().landedNonce).toBe(useAppStore.getState().selection.nonce);
  });

  it('opens a collapsed run before landing on a line in no unit inside it (a fence)', async () => {
    const same = (line: number): RenderedRow => ({ base: para(`same ${line}`, line), head: para(`same ${line}`, line), status: 'unchanged', added: 0, removed: 0 });
    // Lines 5-6 form one block whose only unit is line 6, so line 5 (the "fence") is in no unit.
    const fenced: RenderedBlock = { type: 'html', html: '<p>fenced</p>', start_line: 5, end_line: 6, units: [{ start_line: 6, end_line: 6 }] };
    const fencedRow: RenderedRow = { base: fenced, head: fenced, status: 'unchanged', added: 0, removed: 0 };
    qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [ROW1, same(3), fencedRow, same(7), same(9)] });
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
    await mount();
    expect(container.querySelector('[data-row-kind="gap"]')).not.toBeNull();
    expect(container.querySelector('[data-row-index="2"]')).toBeNull();
    await jumpTo({ kind: 'row', rowIndex: 0, side: 'right', line: 5 });
    await wait(0);
    await wait(0);
    expect(container.querySelector('[data-row-kind="gap"]')).toBeNull();
    expect(container.querySelector('[data-row-index="2"]')).not.toBeNull();
    expect(openKey()).toBeNull();
    expect(useAppStore.getState().landedNonce).toBe(useAppStore.getState().selection.nonce);
  });

  it('opens a collapsed run of unchanged rows before landing on a row inside it', async () => {
    const same = (line: number): RenderedRow => ({ base: para(`same ${line}`, line), head: para(`same ${line}`, line), status: 'unchanged', added: 0, removed: 0 });
    qc.setQueryData(keys.renderedDiff(1, PATH), { rows: [ROW1, same(3), same(5), same(7), same(9)] });
    // A row with a thread or Question is pinned (never inside a run), so the run holds only empty units.
    qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
    await mount();
    expect(container.querySelector('[data-row-kind="gap"]')).not.toBeNull();
    expect(container.querySelector('[data-row-index="2"]')).toBeNull();
    await jumpTo({ kind: 'row', rowIndex: 0, side: 'right', line: 5 });
    await wait(0);
    await wait(0);
    expect(container.querySelector('[data-row-kind="gap"]')).toBeNull();
    expect(container.querySelector('[data-row-index="2"] [data-unit-index]')).not.toBeNull();
    expect(openKey()).toBeNull();
    expect(useAppStore.getState().landedNonce).toBe(useAppStore.getState().selection.nonce);
  });

  // #815: the landing row sits in a section other than `selection.decl` (or in none, so `decl` is
  // null), and that section is folded or hidden by `h`. Rows: 0 heading A (line 1), 1 body A (2),
  // 2 heading B (4), 3 body B (5), each a modified pair so no run swallows them.
  describe('a folded or hidden section that is not selection.decl (#815)', () => {
    const rows: RenderedRow[] = [1, 2, 4, 5].map((n) => ({
      base: para(`old ${n}`, n),
      head: para(`row ${n}`, n),
      status: 'modified',
      added: 1,
      removed: 1,
    }));
    const section = (key: string, start: number, over: Partial<DeclEntry> = {}): DeclEntry =>
      ({
        key,
        kind: 'section',
        name: key,
        status: 'modified',
        segments: [{ start, end: start + 2 }],
        viewed: false,
        collapsed: false,
        changed_since_viewed: false,
        since_viewed: false,
        name_span: null,
        ...over,
      }) as unknown as DeclEntry;
    const setup = (a: Partial<DeclEntry>, b: Partial<DeclEntry> = {}) => {
      const diff = {
        rows: [1, 2, 4, 5].map(diffRow),
        added: 4,
        removed: 4,
        binary: false,
        decls: [section('A', 0, a), section('B', 2, b)],
      } as unknown as FileDiff;
      qc.setQueryData(keys.fileDiff(1, PATH), diff);
      qc.setQueryData(keys.renderedDiff(1, PATH), { rows });
      qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
      useAppStore.setState({ hideViewed: false, declFolds: new Map() });
      aligned.length = 0;
    };
    const select = (decl: string | null, line: number, unfold: boolean, flash = true) =>
      act(async () => {
        useAppStore.getState().selectDecl(PATH, decl, { unfold, anchor: rowAnchor('right', line), flash });
      });
    const landed = () => useAppStore.getState().landedNonce === useAppStore.getState().selection.nonce;

    it('unfolds the first section when the nearest row (a line before everything) falls on its heading', async () => {
      setup({ collapsed: true, viewed: true });
      await mount();
      expect(container.querySelector('[data-row-index="1"]')).toBeNull();
      // Synthetic: `decl` null, as when the raw line is in no section, though the nearest rendered row is in A.
      await select(null, 0, true);
      await wait(0);
      await wait(0);
      expect(useAppStore.getState().declFolds.get(PATH)?.get('A')).toEqual({ folded: false, against: true });
      expect(container.querySelector('[data-row-index="1"]')).not.toBeNull();
      expect(landed()).toBe(true);
    });

    it('turns hideViewed off, then unfolds, when that section is a Viewed one hidden by h', async () => {
      setup({ collapsed: true, viewed: true });
      useAppStore.setState({ hideViewed: true });
      await mount();
      expect(container.querySelector('[data-row-index="0"]')).toBeNull();
      await select(null, 0, true);
      await wait(0);
      await wait(0);
      expect(useAppStore.getState().hideViewed).toBe(false);
      expect(useAppStore.getState().declFolds.get(PATH)?.get('A')).toEqual({ folded: false, against: true });
      expect(container.querySelector('[data-row-index="1"]')).not.toBeNull();
      expect(landed()).toBe(true);
    });

    it('opens a folded section holding the unit, and its popover, when selection.decl is another section', async () => {
      setup({}, { collapsed: true });
      qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [{ ...question, line: 5 }] });
      await mount();
      expect(container.querySelector('[data-row-index="3"]')).toBeNull();
      // Synthetic: `decl` is A (as the raw row decides) while the landing row is in B.
      await select('A', 5, true);
      await wait(0);
      await wait(0);
      expect(useAppStore.getState().declFolds.get(PATH)?.get('B')).toEqual({ folded: false, against: true });
      expect(container.querySelector('[data-row-index="3"]')).not.toBeNull();
      expect(openKey()).toBe(renderedUnitKey({ rowIndex: 3, side: 'right', unitIndex: 0 }));
      expect(container.querySelector('[data-question-thread-id="5"]')).not.toBeNull();
      expect(landed()).toBe(true);
    });

    it('keeps hideViewed on for a restored selection (unfold kept, flash off)', async () => {
      setup({ collapsed: true, viewed: true });
      useAppStore.setState({ hideViewed: true });
      await mount();
      await select(null, 0, true, false);
      await wait(0);
      await wait(0);
      expect(useAppStore.getState().hideViewed).toBe(true);
      expect(useAppStore.getState().declFolds.get(PATH)?.get('A')).toBeUndefined();
      expect(container.querySelector('[data-row-index="1"]')).toBeNull();
    });

    it('lands on the summary row without opening when unfold is off', async () => {
      setup({}, { collapsed: true });
      await mount();
      await select('A', 5, false);
      await wait(0);
      await wait(0);
      expect(useAppStore.getState().declFolds.get(PATH)?.get('B')).toBeUndefined();
      expect(container.querySelector('[data-row-index="3"]')).toBeNull();
      const summary = document.getElementById(declDomId(PATH, 'B'));
      expect(summary).not.toBeNull();
      expect(aligned.at(-1)?.()).toBe(summary);
      expect(openKey()).toBeNull();
      expect(landed()).toBe(true);
    });
  });
});
