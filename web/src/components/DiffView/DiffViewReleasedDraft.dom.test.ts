// @vitest-environment happy-dom
//
// A draft handed back from a peek card that is gone (Issue #1572, docs/design.md §10 "カードが見えなくなったときの
// 書きかけ") is drawn in its file's section wherever that file is: folded, hidden by Viewed (`h`), or still a light shell.
// A draft that was not handed back is drawn the same way (Issue #1585, `DiffViewFoldedDraft.dom.test.ts`).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DeclEntry, DiffRow, FileDiff, FileEntry, LineThread } from '../../api/types';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from '../../../.storybook/fixtures';
import { fileDomId } from '../../lib/domId';
import { peekCardId } from '../../lib/peekChain';
import type { PeekChain } from '../../lib/peekChain';
import { rawRowsSignature } from '../../lib/rowsSignature';
import type { FoldOverride } from '../../lib/decls';
import { useAppStore } from '../../store';
import type { LineCommentDraft } from '../../store';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FooterSlotContext } from './footerSlotContext';
import { HeaderSlotContext } from './headerSlotContext';
import { DiffView } from './DiffView';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

// No file is ever near the viewport: only a selected (or forced) one is real.
class FarIntersectionObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords() {
    return [];
  }
}
class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const entryOf = (path: string, over: Partial<FileEntry> = {}): FileEntry => ({
  path,
  kind: { type: 'modified' },
  added: 1,
  removed: 0,
  viewed: false,
  collapsed: false,
  changed_since_viewed: false,
  since_viewed: false,
  generated: false,
  viewed_pattern: false,
  auto_viewed: false,
  too_large: false,
  ...over,
});
const OTHER = entryOf('src/other.ts');
const DONE = entryOf('src/done.ts', { viewed: true, collapsed: true });
const rows: DiffRow[] = [
  { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
  { kind: 'added', left: null, right: { number: 2, text: 'b' } },
];
const diff: FileDiff = { rows, added: 1, removed: 0, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
const session = {
  id: 1,
  kind: { type: 'pull_request', number: 12 },
  repo_id: 1,
  head_label: 'o:b',
  pr_state: 'open',
  branch_pr: null,
  base_ref: 'origin/main',
  auto_update: true,
  polled_at: null,
  head_sha: 'h',
  merge_base_sha: 'm',
  github_sync: { enabled: true, state: 'clean', error: null },
  worktree_status: null,
};

let currentDiff: FileDiff = diff;
let container: HTMLDivElement;
let headerSlot: HTMLDivElement;
let footerSlot: HTMLDivElement;
let root: Root;
let qc: QueryClient;

async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          HeaderSlotContext.Provider,
          { value: headerSlot },
          createElement(
            FooterSlotContext.Provider,
            { value: footerSlot },
            createElement(
              SearchResultsContext.Provider,
              { value: EMPTY_SEARCH },
              createElement(
                SearchCurrentNavContext.Provider,
                { value: EMPTY_SEARCH_NAV },
                createElement(DiffSourceProvider, SOURCE, createElement(DiffView, { sessionId: 1 })),
              ),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
}

// The positional child is the provider's children.
const SOURCE = { readOnly: false, commit: null, snapshot: null } as ComponentProps<typeof DiffSourceProvider>;
const draftOf = (over: Partial<LineCommentDraft>): LineCommentDraft => ({
  origin: 'diff',
  subject: 'line',
  sessionId: null,
  path: DONE.path,
  side: 'right',
  line: 2,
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
const sectionOf = (path: string) => container.querySelector(`#${CSS.escape(fileDomId(path))}`);
const editorIn = (path: string) => sectionOf(path)?.querySelector('textarea') ?? null;

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FarIntersectionObserver);
  vi.stubGlobal('ResizeObserver', QuietResizeObserver);
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') return session;
    if (url === '/api/sessions/1/files') return [OTHER, DONE];
    if (url.includes('/diff/')) return currentDiff;
    if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
    throw new Error(`unexpected ${url}`);
  });
  currentDiff = diff;
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), session);
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.files(1), [OTHER, DONE]);
  qc.setQueryData(keys.fileDiff(1, DONE.path), diff);
  qc.setQueryData(keys.fileDiff(1, OTHER.path), diff);
  useAppStore.setState({
    selectedSessionId: 1,
    hideViewed: false,
    hideComments: false,
    commentDraft: null,
    cardTabs: {},
    selection: { path: OTHER.path, decl: null, scroll: false, unfold: false, anchor: null, flash: false, nonce: 1 },
  });
  container = document.createElement('div');
  headerSlot = document.createElement('div');
  footerSlot = document.createElement('div');
  document.body.append(container, headerSlot, footerSlot);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  container.remove();
  headerSlot.remove();
  footerSlot.remove();
  useAppStore.setState({ hideViewed: false, commentDraft: null });
});

