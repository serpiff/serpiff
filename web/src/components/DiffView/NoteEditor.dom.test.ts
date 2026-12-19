// @vitest-environment happy-dom
//
// The editor, the card and the list of the notes for Claude (docs/design.md §103): `✦ Note · R12-R14`, `Add` keeps the note with the quote of its
// lines, `Send` asks the chat to send it with the notes kept so far, a card edits and deletes in place, and the list marks a note whose lines changed.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DiffRow } from '../../api/types';
import { WorktreeNotesContext } from '../../lib/worktreeNotesContext';
import { getNotes, resetNotes, addNote } from '../../lib/worktreeNotesStore';
import type { Note } from '../../lib/worktreeNotes';
import { useAppStore } from '../../store';
import { DevelopNotes } from '../Develop/DevelopNotes';
import { NoteCard } from './NoteCard';
import { NoteEditor } from './NoteEditor';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  resetNotes();
  useAppStore.setState({ commentDraft: null, developNoteSend: null, developNoteSendFailed: {}, developNoteReceivers: { 7: 1 } });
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

const row = (n: number, text: string): DiffRow => ({ left: { number: n, text }, right: { number: n, text }, kind: 'context' });
const ROWS = Array.from({ length: 14 }, (_, i) => row(i + 1, `line ${i + 1}`));

