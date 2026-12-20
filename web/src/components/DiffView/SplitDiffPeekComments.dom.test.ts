// @vitest-environment happy-dom
//
// A real `SplitDiff` handing its peek cards the comments context (Issue #1572, docs/design.md §10 "カードの行への
// コメント"): a thread of the card's own file is drawn twice — in the diff and under the card's line — and the
// landing's lookup (`findCommentEl`) takes the diff's. Commits (read-only) hand the cards nothing.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import type { RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REVIEWER, threadComment } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { FoldOverride } from '../../lib/decls';
import type { DeclEntry, DeclRef, DiffRow, FileDiff, LineThread } from '../../api/types';
import { findCommentEl } from '../../lib/commentDom';
import { peekCardId } from '../../lib/peekChain';
import { rawRowsSignature } from '../../lib/rowsSignature';
import { useAppStore } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { SearchProvider } from '../Search/SearchContext';
import { NarrowBarSlotContext } from './narrowBarSlot';
import { SplitDiff } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'src/a.ts';
const ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'added', left: null, right: { number: 2, text: 'fresh' } },
  { kind: 'context', left: { number: 2, text: 'b' }, right: { number: 3, text: 'b' } },
];
const DIFF: FileDiff = { rows: ROWS, added: 1, removed: 0, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
const CARD_DECL: DeclRef = {
  path: PATH,
  key: 'func:a',
  name: 'a',
  kind: 'func',
  start_line: 1,
  end_line: 3,
  in_repo: true,
  in_diff: true,
  status: 'modified',
  viewed: false,
  changed_since_viewed: false,
  is_definition_site: true,
  name_span: null,
  resolved_line: 1,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
};
const THREAD_A: LineThread = {
  id: 'T1',
  path: PATH,
  subject: 'line',
  side: 'right',
  line: 2,
  start_line: null,
  original_line: 2,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [threadComment('T1-c', REVIEWER, 'a remark', '<p>a remark</p>')],
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
/** Where the narrow screen's selection bar is drawn (`DiffView`'s slot under the pane), when a test wants one. */
let barSlot: HTMLElement | null = null;
let scrollPane: RefObject<HTMLDivElement | null> | null = null;

Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

async function mount(readOnly: boolean, decls: DeclEntry[] | null = null, rows: DiffRow[] = ROWS) {
  const scroll = createRef<HTMLDivElement>();
  scrollPane = scroll;
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows,
    path: PATH,
    scrollElRef: scroll,
    contentRef: content,
    decls,
    onToggleDeclViewed: () => undefined,
    isPullRequest: true,
    commentsHeld: false,
    questionsAllowed: false,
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
          { readOnly, commit: readOnly ? 'c'.repeat(40) : null } as never,
          createElement(
            SearchProvider,
            { sessionId: 1 } as never,
            createElement('div', { ref: scroll }, createElement('div', { ref: content }, createElement(NarrowBarSlotContext.Provider, { value: barSlot }, createElement(SplitDiff, props as never)))),
          ),
        ),
      ),
    );
  });
  for (let i = 0; i < 5; i++) await wait(0);
}

beforeEach(() => {
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: true, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    if (url.includes('/lsp/status')) return { enabled: false, languages: {} };
    if (url.includes('/diff/')) return DIFF;
    return {};
  });
  useAppStore.setState({
    selectedSessionId: 1,
    peeksByPath: new Map([[PATH, { version: rawRowsSignature(ROWS), chains: new Map([[0, [{ decl: CARD_DECL, fromLocalIndex: null }] as never]]) }]]),
    diffLayout: 'split',
    windowWidth: 1920,
    hideComments: false,
    commentDraft: null,
    cardTabs: {},
    threadFolds: new Map(),
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [THREAD_A] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  barSlot?.remove();
  barSlot = null;
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ peeksByPath: new Map() });
});

const copies = () => [...container.querySelectorAll('[data-comment-id="T1-c"]')];
const inCard = (el: Element) => el.closest('[data-peek-body]') !== null;

