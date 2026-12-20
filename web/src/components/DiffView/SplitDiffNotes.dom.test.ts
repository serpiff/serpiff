// @vitest-environment happy-dom
//
// Notes for Claude on a real `SplitDiff` (docs/design.md §103): inside the Develop changes' provider the "+" and the line numbers open a note's
// draft (no comment, no question), the note stands under its line on its own side, one whose lines changed does not, and without the provider
// (Review, Commits, the narrow screen) there is no "+" for it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DiffRow } from '../../api/types';
import { WorktreeNotesContext } from '../../lib/worktreeNotesContext';
import { addNote, getNotes, resetNotes } from '../../lib/worktreeNotesStore';
import { useAppStore } from '../../store';
import { SearchProvider } from '../Search/SearchContext';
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
  { kind: 'added', left: null, right: { number: 2, text: 'fresh' } },
  { kind: 'context', left: { number: 2, text: 'b' }, right: { number: 3, text: 'b' } },
];

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const reveal = vi.fn();
async function mount({ notes, range = 'branch', narrow = false, unpushedGone = false }: { notes: boolean; range?: 'branch' | 'unpushed' | 'files'; narrow?: boolean; unpushedGone?: boolean }) {
  useAppStore.setState({ windowWidth: narrow ? 400 : 1920 });
  const scroll = createRef<HTMLDivElement>();
  const content = createRef<HTMLDivElement>();
  const props = {
    sessionId: 1,
    rows: ROWS,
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
          SearchProvider,
          { sessionId: 1 } as never,
          createElement(
            WorktreeNotesContext.Provider,
            { value: notes ? { chatName: 'C', range, reveal, unpushedGone } : null },
            createElement('div', { ref: scroll }, createElement('div', { ref: content }, createElement(SplitDiff, props as never))),
          ),
        ),
      ),
    );
  });
  await wait(0);
  await wait(0);
}

function plusButtons() {
  return container.querySelectorAll<HTMLButtonElement>('button[aria-label="Add a note"], button[aria-label="Add a comment"]');
}
const type = (el: HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.split('?')[0] === '/api/sessions/1') {
      return { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm', github_sync: { enabled: false, state: 'clean', error: null }, worktree_status: null };
    }
    if (url.endsWith('/files')) return [{ path: PATH, collapsed: false, viewed: false }];
    return {};
  });
  useAppStore.setState({ selectedSessionId: 1, peeksByPath: new Map(), diffLayout: 'split', hideComments: false, commentDraft: null, cardTabs: {}, lineSelection: null });
  localStorage.clear();
  resetNotes();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session(1), { id: 1, kind: { type: 'local_branch', name: 'b' }, head_sha: 'h', merge_base_sha: 'm' });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  qc.setQueryData(keys.questions(1), { running_turn_id: null, threads: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ commentDraft: null, hideComments: false, windowWidth: 1920 });
  localStorage.clear();
  resetNotes();
});

