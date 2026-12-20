// The notes for Claude (docs/design.md §103): the text that sends them, the place label and the check that the lines still read the same.

import { describe, expect, it } from 'vitest';

import { buildNotesMessage, cutQuoteLine, NOTE_QUOTE_LINE_MAX_CHARS, noteBodyBytes, noteBodyOk, noteLinesChanged, noteRangeLabel, NOTE_BODY_MAX_BYTES, NOTE_QUOTE_MAX_LINES, quoteOf } from './worktreeNotes';
import type { Note } from './worktreeNotes';

const note = (over: Partial<Note> = {}): Note => ({
  id: 'n1',
  path: 'crates/core/src/session.rs',
  side: 'right',
  line: 120,
  startLine: null,
  range: 'branch',
  body: 'Return early here',
  quote: ['    let x = 1;'],
  at: 1,
  ...over,
});

describe('noteBodyOk', () => {
  it('refuses a blank body', () => {
    expect(noteBodyOk('')).toBe(false);
    expect(noteBodyOk('  \n\t ')).toBe(false);
    expect(noteBodyOk('x')).toBe(true);
  });

  it('counts UTF-8 bytes, 8 KiB at most', () => {
    expect(noteBodyOk('a'.repeat(NOTE_BODY_MAX_BYTES))).toBe(true);
    expect(noteBodyOk('a'.repeat(NOTE_BODY_MAX_BYTES + 1))).toBe(false);
    // 3 bytes each: 2731 characters are 8193 bytes.
    expect(noteBodyBytes('あ'.repeat(2731))).toBe(8193);
    expect(noteBodyOk('あ'.repeat(2730))).toBe(true);
    expect(noteBodyOk('あ'.repeat(2731))).toBe(false);
  });
});

describe('noteRangeLabel', () => {
  it('says R12 / R12-R14 / L7 in a diff and 12 / 12-14 in a file', () => {
    expect(noteRangeLabel({ side: 'right', line: 12, startLine: null })).toBe('R12');
    expect(noteRangeLabel({ side: 'right', line: 14, startLine: 12 })).toBe('R12-R14');
    expect(noteRangeLabel({ side: 'left', line: 7, startLine: null })).toBe('L7');
    expect(noteRangeLabel({ side: 'left', line: 9, startLine: 7 })).toBe('L7-L9');
    expect(noteRangeLabel({ side: 'file', line: 12, startLine: null })).toBe('12');
    expect(noteRangeLabel({ side: 'file', line: 14, startLine: 12 })).toBe('12-14');
  });
});

describe('quoteOf', () => {
  it('reads the range through lineAt and stops at 20 lines', () => {
    const at = (n: number) => `line ${n}`;
    expect(quoteOf(3, 5, at)).toEqual(['line 3', 'line 4', 'line 5']);
    const long = quoteOf(1, 50, at);
    expect(long).toHaveLength(NOTE_QUOTE_MAX_LINES);
    expect(long[19]).toBe('line 20');
  });

  it('leaves a line that is not there empty', () => {
    expect(quoteOf(1, 2, (n) => (n === 1 ? 'a' : undefined))).toEqual(['a', '']);
  });
});

describe('noteLinesChanged', () => {
  const lines = ['a', 'b', 'c'];
  const at = (n: number) => lines[n - 1];
  it('is false while the quoted lines read the same', () => {
    expect(noteLinesChanged({ line: 3, startLine: 2, quote: ['b', 'c'] }, at)).toBe(false);
  });
  it('is true when a line differs or is gone', () => {
    expect(noteLinesChanged({ line: 3, startLine: 2, quote: ['b', 'x'] }, at)).toBe(true);
    expect(noteLinesChanged({ line: 4, startLine: null, quote: ['d'] }, at)).toBe(true);
    expect(noteLinesChanged({ line: 1, startLine: null, quote: ['a'] }, () => null)).toBe(true);
  });
  it('compares only the quoted lines of a long range', () => {
    const quote = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    const same = (n: number) => (n <= 20 ? `l${n}` : 'changed after the quote');
    expect(noteLinesChanged({ line: 30, startLine: 1, quote }, same)).toBe(false);
  });
});

