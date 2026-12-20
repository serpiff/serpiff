// @vitest-environment happy-dom
//
// The comments under a peek card's lines (Issue #1572, docs/design.md §10 "カードの行へのコメント"): a card cut from
// its file's diff rows draws the threads and the current question threads of its drawn lines — placed against the whole
// file's rows — under each line, before a nested card. Nothing for a card of a file outside the diff, a too large /
// binary one (read from `source`), a line outside the window, Commits / Develop Changes (no context) or `c`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclRef, DiffRow, FileDiff, LineThread, QuestionThread, ThreadsInfo } from '../../api/types';
import { findCommentEl } from '../../lib/commentDom';
import { peekLineSelector } from '../../lib/peekBody';
import { peekCardId } from '../../lib/peekChain';
import { rawRowsSignature } from '../../lib/rowsSignature';
import type { PeekChain } from '../../lib/peekChain';
import type { PeekCommentsContext } from '../../lib/peekComments';
import { useAppStore } from '../../store';
import type { LineCommentDraft } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { PeekPanel } from './PeekPanel';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PATH = 'src/big.ts';
const STATUS = { enabled: true, languages: { typescript: { enabled: true, state: 'ready', reason: null, extensions: ['ts'] } } };
const decl = (over: Partial<DeclRef> = {}): DeclRef => ({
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
  ...over,
});

// The change at line 1 is OUTSIDE the declaration (lines 2-5); line 2 is a context line within 3 rows of it.
//   0: added 1 (outside)   1: context 2   2: modified 3 (left 3 / right 3)   3: context 4   4: context 5
const FILE_ROWS: DiffRow[] = [
  { kind: 'added', left: null, right: { number: 1, text: 'import x;' } },
  { kind: 'context', left: { number: 1, text: 'fn a() {' }, right: { number: 2, text: 'fn a() {' } },
  { kind: 'modified', left: { number: 2, text: '  old(x);' }, right: { number: 3, text: '  call(x);' } },
  { kind: 'context', left: { number: 3, text: '  more();' }, right: { number: 4, text: '  more();' } },
  { kind: 'context', left: { number: 4, text: '}' }, right: { number: 5, text: '}' } },
];
const diff = (over: Partial<FileDiff> = {}): FileDiff => ({
  rows: FILE_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: 'h',
  decls: null,
  decls_unavailable: null,
  ...over,
});

const thread = (id: string, side: 'left' | 'right', line: number, over: Partial<LineThread> = {}): LineThread => ({
  id,
  path: PATH,
  subject: 'line',
  side,
  line,
  start_line: null,
  original_line: line,
  outdated: false,
  resolved: false,
  resolved_by: null,
  can_resolve: true,
  comments: [
    {
      id: `${id}-c`,
      author: { login: 'mika', avatar_url: '', bot: false },
      created_at: '2026-10-01T00:00:00Z',
      body: `remark ${id}`,
      body_rendered: { segments: [{ type: 'html', html: `<p>remark ${id}</p>` }] },
      pending: false,
      published_at: null,
      review_id: null,
      url: 'https://github.com/o/r/pull/1#discussion_r1',
      mine: false,
    },
  ],
  ...over,
});
const question = (id: number, side: 'left' | 'right', line: number): QuestionThread => ({
  id,
  path: PATH,
  side,
  line,
  start_line: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  is_current: true,
  created_at: '2026-10-14T06:10:00Z',
  turns: [
    { id: id * 10, question: `why ${id}?`, answer: 'because', answer_html: '<p>because</p>', contains_link: false, model: 'sonnet', status: 'done', error: null, started_at: '2026-10-14T06:10:00Z', finished_at: '2026-10-14T06:10:05Z' },
  ] as QuestionThread['turns'],
});

let threadsInfo: ThreadsInfo | undefined;
const ctx = (over: Partial<PeekCommentsContext> = {}): PeekCommentsContext => ({ isPullRequest: true, commentsHeld: false, questionsOffered: true, sessionHeadSha: 'h', threads: threadsInfo, threadsFailed: false, ...over });

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let diffBody: FileDiff;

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
  hostPath: 'src/a.ts',
  originRow: 0,
  originDeclKey: null,
  onBeforeViewedToggle: vi.fn(),
};

