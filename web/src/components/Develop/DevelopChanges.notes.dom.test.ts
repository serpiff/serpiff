// @vitest-environment happy-dom
//
// The notes' part of the Develop changes' band (docs/design.md §103): `Notes N ▾` and `Send to Claude` only with notes (and not on the narrow screen), the
// two kinds of refusal, the list's jump to the range a note was written in, and the landing of that jump once the range's diff is there.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeChanges } from '../../api/types';
import type { DevelopRange } from '../../lib/developChanges';
import { revealKeptNote, WorktreeNotesContext } from '../../lib/worktreeNotesContext';
import type { WorktreeNotesContextValue } from '../../lib/worktreeNotesContext';
import { addNote, getNotes, removeNotes, resetNotes } from '../../lib/worktreeNotesStore';
import type { WorktreeChangesState } from '../../lib/useWorktreeChanges';
import { DEVELOP_JUMP_GIVE_UP_MS, useAppStore } from '../../store';
import type { NoteSurface } from '../../store';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { DevelopChanges } from './DevelopChanges';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));
const diffProps = vi.fn<(props: { skipRestore?: boolean }) => void>();
const contexts: unknown[] = [];
vi.mock('../DiffView/DiffView', () => ({
  DiffView: (props: { skipRestore?: boolean }) => {
    diffProps(props);
    contexts.push(useContext(WorktreeNotesContext));
    return createElement('div', { 'data-testid': 'diff', tabIndex: -1, 'data-diff-scroll': '' });
  },
}));
vi.mock('../Search/SearchBar', () => ({ SearchBar: () => null }));
vi.mock('../FullFilePane/FullFileSplit', () => ({ FullFileSplit: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('./DevelopFilesView', () => ({ DevelopFilesView: () => createElement('div', { 'data-testid': 'files' }) }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = 'b'.repeat(40);
const TREE = 'c'.repeat(40);
const SESSION = 7;
const answer = (range: 'branch' | 'unpushed'): WorktreeChanges => ({
  range,
  base_sha: BASE,
  tree_sha: TREE,
  head_sha: 'h'.repeat(40),
  commits_ahead: 1,
  uncommitted_files: 0,
  files: 1,
  pr_number: range === 'unpushed' ? 5 : null,
  pr_has_more: false,
});
const state = (range: 'branch' | 'unpushed'): WorktreeChangesState => ({ data: answer(range), error: null, loading: false, refresh: vi.fn() });
const FILE = { path: 'a.ts', status: 'modified', added: 1, removed: 0, viewed: false, collapsed: false, changed_since_viewed: false, auto_viewed: false, decls: null };

let container: HTMLDivElement;
let root: Root;
const onRange = vi.fn<(range: DevelopRange) => void>();

async function mount(props: { range?: DevelopRange; hasPrTarget?: boolean; data?: 'branch' | 'unpushed' } = {}) {
  const { range = 'branch', hasPrTarget = true, data = range === 'unpushed' ? 'unpushed' : 'branch' } = props;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          DiffSourceProvider,
          { readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE } } as never,
          createElement(DevelopChanges, { sessionId: SESSION, range, hasPrTarget, onRange, baseName: 'main', changes: state(data), busy: false, covered: false, chatName: 'Refactor' }),
        ),
      ),
    );
  });
  await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
}

const button = (text: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.startsWith(text));
const note = (over: Partial<Parameters<typeof addNote>[1]> = {}) =>
  addNote(SESSION, { path: 'a.ts', side: 'right', line: 2, startLine: null, range: 'branch', body: 'a note', quote: ['x'], ...over })!;

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.endsWith('/files')) return [FILE];
    if (url.includes('/diff/a.ts')) return { rows: [{ kind: 'added', left: null, right: { number: 2, text: 'x' } }], added: 1, removed: 0, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null };
    if (url.includes('/source/a.ts')) return { text: 'x\nx', decls: null, unavailable: null };
    return {};
  });
  diffProps.mockReset();
  onRange.mockReset();
  localStorage.clear();
  resetNotes();
  useAppStore.setState({ windowWidth: 1920, developNoteSend: null, developNoteSendFailed: {}, developNoteReceivers: {}, developJump: null, developFiles: {}, selection: { path: null, decl: null, scroll: true, unfold: false, anchor: null, flash: true, nonce: 0 } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  resetNotes();
});

