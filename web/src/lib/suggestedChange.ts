import type { DiffRow, DiffSide, LineThread } from '../api/types';
import { langByExtension } from './langByExtension';

/** The lines a suggested change replaces, read off the current diff rows
 * (docs/design.md §16 "Suggested changes"): `startLine` is the number of the
 * first one (on the thread's own side), `lines` their text in order. */
export interface SuggestionOriginal {
  startLine: number;
  lines: string[];
}

/**
 * The original lines a thread's ```` ```suggestion ```` block replaces, from
 * `rows` (a file's `FileDiff.rows`, or rendered mode's `diffRows`) — the
 * thread's own side's `Line.text` for `start_line ?? line` through `line`.
 * GitHub's `bodyHTML` is deliberately not used for this (§16 "Suggested
 * changes": it would bring external HTML inside the §19 trust boundary).
 *
 * `null` — nothing trustworthy to show — when the thread is outdated, has no
 * `line` (anchored nowhere), or any line of the range is missing from `rows`
 * (the file's diff doesn't contain it, e.g. the session isn't at GitHub's
 * head). `rows` is walked once, matching by line number rather than assuming
 * it is sorted, so a range costs O(rows) instead of one
 * `lib/comments.ts` `lineRowIndex` scan per line.
 */
export function suggestionOriginal(
  rows: readonly DiffRow[],
  thread: Pick<LineThread, 'side' | 'line' | 'start_line' | 'outdated'>,
): SuggestionOriginal | null {
  if (thread.outdated || thread.line === null) return null;
  const end = thread.line;
  const start = thread.start_line ?? end;
  if (start > end) return null;
  const found = new Map<number, string>();
  for (const row of rows) {
    const line = thread.side === 'left' ? row.left : row.right;
    if (line && line.number >= start && line.number <= end && !found.has(line.number)) {
      found.set(line.number, line.text);
    }
  }
  const lines: string[] = [];
  for (let n = start; n <= end; n++) {
    const text = found.get(n);
    if (text === undefined) return null;
    lines.push(text);
  }
  return { startLine: start, lines };
}

/**
 * A ```` ```suggestion ```` block's content as lines. `text` is the server's
 * code segment text, which already lacks the newline before the closing fence
 * (`strip_one_trailing_newline`, `crates/core/src/markdown.rs`), so it is
 * split as is: `a\n` is `['a', '']` (a deliberate trailing blank line). CRLF
 * is read as LF — a comment typed on a CRLF platform must not leave a stray
 * `\r` at every line end of the `+` side.
 *
 * An empty `text` is ambiguous on the wire — a fence with nothing in it (GitHub
 * reads it as "delete the range") and a fence around one blank line both give
 * `""` — so the segment's own source lines tell them apart: the closing fence
 * is on the very next line (`end_line - start_line <= 1`) → `[]`, otherwise
 * there is a blank line between → `['']`. Limit: an unclosed fence (no closing
 * fence before the end of the document) around one blank line also spans
 * `end_line - start_line === 1`, so it reads as an empty block; the server's
 * output alone can't tell them apart.
 */
export function suggestionLines(text: string, startLine: number, endLine: number): string[] {
  if (text === '') return endLine - startLine <= 1 ? [] : [''];
  return text.replace(/\r\n/g, '\n').split('\n');
}

/** What `Markdown` needs to draw a ```` ```suggestion ```` segment as a
 * change: the file's language (Shiki), the lines it replaces (`null` when
 * they can't be read off the current diff) and whether that is because the
 * thread is outdated (the header says so). */
export interface SuggestionContext {
  lang: string | null;
  original: SuggestionOriginal | null;
  outdated: boolean;
}

/**
 * The context for a thread's suggestion blocks, or `undefined` when none of
 * its comments has one (nothing to read off `rows` then). The original lines
 * are only read when the session's diff is at GitHub's head
 * (`headMatches`) — otherwise a thread's line numbers are in a different
 * space from `rows` and would pick the wrong lines.
 */
export function suggestionContext(
  thread: Pick<LineThread, 'side' | 'line' | 'start_line' | 'outdated' | 'path' | 'comments'>,
  rows: readonly DiffRow[],
  headMatches: boolean,
): SuggestionContext | undefined {
  const has = thread.comments.some((c) =>
    c.body_rendered.segments.some((seg) => seg.type === 'code' && seg.lang === 'suggestion'),
  );
  if (!has) return undefined;
  return {
    lang: langByExtension(thread.path),
    original: headMatches ? suggestionOriginal(rows, thread) : null,
    outdated: thread.outdated,
  };
}

/** What the editor's "Suggest change" button appends: `text` goes at the end
 * of the textarea's value, `cursor` is where the caret goes afterwards as an
 * offset from the start of `text` (that is, from the old `value.length`). */
export interface SuggestionInsert {
  text: string;
  cursor: number;
}

/**
 * The text the editor's "Suggest change" button appends (docs/design.md §16
 * "Suggested changes" "書く"): an opening ```` ```suggestion ```` fence, the
 * original `lines` verbatim, a closing fence. It always goes at the END of
 * `value` (the textarea's content), wherever the caret or selection is — like
 * GitHub's web "Add a suggestion".
 *
 * - When `value` doesn't end at a line start, one newline goes first (no
 *   blank line is added, so appended blocks stack on consecutive lines). A
 *   whitespace-only last line counts as text.
 * - The fence is three backticks, or one more than the longest backtick run
 *   inside `lines` when that is already three or more (a shorter fence would
 *   end the block early; CommonMark closes on a fence at least as long as the
 *   opening one).
 * - The caret lands at the end of the last code line (of the opening line when
 *   `lines` is empty — a range is never empty, but the shape is defined).
 *
 * CRLF isn't handled: `value` is LF in a browser textarea. Limit: a lone `\r`
 * inside a line becomes a line break in the textarea (its value normalisation),
 * so such a line is inserted as two lines.
 */
export function buildSuggestionInsert(value: string, lines: readonly string[]): SuggestionInsert {
  let longest = 0;
  for (const line of lines) {
    for (const run of line.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  }
  const fence = '`'.repeat(longest >= 3 ? longest + 1 : 3);
  const lead = value === '' || value.endsWith('\n') ? '' : '\n';
  const open = `${lead}${fence}suggestion`;
  const body = lines.length === 0 ? '' : `\n${lines.join('\n')}`;
  return {
    text: `${open}${body}\n${fence}`,
    cursor: open.length + body.length,
  };
}

/**
 * The original lines the editor's "Suggest change" button inserts, or `null`
 * when the button must not show (docs/design.md §16 "Suggested changes"
 * "書く"): right side only (a base line can't be applied), and every line of
 * the range must be in `rows`.
 *
 * `thread` is a reply's or an edit's position (the THREAD's, with `outdated`);
 * it additionally needs `headMatches` (otherwise its numbers are in another
 * space than `rows`). Without it, `draft` is a new draft's position — its
 * numbers were picked from today's `rows`, so `headMatches` is not consulted.
 */
export function suggestableLines(
  rows: readonly DiffRow[],
  draft: { side: DiffSide; line: number; startLine: number | null },
  thread: Pick<LineThread, 'side' | 'line' | 'start_line' | 'outdated'> | undefined,
  headMatches: boolean,
): string[] | null {
  const pos = thread
    ? headMatches
      ? thread
      : null
    : { side: draft.side, line: draft.line, start_line: draft.startLine, outdated: false };
  if (!pos || pos.side !== 'right') return null;
  return suggestionOriginal(rows, pos)?.lines ?? null;
}
