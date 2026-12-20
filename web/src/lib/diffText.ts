// Reconstructs one side's full file text from a `DiffRow[]`, and maps a
// Shiki highlighter's per-line token output back onto those rows by line
// number. Pure and framework-free so it's cheap to unit test independent of
// loading the (large, async) Shiki highlighter itself.

import type { DiffRow } from '../api/types';

/** One Shiki token as returned by `codeToTokens` (only the fields this app
 * renders — Shiki's own type has more). */
export interface ShikiToken {
  content: string;
  color?: string;
  fontStyle?: number;
}

/** The tokens of one source line, in column order. */
export type ShikiLine = ShikiToken[];

/** Reconstructs the full text of one side (`'left'` = base, `'right'` =
 * head) of a file diff by joining that side's lines, in row order, with
 * `\n` — the inverse of the server's line-splitting, so the result can be
 * fed to `codeToTokens` as if it were the original file. Also returns the
 * original line numbers in the same order, for {@link indexTokensByLineNumber}. */
export function reconstructSide(
  rows: DiffRow[],
  side: 'left' | 'right',
): { text: string; lineNumbers: number[] } {
  const lines: string[] = [];
  const lineNumbers: number[] = [];
  for (const row of rows) {
    const line = row[side];
    if (line) {
      lines.push(line.text);
      lineNumbers.push(line.number);
    }
  }
  return { text: lines.join('\n'), lineNumbers };
}

/**
 * Zips Shiki's per-line token output with the line numbers used to build
 * the text it tokenized (from {@link reconstructSide}), keyed by each
 * line's 1-based `number` so a `DiffRow`'s `left`/`right` can look its
 * tokens up directly.
 *
 * Positional zip (not assuming `number === index + 1`): defensive against a
 * reconstruction ever producing a gap, though in practice every source line
 * appears in some row (context lines are never omitted), so today the two
 * arrays are the same length and gapless.
 */
export function indexTokensByLineNumber(
  lineNumbers: number[],
  tokenLines: ShikiLine[],
): Map<number, ShikiLine> {
  const map = new Map<number, ShikiLine>();
  addTokensByLineNumber(map, lineNumbers, 0, tokenLines);
  return map;
}

/**
 * The incremental form of {@link indexTokensByLineNumber}: adds the token
 * lines that arrived for `[start, start + tokenLines.length)` (0-based
 * positions in the text {@link reconstructSide} built, i.e. indexes into
 * `lineNumbers`) to `map`, in place. Positions past the end of
 * `lineNumbers` are ignored, like the full form's `min`.
 */
export function addTokensByLineNumber(
  map: Map<number, ShikiLine>,
  lineNumbers: number[],
  start: number,
  tokenLines: ShikiLine[],
): void {
  const n = Math.min(tokenLines.length, lineNumbers.length - start);
  for (let i = 0; i < n; i++) {
    map.set(lineNumbers[start + i], tokenLines[i]);
  }
}