describe('a draft handed back from a card, in a file that is folded, hidden or a shell', () => {
  it('a file that is still a shell turns real and shows the editor under its header, though it is folded', async () => {
    useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true }) });
    await mount();
    expect(sectionOf(DONE.path)).not.toBeNull();
    expect(editorIn(DONE.path)).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('a draft that was not handed back shows its editor in a folded file too (#1585)', async () => {
    useAppStore.setState({ commentDraft: draftOf({}) });
    await mount();
    expect(editorIn(DONE.path)).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('`h` keeps the file of the handed-back draft', async () => {
    useAppStore.setState({ hideViewed: true, commentDraft: draftOf({ releasedFromCard: true }) });
    await mount();
    expect(editorIn(DONE.path)).not.toBeNull();
  });

  it('`h` with a draft that was not handed back keeps its file too, and with no draft leaves no section for the viewed file (#1585)', async () => {
    useAppStore.setState({ hideViewed: true, commentDraft: draftOf({}) });
    await mount();
    expect(editorIn(DONE.path)).not.toBeNull();
    await act(async () => useAppStore.setState({ commentDraft: null }));
    expect(sectionOf(DONE.path)).toBeNull();
  });

  it('pressing the same line again takes the mark off, and the editor stays in the folded file (#1585)', async () => {
    useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true }) });
    await mount();
    await act(async () => useAppStore.getState().openCommentDraft(DONE.path, 'right', 2, {}));
    expect(useAppStore.getState().commentDraft?.releasedFromCard).toBeUndefined();
    expect(useAppStore.getState().commentDraft?.text).toBe('typed');
    expect(editorIn(DONE.path)).not.toBeNull();
    expect(container.querySelectorAll('textarea')).toHaveLength(1);
  });

  it('a reply handed back shows its thread, with the editor, under the header of the folded file; so does an edit', async () => {
    const thread = {
      id: 'T1',
      path: DONE.path,
      subject: 'line',
      side: 'right',
      line: 2,
      start_line: null,
      original_line: 2,
      outdated: false,
      resolved: true,
      resolved_by: 'x',
      can_resolve: true,
      comments: [
        {
          id: 'T1-c',
          author: { login: 'mika', avatar_url: '', bot: false },
          created_at: '2026-10-01T00:00:00Z',
          body: 'remark',
          body_rendered: { segments: [{ type: 'html', html: '<p>remark</p>' }] },
          pending: false,
          published_at: null,
          review_id: null,
          url: 'https://github.com/o/r/pull/1#discussion_r1',
          mine: true,
        },
      ],
    };
    qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [thread] });
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return [OTHER, DONE];
      if (url.includes('/diff/')) return diff;
      if (url.includes('/threads')) return { head_sha: 'h', threads: [thread] };
      throw new Error(`unexpected ${url}`);
    });
    useAppStore.setState({ hideViewed: true, commentDraft: draftOf({ releasedFromCard: true, replyToThreadId: 'T1' }) });
    await mount();
    expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true, commentId: 'T1-c', editThreadId: 'T1' }) });
    await settle();
    expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
  });

  it('an open file whose rows are not read yet (or never are: an image) still shows the handed-back draft', async () => {
    qc.removeQueries({ queryKey: keys.fileDiff(1, OTHER.path) });
    apiGet.mockImplementation(async (url) => {
      if (url.split('?')[0] === '/api/sessions/1') return session;
      if (url === '/api/sessions/1/files') return [OTHER, DONE];
      if (url.includes('/diff/')) return new Promise(() => {});
      throw new Error(`unexpected ${url}`);
    });
    useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true, path: OTHER.path }) });
    await mount();
    expect(editorIn(OTHER.path)).not.toBeNull();
  });

  const threadOf = (id: string, path: string, line: number, side: 'left' | 'right' = 'right'): LineThread => ({
    id,
    path,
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
        mine: true,
      },
    ],
  });
  const setThreads = (threads: LineThread[]) => qc.setQueryData(keys.threads(1), { head_sha: 'h', threads });
  const unitA = (over: Partial<DeclEntry> = {}): DeclEntry => ({
    key: 'func:a',
    kind: 'func',
    name: 'a',
    status: 'modified',
    segments: [{ start: 0, end: 2 }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
    ...over,
  });
  const useDecls = (decls: DeclEntry[]) => {
    currentDiff = { ...diff, decls };
    qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
  };

  describe('p3: where the reviewer\'s own fold or a "from viewed" display took the row off the screen', () => {
    it('a unit the reviewer folded by hand (an override) has no row: the editor is in the tail, once', async () => {
      useDecls([unitA()]);
      useAppStore.setState({
        declFolds: new Map([[OTHER.path, new Map<string, FoldOverride>([['func:a', { folded: true, against: false }]])]]),
        commentDraft: draftOf({ releasedFromCard: true, path: OTHER.path, line: 2 }),
      });
      await mount();
      expect(sectionOf(OTHER.path)?.querySelectorAll('textarea')).toHaveLength(1);
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      useAppStore.setState({ declFolds: new Map() });
    });

    it('a base-side draft in a unit shown "from viewed" is in the tail (that display has no base-side comment), once', async () => {
      // A modified row, whose left line takes a comment.
      const modified: DiffRow[] = [
        { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
        { kind: 'modified', left: { number: 2, text: 'old' }, right: { number: 2, text: 'new' } },
      ];
      currentDiff = { ...diff, rows: modified, decls: [unitA({ since_viewed: true })] };
      qc.setQueryData(keys.fileDiff(1, OTHER.path), currentDiff);
      // The file list says a unit of it is `since_viewed`: the since-viewed response is read for it.
      const withSince = entryOf(OTHER.path, { decls: [{ key: 'func:a', kind: 'func', name: 'a', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: true }] });
      qc.setQueryData(keys.files(1), [withSince, DONE]);
      apiGet.mockImplementation(async (url) => {
        if (url.split('?')[0] === '/api/sessions/1') return session;
        if (url === '/api/sessions/1/files') return [withSince, DONE];
        if (url.includes('/diff/')) return currentDiff;
        throw new Error(`unexpected ${url}`);
      });
      qc.setQueryData(keys.sinceViewed(1, OTHER.path), { head_sha: 'h', decls: [{ key: 'func:a', rows: modified, base_changed_lines: 0 }], file: null });
      useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true, path: OTHER.path, side: 'left', line: 2 }) });
      await mount();
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      expect(container.querySelector('textarea')?.closest('[data-diff-grid]')).toBeNull();
    });

    it('a reply to a thread whose row the fold took off the screen is in the tail with its thread', async () => {
      useDecls([unitA()]);
      setThreads([threadOf('T1', OTHER.path, 2)]);
      useAppStore.setState({
        declFolds: new Map([[OTHER.path, new Map<string, FoldOverride>([['func:a', { folded: true, against: false }]])]]),
        commentDraft: draftOf({ releasedFromCard: true, path: OTHER.path, line: 2, replyToThreadId: 'T1' }),
      });
      await mount();
      expect(sectionOf(OTHER.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
      useAppStore.setState({ declFolds: new Map() });
    });

    describe('a unit the server folded and the reviewer opened by hand (an override against the fold)', () => {
      const opened = new Map([[OTHER.path, new Map<string, FoldOverride>([['func:a', { folded: false, against: true }]])]]);
      const gridEditors = () => [...container.querySelectorAll('textarea')].filter((t) => t.closest('[data-diff-grid]') !== null);

      it('the override is there first: the editor is drawn once, in the diff', async () => {
        useDecls([unitA({ viewed: true, collapsed: true })]);
        useAppStore.setState({ declFolds: opened, commentDraft: draftOf({ releasedFromCard: true, path: OTHER.path, line: 2 }) });
        await mount();
        expect(container.querySelectorAll('textarea')).toHaveLength(1);
        expect(gridEditors()).toHaveLength(1);
        useAppStore.setState({ declFolds: new Map() });
      });

      it('the override comes after the draft is handed back: still once, in the diff', async () => {
        useDecls([unitA({ viewed: true, collapsed: true })]);
        useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true, path: OTHER.path, line: 2 }) });
        await mount();
        await act(async () => useAppStore.setState({ declFolds: opened }));
        await settle();
        expect(container.querySelectorAll('textarea')).toHaveLength(1);
        expect(gridEditors()).toHaveLength(1);
        useAppStore.setState({ declFolds: new Map() });
      });
    });

    it('a draft that was not handed back keeps the plain rule (no editor for a row the fold took away; the fold is the reviewer\'s)', async () => {
      useDecls([unitA()]);
      useAppStore.setState({
        declFolds: new Map([[OTHER.path, new Map<string, FoldOverride>([['func:a', { folded: true, against: false }]])]]),
        commentDraft: draftOf({ path: OTHER.path, line: 2 }),
      });
      await mount();
      expect(sectionOf(OTHER.path)?.querySelectorAll('textarea')).toHaveLength(0);
      useAppStore.setState({ declFolds: new Map() });
    });
  });

  describe('p4: a card\'s draft that comes back (from Commits) to a host file that is no longer drawn', () => {
    const cardOn = (hostPath: string) => ({ hostPath, originRow: 0, depth: 0, cardId: 'c' });

    it('the host file is gone from the diff: the draft is handed back, text kept', async () => {
      useAppStore.setState({ commentDraft: draftOf({ card: cardOn('src/removed.ts'), path: OTHER.path }) });
      await mount();
      expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', releasedFromCard: true });
      expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    });

    it('the host file is folded: handed back, and the editor is in the target file', async () => {
      useAppStore.setState({ commentDraft: draftOf({ card: cardOn(DONE.path), path: OTHER.path }) });
      await mount();
      expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
      expect(editorIn(OTHER.path)).not.toBeNull();
    });

    it('the host file is hidden by Viewed with `h`: handed back', async () => {
      useAppStore.setState({ hideViewed: true, commentDraft: draftOf({ card: cardOn(DONE.path), path: OTHER.path }) });
      await mount();
      expect(useAppStore.getState().commentDraft?.card).toBeUndefined();
    });

    it('the host file is drawn, with the card open: the draft stays in its card', async () => {
      const chain: PeekChain = [{ decl: { path: DONE.path, key: 'func:a', name: 'a', kind: 'func', start_line: 1, end_line: 2, in_repo: true, in_diff: true, status: 'modified', viewed: false, changed_since_viewed: false, is_definition_site: true, name_span: null, resolved_line: 1, resolved_char: 0, narrowed: false, head_end_line: null }, fromLocalIndex: null }];
      useAppStore.setState({
        peeksByPath: new Map([[OTHER.path, { version: rawRowsSignature(rows), chains: new Map([[0, chain]]) }]]),
        commentDraft: draftOf({ card: { hostPath: OTHER.path, originRow: 0, depth: 0, cardId: peekCardId(chain, 0) }, path: DONE.path }),
      });
      await mount();
      expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    });

    it('the host file is still a shell: it is not drawn yet, and the draft stays', async () => {
      const SHELL = entryOf('src/shell.ts');
      qc.setQueryData(keys.files(1), [OTHER, DONE, SHELL]);
      apiGet.mockImplementation(async (url) => {
        if (url.split('?')[0] === '/api/sessions/1') return session;
        if (url === '/api/sessions/1/files') return [OTHER, DONE, SHELL];
        if (url.includes('/diff/')) return diff;
        throw new Error(`unexpected ${url}`);
      });
      useAppStore.setState({ commentDraft: draftOf({ card: cardOn(SHELL.path), path: OTHER.path }) });
      await mount();
      expect(container.querySelector(`[data-shell-path="${SHELL.path}"]`)).not.toBeNull();
      expect(useAppStore.getState().commentDraft?.card).toBeDefined();
    });

    it('the target file is gone from the diff too: handed back to a file with no section, so its editor is at the end of the diff (#1580)', async () => {
      useAppStore.setState({ commentDraft: draftOf({ card: cardOn('src/removed.ts'), path: 'src/also-removed.ts' }) });
      await mount();
      expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed', releasedFromCard: true, path: 'src/also-removed.ts' });
      expect(container.querySelectorAll('textarea')).toHaveLength(1);
      expect(container.querySelector('[data-end-draft] textarea')).not.toBeNull();
    });
  });

  describe('q3 / q4: what the tail carries', () => {
    it('q3: a folded file shows the draft\'s thread and editor only, not its other threads', async () => {
      // A thread on a line that is not in the diff goes to the tail block of any file; it is no part of the draft.
      setThreads([threadOf('T1', DONE.path, 2), threadOf('LOOSE', DONE.path, 50)]);
      useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true, replyToThreadId: 'T1' }) });
      await mount();
      expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
      expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="LOOSE"]')).toBeNull();
    });

    it('q3: a folded file with a new draft shows the editor and none of its threads', async () => {
      setThreads([threadOf('LOOSE', DONE.path, 50)]);
      useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true }) });
      await mount();
      expect(editorIn(DONE.path)).not.toBeNull();
      expect(sectionOf(DONE.path)?.querySelector('[data-thread-id="LOOSE"]')).toBeNull();
    });

    it('q4: an open file whose diff could not be read still shows a handed-back reply with its thread', async () => {
      setThreads([threadOf('T1', OTHER.path, 2)]);
      qc.removeQueries({ queryKey: keys.fileDiff(1, OTHER.path) });
      apiGet.mockImplementation(async (url) => {
        if (url.split('?')[0] === '/api/sessions/1') return session;
        if (url === '/api/sessions/1/files') return [OTHER, DONE];
        if (url.includes('/diff/')) throw new Error('boom');
        if (url.includes('/threads')) return qc.getQueryData(keys.threads(1));
        throw new Error(`unexpected ${url}`);
      });
      useAppStore.setState({ commentDraft: draftOf({ releasedFromCard: true, path: OTHER.path, line: 2, replyToThreadId: 'T1' }) });
      await mount();
      expect(sectionOf(OTHER.path)?.querySelector('[data-thread-id="T1"] textarea')).not.toBeNull();
    });
  });
});