async function mountPeek(chain: PeekChain, opts: { readOnly?: boolean; comments?: PeekCommentsContext | null } = {}) {
  const readOnly = opts.readOnly ?? false;
  const comments = opts.comments === undefined ? ctx() : opts.comments;
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly, commit: readOnly ? 'c'.repeat(40) : null } as never,
          createElement(SearchProvider, { sessionId: 1 } as never, createElement(PeekPanel, { ...baseProps, chain, depth: 0, comments } as never)),
        ),
      ),
    );
  });
  for (let i = 0; i < 5; i++) await wait(0);
}

/** The card's per-line wrappers (`data-peek-body`'s children), each as the list of what it holds, in order. */
function wrapperKinds(depth = 0): string[][] {
  const body = container.querySelector(`[data-depth="${depth}"] > [data-peek-body]`)!;
  return [...body.children]
    .filter((w) => w.querySelector(':scope > [data-peek-line-row], :scope > [data-peek-line-base]'))
    .map((w) =>
      [...w.children].map((c) => {
        if (c.hasAttribute('data-peek-line-row') || c.hasAttribute('data-peek-line-base')) return c.hasAttribute('data-peek-line-base') ? 'line-base' : 'line';
        if (c.hasAttribute('data-depth')) return 'card';
        return 'comments';
      }),
    );
}
const threadIds = (el: ParentNode = container) => [...el.querySelectorAll('[data-thread-id]')].map((e) => e.getAttribute('data-thread-id'));

beforeEach(() => {
  // The editor's own requests (mention candidates and the like) are not what these tests are about.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  apiGet.mockReset();
  diffBody = diff();
  threadsInfo = { head_sha: 'h', threads: [] } as unknown as ThreadsInfo;
  useAppStore.setState({ showWhitespace: false, selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split', windowWidth: 1920, hideComments: false, commentDraft: null, cardTabs: {}, threadFolds: new Map() });
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: true, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/call-marks')) return { state: 'ready', head_sha: 'h', marks: [] };
    if (url.includes('/diff/')) return diffBody;
    if (url.includes('/source/')) return { path: PATH, text: FILE_ROWS.map((r) => r.right?.text ?? '').join('\n'), decls: null, unavailable: null };
    return {};
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.lspStatus(1), STATUS);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ hideComments: false, threadFolds: new Map(), cardTabs: {}, diffLayout: 'split', windowWidth: 1920 });
});

const setThreads = (threads: LineThread[]) => {
  threadsInfo = { head_sha: 'h', threads } as unknown as ThreadsInfo;
};
const setQuestions = (threads: QuestionThread[]) => qc.setQueryData(keys.questions(1), { running_turn_id: null, threads });
const lineDraft = (over: Partial<LineCommentDraft>): LineCommentDraft => ({
  origin: 'diff',
  subject: 'line',
  sessionId: null,
  path: PATH,
  side: 'right',
  line: 3,
  text: 'typed',
  commentId: null,
  editThreadId: null,
  startLine: null,
  replyToThreadId: null,
  refreshedSinceOpened: false,
  mode: 'comment',
  openedNonce: 1,
  ...over,
});
const ROOT = (): PeekChain => [{ decl: decl(), fromLocalIndex: null }];