describe('SplitDiff hands the comments to its peek cards', () => {
  it('draws the thread in the diff and again under the card\'s line; findCommentEl takes the diff\'s', async () => {
    await mount(false);
    expect(container.querySelectorAll('[data-peek-line-row]').length).toBeGreaterThan(0);
    const all = copies();
    expect(all.filter(inCard)).toHaveLength(1);
    expect(all.filter((e) => !inCard(e))).toHaveLength(1);
    expect(findCommentEl(container, 'T1-c')).toBe(all.find((e) => !inCard(e)));
  });

  it('hands the cards nothing in a commit (read-only)', async () => {
    await mount(true);
    // The card itself is drawn (its lines read), it just carries no comments.
    expect(container.querySelectorAll('[data-peek-line-row]').length).toBeGreaterThan(0);
    expect(copies().filter(inCard)).toHaveLength(0);
  });
});

describe('a draft started in a card', () => {
  const inCardEditors = () => [...container.querySelectorAll('textarea')].filter(inCard);
  const inDiffEditors = () => [...container.querySelectorAll('textarea')].filter((e) => !inCard(e));
  const cardRef = () => {
    const [chain] = [...useAppStore.getState().peeksByPath.get(PATH)!.chains.values()];
    return { hostPath: PATH, originRow: 0, depth: 0, cardId: peekCardId(chain, 0) };
  };

  it('is edited in the card only, and the diff draws no editor for it', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() }));
    expect(inCardEditors()).toHaveLength(1);
    expect(inDiffEditors()).toHaveLength(0);
  });

  it('moves to the diff, text kept, when the same line is pressed there; and back', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() }));
    await act(async () => useAppStore.getState().setCommentDraftText('typed'));
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, {}));
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed' });
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    expect(inCardEditors()).toHaveLength(0);
    expect(inDiffEditors()).toHaveLength(1);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() }));
    expect(inCardEditors()).toHaveLength(1);
    expect(inDiffEditors()).toHaveLength(0);
    expect(useAppStore.getState().commentDraft?.text).toBe('typed');
  });

  it('the host file unmounting (its chains are cleared) hands the draft, text kept, to the diff', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() }));
    await act(async () => useAppStore.getState().setCommentDraftText('typed'));
    await act(async () => root.render(createElement('div')));
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed' });
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
  });

  it('the card closing hands the draft (with its text) to the diff', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() }));
    await act(async () => useAppStore.getState().setCommentDraftText('typed'));
    await act(async () => useAppStore.getState().setPeeksForPath(PATH, rawRowsSignature(ROWS), () => new Map()));
    expect(inCardEditors()).toHaveLength(0);
    expect(inDiffEditors()).toHaveLength(1);
    expect((inDiffEditors()[0] as HTMLTextAreaElement).value).toBe('typed');
  });

  const unit = (viewed: boolean): DeclEntry[] => [
    { key: 'func:a', kind: 'func', name: 'a', status: 'modified', segments: [{ start: 0, end: 3 }], viewed, collapsed: false, changed_since_viewed: false, since_viewed: false, name_span: null },
  ];

  it('the origin row being hidden (Viewed with `h`) hands the draft back, text kept; folded units are the same', async () => {
    useAppStore.setState({ hideViewed: true });
    useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() });
    useAppStore.getState().setCommentDraftText('typed');
    await mount(false, unit(true));
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', releasedFromCard: true });
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    useAppStore.setState({ hideViewed: false });
  });

  it('an origin row that is still drawn (a viewed unit with `h` off, nothing folded) keeps the draft in its card', async () => {
    useAppStore.setState({ hideViewed: true });
    useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() });
    useAppStore.getState().setCommentDraftText('typed');
    await mount(false, unit(false));
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    expect(inCardEditors()).toHaveLength(1);
    useAppStore.setState({ hideViewed: false });
  });

  it('a unit folded by hand takes the origin row off the screen (a fold beats the pin), so the draft is handed back', async () => {
    useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() });
    useAppStore.getState().setCommentDraftText('typed');
    // The same shape the diff itself writes when the reviewer folds an expanded unit (`lib/decls.ts`'s `FoldOverride`).
    useAppStore.setState({ declFolds: new Map([[PATH, new Map<string, FoldOverride>([['func:a', { folded: true, against: false }]])]]) });
    await mount(false, unit(false));
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', releasedFromCard: true });
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    useAppStore.setState({ declFolds: new Map() });
  });

  it('the "+" of the card and of the diff move one draft back and forth, text kept', async () => {
    await mount(false);
    // The "+" of the line `fresh`, in the card's copy of it or in the diff's own.
    const plusOf = (card: boolean) =>
      [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Add a comment"]')].find(
        (b) => inCard(b) === card && (b.closest('[data-peek-line-row]') ?? b.closest('[data-index]'))?.textContent?.includes('fresh'),
      );
    expect(plusOf(true)).toBeDefined();
    await act(async () => plusOf(true)?.click());
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    await act(async () => useAppStore.getState().setCommentDraftText('typed'));
    expect(plusOf(false)).toBeDefined();
    await act(async () => plusOf(false)?.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', line: 2 });
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    expect(inCardEditors()).toHaveLength(0);
    expect(inDiffEditors()).toHaveLength(1);
    await act(async () => plusOf(true)?.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', line: 2 });
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    expect(inCardEditors()).toHaveLength(1);
    expect(inDiffEditors()).toHaveLength(0);
  });

  it('sending a draft written in a card closes it, and the comment is in the card and in the diff', async () => {
    const sent: unknown[] = [];
    const thread = { ...THREAD_A, id: 'T9', line: 2, comments: [threadComment('T9-c', REVIEWER, 'sent', '<p>sent</p>')] };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/comments')) {
        sent.push(JSON.parse(String(init.body)));
        qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [thread] });
        return { ok: true, status: 200, statusText: 'OK', text: async () => '{}', headers: new Headers() };
      }
      return new Promise(() => {});
    });
    qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
    await mount(false);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, { card: cardRef() }));
    await act(async () => useAppStore.getState().setCommentDraftText('hello'));
    const submit = [...container.querySelectorAll<HTMLButtonElement>('[data-peek-body] button')].find((b) => b.textContent === 'Submit');
    expect(submit).toBeDefined();
    await act(async () => submit?.click());
    for (let i = 0; i < 5; i++) await wait(0);
    expect(sent).toHaveLength(1);
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(container.querySelectorAll('[data-comment-id="T9-c"]').length).toBeGreaterThanOrEqual(2);
  });
});

