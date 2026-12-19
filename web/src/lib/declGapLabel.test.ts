import { describe, expect, it } from 'vitest';
import type { DeclEntry } from '../api/types';
import { declGapLabels } from './declGapLabel';

/** `n` rows, row i holding head line i + 1. */
function mkRows(n: number) {
  return Array.from({ length: n }, (_, i) => ({ right: { number: i + 1 } }));
}

function unit(over: Partial<DeclEntry> & { segments: DeclEntry['segments'] }): DeclEntry {
  return {
    key: 'k',
    kind: 'func',
    name: 'Foo',
    status: 'modified',
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    name_span: { line: 1, start_char: 0, end_char: 3 },
    ...over,
  } as DeclEntry;
}

describe('declGapLabels', () => {
  const rows = mkRows(40);
  // Unit Foo: rows 0..30, name on row 5 (line 6). Another unit Bar after it.
  const foo = unit({ name: 'Foo', segments: [{ start: 0, end: 30 }], name_span: { line: 6, start_char: 0, end_char: 3 } });
  const bar = unit({ key: 'b', name: 'Bar', segments: [{ start: 30, end: 40 }], name_span: { line: 31, start_char: 0, end_char: 3 } });
  const label = declGapLabels(rows, [foo, bar], 'a.go');

  it('labels a gap inside a unit whose name row is above it', () => {
    expect(label({ start: 10, end: 20 })).toBe('func Foo');
  });

  it('labels when the name row is inside the gap', () => {
    expect(label({ start: 2, end: 10 })).toBe('func Foo');
    expect(label({ start: 5, end: 10 })).toBe('func Foo');
  });

  it('labels when the name row is directly above the gap', () => {
    expect(label({ start: 6, end: 12 })).toBe('func Foo');
  });

  it('labels a second gap further below the name row', () => {
    expect(label({ start: 8, end: 12 })).toBe('func Foo');
    expect(label({ start: 20, end: 25 })).toBe('func Foo');
  });

  it('does not label when the name row is below the gap', () => {
    expect(label({ start: 0, end: 4 })).toBeUndefined();
    expect(label({ start: 1, end: 5 })).toBeUndefined();
  });

  it('does not label a gap between units (ends in the previous unit or at the next unit)', () => {
    expect(label({ start: 25, end: 30 })).toBeUndefined();
    expect(label({ start: 20, end: 30 })).toBeUndefined();
    // Ending inside the next unit labels that unit.
    expect(label({ start: 25, end: 32 })).toBe('func Bar');
  });

  it('labels a gap that starts in the previous unit (or the header) and ends inside the unit', () => {
    const header = unit({ kind: 'header', name: '', name_span: null, segments: [{ start: 0, end: 4 }] });
    const f = unit({ segments: [{ start: 4, end: 30 }], name_span: { line: 8, start_char: 0, end_char: 3 } });
    const l = declGapLabels(rows, [header, f], 'a.go');
    // Name row 7 is inside the gap, or the gap's last row.
    expect(l({ start: 1, end: 12 })).toBe('func Foo');
    expect(l({ start: 1, end: 8 })).toBe('func Foo');
    // The name row is below the gap: no label. Directly above it: label.
    expect(l({ start: 1, end: 7 })).toBeUndefined();
    expect(l({ start: 8, end: 12 })).toBe('func Foo');
    // Ends in the header itself, directly before the unit.
    expect(l({ start: 0, end: 4 })).toBeUndefined();
  });

  it('does not label a gap at the end of the file', () => {
    expect(label({ start: 35, end: 40 })).toBeUndefined();
  });

  it('labels a deleted unit (no name_span) when the gap ends inside it', () => {
    const l = declGapLabels(rows, [unit({ status: 'deleted', name_span: null, segments: [{ start: 0, end: 30 }] })], 'a.go');
    expect(l({ start: 0, end: 10 })).toBe('func Foo');
  });

  it('does not label when the name row cannot be found', () => {
    const l = declGapLabels(rows, [unit({ name_span: { line: 999, start_char: 0, end_char: 1 }, segments: [{ start: 0, end: 30 }] })], 'a.go');
    expect(l({ start: 10, end: 20 })).toBeUndefined();
  });

  it('segments: labels only when the last row of the gap and the next row share a segment', () => {
    const split = unit({ segments: [{ start: 0, end: 10 }, { start: 15, end: 30 }], name_span: { line: 1, start_char: 0, end_char: 3 } });
    const l = declGapLabels(rows, [split], 'a.go');
    expect(l({ start: 5, end: 16 })).toBe('func Foo');
    expect(l({ start: 5, end: 15 })).toBeUndefined();
    expect(l({ start: 3, end: 15 })).toBeUndefined();
    expect(declGapLabels(rows, [unit({ segments: [{ start: 0, end: 10 }, { start: 10, end: 30 }] })], 'a.go')({ start: 5, end: 10 })).toBeUndefined();
    expect(l({ start: 5, end: 9 })).toBe('func Foo');
    expect(l({ start: 17, end: 25 })).toBe('func Foo');
  });

  it('finds the name row by head line number, skipping deleted rows', () => {
    const r = [{ right: { number: 1 } }, { right: null }, { right: { number: 2 } }, { right: { number: 3 } }, { right: { number: 4 } }, { right: { number: 5 } }];
    const u = unit({ segments: [{ start: 0, end: 6 }], name_span: { line: 2, start_char: 0, end_char: 1 } });
    const l = declGapLabels(r, [u], 'a.go');
    // Line 2 is row 2; a gap starting at row 3 has it directly above.
    expect(l({ start: 3, end: 4 })).toBe('func Foo');
    expect(l({ start: 1, end: 2 })).toBeUndefined();
    expect(l({ start: 4, end: 5 })).toBe('func Foo');
  });

  it('labels when the name row is the last row of the gap', () => {
    expect(label({ start: 2, end: 6 })).toBe('func Foo');
    expect(label({ start: 2, end: 5 })).toBeUndefined();
  });

  it('does not label a gap inside a header unit', () => {
    const header = unit({ kind: 'header', name: 'package foo', name_span: null, segments: [{ start: 0, end: 30 }] });
    expect(declGapLabels(rows, [header], 'a.go')({ start: 5, end: 15 })).toBeUndefined();
  });

  it('does not label Markdown, or a file without decls (YAML, unsupported)', () => {
    expect(declGapLabels(rows, [foo], 'README.md')({ start: 10, end: 20 })).toBeUndefined();
    expect(declGapLabels(rows, null, 'a.go')({ start: 10, end: 20 })).toBeUndefined();
    expect(declGapLabels(rows, null, 'a.yaml')({ start: 10, end: 20 })).toBeUndefined();
  });

  it('uses the language prefix of declLabel', () => {
    expect(declGapLabels(rows, [foo], 'a.rs')({ start: 10, end: 20 })).toBe('fn Foo');
    expect(declGapLabels(rows, [foo], 'a.kt')({ start: 10, end: 20 })).toBe('fun Foo');
  });

  it('shows a Go method gap label with its receiver (Issue #1036)', () => {
    const m = unit({ kind: 'method', name: 'Server.Handle', key: 'method:Server.Handle', receiver: '*Server', segments: [{ start: 0, end: 30 }], name_span: { line: 6, start_char: 0, end_char: 3 } });
    expect(declGapLabels(rows, [m], 'a.go')({ start: 10, end: 20 })).toBe('func (*Server).Handle');
  });
});