describe('the comments under a card line', () => {
  it('Split: a thread on a context line within 3 rows of a change outside the declaration shows under that line', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    // Card rows: context 2, modified 3, context 4, context 5.
    expect(wrapperKinds()).toEqual([['line', 'comments'], ['line'], ['line'], ['line']]);
    expect(threadIds()).toEqual(['A']);
  });

  it('Split: the order is line, comments, nested card; each side in its own half on the line\'s columns', async () => {
    setThreads([thread('L', 'left', 2), thread('R', 'right', 3)]);
    setQuestions([question(7, 'right', 3)]);
    await mountPeek([
      { decl: decl(), fromLocalIndex: null },
      { decl: decl({ key: 'func:b', start_line: 4, end_line: 5 }), fromLocalIndex: 1 },
    ]);
    expect(wrapperKinds(0)[1]).toEqual(['line', 'comments', 'card']);
    const bundles = container.querySelectorAll('[data-depth="0"] > [data-peek-body] > div:nth-child(2) > div[class*="half"] > [class*="bundle"]');
    expect(bundles).toHaveLength(2);
    expect(bundles[0].querySelector('[data-thread-id="L"]')).not.toBeNull();
    // The right bundle has a thread and a question: the tabs of the diff.
    expect(bundles[1].querySelector('[data-thread-id="R"]')).not.toBeNull();
    expect(bundles[1].querySelector('button[role="tab"]')).not.toBeNull();
    // The half's grid is the line's own.
    const half = container.querySelector<HTMLElement>('[data-depth="0"] > [data-peek-body] > div:nth-child(2) > div[class*="half"]')!;
    const line = container.querySelector<HTMLElement>('[data-peek-line-row="1"]')!;
    expect(half.style.gridTemplateColumns).toBe(line.style.gridTemplateColumns);
  });

  it('Unified: a modified line draws the base bundle under the `-` line and the head bundle under the `+` line', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    setThreads([thread('L', 'left', 2), thread('R', 'right', 3), thread('C', 'right', 4)]);
    await mountPeek(ROOT());
    // Lines: context 2, `-` 3, `+` 3, context 4, context 5 — each wrapper holds its line and its bundle.
    const body = container.querySelector('[data-depth="0"] > [data-peek-body]')!;
    const perLine = [...body.children].map((w) => ({ line: w.querySelector(':scope > [data-peek-line-row], :scope > [data-peek-line-base]') !== null, ids: threadIds(w) }));
    expect(perLine.map((p) => p.ids)).toEqual([[], ['L'], ['R'], ['C'], []]);
  });

  it('Unified: both sides under one context line are chipped (base, head)', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    setThreads([thread('L', 'left', 3), thread('R', 'right', 4)]);
    await mountPeek(ROOT());
    // Context row 4: left 3 / right 4 — one line, both bundles, marks `base` and `head`.
    const body = container.querySelector('[data-depth="0"] > [data-peek-body]')!;
    const wrapper = [...body.children].find((w) => threadIds(w).length === 2)!;
    expect(threadIds(wrapper)).toEqual(['L', 'R']);
    const chips = [...wrapper.querySelectorAll('[data-thread-id]')].map((c) => c.textContent);
    expect(chips[0]).toContain('base');
    expect(chips[1]).toContain('head');
  });

  it('does not draw a thread whose line the card does not have (outside the declaration, or a removed row)', async () => {
    diffBody = diff({ rows: [...FILE_ROWS, { kind: 'removed', left: { number: 9, text: 'gone' }, right: null }] });
    setThreads([thread('out', 'right', 1), thread('gone', 'left', 9)]);
    await mountPeek(ROOT());
    expect(threadIds()).toEqual([]);
  });

  it('draws a current question thread; an older one is not placeable', async () => {
    setQuestions([question(7, 'right', 3), { ...question(8, 'right', 4), head_sha: 'old', is_current: false }]);
    await mountPeek(ROOT());
    expect([...container.querySelectorAll('[data-question-thread-id]')].map((e) => e.getAttribute('data-question-thread-id'))).toEqual(['7']);
  });

  it('draws no questions on the narrow screen (threads stay)', async () => {
    setThreads([thread('A', 'right', 2)]);
    setQuestions([question(7, 'right', 3)]);
    useAppStore.setState({ windowWidth: 400 });
    await mountPeek(ROOT());
    expect(container.querySelectorAll('[data-question-thread-id]')).toHaveLength(0);
    expect(threadIds()).toEqual(['A']);
  });

  it('draws nothing without a context (Commits / Develop Changes)', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT(), { comments: null });
    expect(threadIds()).toEqual([]);
  });

  it('draws nothing for a declaration outside the diff (read from source)', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek([{ decl: decl({ in_diff: false, status: 'unchanged' }), fromLocalIndex: null }]);
    expect(threadIds()).toEqual([]);
  });

  it.each([
    ['too large', { too_large: true, rows: [] }],
    ['binary', { binary: true, rows: [] }],
  ] as Array<[string, Partial<FileDiff>]>)('draws nothing when the diff is %s (the body is read from source)', async (_n, over) => {
    diffBody = diff(over);
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    expect(threadIds()).toEqual([]);
  });

  it('draws nothing while the threads were read at another head, or the card diff is of another', async () => {
    threadsInfo = { head_sha: 'old', threads: [thread('A', 'right', 2)] } as unknown as ThreadsInfo;
    await mountPeek(ROOT());
    expect(threadIds()).toEqual([]);
  });

  it('draws nothing when the card\'s diff is of another head than the session', async () => {
    diffBody = diff({ head_sha: 'older' });
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    expect(threadIds()).toEqual([]);
  });

  it('never asks for the threads itself (the diff owns the fetch), failing or not', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT(), { comments: ctx({ threads: undefined, threadsFailed: true }) });
    expect(apiGet.mock.calls.some(([u]) => u.includes('threads'))).toBe(false);
    expect(threadIds()).toEqual([]);
  });

  it('draws no question while the card\'s diff is of another head than the session', async () => {
    diffBody = diff({ head_sha: 'older' });
    setQuestions([question(7, 'right', 3)]);
    await mountPeek(ROOT());
    expect(container.querySelectorAll('[data-question-thread-id]')).toHaveLength(0);
  });

  it('draws nothing for a thread in a local branch session (not a pull request)', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT(), { comments: ctx({ isPullRequest: false }) });
    expect(threadIds()).toEqual([]);
  });

  it('does not draw a thread on a line outside the window of a huge declaration', async () => {
    const rows: DiffRow[] = Array.from({ length: 450 }, (_, i) => ({ kind: 'context', left: { number: i + 1, text: `l${i + 1}` }, right: { number: i + 1, text: `l${i + 1}` } }));
    rows[0] = { kind: 'added', left: null, right: { number: 1, text: 'l1' } };
    diffBody = diff({ rows });
    setThreads([thread('in', 'right', 5), thread('far', 'right', 440)]);
    await mountPeek([{ decl: decl({ start_line: 1, end_line: 450 }), fromLocalIndex: null }]);
    expect(threadIds()).toEqual(['in']);
  });

  it('`c` hides the comments in the card', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    expect(threadIds()).toEqual(['A']);
    await act(async () => useAppStore.setState({ hideComments: true }));
    expect(threadIds()).toEqual([]);
    await act(async () => useAppStore.setState({ hideComments: false }));
    expect(threadIds()).toEqual(['A']);
  });

  it('shares the fold with the store (a card copy folds from, and by, `threadFolds`)', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    const card = () => container.querySelector('[data-thread-id="A"]')!;
    expect(card().querySelector('[data-comment-id]')).not.toBeNull();
    await act(async () => useAppStore.getState().setThreadFolded('A', true));
    expect(card().querySelector('[data-comment-id]')).toBeNull();
    await act(async () => card().querySelector<HTMLButtonElement>('button[aria-label]')!.click());
    expect(useAppStore.getState().threadFolds.get('A')).toBe(false);
  });

  it('shares the tab choice with the store (the card\'s own key: file, side, line)', async () => {
    setThreads([thread('R', 'right', 3)]);
    setQuestions([question(7, 'right', 3)]);
    await mountPeek(ROOT());
    const tabQuestion = [...container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) => b.textContent?.includes('Question'))!;
    await act(async () => tabQuestion.click());
    expect(useAppStore.getState().cardTabs[`${PATH}\0right\x003`]?.tab).toBe('question');
    expect(container.querySelector('[data-question-thread-id="7"]')).not.toBeNull();
  });

  it('a reply started in the card opens the editor in the card, under that thread, and only there', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    const reply = [...container.querySelectorAll<HTMLButtonElement>('[data-thread-id="A"] button')].find((b) => b.textContent === 'Reply')!;
    await act(async () => reply.click());
    const d = useAppStore.getState().commentDraft;
    expect(d?.replyToThreadId).toBe('A');
    expect(d?.card).toMatchObject({ hostPath: 'src/a.ts', originRow: 0, depth: 0 });
    expect(container.querySelectorAll('[data-thread-id="A"] textarea')).toHaveLength(1);
  });

  it('a reply whose card is another one draws no editor here', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    useAppStore.setState({ commentDraft: lineDraft({ line: 2, replyToThreadId: 'A', text: 'x', card: { hostPath: 'src/a.ts', originRow: 0, depth: 1, cardId: 'other' } }) });
    await wait(0);
    expect(container.querySelector('textarea')).toBeNull();
  });
});

