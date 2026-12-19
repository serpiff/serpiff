// @vitest-environment happy-dom
//
// The notes for Claude on a full-file text (docs/design.md §103): the line numbers take a "+" and a selection where the Develop changes provide the
// notes, the editor opens under the line, the file's notes stand under theirs (one whose lines changed does not), and nowhere else is any of it.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { currentFullFile } from '../../lib/fullFile';
import { WorktreeNotesContext } from '../../lib/worktreeNotesContext';
import { addNote, resetNotes } from '../../lib/worktreeNotesStore';
import { useAppStore } from '../../store';
import { FullFilePane, FullFileView } from './FullFilePane';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// happy-dom has no layout: give every element a size so the virtualizer renders rows.
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const reveal = vi.fn();
const PATH = 'src/a.ts';
const SESSION = 1;
let container: HTMLDivElement;
let root: Root;

const wait = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

async function mount(withNotes: boolean) {
  useAppStore.getState().openFullFile({ path: PATH, line: 1, start: 1, end: 1, scope: null });
  const target = currentFullFile(useAppStore.getState().fullFile)!;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pane = createElement(FullFilePane, { sessionId: SESSION, target, width: 600, covered: false, onClose: vi.fn() });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, withNotes ? createElement(WorktreeNotesContext.Provider, { value: { chatName: 'C', range: 'files', reveal, unpushedGone: false } }, pane) : pane));
  });
  await wait();
  await wait();
}

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => (url.includes('/source/') ? { path: PATH, text: 'one\ntwo\nthree\nfour\n', decls: null, unavailable: null } : {}));
  localStorage.clear();
  resetNotes();
  useAppStore.setState({ selectedSessionId: SESSION, fullFile: null, commentDraft: null, noteFileSelection: null });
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

const plus = (n: number) => container.querySelector<HTMLButtonElement>(`[data-line="${n}"] button[aria-label="Add a note"]`);

describe('notes on the full-file pane', () => {
  it('has a "+" on every line number in the Develop changes, and none elsewhere', async () => {
    await mount(true);
    expect([1, 2, 3, 4].map((n) => plus(n) !== null)).toEqual([true, true, true, true]);
    act(() => root.unmount());
    root = createRoot(container);
    await mount(false);
    expect(plus(1)).toBeNull();
  });

  it('has no "+" on the narrow screen, and no card', async () => {
    addNote(SESSION, { path: PATH, side: 'file', line: 2, startLine: null, range: null, body: 'kept', quote: ['two'] });
    useAppStore.setState({ windowWidth: 400 });
    await mount(true);
    expect(plus(1)).toBeNull();
    expect(container.querySelector('[data-note-id]')).toBeNull();
    useAppStore.setState({ windowWidth: 1920 });
  });

  it('tells reveal about a kept draft of another surface when a "+" is pressed here', async () => {
    reveal.mockClear();
    useAppStore.getState().openCommentDraft('src/b.ts', 'right', 4, { noteSurface: 'files' });
    useAppStore.getState().setCommentDraftText('typed in Files');
    await mount(true);
    await act(async () => void plus(2)!.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ noteSurface: 'files', path: 'src/b.ts' });
    expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ noteSurface: 'files' }));
  });

  it('opens a note\'s editor under the line the "+" is on, for the pane', async () => {
    await mount(true);
    await act(async () => void plus(2)!.click());
    const draft = useAppStore.getState().commentDraft;
    expect(draft).toMatchObject({ subject: 'line', path: PATH, line: 2, startLine: null, noteSurface: 'pane' });
    const editor = container.querySelector('[data-note-editor]')!;
    expect(editor.textContent).toContain('✦ Note · 2');
    // Under line 2: the editor is in the same row slot as the line.
    expect(editor.closest('div[data-index]')?.querySelector('[data-line="2"]')).not.toBeNull();
    // Another surface's draft is not drawn here.
    await act(async () => useAppStore.getState().closeCommentDraft());
    await act(async () => useAppStore.getState().openCommentDraft(PATH, 'right', 2, { noteSurface: 'files' }));
    expect(container.querySelector('[data-note-editor]')).toBeNull();
  });

  it('adds the note with the lines it was written on, and draws it under the line', async () => {
    await mount(true);
    await act(async () => void plus(3)!.click());
    const area = container.querySelector<HTMLTextAreaElement>('[data-note-editor] textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, 'Why three?');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => void [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add')!.click());
    expect(container.querySelector('[data-note-editor]')).toBeNull();
    const card = container.querySelector('[data-note-id]')!;
    expect(card.textContent).toContain('Why three?');
    expect(card.closest('div[data-index]')?.querySelector('[data-line="3"]')).not.toBeNull();
  });

  it('draws only the notes whose lines still read the same', async () => {
    addNote(SESSION, { path: PATH, side: 'file', line: 2, startLine: null, range: null, body: 'kept', quote: ['two'] });
    addNote(SESSION, { path: PATH, side: 'file', line: 4, startLine: null, range: null, body: 'edited since', quote: ['was four'] });
    addNote(SESSION, { path: 'src/other.ts', side: 'file', line: 1, startLine: null, range: null, body: 'elsewhere', quote: ['one'] });
    addNote(SESSION, { path: PATH, side: 'right', line: 1, startLine: null, range: 'branch', body: 'a diff note', quote: ['one'] });
    await mount(true);
    expect([...container.querySelectorAll('[data-note-id]')].map((c) => c.textContent)).toEqual([expect.stringContaining('kept')]);
  });

  it('selects line numbers by a press and lights them, and the last one\'s "+" makes the range', async () => {
    await mount(true);
    const num = (n: number) => container.querySelector<HTMLElement>(`[data-line="${n}"] > span`)!;
    const press = (el: Element, shiftKey = false) => {
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, shiftKey, clientX: 5, clientY: 5 }));
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, isPrimary: true, clientX: 5, clientY: 5 }));
    };
    await act(async () => press(num(2)));
    expect(useAppStore.getState().noteFileSelection).toMatchObject({ surface: 'pane', path: PATH, anchorLine: 2, endLine: 2 });
    expect(num(2).className).toContain('numLit');
    expect(num(3).className).not.toContain('numLit');
    // Shift widens it from the kept anchor.
    await act(async () => press(num(4), true));
    expect(useAppStore.getState().noteFileSelection).toMatchObject({ anchorLine: 2, endLine: 4 });
    expect([2, 3, 4].map((n) => num(n).className.includes('numLit'))).toEqual([true, true, true]);
    await act(async () => void plus(4)!.click());
    expect(useAppStore.getState().commentDraft).toMatchObject({ line: 4, startLine: 2, noteSurface: 'pane' });
    expect(useAppStore.getState().noteFileSelection).toBeNull();
    // The draft's range stays lit.
    expect([1, 2, 3, 4].map((n) => num(n).className.includes('numLit'))).toEqual([false, true, true, true]);
  });
});

