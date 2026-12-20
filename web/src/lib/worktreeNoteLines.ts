// Where a worktree note's lines are in what is on screen now (docs/design.md §103 「行が変わったとき」): a diff's rows or a file's lines. A note
// whose lines read differently from its quote is not drawn under the line; the list says `Lines changed` instead. Pure.

import type { DiffRow, DiffSide } from '../api/types';
import { lineRowIndex } from './comments';
import type { CommentableSides } from './comments';
import { cutQuoteLine, noteLinesChanged, noteStart } from './worktreeNotes';
import type { Note, NoteRange } from './worktreeNotes';

/** One side's text of a file's diff, by line number (the lines the diff has: a gap folded into one row is not here). */
export function diffLineAt(rows: readonly DiffRow[], side: DiffSide): (n: number) => string | undefined {
  const byNumber = new Map<number, string>();
  for (const row of rows) {
    const line = side === 'left' ? row.left : row.right;
    if (line !== null) byNumber.set(line.number, line.text);
  }
  return (n) => byNumber.get(n);
}

/** `rows`' lines of `side` and `lines` of a full file, as the same reader `noteLinesChanged` takes. */
export function fileLineAt(lines: readonly string[]): (n: number) => string | undefined {
  return (n) => lines[n - 1];
}

/** The range of the changes now shown, as a note's `range` says it: `Files` reads `Branch`'s snapshot. */
export type ShownRange = NoteRange | 'files';

/** The range whose snapshot is on screen (`Files` reads `Branch`'s). */
export function snapshotNoteRange(shown: ShownRange): NoteRange {
  return shown === 'files' ? 'branch' : shown;
}

/** How a note's quoted lines compare with a text: all there and the same, one of them different, or none different but some missing. */
function compareQuote(note: Pick<Note, 'line' | 'startLine' | 'quote'>, lineAt: (n: number) => string | null | undefined): 'same' | 'differs' | 'missing' {
  let missing = false;
  const start = noteStart(note);
  for (let i = 0; i < note.quote.length; i++) {
    if (start + i > note.line) break;
    const now = lineAt(start + i);
    if (now === null || now === undefined) missing = true;
    else if (cutQuoteLine(now) !== note.quote[i]) return 'differs';
  }
  return missing ? 'missing' : 'same';
}

/**
 * What a diff note's lines are in the changes shown now (§103 「行が変わったとき」). `rows`: the file's diff rows in the snapshot shown, or `null` when the file is not
 * in it. The right side is the working tree whichever range is shown, so it is judged by any range's diff; the left side is the base of the range it was
 * written in, so it is judged only while that range's snapshot is shown. What cannot be told from this snapshot (a range other than the note's does not show
 * its line, or its file) is `unknown`: no card, and no `Lines changed` either.
 */
export function diffNoteState(note: Note, rows: readonly DiffRow[] | null, shown: ShownRange): NoteLineState {
  const sameRange = (note.range ?? 'branch') === snapshotNoteRange(shown);
  if (note.side === 'left' && !sameRange) return 'unknown';
  if (rows === null) return sameRange ? 'changed' : 'unknown';
  const side = note.side === 'left' ? 'left' : 'right';
  const found = compareQuote(note, diffLineAt(rows, side));
  if (found === 'same') return 'same';
  if (found === 'differs') return 'changed';
  return sameRange ? 'changed' : 'unknown';
}

/**
 * The notes of a diff file that stand under a row (§103): those of its two sides whose end line is a row of `rows` and whose quoted lines still read
 * the same in the range shown (`diffNoteState`). By the end line's row index, in the order the notes were written. A note on a full file's text
 * (`side: 'file'`) is not here.
 */
export function placeNotes(notes: readonly Note[], path: string, rows: readonly DiffRow[], shown: ShownRange): Map<number, Note[]> {
  const out = new Map<number, Note[]>();
  if (notes.length === 0) return out;
  for (const note of notes) {
    if (note.path !== path || note.side === 'file') continue;
    if (diffNoteState(note, rows, shown) !== 'same') continue;
    const row = lineRowIndex(rows, note.side, note.line);
    if (row === null) continue;
    const at = out.get(row);
    if (at === undefined) out.set(row, [note]);
    else at.push(note);
  }
  return out;
}

