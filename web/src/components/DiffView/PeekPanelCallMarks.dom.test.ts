// @vitest-environment happy-dom
//
// The call marks inside a peek card (Issue #1334, docs/design.md §10 「カードの中の呼び出しの印」, §72): a card
// whose body is cut from the file's diff rows draws the same dots as the diff body, on the head side of its
// added / modified lines, in Split and in Unified, nested cards too. Nothing is asked for a card of a file
// outside the diff, a too large / binary one (read from `source`), a commit / Develop Changes, or a stage
// folded into a band; a response of another head draws nothing.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { invalidateCallMarks, keys } from '../../api/queries';
import type { CallMark, CallMarksResponse, DeclRef, DiffRow, FileDiff } from '../../api/types';
import type { PeekChain } from '../../lib/peekChain';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { PeekPanel, PeekStack } from './PeekPanel';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SHA = 'c'.repeat(40);
const STATUS = {
  enabled: true,
  languages: { typescript: { enabled: true, state: 'ready', reason: null, extensions: ['ts'] } },
};
const PATH = 'src/big.ts';
const decl = (over: Partial<DeclRef> = {}): DeclRef => ({
  path: PATH,
  key: 'func:a',
  name: 'a',
  kind: 'func',
  start_line: 1,
  end_line: 4,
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
  ...over,
});

// context, modified, added, context
const DIFF_ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'fn a() {' }, right: { number: 1, text: 'fn a() {' } },
  { kind: 'modified', left: { number: 2, text: '  old(x);' }, right: { number: 2, text: '  call(x);' } },
  { kind: 'added', left: null, right: { number: 3, text: '  call(y);' } },
  { kind: 'context', left: { number: 4, text: '}' }, right: { number: 4, text: '}' } },
];
const diff = (over: Partial<FileDiff> = {}): FileDiff => ({
  rows: DIFF_ROWS,
  added: 2,
  removed: 1,
  binary: false,
  too_large: false,
  head_sha: 'h',
  decls: null,
  decls_unavailable: null,
  ...over,
});
const mark = (line: number, over: Partial<CallMark> = {}): CallMark => ({
  line,
  start: 2,
  end: 6,
  target: { path: 'x.ts', key: 'k', name: 'call' },
  kind: 'changed',
  status: 'added',
  viewed: false,
  changed_since_viewed: false,
  ...over,
});
// Lines 1 (context) and 4 (context) get one too: only the changed lines draw it.
const readyMarks = (over: Partial<CallMarksResponse> = {}): CallMarksResponse => ({
  state: 'ready',
  head_sha: 'h',
  marks: [mark(1), mark(2), mark(3), mark(4)],
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let diffBody: FileDiff;
let marksBody: CallMarksResponse;

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
const callMarkCalls = () => apiGet.mock.calls.filter(([u]) => u.includes('/call-marks')).length;
const dots = () => container.querySelectorAll('[data-call-mark]').length;
const dotKinds = () => [...container.querySelectorAll<HTMLElement>('[data-call-mark]')].map((e) => e.dataset.kind);

const baseProps = {
  sessionId: 1,
  theme: 'dark',
  onOpenNested: vi.fn(),
  onCloseAt: vi.fn(),
  onExpandWindow: vi.fn(),
  onBodyChanged: vi.fn(),
  applyCloseAt: vi.fn(),
  onReturnTo: vi.fn(),
  hostPath: 'src/a.ts',
  originRow: 0,
  originDeclKey: null,
  onBeforeViewedToggle: vi.fn(),
};

async function mountPeek(chain: PeekChain, opts: { readOnly?: boolean; stack?: boolean } = {}) {
  const readOnly = opts.readOnly ?? false;
  const body = opts.stack ? createElement(PeekStack, { ...baseProps, chain } as never) : createElement(PeekPanel, { ...baseProps, chain, depth: 0 } as never);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly, commit: readOnly ? SHA : null } as never,
          createElement(SearchProvider, { sessionId: 1 } as never, body),
        ),
      ),
    );
  });
  for (let i = 0; i < 5; i++) await wait(0);
}

