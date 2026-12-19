// Notes on the lines of a worktree, for Claude (docs/design.md §103 「メモ」「送る」「行が変わったとき」): the note's shape, the rules
// around its text, the message that sends them to the chat, and whether the lines a note was written on still read the same.
// Pure; where they are kept is `worktreeNotesStore.ts`.

import { langByExtension } from './langByExtension';

/**
 * Which text a note's line is in: a diff's base (`left`) or working tree (`right`) side, or the file read in full (`file`, the
 * `Files` range and the full-file pane). Only `left` is a line that is not in the working tree.
 */
export type NoteSide = 'left' | 'right' | 'file';

/** The diff range a note was written in (§103): the left side is that range's base (`Branch`'s base branch, `Unpushed`'s pull request head). */
export type NoteRange = 'branch' | 'unpushed';

export interface Note {
  id: string;
  path: string;
  side: NoteSide;
  /** The (last) line the note is on, 1-based on its side. */
  line: number;
  /** The first line of a range (`< line`), `null` for one line. */
  startLine: number | null;
  /** The range of the changes a diff note was written in; `null` for a note on a full file. A stored note with none (written before this was kept) is `branch`. */
  range: NoteRange | null;
  /** What the reader wrote (at most {@link NOTE_BODY_MAX_BYTES} UTF-8 bytes). */
  body: string;
  /**
   * The lines the note was written on, as they read then (the first {@link NOTE_QUOTE_MAX_LINES} of a longer range): what is sent
   * with it so Claude can find the place once the file has moved, and what "did the lines change" is judged by.
   */
  quote: string[];
  /** When it was written (ms). */
  at: number;
}

/** The longest body, in UTF-8 bytes. */
export const NOTE_BODY_MAX_BYTES = 8 * 1024;
/** How many lines of a range are quoted. */
export const NOTE_QUOTE_MAX_LINES = 20;
/** The longest quoted line, in characters: a longer one is cut (a minified file's line would fill the stored budget by itself). */
export const NOTE_QUOTE_LINE_MAX_CHARS = 500;

/** A line as it is quoted: cut to {@link NOTE_QUOTE_LINE_MAX_CHARS} characters (by code point). */
export function cutQuoteLine(line: string): string {
  return line.length <= NOTE_QUOTE_LINE_MAX_CHARS ? line : Array.from(line).slice(0, NOTE_QUOTE_LINE_MAX_CHARS).join('');
}

const encoder = new TextEncoder();

export function noteBodyBytes(body: string): number {
  return encoder.encode(body).length;
}

/** Whether `body` can be added or sent as a note: not blank, and within {@link NOTE_BODY_MAX_BYTES}. */
export function noteBodyOk(body: string): boolean {
  return body.trim() !== '' && noteBodyBytes(body) <= NOTE_BODY_MAX_BYTES;
}

/** The first line of the range a note is on. */
export function noteStart(note: Pick<Note, 'line' | 'startLine'>): number {
  return note.startLine ?? note.line;
}

/**
 * The place of a note as the editor's heading and the list say it (§103): `R12` / `R12-R14` / `L7` in a diff, `12` / `12-14`
 * in a file read in full.
 */
export function noteRangeLabel(note: Pick<Note, 'side' | 'line' | 'startLine'>): string {
  const mark = note.side === 'left' ? 'L' : note.side === 'right' ? 'R' : '';
  const start = noteStart(note);
  return start === note.line ? `${mark}${note.line}` : `${mark}${start}-${mark}${note.line}`;
}

/** The lines of `[start, end]` that a note quotes: the range, cut to {@link NOTE_QUOTE_MAX_LINES}, read through `lineAt`. */
export function quoteOf(start: number, end: number, lineAt: (n: number) => string | null | undefined): string[] {
  const out: string[] = [];
  for (let n = start; n <= end && out.length < NOTE_QUOTE_MAX_LINES; n++) out.push(cutQuoteLine(lineAt(n) ?? ''));
  return out;
}

/**
 * Whether the lines a note was written on now read differently (§103 「行が変わったとき」): `lineAt` gives a line's text in the
 * same text the note was written on (a diff's side, or the file), `null` / `undefined` for a line that is not there. Only the
 * quoted lines are compared; a line that is gone counts as changed. Nothing is looked for elsewhere (the quote may match in many
 * places), so a note whose lines moved is "changed" too.
 */
export function noteLinesChanged(note: Pick<Note, 'line' | 'startLine' | 'quote'>, lineAt: (n: number) => string | null | undefined): boolean {
  const start = noteStart(note);
  for (let i = 0; i < note.quote.length; i++) {
    if (start + i > note.line) break;
    const now = lineAt(start + i);
    if (now === null || now === undefined || cutQuoteLine(now) !== note.quote[i]) return true;
  }
  return false;
}

/** The longest run of backticks in `lines`. */
function longestBackticks(lines: readonly string[]): number {
  let longest = 0;
  for (const line of lines) {
    for (const run of line.match(/`+/g) ?? []) if (run.length > longest) longest = run.length;
  }
  return longest;
}

/** `text` with every non-empty line indented under a list number (an empty line stays empty: no trailing spaces). */
function indented(text: string, indent: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? line : `${indent}${line}`))
    .join('\n');
}

/**
 * The text that sends `notes` to the chat as one message (§103 「送る」): `Notes on the working tree:` and a numbered item per
 * note, in the order given. An item is `path:line` / `path:start-end` (a left side's with ` (base side, removed in the working
 * tree)`: that line is not in the working tree), the quoted lines in a code block (its language from the file's extension, none
 * when unknown; `…` after the {@link NOTE_QUOTE_MAX_LINES} lines of a longer range, each line cut to {@link NOTE_QUOTE_LINE_MAX_CHARS} characters; the fence is longer than any run of backticks
 * of three or more in it), then the body as it was written (only its trailing whitespace is dropped).
 */
export function buildNotesMessage(notes: readonly Note[]): string {
  const items = notes.map((note, i) => {
    const start = noteStart(note);
    const where = `${note.path}:${start === note.line ? note.line : `${start}-${note.line}`}${note.side === 'left' ? ' (base side, removed in the working tree)' : ''}`;
    // Under the number's text: as wide as `10. `, so that from the tenth on the lines still belong to the list item (CommonMark).
    const indent = ' '.repeat(String(i + 1).length + 2);
    const parts = [`${i + 1}. ${where}`];
    if (note.quote.length > 0) {
      const lines = [...note.quote];
      if (note.line - start + 1 > note.quote.length) lines.push('…');
      const longest = longestBackticks(lines);
      const fence = '`'.repeat(Math.max(3, longest + 1));
      parts.push(indented(`${fence}${langByExtension(note.path) ?? ''}\n${lines.join('\n')}\n${fence}`, indent));
    }
    parts.push(indented(note.body.trimEnd(), indent));
    return parts.join('\n');
  });
  return `Notes on the working tree:\n\n${items.join('\n\n')}`;
}

/** A new note's id: unique among one browser's notes (the time and a random tail). */
export function newNoteId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
