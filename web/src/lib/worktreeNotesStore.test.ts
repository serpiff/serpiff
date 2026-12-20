// @vitest-environment happy-dom
// The notes not sent yet, kept per worktree session (docs/design.md §103 「保存」).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NOTE_BODY_MAX_BYTES } from './worktreeNotes';
import {
  addNote,
  DEVELOP_NOTES_KEY,
  flushNotes,
  getNotes,
  MAX_STORED_NOTE_BYTES,
  MAX_STORED_NOTE_SESSIONS,
  NOTES_PERSIST_DELAY_MS,
  reloadNotes,
  removeNotes,
  removeSessionNotes,
  resetNotes,
  updateNoteBody,
} from './worktreeNotesStore';
import type { NewNote } from './worktreeNotesStore';

const fields = (over: Partial<NewNote> = {}): NewNote => ({ path: 'a.ts', side: 'right', line: 3, startLine: null, range: 'branch', body: 'hello', quote: ['x'], ...over });
const stored = () => JSON.parse(localStorage.getItem(DEVELOP_NOTES_KEY) ?? 'null') as Record<string, { n: { id: string; body: string }[]; at: number }> | null;
const bytesOf = (s: string) => new TextEncoder().encode(s).length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  localStorage.clear();
  resetNotes();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('worktreeNotesStore', () => {
  it('adds notes at the end, in the order written, per session', () => {
    const a = addNote(1, fields({ body: 'first' }));
    const b = addNote(1, fields({ body: 'second', line: 9 }));
    addNote(2, fields({ body: 'other' }));
    expect(getNotes(1).map((n) => n.body)).toEqual(['first', 'second']);
    expect(getNotes(2).map((n) => n.body)).toEqual(['other']);
    expect(a?.id).not.toBe(b?.id);
    expect(getNotes(3)).toEqual([]);
  });

  it('gives the same array until something changes', () => {
    addNote(1, fields());
    expect(getNotes(1)).toBe(getNotes(1));
    expect(getNotes(7)).toBe(getNotes(8));
  });

  it('refuses a blank body and one over 8 KiB', () => {
    expect(addNote(1, fields({ body: '  \n' }))).toBeNull();
    expect(addNote(1, fields({ body: 'a'.repeat(NOTE_BODY_MAX_BYTES + 1) }))).toBeNull();
    expect(addNote(1, fields({ body: 'a'.repeat(NOTE_BODY_MAX_BYTES) }))).not.toBeNull();
    expect(getNotes(1)).toHaveLength(1);
  });

  it('edits the body in place and removes by id', () => {
    const a = addNote(1, fields({ body: 'a' }))!;
    const b = addNote(1, fields({ body: 'b' }))!;
    expect(updateNoteBody(1, a.id, 'a2')).toBe(true);
    expect(getNotes(1).map((n) => n.body)).toEqual(['a2', 'b']);
    expect(updateNoteBody(1, a.id, ' ')).toBe(false);
    expect(updateNoteBody(1, 'nope', 'x')).toBe(false);
    removeNotes(1, [a.id]);
    expect(getNotes(1).map((n) => n.id)).toEqual([b.id]);
    removeSessionNotes(1);
    expect(getNotes(1)).toEqual([]);
  });

  it('writes localStorage after a pause and reads it back after a restart', () => {
    addNote(1, fields({ body: 'kept' }));
    expect(stored()).toBeNull();
    vi.advanceTimersByTime(NOTES_PERSIST_DELAY_MS);
    expect(stored()?.['1']?.n[0]?.body).toBe('kept');
    resetNotes();
    expect(getNotes(1).map((n) => n.body)).toEqual(['kept']);
  });

  it('removes the key once nothing is left', () => {
    const a = addNote(1, fields())!;
    flushNotes();
    expect(stored()).not.toBeNull();
    removeNotes(1, [a.id]);
    flushNotes();
    expect(localStorage.getItem(DEVELOP_NOTES_KEY)).toBeNull();
  });

  it('keeps working when localStorage is not usable', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    addNote(1, fields({ body: 'memory' }));
    expect(() => flushNotes()).not.toThrow();
    expect(getNotes(1).map((n) => n.body)).toEqual(['memory']);
  });

  it('drops the oldest sessions past the count limit', () => {
    for (let i = 1; i <= MAX_STORED_NOTE_SESSIONS + 3; i++) {
      vi.setSystemTime(1_000_000 + i);
      addNote(i, fields());
    }
    flushNotes();
    const keys = Object.keys(stored()!);
    expect(keys).toHaveLength(MAX_STORED_NOTE_SESSIONS);
    expect(keys).not.toContain('1');
    expect(keys).toContain(String(MAX_STORED_NOTE_SESSIONS + 3));
    // The ones left out stay in memory.
    expect(getNotes(1)).toHaveLength(1);
  });

  it('drops the oldest sessions past the size limit and keeps the file within it', () => {
    const body = 'x'.repeat(NOTE_BODY_MAX_BYTES);
    for (let s = 1; s <= 12; s++) {
      vi.setSystemTime(1_000_000 + s);
      for (let i = 0; i < 6; i++) addNote(s, fields({ body }));
    }
    flushNotes();
    const raw = localStorage.getItem(DEVELOP_NOTES_KEY)!;
    expect(bytesOf(raw)).toBeLessThanOrEqual(MAX_STORED_NOTE_BYTES);
    const keys = Object.keys(stored()!);
    expect(keys).toContain('12');
    expect(keys).not.toContain('1');
  });

  it('starts empty on a broken value and drops a note that is not whole', () => {
    localStorage.setItem(DEVELOP_NOTES_KEY, '{nope');
    resetNotes();
    expect(getNotes(1)).toEqual([]);
    localStorage.setItem(DEVELOP_NOTES_KEY, '[1,2]');
    resetNotes();
    expect(getNotes(1)).toEqual([]);
    const good = { id: 'a', path: 'a.ts', side: 'file', line: 2, startLine: 1, range: null, body: 'ok', quote: ['p', 'q'], at: 1 };
    localStorage.setItem(
      DEVELOP_NOTES_KEY,
      JSON.stringify({
        '1': { n: [good, { ...good, id: 'b', side: 'middle' }, { ...good, id: 'c', startLine: 5 }, { ...good, id: 'd', body: ' ' }, 'x', null], at: 5 },
        '2': { n: 'nope', at: 1 },
        abc: { n: [good], at: 1 },
        '3': { n: [good] },
      }),
    );
    resetNotes();
    expect(getNotes(1).map((n) => n.id)).toEqual(['a']);
    expect(getNotes(2)).toEqual([]);
    expect(getNotes(3)).toEqual([]);
  });

  it('takes in what another window wrote, except the sessions this window changed', () => {
    addNote(1, fields({ body: 'mine' }));
    flushNotes();
    addNote(1, fields({ body: 'mine too' }));
    const theirs = { id: 't', path: 'b.ts', side: 'right', line: 1, startLine: null, range: 'branch', body: 'theirs', quote: [], at: 9 };
    localStorage.setItem(DEVELOP_NOTES_KEY, JSON.stringify({ '1': { n: [theirs], at: 9 }, '2': { n: [theirs], at: 9 } }));
    reloadNotes();
    // Session 1 was changed here and not written yet: it wins; session 2 is theirs.
    expect(getNotes(1).map((n) => n.body)).toEqual(['mine', 'mine too']);
    expect(getNotes(2).map((n) => n.body)).toEqual(['theirs']);
    flushNotes();
    expect(stored()?.['2']).toBeDefined();
    expect(stored()?.['1']?.n).toHaveLength(2);
  });

  it('drops a session the other window removed', () => {
    addNote(1, fields());
    flushNotes();
    localStorage.removeItem(DEVELOP_NOTES_KEY);
    reloadNotes();
    expect(getNotes(1)).toEqual([]);
  });
});

describe('the range a note was written in', () => {
  it('is kept with the note, and a stored note with none is the branch\'s (a full-file note has none)', () => {
    addNote(1, fields({ range: 'unpushed', side: 'left' }));
    flushNotes();
    resetNotes();
    expect(getNotes(1)[0]?.range).toBe('unpushed');
    const old = { id: 'o', path: 'a.ts', side: 'right', line: 1, startLine: null, body: 'old', quote: ['x'], at: 1 };
    const oldFile = { ...old, id: 'f', side: 'file' };
    localStorage.setItem(DEVELOP_NOTES_KEY, JSON.stringify({ '2': { n: [old, oldFile, { ...old, id: 'u', range: 'unpushed' }, { ...old, id: 'bad', range: 'x' }], at: 1 } }));
    resetNotes();
    expect(getNotes(2).map((n) => [n.id, n.range])).toEqual([['o', 'branch'], ['f', null], ['u', 'unpushed'], ['bad', 'branch']]);
  });
});