/** Every row's sides that have a line (§103): a note takes any line of the diff, where a comment takes only those GitHub accepts (`commentableRows`). */
export function allRowSides(rows: readonly DiffRow[]): Map<number, CommentableSides> {
  const out = new Map<number, CommentableSides>();
  rows.forEach((row, i) => {
    const left = row.left !== null;
    const right = row.right !== null;
    if (left || right) out.set(i, { left, right });
  });
  return out;
}

/**
 * The notes of a full file that stand under a line (§103): those of `side: 'file'` on `path` whose end line is in `lines` and whose
 * quoted lines still read the same. Keyed by the end line (1-based).
 */
export function placeFileNotes(notes: readonly Note[], path: string, lines: readonly string[]): Map<number, Note[]> {
  const out = new Map<number, Note[]>();
  const reader = fileLineAt(lines);
  for (const note of notes) {
    if (note.path !== path || note.side !== 'file' || note.line > lines.length) continue;
    if (noteLinesChanged(note, reader)) continue;
    const at = out.get(note.line);
    if (at === undefined) out.set(note.line, [note]);
    else at.push(note);
  }
  return out;
}

/** What a note's lines are now, as far as it can be told (`unknown`: not read yet). */
export type NoteLineState = 'same' | 'changed' | 'unknown';

/**
 * The state of one note for the list, from what is read of its file: a diff note from the file's diff rows in the snapshot shown (`undefined` while
 * the diff is not read, `null` when the file is not in it) and a file note from the file's lines (the same; a file that is gone counts as changed).
 */
export function noteLineState(note: Note, source: { rows: readonly DiffRow[] } | { lines: readonly string[] } | null | undefined, shown: ShownRange = 'branch'): NoteLineState {
  if (source === undefined) return 'unknown';
  if (note.side === 'file') {
    if (source === null) return 'changed';
    return 'lines' in source && !noteLinesChanged(note, fileLineAt(source.lines)) ? 'same' : 'changed';
  }
  return diffNoteState(note, source !== null && 'rows' in source ? source.rows : null, shown);
}

// -- the full-file text's line selection (docs/design.md §103: the same gestures as the diff's, with every line a place for a note) --

/** The line numbers chosen on a full-file text, the first and the last chosen (either can be the lower). */
export interface FileLineSelection {
  anchorLine: number;
  endLine: number;
}

/** The range a selection covers, low to high. */
export function selectionRange(sel: FileLineSelection): { start: number; end: number } {
  return { start: Math.min(sel.anchorLine, sel.endLine), end: Math.max(sel.anchorLine, sel.endLine) };
}

/** What a finished choice does to the note's draft: the open draft here takes the range, or a draft is opened (`startLine` for a range). */
export type FileNoteOutcome = { type: 'setRange'; range: { start: number; end: number } } | { type: 'open'; line: number; startLine?: number };

/**
 * What the "+" of `line` does (docs/design.md §103, like `selectionOutcome` for the diff): the last-chosen line of a selection makes the
 * selection's range (an open draft here takes it — down to one line when the selection was one line itself, the way back with the text
 * kept), any other "+" is one line.
 */
export function plusOutcome(selection: FileLineSelection | null, draftHere: boolean, line: number): FileNoteOutcome {
  if (selection === null || selection.endLine !== line) return { type: 'open', line };
  const range = selectionRange(selection);
  const oneLine = range.start === range.end;
  if (draftHere && (!oneLine || selection.anchorLine === selection.endLine)) return { type: 'setRange', range };
  return oneLine ? { type: 'open', line: range.end } : { type: 'open', line: range.end, startLine: range.start };
}

/** What a "+" dragged from one line to another does: the same as {@link plusOutcome}, with the range the drag covered. */
export function dragPlusOutcome(draftHere: boolean, anchorLine: number, endLine: number): FileNoteOutcome {
  const range = { start: Math.min(anchorLine, endLine), end: Math.max(anchorLine, endLine) };
  if (range.start === range.end) return { type: 'open', line: range.end };
  return draftHere ? { type: 'setRange', range } : { type: 'open', line: range.end, startLine: range.start };
}