beforeEach(() => {
  apiGet.mockReset();
  diffBody = diff();
  marksBody = readyMarks();
  useAppStore.setState({ showWhitespace: false, selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split' });
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    if (url.endsWith('/files')) return [];
    if (url.includes('/lsp/status')) return STATUS;
    if (url.includes('/call-marks')) return marksBody;
    if (url.includes('/diff/')) return diffBody;
    if (url.includes('/source/')) return { path: PATH, text: DIFF_ROWS.map((r) => r.right?.text ?? '').join('\n'), decls: null, unavailable: null };
    return {};
  });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.commitLspStatus(1, SHA), STATUS);
  qc.setQueryData(keys.lspStatus(1), STATUS);
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('PeekPanel call marks (docs/design.md §10 「カードの中の呼び出しの印」)', () => {
  it('Split: a dot on the modified and the added line only, not on the context lines', async () => {
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(callMarkCalls()).toBe(1);
    expect(dots()).toBe(2);
    // Only the head (right) cell of a row carries one.
    expect(container.querySelectorAll('[data-side="right"] [data-call-mark]')).toHaveLength(2);
  });

  it('Unified: a dot on the `+` lines only, not on the `-` line', async () => {
    useAppStore.setState({ diffLayout: 'unified' });
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(dots()).toBe(2);
    expect(container.querySelectorAll('[data-side="right"] [data-call-mark]')).toHaveLength(2);
  });

  it('draws a ring on the lines whose call is to an unchanged declaration (Issue #1367)', async () => {
    const ring = (line: number) => mark(line, { kind: 'unchanged', status: null, viewed: null, changed_since_viewed: null });
    marksBody = readyMarks({ marks: [ring(2), ring(3)] });
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(dotKinds()).toEqual(['ring', 'ring']);
  });

  it('draws nothing while the response is of another head', async () => {
    marksBody = readyMarks({ head_sha: 'old' });
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(callMarkCalls()).toBe(1);
    expect(dots()).toBe(0);
  });

  it('asks for nothing for a declaration outside the diff (read from source)', async () => {
    await mountPeek([{ decl: decl({ in_diff: false, status: 'unchanged' }), fromLocalIndex: null }]);
    expect(callMarkCalls()).toBe(0);
    expect(dots()).toBe(0);
  });

  it.each([
    ['too large', { too_large: true, rows: [] }],
    ['binary', { binary: true, rows: [] }],
  ] as Array<[string, Partial<FileDiff>]>)('asks for nothing when the diff is %s (the body is read from source)', async (_name, over) => {
    diffBody = diff(over);
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(callMarkCalls()).toBe(0);
    expect(dots()).toBe(0);
  });

  it('asks for nothing in a commit / Develop Changes (readOnly)', async () => {
    await mountPeek([{ decl: decl(), fromLocalIndex: null }], { readOnly: true });
    expect(callMarkCalls()).toBe(0);
    expect(dots()).toBe(0);
  });

  it('a nested card of the same file draws its own dots and shares the one request', async () => {
    const child = decl({ key: 'func:b', name: 'b', start_line: 3, end_line: 3 });
    await mountPeek([
      { decl: decl(), fromLocalIndex: null },
      { decl: child, fromLocalIndex: 2 },
    ]);
    expect(callMarkCalls()).toBe(1);
    // Parent: lines 2 and 3; child: line 3.
    expect(dots()).toBe(3);
    expect(container.querySelectorAll('[data-depth="1"] [data-call-mark]')).toHaveLength(1);
  });

  it('does not ask for a stage folded into a band, only for the cards drawn', async () => {
    const folded = decl({ path: 'src/folded.ts', key: 'func:f', name: 'f' });
    await mountPeek(
      [
        { decl: folded, fromLocalIndex: null },
        { decl: decl(), fromLocalIndex: 1 },
        { decl: decl({ key: 'func:b', start_line: 3, end_line: 3 }), fromLocalIndex: 2 },
        { decl: decl({ key: 'func:c', start_line: 2, end_line: 2 }), fromLocalIndex: 1 },
      ],
      { stack: true },
    );
    const asked = apiGet.mock.calls.map(([u]) => u).filter((u) => u.includes('/call-marks'));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(encodeURIComponent(PATH));
    expect(asked.some((u) => u.includes('folded'))).toBe(false);
    expect(apiGet.mock.calls.some(([u]) => u.includes('/diff/') && u.includes('folded'))).toBe(false);
  });

  it('a Viewed update (the marks read again) changes the dots', async () => {
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(dotKinds()).toEqual(['unviewed', 'unviewed']);
    marksBody = readyMarks({ marks: [mark(2, { viewed: true }), mark(3, { changed_since_viewed: true })] });
    await act(async () => void (await invalidateCallMarks(qc, 1)));
    await wait(0);
    expect(callMarkCalls()).toBe(2);
    expect(dotKinds()).toEqual(['viewed', 'changed']);
  });

  it('asks nothing while the file\'s diff is still loading', async () => {
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) return new Promise(() => {});
      return base(url);
    });
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(callMarkCalls()).toBe(0);
  });

  it('asks nothing when the diff is in error, even with its old rows kept', async () => {
    // A re-read that failed: the old data stays (`data !== undefined`), the status is `error`, and it keeps failing.
    const diffKey = keys.fileDiff(1, PATH);
    qc.setQueryData(diffKey, diffBody);
    qc.getQueryCache().find({ queryKey: diffKey })!.setState({ status: 'error', error: new Error('500'), errorUpdateCount: 1, isInvalidated: true });
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.includes('/diff/')) throw new Error('500');
      return base(url);
    });
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(qc.getQueryState(diffKey)).toMatchObject({ status: 'error' });
    expect(callMarkCalls()).toBe(0);
    expect(dots()).toBe(0);
  });

  it('draws no dot on a whitespace-only row', async () => {
    diffBody = diff({
      rows: [
        DIFF_ROWS[0],
        { kind: 'whitespace', left: { number: 2, text: '    call(x);' }, right: { number: 2, text: '  call(x);' } },
        DIFF_ROWS[2],
        DIFF_ROWS[3],
      ],
    });
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(dots()).toBe(1); // line 3 only
  });
});

