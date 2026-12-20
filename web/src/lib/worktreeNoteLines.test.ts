// Where a note's lines are now (docs/design.md §103 「行が変わったとき」).

import { describe, expect, it } from 'vitest';

import type { DiffRow } from '../api/types';
import { allRowSides, diffLineAt, diffNoteState, dragPlusOutcome, noteLineState, placeFileNotes, placeNotes, plusOutcome } from './worktreeNoteLines';
import type { Note } from './worktreeNotes';

const row = (l: [number, string] | null, r: [number, string] | null): DiffRow => ({
  left: l === null ? null : { number: l[0], text: l[1] },
  right: r === null ? null : { number: r[0], text: r[1] },
  kind: l === null ? 'added' : r === null ? 'removed' : l[1] === r[1] ? 'context' : 'modified',
});

const rows: DiffRow[] = [row([1, 'a'], [1, 'a']), row([2, 'old'], [2, 'new']), row(null, [3, 'added']), row([3, 'gone'], null)];

const note = (over: Partial<Note>): Note => ({ id: 'n', path: 'f.ts', side: 'right', line: 2, startLine: null, range: 'branch', body: 'b', quote: ['new'], at: 1, ...over });

describe('diffLineAt', () => {
  it('reads one side by line number', () => {
    expect(diffLineAt(rows, 'left')(2)).toBe('old');
    expect(diffLineAt(rows, 'right')(2)).toBe('new');
    expect(diffLineAt(rows, 'right')(9)).toBeUndefined();
  });
});

describe('placeNotes', () => {
  it('puts a note under the row of its end line, on its side', () => {
    const out = placeNotes([note({ id: 'r' }), note({ id: 'l', side: 'left', quote: ['old'] }), note({ id: 'g', side: 'left', line: 3, quote: ['gone'] })], 'f.ts', rows, 'branch');
    expect([...out.keys()]).toEqual([1, 3]);
    expect(out.get(1)?.map((n) => n.id)).toEqual(['r', 'l']);
    expect(out.get(3)?.map((n) => n.id)).toEqual(['g']);
  });

  it('leaves out a note whose lines read differently, whose row is gone, of another file or of a full file', () => {
    const out = placeNotes(
      [note({ id: 'edited', quote: ['was'] }), note({ id: 'gone', line: 40, quote: ['x'] }), note({ id: 'other', path: 'g.ts' }), note({ id: 'file', side: 'file' })],
      'f.ts',
      rows,
      'branch',
    );
    expect(out.size).toBe(0);
  });

  it('checks every quoted line of a range', () => {
    const range = note({ startLine: 1, line: 2, quote: ['a', 'new'] });
    expect(placeNotes([range], 'f.ts', rows, 'branch').size).toBe(1);
    expect(placeNotes([{ ...range, quote: ['a', 'edited'] }], 'f.ts', rows, 'branch').size).toBe(0);
  });
});

describe('placeFileNotes', () => {
  const lines = ['one', 'two', 'three'];
  it('places a file note by its end line when the quote still reads the same', () => {
    const ok = note({ id: 'ok', side: 'file', line: 3, startLine: 2, quote: ['two', 'three'] });
    const edited = note({ id: 'edited', side: 'file', line: 1, quote: ['uno'] });
    const past = note({ id: 'past', side: 'file', line: 9, quote: ['x'] });
    const diff = note({ id: 'diff', side: 'right', line: 1, quote: ['one'] });
    const out = placeFileNotes([ok, edited, past, diff], 'f.ts', lines);
    expect([...out.keys()]).toEqual([3]);
  });
});

describe('noteLineState', () => {
  it('is unknown while nothing is read and changed for a file that is not there', () => {
    expect(noteLineState(note({}), undefined)).toBe('unknown');
    expect(noteLineState(note({}), null)).toBe('changed');
  });
  it('compares a diff note with the rows and a file note with the lines', () => {
    expect(noteLineState(note({}), { rows })).toBe('same');
    expect(noteLineState(note({ quote: ['x'] }), { rows })).toBe('changed');
    expect(noteLineState(note({ side: 'file', line: 1, quote: ['one'] }), { lines: ['one'] })).toBe('same');
    expect(noteLineState(note({ side: 'file', line: 1, quote: ['one'] }), { lines: ['uno'] })).toBe('changed');
  });
});