describe('notes on a diff', () => {
  it('offers no "+" outside the Develop changes', async () => {
    await mount({ notes: false });
    expect(plusButtons().length).toBe(0);
  });

  it('opens a note\'s draft with the "+", on its side, with no tabs', async () => {
    await mount({ notes: true });
    // Every line has a "+" on each side it exists on (a comment takes only some): 2 context rows on both sides and the added one on its right.
    expect(plusButtons().length).toBe(5);
    const buttons = [...plusButtons()];
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Add a note');
    // The added row's right side (line 2).
    await act(async () => void container.querySelector<HTMLButtonElement>('[data-row="1"] button[aria-label="Add a note"], [data-row="1"] ~ * button')?.click());
    const draft = useAppStore.getState().commentDraft;
    expect(draft).toMatchObject({ subject: 'line', path: PATH, noteSurface: 'diff', commentId: null, replyToThreadId: null });
    await wait(0);
    expect(container.querySelector('[data-note-editor]')).not.toBeNull();
    expect(container.querySelector('button[role="tab"]')).toBeNull();
  });

  it('adds the note, quoting the row\'s line, and draws it under that line on the right side', async () => {
    await mount({ notes: true });
    await act(async () => void container.querySelectorAll<HTMLButtonElement>('button[aria-label="Add a note"]')[1]!.click());
    await wait(0);
    const draft = useAppStore.getState().commentDraft!;
    if (draft.subject !== 'line') throw new Error('line draft');
    await type(container.querySelector<HTMLTextAreaElement>('[data-note-editor] textarea')!, 'Why fresh?');
    await act(async () => void [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!.click());
    await wait(0);
    expect(container.querySelector('[data-note-editor]')).toBeNull();
    const card = container.querySelector('[data-note-id]')!;
    expect(card.textContent).toContain('Why fresh?');
    expect(card.textContent).toContain(`✦ Note · R${draft.line}`);
  });

  it('draws a kept note under its line, and not one whose lines read differently or of another file', async () => {
    addNote(1, { path: PATH, side: 'right', line: 2, startLine: null, range: 'branch', body: 'kept note', quote: ['fresh'] });
    addNote(1, { path: PATH, side: 'right', line: 1, startLine: null, range: 'branch', body: 'stale note', quote: ['was a'] });
    addNote(1, { path: 'other.ts', side: 'right', line: 1, startLine: null, range: 'branch', body: 'other file', quote: ['a'] });
    addNote(1, { path: PATH, side: 'left', line: 1, startLine: null, range: 'branch', body: 'base side note', quote: ['a'] });
    addNote(1, { path: PATH, side: 'left', line: 2, startLine: null, range: 'unpushed', body: 'unpushed base note', quote: ['b'] });
    await mount({ notes: true });
    const texts = [...container.querySelectorAll('[data-note-id]')].map((c) => c.textContent ?? '');
    expect(texts.some((t) => t.includes('kept note') && t.includes('R2'))).toBe(true);
    expect(texts.some((t) => t.includes('base side note') && t.includes('L1'))).toBe(true);
    expect(texts.some((t) => t.includes('stale note') || t.includes('other file'))).toBe(false);
  });

  it('draws no notes outside the Develop changes', async () => {
    addNote(1, { path: PATH, side: 'right', line: 2, startLine: null, range: 'branch', body: 'kept note', quote: ['fresh'] });
    await mount({ notes: false });
    expect(container.querySelector('[data-note-id]')).toBeNull();
  });
});

describe('notes across ranges, kinds of draft and screens', () => {
  const kept = () => [...container.querySelectorAll('[data-note-id]')].map((c) => c.textContent ?? '');

  it('draws a left note only in the range it was written in, and a right note in any', async () => {
    addNote(1, { path: PATH, side: 'left', line: 1, startLine: null, range: 'unpushed', body: 'unpushed base note', quote: ['a'] });
    addNote(1, { path: PATH, side: 'right', line: 2, startLine: null, range: 'unpushed', body: 'right note', quote: ['fresh'] });
    await mount({ notes: true, range: 'branch' });
    expect(kept().some((t) => t.includes('unpushed base note'))).toBe(false);
    expect(kept().some((t) => t.includes('right note'))).toBe(true);
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ notes: true, range: 'unpushed' });
    expect(kept().some((t) => t.includes('unpushed base note'))).toBe(true);
  });

  it('writes a new diff note in the range shown', async () => {
    await mount({ notes: true, range: 'unpushed' });
    await act(async () => void plusButtons()[1]!.click());
    await wait(0);
    await type(container.querySelector<HTMLTextAreaElement>('[data-note-editor] textarea')!, 'x');
    await act(async () => void [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!.click());
    expect(getNotes(1)[0]?.range).toBe('unpushed');
  });

  it('has no "+", editor or card on the narrow screen', async () => {
    addNote(1, { path: PATH, side: 'right', line: 2, startLine: null, range: 'branch', body: 'kept note', quote: ['fresh'] });
    await mount({ notes: true, narrow: true });
    expect(plusButtons().length).toBe(0);
    expect(container.querySelector('[data-note-id]')).toBeNull();
  });

  it('is not held back by a comment draft with text that Review left, and does not hold Review\'s "+" back either', async () => {
    useAppStore.setState({ commentDraft: { origin: 'diff', subject: 'line', sessionId: null, path: 'other.ts', side: 'right', line: 9, text: 'typed in Review', commentId: null, editThreadId: null, startLine: null, replyToThreadId: null, refreshedSinceOpened: false, mode: 'comment', openedNonce: 1 } });
    await mount({ notes: true });
    await act(async () => void plusButtons()[1]!.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ noteSurface: 'diff', path: PATH, text: '' });
    // And the other way: a note's draft with text, a comment's "+".
    useAppStore.setState({ commentDraft: null });
    useAppStore.getState().openCommentDraft('other.ts', 'right', 9, { noteSurface: 'diff' });
    useAppStore.getState().setCommentDraftText('a note');
    useAppStore.getState().openCommentDraft(PATH, 'right', 2, { mode: 'comment' });
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: PATH, text: '' });
    expect((useAppStore.getState().commentDraft as { noteSurface?: string }).noteSurface).toBeUndefined();
  });

  it('tells reveal about a kept note draft of another surface when a "+" is pressed', async () => {
    reveal.mockClear();
    useAppStore.getState().openCommentDraft('other.ts', 'right', 4, { noteSurface: 'files' });
    useAppStore.getState().setCommentDraftText('typed in Files');
    await mount({ notes: true });
    await act(async () => void plusButtons()[1]!.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ noteSurface: 'files', text: 'typed in Files' });
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ noteSurface: 'files', path: 'other.ts' }));
  });

  it('draws a left draft only in the range it was opened in, and a right one in any; Add records that range', async () => {
    useAppStore.getState().openCommentDraft(PATH, 'left', 1, { noteSurface: 'diff', noteRange: 'branch' });
    await mount({ notes: true, range: 'unpushed' });
    expect(container.querySelector('[data-note-editor]')).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ notes: true, range: 'files' });
    expect(container.querySelector('[data-note-editor]')).not.toBeNull();
    await type(container.querySelector<HTMLTextAreaElement>('[data-note-editor] textarea')!, 'x');
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ notes: true, range: 'branch' });
    await act(async () => void [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!.click());
    expect(getNotes(1)[0]).toMatchObject({ side: 'left', range: 'branch' });
    // A right draft is the working tree's: drawn in the other range too, and recorded in the range it was opened in.
    useAppStore.getState().openCommentDraft(PATH, 'right', 2, { noteSurface: 'diff', noteRange: 'branch' });
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ notes: true, range: 'unpushed' });
    expect(container.querySelector('[data-note-editor]')).not.toBeNull();
    await type(container.querySelector<HTMLTextAreaElement>('[data-note-editor] textarea')!, 'y');
    await act(async () => void [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!.click());
    expect(getNotes(1)[1]).toMatchObject({ side: 'right', range: 'branch' });
  });

  it('a "+" with a kept left draft of the other range keeps it and tells reveal instead of opening one here', async () => {
    reveal.mockClear();
    useAppStore.getState().openCommentDraft('other.ts', 'left', 3, { noteSurface: 'diff', noteRange: 'branch' });
    useAppStore.getState().setCommentDraftText('typed in Branch');
    await mount({ notes: true, range: 'unpushed' });
    await act(async () => void plusButtons()[1]!.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ path: 'other.ts', text: 'typed in Branch', noteRange: 'branch' });
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ noteSurface: 'diff', side: 'left', noteRange: 'branch' }));
  });

  it('holds a left draft started in Unpushed when the pull request is gone: drawn in Branch, only Cancel works, and the "+" works after', async () => {
    useAppStore.getState().openCommentDraft(PATH, 'left', 1, { noteSurface: 'diff', noteRange: 'unpushed' });
    useAppStore.getState().setCommentDraftText('typed in Unpushed');
    // The pull request is there: not drawn in Branch. Gone: drawn in Branch.
    await mount({ notes: true, range: 'branch' });
    expect(container.querySelector('[data-note-editor]')).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await mount({ notes: true, range: 'branch', unpushedGone: true });
    const editor = container.querySelector('[data-note-editor]')!;
    expect(editor).not.toBeNull();
    expect(editor.textContent).toContain('Unpushed, where this note was started, can\'t be chosen now.');
    const buttons = [...editor.querySelectorAll('button')];
    expect(buttons.find((b) => b.textContent === 'Add')?.disabled).toBe(true);
    expect(buttons.find((b) => b.textContent === 'Send')?.disabled).toBe(true);
    await act(async () => void buttons.find((b) => b.textContent === 'Cancel')!.click());
    expect(container.querySelector('[data-note-editor]')).toBeNull();
    expect(useAppStore.getState().commentDraft).toBeNull();
    await act(async () => void plusButtons()[1]!.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ noteSurface: 'diff', noteRange: 'branch' });
  });

  it('a "+" while it is held shows the held draft (the range is Branch already), and does not open another', async () => {
    useAppStore.getState().openCommentDraft(PATH, 'left', 1, { noteSurface: 'diff', noteRange: 'unpushed' });
    useAppStore.getState().setCommentDraftText('typed in Unpushed');
    await mount({ notes: true, range: 'branch', unpushedGone: true });
    await act(async () => void plusButtons()[1]!.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ text: 'typed in Unpushed', noteRange: 'unpushed' });
    expect(container.querySelector('[data-note-editor]')).not.toBeNull();
  });
});
