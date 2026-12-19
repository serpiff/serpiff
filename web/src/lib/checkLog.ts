// Pure helpers for the detail dialog's Log (Issue #427 stage 4, docs/design.md §29 "ログ"): the
// server sends the lines with their fold (`group`) numbers; this builds the rows the virtual list
// shows from which folds are open, and picks the starting state (the fold of the first `error`
// line open and scrolled to). No React or DOM, unit-tested in `checkLog.test.ts`.

import type { LogLine } from '../api/types';

/** One row of the virtual list: a line, or a fold's header (`open` says which arrow it wears). */
export type LogRow =
  | { type: 'group'; lineIndex: number; group: number; open: boolean; line: LogLine }
  | { type: 'line'; lineIndex: number; line: LogLine };

/** The rows for the folds in `open`: a `group_start` line is always a row, the lines of a fold
 * only while it is open, lines outside any fold always. `lineIndex` is the index in `lines`. */
export function buildLogRows(lines: readonly LogLine[], open: ReadonlySet<number>): LogRow[] {
  const rows: LogRow[] = [];
  lines.forEach((line, lineIndex) => {
    if (line.kind === 'group_start' && line.group !== undefined) {
      rows.push({ type: 'group', lineIndex, group: line.group, open: open.has(line.group), line });
    } else if (line.group === undefined || open.has(line.group)) {
      rows.push({ type: 'line', lineIndex, line });
    }
  });
  return rows;
}

/** The index in `lines` of the first `error` line, `null` for none. */
export function firstErrorLine(lines: readonly LogLine[]): number | null {
  const i = lines.findIndex((l) => l.kind === 'error');
  return i === -1 ? null : i;
}

/** Where the log starts: the fold of the first `error` line open (none when that line is outside
 * a fold, or there is no error) and the row to centre — that line's row, or `'end'` (the last row)
 * without an error. Every other fold starts closed. */
export function initialLogView(lines: readonly LogLine[]): { open: Set<number>; target: number | 'end' } {
  const errorAt = firstErrorLine(lines);
  const open = new Set<number>();
  if (errorAt === null) return { open, target: 'end' };
  const group = lines[errorAt]!.group;
  if (group !== undefined) open.add(group);
  return { open, target: errorAt };
}

/** The row index showing line `lineIndex`, or the last row for `'end'`; `-1` for no rows (or a
 * line that is hidden in a closed fold). */
export function logRowIndexOf(rows: readonly LogRow[], target: number | 'end'): number {
  if (target === 'end') return rows.length - 1;
  return rows.findIndex((r) => r.lineIndex === target);
}

/** `open` with `group` flipped. */
export function toggleGroup(open: ReadonlySet<number>, group: number): Set<number> {
  const next = new Set(open);
  if (!next.delete(group)) next.add(group);
  return next;
}