describe('writing in a card', () => {
  const filesWith = () =>
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'pull_request' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: true, state: 'clean', error: null }, worktree_status: null };
      if (url.endsWith('/files')) return [{ path: PATH, status: 'modified', added: 2, removed: 1, generated: false, too_large: false, image: null, binary: false, viewed: false, changed_since_viewed: false }];
      if (url.includes('/lsp/status')) return STATUS;
      if (url.includes('/call-marks')) return { state: 'ready', head_sha: 'h', marks: [] };
      if (url.includes('/diff/')) return diffBody;
      return {};
    });
  const plusIn = (el: ParentNode = container) => [...el.querySelectorAll<HTMLButtonElement>('[data-peek-body] button[aria-label]')];

  it('Split: "+" on a card line opens a draft owned by the card, and the editor is drawn in the card', async () => {
    filesWith();
    await mountPeek(ROOT());
    const pluses = plusIn();
    expect(pluses.length).toBeGreaterThan(0);
    await act(async () => pluses[0].click());
    const d = useAppStore.getState().commentDraft;
    expect(d?.card).toMatchObject({ hostPath: 'src/a.ts', originRow: 0, depth: 0 });
    expect(container.querySelectorAll('[data-peek-body] textarea')).toHaveLength(1);
  });

  it('Unified: "+" opens a card draft too, with the editor in the card', async () => {
    filesWith();
    useAppStore.setState({ diffLayout: 'unified' });
    await mountPeek(ROOT());
    const pluses = plusIn();
    expect(pluses.length).toBeGreaterThan(0);
    await act(async () => pluses[0].click());
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    expect(container.querySelectorAll('[data-peek-body] textarea')).toHaveLength(1);
  });

  it('no "+" while comments are neither allowed nor questions offered', async () => {
    filesWith();
    await mountPeek(ROOT(), { comments: ctx({ isPullRequest: false, questionsOffered: false }) });
    expect(plusIn()).toHaveLength(0);
  });

  it('no "+" in a card without a context (Commits)', async () => {
    filesWith();
    await mountPeek(ROOT(), { comments: null });
    expect(plusIn()).toHaveLength(0);
  });

  // A draft of this card, as the "+" would have made it: `sig` is the text of the file's rows it was started on.
  const cardOf = (sig: string | null) => ({ hostPath: 'src/a.ts', originRow: 0, depth: 0, cardId: peekCardId(ROOT(), 0), rowsSig: sig });
  const draftInCard = (sig: string | null, over: Partial<LineCommentDraft> = {}) => useAppStore.setState({ commentDraft: lineDraft({ card: cardOf(sig), line: 3, ...over }) });
  const CURRENT_SIG = rawRowsSignature(FILE_ROWS);

  it('a draft started on another text of the file goes back to the diff when the card mounts, text kept', async () => {
    filesWith();
    draftInCard('another-text');
    await mountPeek(ROOT());
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', releasedFromCard: true });
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    expect(container.querySelector('[data-peek-body] textarea')).toBeNull();
  });

  it('a draft on the same text stays, also after a head move that did not change the file', async () => {
    filesWith();
    draftInCard(CURRENT_SIG);
    await mountPeek(ROOT());
    await act(async () => useAppStore.getState().markCommentDraftRefreshed());
    await wait(0);
    expect(useAppStore.getState().commentDraft).toMatchObject({ refreshedSinceOpened: true });
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    expect(container.querySelectorAll('[data-peek-body] textarea')).toHaveLength(1);
  });

  it('a draft goes back to the diff when the rows it was started on are replaced while the card is there', async () => {
    filesWith();
    draftInCard(CURRENT_SIG);
    await mountPeek(ROOT());
    expect(container.querySelectorAll('[data-peek-body] textarea')).toHaveLength(1);
    // The card reads another text now: the same draft, started on the old one.
    diffBody = diff({ rows: FILE_ROWS.map((r, i) => (i === 3 ? { ...r, right: { number: 4, text: '  other();' } } : r)) });
    await act(async () => void qc.invalidateQueries());
    for (let i = 0; i < 5; i++) await wait(0);
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    expect(useAppStore.getState().commentDraft?.text).toBe('typed');
  });

  it('a failed read of the file hands the draft back; a read still going does not', async () => {
    filesWith();
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) {
        await slow;
        throw new Error('boom');
      }
      return base(url);
    });
    qc.removeQueries({ queryKey: ['diff'] });
    draftInCard(CURRENT_SIG);
    await mountPeek(ROOT());
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    release();
    for (let i = 0; i < 8; i++) await wait(0);
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    expect(useAppStore.getState().commentDraft?.text).toBe('typed');
  });

  it('a card the virtual scroll unmounted keeps its draft, and draws it again with its text when it is back', async () => {
    filesWith();
    useAppStore.setState({ peeksByPath: new Map([['src/a.ts', { version: 'v', chains: new Map([[0, ROOT()]]) }]]) });
    draftInCard(CURRENT_SIG);
    await mountPeek(ROOT());
    expect(container.querySelectorAll('[data-peek-body] textarea')).toHaveLength(1);
    await act(async () => root.render(createElement('div')));
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed' });
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    await mountPeek(ROOT());
    const editor = container.querySelector<HTMLTextAreaElement>('[data-peek-body] textarea');
    expect(editor?.value).toBe('typed');
  });

  it('the chevron of a thread being replied to in this card does nothing: no fold is left in the store to close it after the send', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    const reply = [...container.querySelectorAll<HTMLButtonElement>('[data-thread-id="A"] button')].find((b) => b.textContent === 'Reply')!;
    await act(async () => reply.click());
    const chevron = container.querySelector<HTMLButtonElement>('[data-thread-id="A"] button[class*="fold"]')!;
    await act(async () => chevron.click());
    expect(useAppStore.getState().threadFolds.has('A')).toBe(false);
    expect(container.querySelectorAll('[data-thread-id="A"] textarea')).toHaveLength(1);
    // Closed again, the chevron folds as before.
    await act(async () => useAppStore.getState().closeCommentDraft());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-thread-id="A"] button[class*="fold"]')!.click());
    expect(useAppStore.getState().threadFolds.get('A')).toBe(true);
  });

  it('a reply is not handed back while the threads are not read yet', async () => {
    filesWith();
    draftInCard(CURRENT_SIG, { replyToThreadId: 'A' });
    await mountPeek(ROOT(), { comments: ctx({ threads: undefined }) });
    expect(useAppStore.getState().commentDraft?.card).toBeDefined();
  });

  it('a reply whose thread is gone is handed back once the threads are read', async () => {
    filesWith();
    draftInCard(CURRENT_SIG, { replyToThreadId: 'A' });
    await mountPeek(ROOT());
    expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    expect(useAppStore.getState().commentDraft?.replyToThreadId).toBe('A');
    // Handed back as the diff's own draft, marked so its file draws the editor (#1580: `DiffViewLostDraft.dom.test.ts` draws it).
    expect(useAppStore.getState().commentDraft).toMatchObject({ releasedFromCard: true, text: 'typed' });
  });

  it('a folded or resolved thread opens for the reply written in this card', async () => {
    setThreads([thread('A', 'right', 2, { resolved: true, resolved_by: 'x' })]);
    useAppStore.setState({ threadFolds: new Map([['A', true]]) });
    await mountPeek(ROOT());
    draftInCard(CURRENT_SIG, { replyToThreadId: 'A', line: 2 });
    await wait(0);
    expect(container.querySelectorAll('[data-thread-id="A"] textarea')).toHaveLength(1);
  });

  it('`c` keeps the replied thread and the editor drawn', async () => {
    setThreads([thread('A', 'right', 2), thread('B', 'right', 3)]);
    await mountPeek(ROOT());
    const reply = [...container.querySelectorAll<HTMLButtonElement>('[data-thread-id="A"] button')].find((b) => b.textContent === 'Reply')!;
    await act(async () => reply.click());
    await act(async () => useAppStore.setState({ hideComments: true }));
    expect(threadIds()).toEqual(['A']);
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  // A push that does not touch the file moves the session's head before the threads are read again: while the heads
  // disagree no thread is placed, but the one being written in keeps its place (docs/design.md §10 "カードの行へのコメント").
  describe.each([
    ['reply', { replyToThreadId: 'A' as string | null }],
    ['edit', { commentId: 'A-c' as string | null, editThreadId: 'A' as string | null }],
  ])('a %s in a card when the head moves', (_kind, over) => {
    const open = async () => {
      setThreads([thread('A', 'right', 2, { comments: [{ ...thread('A', 'right', 2).comments[0], mine: true }] })]);
      filesWith();
      await mountPeek(ROOT());
      draftInCard(CURRENT_SIG, { line: 2, ...over });
      await wait(0);
      const area = container.querySelector('[data-peek-body] textarea');
      expect(area).not.toBeNull();
      return area;
    };
    const stays = (area: Element | null) => {
      expect(useAppStore.getState().commentDraft?.card).toBeDefined();
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      expect(container.querySelector('textarea')).toBe(area);
    };

    it('stays, same editor element, while the threads are still of the old head (re-read delayed)', async () => {
      const area = await open();
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2' }) });
      stays(area);
    });

    it('stays while re-reading the threads keeps failing', async () => {
      const area = await open();
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2', threadsFailed: true }) });
      stays(area);
    });

    it('shows only its own thread meanwhile (the other threads stay hidden)', async () => {
      setThreads([thread('A', 'right', 2), thread('B', 'right', 3)]);
      filesWith();
      await mountPeek(ROOT());
      draftInCard(CURRENT_SIG, { line: 2, ...over });
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2' }) });
      expect(threadIds()).toEqual(['A']);
    });

    it('stays when the threads come back at the new head with the thread still there', async () => {
      const area = await open();
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2' }) });
      threadsInfo = { head_sha: 'h2', threads: threadsInfo!.threads } as unknown as ThreadsInfo;
      diffBody = diff({ head_sha: 'h2' });
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2' }) });
      stays(area);
    });

    it('goes back to the diff when the threads come back at the new head without it', async () => {
      await open();
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2' }) });
      threadsInfo = { head_sha: 'h2', threads: [] } as unknown as ThreadsInfo;
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2' }) });
      expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
      expect(useAppStore.getState().commentDraft?.text).toBe('typed');
    });

    it('stays when only the card\'s own diff is of another head', async () => {
      const area = await open();
      diffBody = diff({ head_sha: 'older' });
      await act(async () => void qc.invalidateQueries());
      await mountPeek(ROOT());
      stays(area);
    });

    it('goes back to the diff when the rows changed, as before', async () => {
      await open();
      diffBody = diff({ head_sha: 'h2', rows: [...FILE_ROWS, { kind: 'added', left: null, right: { number: 6, text: 'x' } }] });
      await act(async () => void qc.invalidateQueries());
      await mountPeek(ROOT(), { comments: ctx({ sessionHeadSha: 'h2' }) });
      await wait(10);
      expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    });
  });
});