function render(node: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => root.render(createElement(QueryClientProvider, { client: qc }, createElement(WorktreeNotesContext.Provider, { value: { chatName: 'Refactor', range: 'unpushed', reveal: () => {}, unpushedGone: false } }, node))));
}
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const buttonByText = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim().startsWith(text));
function type(el: HTMLTextAreaElement, value: string) {
  act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const note = (over: Partial<Note> = {}): Note => ({ id: 'n1', path: 'a.ts', side: 'right', line: 5, startLine: null, range: 'branch', body: 'Rename this', quote: ['line 5'], at: 1, ...over });

describe('NoteEditor', () => {
  function open() {
    act(() => useAppStore.getState().openCommentDraft('a.ts', 'right', 12, { startLine: 10, noteSurface: 'diff' }));
    render(createElement(NoteEditor, { sessionId: 7, rows: ROWS }));
  }

  it('says the heading with the range and keeps Add and Send off while the text is blank', () => {
    open();
    expect(q('[data-note-editor]')?.textContent).toContain('✦ Note · R10-R12');
    expect(buttonByText('Add')?.disabled).toBe(true);
    expect(buttonByText('Send')?.disabled).toBe(true);
    type(q('textarea') as HTMLTextAreaElement, '   ');
    expect(buttonByText('Add')?.disabled).toBe(true);
  });

  it('adds the note with the quote of its lines and closes', () => {
    open();
    type(q('textarea') as HTMLTextAreaElement, 'Make this early-return');
    act(() => buttonByText('Add')!.click());
    expect(getNotes(7)).toMatchObject([{ path: 'a.ts', side: 'right', line: 12, startLine: 10, body: 'Make this early-return', range: 'unpushed', quote: ['line 10', 'line 11', 'line 12'] }]);
    expect(useAppStore.getState().commentDraft).toBeNull();
    expect(useAppStore.getState().developNoteSend).toBeNull();
  });

  it('sends with what was kept: the note is added and the chat is asked for all of them in the order written', () => {
    addNote(7, { path: 'b.ts', side: 'file', line: 1, startLine: null, range: null, body: 'first', quote: ['x'] });
    open();
    type(q('textarea') as HTMLTextAreaElement, 'second');
    expect(buttonByText('Send')?.title).toBe('Send this and the notes kept so far to Refactor');
    act(() => buttonByText('Send')!.click());
    const request = useAppStore.getState().developNoteSend;
    expect(request?.sessionId).toBe(7);
    expect(request?.ids).toHaveLength(2);
    expect(request?.text).toMatch(/^Notes on the working tree:\n\n1\. b\.ts:1\n/);
    expect(request?.text).toContain('2. a.ts:10-12');
    expect(request?.text).toContain('   second');
    expect(useAppStore.getState().commentDraft).toBeNull();
  });

  it('is on a full-file text with the line number alone as its place', () => {
    act(() => useAppStore.getState().openCommentDraft('a.ts', 'right', 3, { noteSurface: 'files' }));
    render(createElement(NoteEditor, { sessionId: 7, lines: ['one', 'two', 'three'] }));
    expect(q('[data-note-editor]')?.textContent).toContain('✦ Note · 3');
    type(q('textarea') as HTMLTextAreaElement, 'x');
    act(() => buttonByText('Add')!.click());
    expect(getNotes(7)).toMatchObject([{ side: 'file', line: 3, quote: ['three'] }]);
  });

  it('shows the hint instead when the line is gone, and Add waits', () => {
    act(() => useAppStore.getState().openCommentDraft('a.ts', 'right', 12, { noteSurface: 'diff' }));
    render(createElement(NoteEditor, { sessionId: 7, rows: ROWS, disabledHint: 'The line is gone' }));
    type(q('textarea') as HTMLTextAreaElement, 'x');
    expect(q('[data-note-editor]')?.textContent).toContain('The line is gone');
    expect(buttonByText('Add')?.disabled).toBe(true);
  });
});

describe('NoteCard', () => {
  it('shows the heading and the text, edits in place and deletes', () => {
    const added = addNote(7, { path: 'a.ts', side: 'left', line: 5, startLine: 3, range: 'branch', body: 'Rename this', quote: ['a', 'b', 'c'] })!;
    render(createElement(NoteCard, { sessionId: 7, note: added }));
    expect(q('[data-note-id]')?.textContent).toContain('✦ Note · L3-L5');
    expect(q('[data-note-id]')?.textContent).toContain('Rename this');
    act(() => q('button[aria-label="Edit the note"]')!.click());
    type(q('textarea') as HTMLTextAreaElement, 'Rename it to x');
    act(() => buttonByText('Save')!.click());
    expect(getNotes(7)[0]?.body).toBe('Rename it to x');
    act(() => q('button[aria-label="Delete the note"]')!.click());
    expect(getNotes(7)).toEqual([]);
  });
});

describe('DevelopNotes', () => {
  it('says the count and lists the notes in order, marking the ones whose lines changed', () => {
    const a = note({ id: 'a', body: 'first note\nmore' });
    const b = note({ id: 'b', path: 'dir/b.ts', side: 'file', line: 9, body: 'second' });
    render(createElement(DevelopNotes, { sessionId: 7, notes: [a, b], states: new Map([['a', 'same'], ['b', 'changed']] as const), onJump: () => {} }));
    expect(buttonByText('Notes 2')?.textContent).toBe('Notes 2 ▾');
    act(() => buttonByText('Notes 2')!.click());
    const items = [...document.querySelectorAll('[data-note-id]')];
    expect(items.map((i) => i.getAttribute('data-note-id'))).toEqual(['a', 'b']);
    expect(items[0]?.textContent).toContain('a.ts:R5');
    expect(items[0]?.textContent).toContain('first note');
    expect(items[0]?.textContent).not.toContain('more');
    expect(items[0]?.textContent).not.toContain('Lines changed');
    expect(items[1]?.textContent).toContain('dir/b.ts:9');
    expect(items[1]?.textContent).toContain('Lines changed');
  });

  it('jumps to a note and closes', () => {
    const jumped: string[] = [];
    render(createElement(DevelopNotes, { sessionId: 7, notes: [note({ id: 'a' })], states: new Map(), onJump: (n) => jumped.push(n.id) }));
    act(() => buttonByText('Notes 1')!.click());
    act(() => q('button[aria-label="Go to the line"]')!.click());
    expect(jumped).toEqual(['a']);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