describe('the band\'s notes', () => {
  it('has neither button without notes, and both with them, the Send titled with the chat', async () => {
    await mount();
    expect(button('Notes')).toBeUndefined();
    expect(button('Send to Claude')).toBeUndefined();
    const a = note();
    note({ id: 'x' } as never);
    await mount();
    expect(button('Notes 2')?.textContent).toBe('Notes 2 ▾');
    expect(button('Send to Claude')?.title).toBe('Send the notes to Refactor');
    // The last ones go: both buttons go with them.
    await act(async () => removeNotes(SESSION, getNotes(SESSION).map((n) => n.id)));
    expect(button('Notes')).toBeUndefined();
    expect(button('Send to Claude')).toBeUndefined();
    expect(a.id).toBeTruthy();
  });

  it('has neither button on the narrow screen', async () => {
    note();
    useAppStore.setState({ windowWidth: 400 });
    await mount();
    expect(button('Notes')).toBeUndefined();
    expect(button('Send to Claude')).toBeUndefined();
  });

  it('sends with the open chat, and says at once that there is none when none is open', async () => {
    note();
    await mount();
    await act(async () => void button('Send to Claude')!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('no chat of this worktree is open');
    // Another worktree's refusal is not here.
    useAppStore.setState({ developNoteSendFailed: { 9: 'disconnected' } });
    await mount();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('says the chat is not connected when the open chat refuses, and the close button takes the line away', async () => {
    note();
    useAppStore.setState({ developNoteSendFailed: { [SESSION]: 'disconnected' } });
    await mount();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('chat is not connected yet');
    await act(async () => void container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('marks a note with the range it was written in in the list, and `Lines changed` only for a note known to have changed', async () => {
    note({ range: 'unpushed', side: 'left' });
    await mount({ range: 'branch' });
    await act(async () => void button('Notes 1')!.click());
    const item = document.querySelector('[data-note-id]')!;
    expect(item.textContent).toContain('Unpushed');
    // Its left side is not judged in Branch's snapshot: unknown, not changed.
    expect(item.textContent).not.toContain('Lines changed');
  });
});

describe('the list\'s mark of a full-file note', () => {
  const sources: Record<string, { text: string; unavailable: string | null }> = {
    'unsup.ts': { text: 'one\ntwo', unavailable: 'unsupported' },
    'perr.ts': { text: 'one\ntwo', unavailable: 'parse_error' },
    'bin.ts': { text: '', unavailable: 'binary' },
    'big.ts': { text: '', unavailable: 'too_large' },
  };
  // Each path's notes (one quoting line 2 as it reads, one not), as the list marks them, by body.
  const marksOf = async (path: string) => {
    note({ path, side: 'file', range: null, line: 2, quote: ['two'], body: 'same' });
    note({ path, side: 'file', range: null, line: 2, quote: ['other'], body: 'differs' });
    const answerFor = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      const name = Object.keys(sources).find((n) => url.includes(`/source/${n}`));
      return name !== undefined ? sources[name] : answerFor(url);
    });
    await mount({ range: 'files', data: 'branch' });
    await act(async () => void button('Notes 2')!.click());
    return Object.fromEntries([...document.querySelectorAll('[data-note-id]')].map((item) => [item.textContent!.includes('differs') ? 'differs' : 'same', item.textContent!.includes('Lines changed')]));
  };

  it('reads a file that only lacks declarations (unsupported, parse error) by its text: unchanged lines are not `Lines changed`, changed ones are', async () => {
    for (const path of ['unsup.ts', 'perr.ts']) {
      // The changed note being marked shows the file is read by then, so the other one's absence of the mark is a judgment, not a wait.
      expect(await marksOf(path)).toEqual({ same: false, differs: true });
      await act(async () => root.render(null));
      resetNotes();
    }
  });

  it('marks a note on a file that has no text to draw (binary, too large) `Lines changed`', async () => {
    for (const path of ['bin.ts', 'big.ts']) {
      expect(await marksOf(path)).toEqual({ same: true, differs: true });
      await act(async () => root.render(null));
      resetNotes();
    }
  });
});

describe('the notes\' context', () => {
  it('does not change when the screen draws again with a new onRange (every line reads it)', async () => {
    note();
    contexts.length = 0;
    const draw = async (go: (r: DevelopRange) => void) => {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: qc },
            createElement(
              DiffSourceProvider,
              { readOnly: true, commit: null, snapshot: { base: BASE, tree: TREE } } as never,
              createElement(DevelopChanges, { sessionId: SESSION, range: 'branch', hasPrTarget: true, onRange: go, baseName: 'main', changes: state('branch'), busy: false, covered: false, chatName: 'Refactor' }),
            ),
          ),
        );
      });
    };
    const keep = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    void keep;
    await draw(() => {});
    const first = contexts.at(-1);
    await draw(() => {});
    expect(first).not.toBeNull();
    expect(contexts.at(-1)).toBe(first);
  });
});