describe('lookups that must not meet a card copy', () => {
  it('`peekLineSelector` still finds a line that has comments under it', async () => {
    setThreads([thread('A', 'right', 2)]);
    // The host's `{ type: 'peek' }` item wrapper (`SplitDiff.tsx`) is what the selector starts from.
    container.setAttribute('data-peek-row', '0');
    await mountPeek(ROOT());
    const el = container.querySelector(peekLineSelector(0, 0, 0));
    expect(el).not.toBeNull();
    expect(el?.getAttribute('data-peek-line-row')).toBe('0');
    expect(container.querySelector(peekLineSelector(0, 0, 3))).not.toBeNull();
  });

  it('`findCommentEl` skips the copy in a card and takes the diff\'s own', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    // The card's copy is the only one drawn here.
    expect(container.querySelector('[data-comment-id="A-c"]')).not.toBeNull();
    expect(findCommentEl(container, 'A-c')).toBeNull();
    // The diff's own copy, outside any card body, is the one found — even when the card's comes first in the DOM.
    const own = document.createElement('div');
    own.setAttribute('data-comment-id', 'A-c');
    container.appendChild(own);
    expect(findCommentEl(container, 'A-c')).toBe(own);
  });

  it('the card copies carry no search highlight and no editor', async () => {
    setThreads([thread('A', 'right', 2)]);
    await mountPeek(ROOT());
    expect(container.querySelector('[data-thread-id="A"] mark')).toBeNull();
    expect(container.querySelector('[data-thread-id="A"] textarea')).toBeNull();
  });
});