// A card must not ask at once on joining a query that is in error (`CARD_READER_OPTIONS`, only effective when its
// reader mounts): the body's own timer asks. Pinned through PeekPanel, in the three ways a card comes to read.
describe('PeekPanel call marks on a failed query', () => {
  const key = keys.callMarks(1, PATH);
  /** The marks of `PATH` in the cache as a failed re-read leaves them: the old data kept, an error, invalidated. */
  const seedFailed = () => {
    qc.setQueryData(key, readyMarks());
    qc.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error: new Error('500'), errorUpdateCount: 1, isInvalidated: true });
  };
  const askedFor = (path: string) => apiGet.mock.calls.filter(([u]) => u.includes('/call-marks') && u.includes(encodeURIComponent(path))).length;

  it('a card that opens (its diff arrives after it mounts) asks nothing, and still draws the kept data', async () => {
    seedFailed();
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(askedFor(PATH)).toBe(0);
    expect(dots()).toBe(2);
  });

  it('a card reused for another declaration asks nothing for the file it moves to', async () => {
    await mountPeek([{ decl: decl({ path: 'src/other.ts', key: 'func:o' }), fromLocalIndex: null }]);
    expect(askedFor('src/other.ts')).toBe(1);
    seedFailed();
    qc.setQueryData(keys.fileDiff(1, PATH), diffBody); // its diff is at hand: fromDiff stays true across the switch
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]); // the same PeekPanel element, another file
    expect(askedFor(PATH)).toBe(0);
    expect(dots()).toBe(2);
  });

  it('an invalidated query that is not in error is read when the card opens', async () => {
    qc.setQueryData(key, readyMarks());
    await qc.invalidateQueries({ queryKey: key, refetchType: 'none' });
    await mountPeek([{ decl: decl(), fromLocalIndex: null }]);
    expect(askedFor(PATH)).toBe(1);
  });
});