describe('notes on a file whose declarations are unavailable', () => {
  const serve = (unavailable: string, text: string) =>
    apiGet.mockImplementation(async (url) => (url.includes('/source/') ? { path: PATH, text, decls: null, unavailable } : {}));
  const note = () => addNote(SESSION, { path: PATH, side: 'file', line: 2, startLine: null, range: null, body: 'kept', quote: ['two'] });

  it('draws the card under its line for unsupported and parse_error, the text being there', async () => {
    for (const unavailable of ['unsupported', 'parse_error']) {
      resetNotes();
      note();
      serve(unavailable, 'one\ntwo\nthree\n');
      useAppStore.setState({ fullFile: null });
      await mount(true);
      const card = container.querySelector('[data-note-id]');
      expect(card?.textContent).toContain('kept');
      expect(card?.closest('div[data-index]')?.querySelector('[data-line="2"]')).not.toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
    }
  });

  it('draws no card for a binary file, which has no text', async () => {
    note();
    serve('binary', '');
    await mount(true);
    // Read: the pane says the file is binary, and there is no line to stand under.
    expect(container.textContent).toContain('Binary file');
    expect(container.querySelector('[data-note-id]')).toBeNull();
  });
});

describe('the place of the text', () => {
  it('is told as the line at the top and the offset into it, besides px, when the text scrolls', async () => {
    const tops: { line: number; offset: number }[] = [];
    useAppStore.getState().openFullFile({ path: PATH, line: 1, start: 1, end: 1, scope: null });
    const target = currentFullFile(useAppStore.getState().fullFile)!;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(FullFileView, { sessionId: SESSION, target, onTop: (t: { line: number; offset: number }) => tops.push(t), onScrollTop: () => {} })));
    });
    await wait();
    await wait();
    const scroller = container.querySelector<HTMLElement>('[data-full-file-body]')!;
    await act(async () => void scroller.dispatchEvent(new Event('scroll')));
    expect(tops.at(-1)).toEqual({ line: 1, offset: 0 });
  });
});