// docs/design.md §10 "範囲と Suggest change": a card's range and selection are the card's until the card goes.
describe('ranges and selections made in a card', () => {
  const cardRef = () => {
    const [chain] = [...useAppStore.getState().peeksByPath.get(PATH)!.chains.values()];
    return { hostPath: PATH, originRow: 0, depth: 0, cardId: peekCardId(chain, 0) };
  };
  /** The number cells tinted as a range, in the card and in the diff's own rows. */
  const lit = () => {
    const cells = [...container.querySelectorAll<HTMLElement>('[class*="numRange"]')];
    return { card: cells.filter(inCard).length, diff: cells.filter((c) => !inCard(c)).length };
  };

  it('a selection made in a card lights the card\'s lines and none of the diff\'s own rows of the same file and side', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 3, card: cardRef() }));
    expect(lit()).toEqual({ card: 2, diff: 0 });
  });

  it('the diff\'s own selection lights the diff and not the card', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 3 }));
    expect(lit()).toEqual({ card: 0, diff: 2 });
  });

  it('a card selection is dropped, not moved, when the card closes', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 3, card: cardRef() }));
    await act(async () => useAppStore.getState().setPeeksForPath(PATH, rawRowsSignature(ROWS), () => new Map()));
    expect(useAppStore.getState().lineSelection).toBeNull();
    expect(lit()).toEqual({ card: 0, diff: 0 });
  });

  it('a ranged draft of the card is lit in the card, and in the diff once the card closes (text kept)', async () => {
    await mount(false);
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 3, { startLine: 2, mode: 'comment', card: cardRef() }));
    await act(async () => useAppStore.getState().setCommentDraftText('typed'));
    expect(lit()).toEqual({ card: 2, diff: 0 });
    await act(async () => useAppStore.getState().setPeeksForPath(PATH, rawRowsSignature(ROWS), () => new Map()));
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', line: 3, startLine: 2 });
    expect(lit()).toEqual({ card: 0, diff: 2 });
  });
});