describe('buildNotesMessage', () => {
  it('numbers the notes under the heading, with the place, the quote and the body', () => {
    const text = buildNotesMessage([
      note({ line: 122, startLine: 120, quote: ['fn a() {', '    1', '}'], body: 'Return early here' }),
      note({ id: 'n2', path: 'web/src/foo.ts', line: 8, quote: ['const x = 1;'], body: 'Rename it\nand add a test' }),
    ]);
    expect(text).toBe(
      [
        'Notes on the working tree:',
        '',
        '1. crates/core/src/session.rs:120-122',
        '   ```rust',
        '   fn a() {',
        '       1',
        '   }',
        '   ```',
        '   Return early here',
        '',
        '2. web/src/foo.ts:8',
        '   ```typescript',
        '   const x = 1;',
        '   ```',
        '   Rename it',
        '   and add a test',
      ].join('\n'),
    );
  });

  it('marks a base side line as not in the working tree', () => {
    const text = buildNotesMessage([note({ side: 'left', line: 8, path: 'a.ts', quote: ['old'] })]);
    expect(text).toContain('1. a.ts:8 (base side, removed in the working tree)');
  });

  it('leaves the language out when the extension is not known', () => {
    const text = buildNotesMessage([note({ path: 'notes.zzz', quote: ['x'] })]);
    expect(text).toContain('   ```\n   x\n   ```');
  });

  it('adds … after 20 quoted lines of a longer range', () => {
    const quote = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    const text = buildNotesMessage([note({ path: 'a.ts', startLine: 1, line: 30, quote })]);
    expect(text).toContain('a.ts:1-30');
    expect(text).toContain('   l20\n   …\n   ```');
    // Exactly 20 lines have no mark.
    expect(buildNotesMessage([note({ path: 'a.ts', startLine: 1, line: 20, quote })])).not.toContain('…');
  });

  it('makes the fence longer than any run of three or more backticks in the quote', () => {
    const text = buildNotesMessage([note({ path: 'a.md', quote: ['use ``` here', '````'] })]);
    expect(text).toContain('   `````markdown\n');
    expect(text).toContain('\n   `````\n');
    // Two backticks do not change the fence.
    expect(buildNotesMessage([note({ path: 'a.md', quote: ['a `` b'] })])).toContain('   ```markdown\n');
  });

  it('keeps the body as written, only dropping what trails it, and no spaces on an empty line', () => {
    const text = buildNotesMessage([note({ body: 'one\n\n  two  \n\n' })]);
    expect(text.endsWith('   one\n\n     two')).toBe(true);
  });

  it('has no code block for a note with no quote', () => {
    expect(buildNotesMessage([note({ quote: [] })])).toBe('Notes on the working tree:\n\n1. crates/core/src/session.rs:120\n   Return early here');
  });
});

describe('the notes\' text under a number as wide as 10.', () => {
  it('indents by the width of the number, so the tenth on still belongs to the list item', () => {
    const notes = Array.from({ length: 10 }, (_, i) => note({ id: `n${i}`, body: `body ${i + 1}`, quote: ['x'] }));
    const text = buildNotesMessage(notes);
    expect(text).toContain('\n2. crates/core/src/session.rs:120\n   ```rust\n   x\n   ```\n   body 2\n');
    expect(text).toContain('\n10. crates/core/src/session.rs:120\n    ```rust\n    x\n    ```\n    body 10');
  });
});

describe('the quote\'s lines', () => {
  it('are cut to 500 characters, by code point, when quoted', () => {
    const long = 'a'.repeat(NOTE_QUOTE_LINE_MAX_CHARS + 40);
    expect(cutQuoteLine(long)).toHaveLength(NOTE_QUOTE_LINE_MAX_CHARS);
    expect(cutQuoteLine('short')).toBe('short');
    expect(Array.from(cutQuoteLine('😀'.repeat(600)))).toHaveLength(NOTE_QUOTE_LINE_MAX_CHARS);
    expect(quoteOf(1, 1, () => long)).toEqual([long.slice(0, NOTE_QUOTE_LINE_MAX_CHARS)]);
  });

  it('are compared at the cut length, so a long line that did not change is not "changed"', () => {
    const long = 'b'.repeat(900);
    const quote = quoteOf(1, 1, () => long);
    expect(noteLinesChanged({ line: 1, startLine: null, quote }, () => long)).toBe(false);
    expect(noteLinesChanged({ line: 1, startLine: null, quote }, () => `c${long}`)).toBe(true);
  });
});