describe('plusOutcome', () => {
  it('is one line for a "+" that is not the selection\'s last line', () => {
    expect(plusOutcome(null, false, 5)).toEqual({ type: 'open', line: 5 });
    expect(plusOutcome({ anchorLine: 2, endLine: 4 }, false, 5)).toEqual({ type: 'open', line: 5 });
  });
  it('is the selection\'s range for its last line, whichever way it was chosen', () => {
    expect(plusOutcome({ anchorLine: 2, endLine: 4 }, false, 4)).toEqual({ type: 'open', line: 4, startLine: 2 });
    expect(plusOutcome({ anchorLine: 4, endLine: 2 }, false, 2)).toEqual({ type: 'open', line: 4, startLine: 2 });
  });
  it('sets the range of the draft that is open, also back down to one line when the selection was one line', () => {
    expect(plusOutcome({ anchorLine: 2, endLine: 4 }, true, 4)).toEqual({ type: 'setRange', range: { start: 2, end: 4 } });
    expect(plusOutcome({ anchorLine: 3, endLine: 3 }, true, 3)).toEqual({ type: 'setRange', range: { start: 3, end: 3 } });
  });
});

describe('dragPlusOutcome', () => {
  it('opens a range, sets the open draft\'s range, and a drag that came back is one line', () => {
    expect(dragPlusOutcome(false, 5, 2)).toEqual({ type: 'open', line: 5, startLine: 2 });
    expect(dragPlusOutcome(true, 2, 5)).toEqual({ type: 'setRange', range: { start: 2, end: 5 } });
    expect(dragPlusOutcome(true, 3, 3)).toEqual({ type: 'open', line: 3 });
  });
});

describe('diffNoteState across ranges', () => {
  const right = note({ range: 'branch' });
  const left = note({ side: 'left', quote: ['old'], range: 'branch' });
  const unpushedLeft = note({ side: 'left', quote: ['old'], range: 'unpushed' });
  it('judges a right note by any range\'s diff: it is the working tree whichever is shown', () => {
    expect(diffNoteState(right, rows, 'branch')).toBe('same');
    expect(diffNoteState(right, rows, 'unpushed')).toBe('same');
    expect(diffNoteState(right, rows, 'files')).toBe('same');
    expect(diffNoteState(note({ quote: ['edited'] }), rows, 'unpushed')).toBe('changed');
  });
  it('says a right note whose file or line is not in the diff is changed in its own range and unknown in another', () => {
    expect(diffNoteState(right, null, 'branch')).toBe('changed');
    expect(diffNoteState(right, null, 'unpushed')).toBe('unknown');
    expect(diffNoteState(right, null, 'files')).toBe('changed');
    expect(diffNoteState(note({ line: 40, quote: ['x'] }), rows, 'branch')).toBe('changed');
    expect(diffNoteState(note({ line: 40, quote: ['x'] }), rows, 'unpushed')).toBe('unknown');
  });
  it('judges a left note only in the range it was written in (Files reads Branch\'s)', () => {
    expect(diffNoteState(left, rows, 'branch')).toBe('same');
    expect(diffNoteState(left, rows, 'files')).toBe('same');
    expect(diffNoteState(left, rows, 'unpushed')).toBe('unknown');
    expect(diffNoteState(unpushedLeft, rows, 'unpushed')).toBe('same');
    expect(diffNoteState(unpushedLeft, rows, 'branch')).toBe('unknown');
    expect(diffNoteState(unpushedLeft, rows, 'files')).toBe('unknown');
    expect(diffNoteState(left, null, 'branch')).toBe('changed');
    expect(diffNoteState(note({ side: 'left', quote: ['edited'], range: 'branch' }), rows, 'branch')).toBe('changed');
  });
  it('draws a card only for what is the same, and none for unknown', () => {
    expect(placeNotes([left], 'f.ts', rows, 'unpushed').size).toBe(0);
    expect(placeNotes([left], 'f.ts', rows, 'files').size).toBe(1);
    expect(placeNotes([right], 'f.ts', rows, 'unpushed').size).toBe(1);
  });
  it('is read the same way for the list (a note with no range counts as the branch\'s)', () => {
    expect(noteLineState(left, { rows }, 'unpushed')).toBe('unknown');
    expect(noteLineState(left, { rows }, 'branch')).toBe('same');
    expect(noteLineState(right, null, 'unpushed')).toBe('unknown');
  });
});

describe('allRowSides', () => {
  it('gives every side that has a line, far context rows too', () => {
    const many = [row([1, 'a'], [1, 'a']), row(null, [2, 'x']), row([2, 'y'], null)];
    expect([...allRowSides(many)]).toEqual([
      [0, { left: true, right: true }],
      [1, { left: false, right: true }],
      [2, { left: true, right: false }],
    ]);
  });
});