describe('the narrow bar of a card\'s selection is the host file\'s', () => {
  const cardRef = () => {
    const [chain] = [...useAppStore.getState().peeksByPath.get(PATH)!.chains.values()];
    return { hostPath: PATH, originRow: 0, depth: 0, cardId: peekCardId(chain, 0), rowsSig: rawRowsSignature(ROWS) };
  };
  const bars = () => barSlot!.querySelectorAll('[data-narrow-selection-bar]');
  beforeEach(() => {
    barSlot = document.createElement('div');
    document.body.appendChild(barSlot);
    useAppStore.setState({ lineSelection: null });
  });
  afterEach(() => useAppStore.setState({ lineSelection: null, windowWidth: 1920, diffLayout: 'split' }));

  it('draws one bar for a card\'s selection, one for the diff\'s own, and never both', async () => {
    useAppStore.setState({ windowWidth: 400, diffLayout: 'unified' });
    await mount(false);
    expect(bars()).toHaveLength(0);
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 2, card: cardRef() }));
    expect(bars()).toHaveLength(1);
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 2 }));
    expect(bars()).toHaveLength(1);
  });

  it('× lets go of it; the bar goes with the card (a selection cannot outlive it)', async () => {
    useAppStore.setState({ windowWidth: 400, diffLayout: 'unified' });
    await mount(false);
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 2, card: cardRef() }));
    await act(async () => barSlot!.querySelector<HTMLButtonElement>('[data-narrow-selection-bar] button[aria-label]')!.click());
    expect(useAppStore.getState().lineSelection).toBeNull();
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 2, card: cardRef() }));
    await act(async () => useAppStore.getState().setPeeksForPath(PATH, rawRowsSignature(ROWS), () => new Map()));
    expect(bars()).toHaveLength(0);
  });

  it('Comment opens the editor in the card', async () => {
    useAppStore.setState({ windowWidth: 400, diffLayout: 'unified' });
    await mount(false);
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 2, card: cardRef() }));
    for (let i = 0; i < 3; i++) await wait(0);
    await act(async () => barSlot!.querySelector<HTMLButtonElement>('[data-narrow-selection-bar] button')!.click());
    for (let i = 0; i < 3; i++) await wait(0);
    expect(useAppStore.getState().commentDraft).toMatchObject({ line: 2, card: { depth: 0 } });
    expect([...container.querySelectorAll('textarea')].filter(inCard)).toHaveLength(1);
  });

  it('a card the virtual scroll unmounted keeps its one bar, and Comment brings it back and opens', async () => {
    // Many rows, a small pane, scrolled to the bottom: the card at the top is out of the virtual window.
    // A change on every other row, so that no run of context rows folds away.
    const many: DiffRow[] = Array.from({ length: 120 }, (_, i): DiffRow => (i % 2 === 1 ? { kind: 'added', left: null, right: { number: i + 1, text: `l${i}` } } : { kind: 'context', left: { number: i + 1 - Math.floor(i / 2), text: `l${i}` }, right: { number: i + 1, text: `l${i}` } }));
    useAppStore.setState({
      windowWidth: 400,
      diffLayout: 'unified',
      peeksByPath: new Map([[PATH, { version: rawRowsSignature(many), chains: new Map([[0, [{ decl: CARD_DECL, fromLocalIndex: null }] as never]]) }]]),
    });
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: true, state: 'clean', error: null }, worktree_status: null };
      if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
      if (url.includes('/lsp/status')) return { enabled: false, languages: {} };
      if (url.includes('/diff/')) return { ...DIFF, rows: many };
      return {};
    });
    await mount(false, null, many);
    const pane = scrollPane!.current!;
    expect(container.querySelector('[data-peek-body]')).not.toBeNull();
    const [chain] = [...useAppStore.getState().peeksByPath.get(PATH)!.chains.values()];
    const card = { hostPath: PATH, originRow: 0, depth: 0, cardId: peekCardId(chain, 0), rowsSig: rawRowsSignature(many) };
    await act(async () => useAppStore.getState().setLineSelection({ path: PATH, side: 'right', anchorLine: 2, endLine: 2, card }));
    await act(async () => {
      pane.scrollTop = 100000;
      pane.dispatchEvent(new Event('scroll'));
    });
    for (let i = 0; i < 5; i++) await wait(0);
    expect(container.querySelector('[data-peek-body]')).toBeNull();
    expect(bars()).toHaveLength(1);
    // A real pane tells the virtualizer by itself that it scrolled; happy-dom does not.
    const tick = setInterval(() => pane.dispatchEvent(new Event('scroll')), 10);
    await act(async () => {
      barSlot!.querySelector<HTMLButtonElement>('[data-narrow-selection-bar] button')!.click();
      await new Promise((r) => setTimeout(r, 400));
    });
    clearInterval(tick);
    expect(pane.scrollTop).toBeLessThan(1000);
    expect(useAppStore.getState().commentDraft).toMatchObject({ line: 2, card: { depth: 0 } });
    expect([...container.querySelectorAll('textarea')].filter(inCard)).toHaveLength(1);
  });
});
