import { describe, expect, it } from 'vitest';

import type { LogLine } from '../api/types';
import { buildLogRows, firstErrorLine, initialLogView, logRowIndexOf, toggleGroup } from './checkLog';

const line = (text: string, kind: LogLine['kind'] = 'plain', group?: number): LogLine => ({
  kind,
  ...(group !== undefined ? { group } : {}),
  segments: [{ text }],
});

// 0 plain, 1 [group 0 header], 2-3 in group 0, 4 plain, 5 [group 1 header], 6 error in group 1, 7 plain
const LINES: LogLine[] = [
  line('start'),
  line('Run build', 'group_start', 0),
  line('compiling', 'plain', 0),
  line('done', 'plain', 0),
  line('between'),
  line('Run test', 'group_start', 1),
  line('boom', 'error', 1),
  line('end'),
];

const texts = (rows: ReturnType<typeof buildLogRows>) => rows.map((r) => r.line.segments[0]!.text);

describe('buildLogRows', () => {
  it('shows every group header and hides the lines of closed folds', () => {
    expect(texts(buildLogRows(LINES, new Set()))).toEqual(['start', 'Run build', 'between', 'Run test', 'end']);
  });

  it('shows the lines of an open fold only', () => {
    const rows = buildLogRows(LINES, new Set([1]));
    expect(texts(rows)).toEqual(['start', 'Run build', 'between', 'Run test', 'boom', 'end']);
    expect(rows.filter((r) => r.type === 'group').map((r) => r.type === 'group' && r.open)).toEqual([false, true]);
  });

  it('keeps the index of each line', () => {
    expect(buildLogRows(LINES, new Set()).map((r) => r.lineIndex)).toEqual([0, 1, 4, 5, 7]);
  });
});

describe('initialLogView', () => {
  it('opens the fold of the first error and targets its line', () => {
    const view = initialLogView(LINES);
    expect([...view.open]).toEqual([1]);
    expect(view.target).toBe(6);
    expect(logRowIndexOf(buildLogRows(LINES, view.open), view.target)).toBe(4);
  });

  it('opens the first error fold only, not later ones', () => {
    const lines = [line('g', 'group_start', 0), line('a', 'error', 0), line('g', 'group_start', 1), line('b', 'error', 1)];
    expect([...initialLogView(lines).open]).toEqual([0]);
    expect(firstErrorLine(lines)).toBe(1);
  });

  it('opens nothing and targets the line itself when the error is outside a fold', () => {
    const lines = [line('x'), line('g', 'group_start', 0), line('in', 'plain', 0), line('bad', 'error')];
    const view = initialLogView(lines);
    expect(view.open.size).toBe(0);
    expect(logRowIndexOf(buildLogRows(lines, view.open), view.target)).toBe(2);
  });

  it('targets the end without an error', () => {
    const lines = [line('x'), line('y', 'warning')];
    const view = initialLogView(lines);
    expect(view).toEqual({ open: new Set(), target: 'end' });
    expect(logRowIndexOf(buildLogRows(lines, view.open), view.target)).toBe(1);
    expect(logRowIndexOf([], 'end')).toBe(-1);
  });

  it('finds no row for a line hidden in a closed fold', () => {
    expect(logRowIndexOf(buildLogRows(LINES, new Set()), 6)).toBe(-1);
  });
});

describe('toggleGroup', () => {
  it('flips a group without touching the original set', () => {
    const open = new Set([1]);
    expect([...toggleGroup(open, 0)].sort()).toEqual([0, 1]);
    expect([...toggleGroup(open, 1)]).toEqual([]);
    expect([...open]).toEqual([1]);
  });
});
