// The call / use sites a Calls / Usages peek was opened for (docs/design.md §10 / §12): the
// `CallRef.from_ranges` of the tree row that was clicked, drawn in the card (or the main diff row)
// that holds them until the peek closes. Pure helpers: a range -> what one line of text shows.

import type { CharRange } from '../api/types';
import { charToUtf16 } from './charIndex';
import type { LineSearchMatches } from './search';

/** Whether any range touches the 1-based `line`. */
export function refLineHit(marks: readonly CharRange[] | undefined, line: number): boolean {
  return !!marks && marks.some((r) => r.start_line <= line && line <= r.end_line);
}

/** The pieces of `marks` on the 1-based `line` of `text`, as UTF-16 `[start, end)` marks (the shape
 * the search marks use, flagged `ref`). A range that starts on an earlier line begins at 0; one
 * that ends on a later line runs to the end of the line. Empty pieces are dropped, overlapping
 * ones merged. `undefined` when there is none. */
export function refMatchesForLine(marks: readonly CharRange[] | undefined, line: number, text: string): LineSearchMatches | undefined {
  if (!marks) return undefined;
  const spans: Array<[number, number]> = [];
  for (const r of marks) {
    if (line < r.start_line || line > r.end_line) continue;
    const start = line === r.start_line ? charToUtf16(text, r.start_character) : 0;
    const end = line === r.end_line ? charToUtf16(text, r.end_character) : text.length;
    if (start < end) spans.push([start, end]);
  }
  if (spans.length === 0) return undefined;
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged.map(([start, end]) => ({ start, end, current: false, ref: true }));
}

/** `search` with `refs` added, minus any ref piece that overlaps a search hit (a search hit
 * wins: its marks must not overlap, `markTokens`). */
export function withRefMatches(search: LineSearchMatches | undefined, refs: LineSearchMatches | undefined): LineSearchMatches | undefined {
  if (!refs) return search;
  if (!search || search.length === 0) return refs;
  const kept = refs.filter((r) => !search.some((m) => r.start < m.end && m.start < r.end));
  return kept.length > 0 ? [...search, ...kept] : search;
}