describe('the list\'s jump', () => {
  const jump = async () => {
    await act(async () => void button('Notes 1')!.click());
    await act(async () => void document.querySelector<HTMLButtonElement>('button[aria-label="Go to the line"]')!.click());
  };

  it('goes to the range the note was written in, leaving the request for the diff there', async () => {
    note({ range: 'unpushed' });
    await mount({ range: 'branch' });
    await jump();
    expect(useAppStore.getState().developJump).toMatchObject({ sessionId: SESSION, path: 'a.ts', side: 'right', line: 2, range: 'unpushed', anchored: true });
    expect(onRange).toHaveBeenCalledWith('unpushed');
  });

  it('goes to Branch when the pull request is gone, and does not anchor a left side there', async () => {
    note({ range: 'unpushed', side: 'left' });
    await mount({ range: 'unpushed', hasPrTarget: false });
    await jump();
    expect(useAppStore.getState().developJump).toMatchObject({ range: 'branch', side: 'left', anchored: false });
    expect(onRange).toHaveBeenCalledWith('branch');
  });

  it('comes from Files back to the range the note was written in, and a full-file note opens Files at its line', async () => {
    note({ range: 'branch' });
    await mount({ range: 'files', data: 'branch' });
    await jump();
    expect(onRange).toHaveBeenCalledWith('branch');
    await act(async () => removeNotes(SESSION, getNotes(SESSION).map((n) => n.id)));
    onRange.mockClear();
    note({ side: 'file', range: null, line: 9 });
    await mount({ range: 'branch' });
    await jump();
    expect(onRange).toHaveBeenCalledWith('files');
    expect(useAppStore.getState().developFiles[SESSION]).toMatchObject({ path: 'a.ts', jump: { line: 9, start: 9 } });
    // A range of lines: all of it is to be lit, from its first line.
    await act(async () => removeNotes(SESSION, getNotes(SESSION).map((n) => n.id)));
    note({ side: 'file', range: null, line: 14, startLine: 12 });
    await mount({ range: 'files', data: 'branch' });
    await jump();
    expect(useAppStore.getState().developFiles[SESSION]).toMatchObject({ jump: { line: 14, start: 12 } });
  });

  it('lands on the file alone when the line is not anchored (a left side of another base): no declaration is taken from the same number', async () => {
    apiGet.mockImplementation(async (url) => {
      if (url.endsWith('/files')) return [FILE];
      if (url.includes('/diff/a.ts'))
        return {
          rows: [{ kind: 'removed', left: { number: 2, text: 'x' }, right: null }],
          added: 0, removed: 1, binary: false, too_large: false, head_sha: 'h', decls_unavailable: null,
          decls: [{ key: 'func:f', kind: 'func', name: 'f', status: 'modified', segments: [{ start: 0, end: 1 }], viewed: false, collapsed: false, changed_since_viewed: false, since_viewed: false, name_span: null }],
        };
      return {};
    });
    note({ range: 'unpushed', side: 'left' });
    await mount({ range: 'unpushed', hasPrTarget: false, data: 'branch' });
    // The pull request is gone: the jump goes to Branch, the line is not anchored.
    useAppStore.setState({ developJump: { nonce: 5, sessionId: SESSION, path: 'a.ts', side: 'left', line: 2, range: 'branch', anchored: false } });
    await mount({ range: 'branch' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    expect(useAppStore.getState().developJump).toBeNull();
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.ts', decl: null, anchor: null });
    // The same jump anchored takes the declaration of the row.
    useAppStore.setState({ developJump: { nonce: 6, sessionId: SESSION, path: 'a.ts', side: 'left', line: 2, range: 'branch', anchored: true } });
    await mount({ range: 'branch' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    expect(useAppStore.getState().selection).toMatchObject({ path: 'a.ts', decl: 'func:f', anchor: { kind: 'row', side: 'left', line: 2 } });
  });

  it('lands in the diff once it is there: the file and the row are selected, and the request is gone', async () => {
    note({ range: 'branch' });
    await mount({ range: 'branch' });
    await jump();
    // The request waits for a range that is not shown; the diff of its own range lands it.
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
    const { selection, developJump } = useAppStore.getState();
    expect(developJump).toBeNull();
    expect(selection).toMatchObject({ path: 'a.ts', anchor: { kind: 'row', rowIndex: 0, side: 'right', line: 2 } });
  });

  const waiting = { nonce: 1, sessionId: SESSION, path: 'a.ts', side: 'right' as const, line: 2, range: 'unpushed' as const, anchored: true };

  it('drops a jump whose range is not the one chosen (the reader moved on, or the pull request is gone), and one of another worktree is left', async () => {
    useAppStore.setState({ developJump: waiting });
    await mount({ range: 'branch' });
    expect(useAppStore.getState().developJump).toBeNull();
    useAppStore.setState({ developJump: { ...waiting, sessionId: 99 } });
    await mount({ range: 'branch' });
    expect(useAppStore.getState().developJump?.sessionId).toBe(99);
  });

  it('is dropped with the changes view of the worktree', () => {
    useAppStore.getState().requestDevelopJump({ sessionId: SESSION, path: 'a.ts', side: 'right', line: 2, range: 'branch', anchored: true });
    useAppStore.getState().resetDevelopDiffView();
    expect(useAppStore.getState().developJump).toBeNull();
  });

  it('is given up 3 seconds after the range\'s diff is up, not after the request (a slow snapshot may take longer)', async () => {
    apiGet.mockImplementation(() => new Promise(() => {})); // The files are never read: nothing lands it.
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const giveUps = () => spy.mock.calls.filter((c) => c[1] === DEVELOP_JUMP_GIVE_UP_MS);
    try {
      useAppStore.getState().requestDevelopJump({ sessionId: SESSION, path: 'a.ts', side: 'right', line: 2, range: 'branch', anchored: true });
      // Asking starts no count: the range's snapshot may still be being taken.
      expect(giveUps()).toHaveLength(0);
      await mount({ range: 'branch' });
      // The diff is up: now it counts.
      expect(giveUps()).toHaveLength(1);
      expect(useAppStore.getState().developJump).not.toBeNull();
      (giveUps()[0]![0] as () => void)();
      expect(useAppStore.getState().developJump).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('the diff of a range with a jump waiting puts no remembered place back', async () => {
    useAppStore.setState({ developJump: waiting });
    await mount({ range: 'branch' });
    diffProps.mockClear();
    useAppStore.setState({ developJump: waiting });
    await mount({ range: 'unpushed' });
    // The first draw of that range has it set (the jump is then landed and gone).
    expect(diffProps.mock.calls[0]?.[0].skipRestore).toBe(true);
  });
});

// docs/design.md §103 「メモ」 (Issue #1540): a note draft with text that no surface on screen draws gets a line in the band, and the "+" that it kept lights that line.
describe('a note draft that can\'t be shown', () => {
  const line = () => container.querySelector<HTMLElement>('[data-unshown-note]');
  const lineButton = (text: string) => [...(line()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => b.textContent === text);
  const open = (surface: NoteSurface, path: string, over: { side?: 'left' | 'right'; range?: 'branch' | 'unpushed'; text?: string; line?: number } = {}) => {
    const store = useAppStore.getState();
    store.openCommentDraft(path, over.side ?? 'right', over.line ?? 7, { mode: 'comment', noteSurface: surface, ...(surface === 'diff' ? { noteRange: over.range ?? 'branch' } : {}) });
    store.setCommentDraftText(over.text ?? 'unsent');
  };
  const reveal = () => {
    const ctx = contexts.at(-1) as WorktreeNotesContextValue;
    revealKeptNote(ctx.reveal);
  };
  beforeEach(() => {
    useAppStore.setState({ commentDraft: null, fullFile: null });
    const answerFor = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => {
      if (url.endsWith('/tree-files')) return { paths: ['a.ts', 'b.ts', 'unsup.ts', 'perr.ts'], submodules: [], truncated: false };
      if (url.includes('/source/b.ts')) return { text: 'one\ntwo', unavailable: null };
      if (url.includes('/source/unsup.ts')) return { text: 'one\ntwo', unavailable: 'unsupported' };
      if (url.includes('/source/perr.ts')) return { text: 'one\ntwo', unavailable: 'parse_error' };
      if (url.includes('/source/bin.ts')) return { text: '', unavailable: 'binary' };
      return answerFor(url);
    });
  });
  afterEach(() => useAppStore.setState({ commentDraft: null, fullFile: null }));

  it('is not said when the draft is drawn (its file is in the diff), and not for an empty draft or a comment\'s', async () => {
    open('diff', 'a.ts');
    await mount();
    expect(line()).toBeNull();
    useAppStore.setState({ commentDraft: null });
    open('diff', 'gone.ts', { text: '  ' });
    await mount();
    expect(line()).toBeNull();
  });

  it('is not said on the narrow screen', async () => {
    open('diff', 'gone.ts');
    useAppStore.setState({ windowWidth: 400 });
    await mount();
    expect(line()).toBeNull();
  });

  it('is not said while the range\'s files are not read yet, nor while the snapshot read is of another range than the chosen one', async () => {
    open('diff', 'gone.ts');
    apiGet.mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(line()).toBeNull();
    // `Unpushed` was chosen but the snapshot is still Branch's: its files (which lack the file) are not Unpushed's.
    const answerFor = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (url) => (url.endsWith('/files') ? [] : answerFor(url)));
    await mount({ range: 'unpushed', data: 'branch' });
    expect(line()).toBeNull();
  });

  it('e1: a left draft of Unpushed whose pull request is gone, in Branch whose diff has not its file: said, with no Show', async () => {
    open('diff', 'gone.ts', { side: 'left', range: 'unpushed' });
    await mount({ range: 'branch', hasPrTarget: false });
    expect(line()?.textContent).toContain('✦ An unsent note on gone.ts:L7 can\'t be shown here.');
    expect(lineButton('Show')).toBeUndefined();
    expect(lineButton('Discard')).toBeDefined();
  });

  it('e2: a right draft whose file left the diff: said, with no Show', async () => {
    open('diff', 'gone.ts');
    await mount();
    expect(line()?.textContent).toContain('gone.ts:R7');
    expect(lineButton('Show')).toBeUndefined();
  });

  it('e3: a right draft of Unpushed seen in Branch whose diff has not its file: Show goes to Unpushed', async () => {
    open('diff', 'gone.ts', { range: 'unpushed' });
    await mount({ range: 'branch' });
    expect(line()).not.toBeNull();
    await act(async () => void lineButton('Show')!.click());
    expect(onRange).toHaveBeenCalledWith('unpushed');
  });

  it('a Files draft seen in a diff range says so, and Show opens its file in Files', async () => {
    open('files', 'b.ts', { line: 2 });
    await mount();
    expect(line()?.textContent).toContain('b.ts:2');
    await act(async () => void lineButton('Show')!.click());
    expect(onRange).toHaveBeenCalledWith('files');
    expect(useAppStore.getState().developFiles[SESSION]).toMatchObject({ path: 'b.ts', jump: { line: 2 } });
  });

  it('e4: a Files draft whose file is not in the tree any more: said, with no Show', async () => {
    open('files', 'gone.ts');
    await mount({ range: 'files', data: 'branch' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(line()?.textContent).toContain('gone.ts:7');
    expect(lineButton('Show')).toBeUndefined();
  });

  it('a Files draft in Files whose file is open but shrank below its line: said, with no Show', async () => {
    useAppStore.setState({ developFiles: { [SESSION]: { path: 'b.ts', scrollTop: 0 } } });
    open('files', 'b.ts', { line: 9 });
    await mount({ range: 'files', data: 'branch' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(line()?.textContent).toContain('b.ts:9');
    expect(lineButton('Show')).toBeUndefined();
  });

  it('a Files draft in Files while another file is open: Show opens its file', async () => {
    useAppStore.setState({ developFiles: { [SESSION]: { path: 'a.ts', scrollTop: 0 } } });
    open('files', 'b.ts', { line: 2 });
    await mount({ range: 'files', data: 'branch' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(line()).not.toBeNull();
    await act(async () => void lineButton('Show')!.click());
    expect(useAppStore.getState().developFiles[SESSION]).toMatchObject({ path: 'b.ts' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(line()).toBeNull();
  });

  it('a file whose declarations are unavailable (unsupported, parse error) still draws its text: Files and the pane draw the draft', async () => {
    for (const name of ['unsup.ts', 'perr.ts']) {
      useAppStore.setState({ commentDraft: null, fullFile: null, developFiles: { [SESSION]: { path: name, scrollTop: 0 } } });
      open('files', name, { line: 2 });
      await mount({ range: 'files', data: 'branch' });
      await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
      expect(line()).toBeNull();
      useAppStore.setState({ commentDraft: null });
      open('pane', name, { line: 2 });
      useAppStore.getState().openFullFile({ path: name, line: 1, start: 1, end: 1, scope: null });
      await mount();
      await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
      expect(line()).toBeNull();
    }
  });

  it('a Files draft in Files with its file open is drawn: not said', async () => {
    useAppStore.setState({ developFiles: { [SESSION]: { path: 'b.ts', scrollTop: 0 } } });
    open('files', 'b.ts', { line: 2 });
    await mount({ range: 'files', data: 'branch' });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(line()).toBeNull();
  });

  it('e4: a pane draft with the pane closed: Show opens the pane at its file; a file that can\'t be read has no Show', async () => {
    open('pane', 'b.ts', { line: 2 });
    await mount();
    expect(line()?.textContent).toContain('b.ts:2');
    await act(async () => void lineButton('Show')!.click());
    expect(useAppStore.getState().fullFile?.entries[0]).toMatchObject({ path: 'b.ts', line: 2 });
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(line()).toBeNull();
    useAppStore.setState({ commentDraft: null, fullFile: null });
    open('pane', 'bin.ts');
    useAppStore.getState().openFullFile({ path: 'bin.ts', line: 1, start: 1, end: 1, scope: null });
    await mount();
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(line()).not.toBeNull();
    expect(lineButton('Show')).toBeUndefined();
  });

  it('Discard closes the draft, and a "+" opens a new editor again', async () => {
    open('diff', 'gone.ts');
    await mount();
    await act(async () => void lineButton('Discard')!.click());
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(line()).toBeNull();
    useAppStore.getState().openCommentDraft('a.ts', 'right', 2, { mode: 'comment', noteSurface: 'diff', noteRange: 'branch' });
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'a.ts', line: 2, text: '' });
  });

  it('a "+" keeps the draft and lights the line, not opening an editor or changing the range', async () => {
    open('diff', 'gone.ts');
    await mount();
    expect(line()?.hasAttribute('data-flash')).toBe(false);
    await act(async () => {
      useAppStore.getState().openCommentDraft('a.ts', 'right', 2, { mode: 'comment', noteSurface: 'diff', noteRange: 'branch' });
      reveal();
    });
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'gone.ts', text: 'unsent' });
    expect(line()?.hasAttribute('data-flash')).toBe(true);
    expect(onRange).not.toHaveBeenCalled();
  });

  it('a "+" kept by a draft that is drawn lights nothing, and an empty draft is replaced by the "+"', async () => {
    open('diff', 'a.ts');
    await mount();
    await act(async () => {
      useAppStore.getState().openCommentDraft('a.ts', 'right', 2, { mode: 'comment', noteSurface: 'diff', noteRange: 'branch' });
      reveal();
    });
    expect(line()).toBeNull();
    useAppStore.setState({ commentDraft: null });
    open('diff', 'gone.ts', { text: '' });
    await mount();
    useAppStore.getState().openCommentDraft('a.ts', 'right', 2, { mode: 'comment', noteSurface: 'diff', noteRange: 'branch' });
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'a.ts', line: 2 });
  });
});
