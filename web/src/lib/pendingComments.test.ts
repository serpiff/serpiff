import { describe, expect, it } from 'vitest';

import type { DeclEntry, DiffRow, FileDiff, FileThread, LineThread, ThreadComment } from '../api/types';
import type { FileEntry } from '../api/types';
import { buildFileTree, flattenFiles } from './fileTree';
import { EXCERPT_MAX_LINES, pendingListItems, threadDeclKey, threadExcerpt, threadRowSpan } from './pendingComments';

function comment(id: string, pending: boolean): ThreadComment {
  return {
    id,
    author: { login: 'noi', avatar_url: '', bot: false },
    created_at: '2026-09-21T00:00:00Z',
    body: id,
    body_rendered: { segments: [] },
    pending,
    published_at: null,
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: true,
  };
}

function thread(over: Partial<LineThread> = {}): LineThread {
  return {
    id: 'T',
    path: 'a.go',
    subject: 'line',
    side: 'right',
    line: 5,
    start_line: null,
    original_line: 5,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [comment('c', true)],
    ...over,
  };
}

/** Context rows numbered 1..n (both sides), text `l<n>`. */
function ctx(n: number): DiffRow[] {
  return Array.from({ length: n }, (_, i) => ({
    left: { number: i + 1, text: `l${i + 1}` },
    right: { number: i + 1, text: `l${i + 1}` },
    kind: 'context' as const,
  }));
}

const CTX = { headMatches: true, sessionHead: 'h' };
const MISMATCH = { headMatches: false, sessionHead: 'h' };

function diff(rows: DiffRow[], over: Partial<FileDiff> = {}): FileDiff {
  return { rows, added: 0, removed: 0, binary: false, too_large: false, head_sha: 'h', decls: null, decls_unavailable: null, ...over } as FileDiff;
}

describe('pendingListItems', () => {
  it('keeps only pending comments, marking replies, in file then line order', () => {
    const items = pendingListItems(
      [
        thread({ id: 'b', path: 'b.go', line: 1, comments: [comment('b1', true)] }),
        thread({ id: 'a2', path: 'a.go', line: 9, comments: [comment('a2', true)] }),
        thread({ id: 'a1', path: 'a.go', line: 3, comments: [comment('x', false), comment('a1-reply', true), comment('a1-reply2', true)] }),
        thread({ id: 'published', path: 'a.go', line: 1, comments: [comment('p', false)] }),
      ],
      ['a.go', 'b.go'],
    );
    expect(items.map((i) => [i.comment.id, i.reply])).toEqual([
      ['a1-reply', true],
      ['a1-reply2', true],
      ['a2', false],
      ['b1', false],
    ]);
  });

  it('puts unknown paths last and orders an outdated thread by original_line', () => {
    const items = pendingListItems(
      [
        thread({ id: 'z', path: 'z.go', comments: [comment('z', true)] }),
        thread({ id: 'o', path: 'a.go', line: null, original_line: 2, outdated: true, comments: [comment('o', true)] }),
        thread({ id: 'n', path: 'a.go', line: 7, comments: [comment('n', true)] }),
      ],
      ['a.go'],
    );
    expect(items.map((i) => i.comment.id)).toEqual(['o', 'n', 'z']);
  });

  it('follows the file tree order, directories before files', () => {
    const files = ['b.go', 'src/z.go', 'a.go'].map((path) => ({ path }) as FileEntry);
    const order = flattenFiles(buildFileTree(files)).map((f) => f.path);
    expect(order).toEqual(['src/z.go', 'a.go', 'b.go']);
    const items = pendingListItems(
      ['a.go', 'b.go', 'src/z.go'].map((path) => thread({ id: path, path, comments: [comment(path, true)] })),
      order,
    );
    expect(items.map((i) => i.comment.id)).toEqual(['src/z.go', 'a.go', 'b.go']);
  });

  it('lists a file comment first within its file, in the file order (Issue #801)', () => {
    const file = (id: string, path: string): FileThread => ({
      id,
      path,
      subject: 'file',
      side: null,
      line: null,
      start_line: null,
      original_line: null,
      outdated: false,
      resolved: false,
      resolved_by: null,
      can_resolve: true,
      comments: [comment(id, true)],
    });
    const items = pendingListItems(
      [
        thread({ id: 'a-line1', path: 'a.go', line: 1, comments: [comment('a-line1', true)] }),
        file('b-file', 'b.go'),
        file('a-file2', 'a.go'),
        thread({ id: 'b-line', path: 'b.go', line: 2, comments: [comment('b-line', true)] }),
        file('a-file', 'a.go'),
      ],
      ['a.go', 'b.go'],
    );
    expect(items.map((i) => i.comment.id)).toEqual(['a-file2', 'a-file', 'a-line1', 'b-file', 'b-line']);
  });

  it('is empty when nothing is pending', () => {
    expect(pendingListItems([thread({ comments: [comment('p', false)] })], ['a.go'])).toEqual([]);
  });
});

describe('threadExcerpt', () => {
  const d = diff(ctx(12));

  it('shows the commented line and the 3 rows before it', () => {
    const lines = threadExcerpt(thread({ line: 8 }), CTX, d)!;
    expect(lines.map((l) => l.text)).toEqual(['l5', 'l6', 'l7', 'l8']);
    expect(lines[0]).toMatchObject({ base: 5, head: 5, sign: ' ', kind: 'context' });
  });

  it('starts at the top of the file when there are fewer than 3 rows before', () => {
    expect(threadExcerpt(thread({ line: 2 }), CTX, d)!.map((l) => l.text)).toEqual(['l1', 'l2']);
  });

  it('shows a whole range plus the context before it', () => {
    const lines = threadExcerpt(thread({ line: 8, start_line: 6 }), CTX, d)!;
    expect(lines.map((l) => l.text)).toEqual(['l3', 'l4', 'l5', 'l6', 'l7', 'l8']);
  });

  it('caps the excerpt at 10 lines, dropping the head side', () => {
    const lines = threadExcerpt(thread({ line: 12, start_line: 1 }), CTX, d)!;
    expect(lines).toHaveLength(EXCERPT_MAX_LINES);
    expect(lines[0]!.text).toBe('l3');
    expect(lines.at(-1)!.text).toBe('l12');
  });

  it('draws a modified row as a - line then a + line with an inline diff', () => {
    const rows: DiffRow[] = [
      { left: { number: 4, text: 'return foo(a, b)' }, right: { number: 4, text: 'return foo(a, c)' }, kind: 'modified' },
    ];
    const lines = threadExcerpt(thread({ line: 4 }), CTX, diff(rows))!;
    expect(lines.map((l) => [l.sign, l.base, l.head])).toEqual([
      ['-', 4, null],
      ['+', null, 4],
    ]);
    expect(lines[0]!.inline).toBe(true);
    expect(lines[0]!.ranges).toEqual([{ start: 14, end: 15 }]);
    expect(lines[1]!.ranges).toEqual([{ start: 14, end: 15 }]);
  });

  it('finds a LEFT-side comment on a removed row by its base number', () => {
    const rows: DiffRow[] = [
      ...ctx(2),
      { left: { number: 3, text: 'gone' }, right: null, kind: 'removed' },
      { left: { number: 4, text: 'l3' }, right: { number: 3, text: 'l3' }, kind: 'context' },
    ];
    const lines = threadExcerpt(thread({ side: 'left', line: 3 }), CTX, diff(rows))!;
    expect(lines.map((l) => l.text)).toEqual(['l1', 'l2', 'gone']);
    expect(lines.at(-1)).toMatchObject({ sign: '-', base: 3, head: null, kind: 'removed' });
  });

  it('draws a whitespace row as one line with both numbers', () => {
    const rows: DiffRow[] = [{ left: { number: 1, text: '  x' }, right: { number: 1, text: '    x' }, kind: 'whitespace' }];
    expect(threadExcerpt(thread({ line: 1 }), CTX, diff(rows))).toEqual([
      { base: 1, head: 1, sign: ' ', text: '    x', kind: 'whitespace', ranges: [], inline: false },
    ]);
  });

  it('is null when outdated, head mismatched, or the line is not in the diff', () => {
    expect(threadExcerpt(thread({ outdated: true, line: null }), CTX, d)).toBeNull();
    expect(threadExcerpt(thread({ outdated: true }), CTX, d)).toBeNull();
    expect(threadExcerpt(thread(), MISMATCH, d)).toBeNull();
    expect(threadExcerpt(thread({ line: 99 }), CTX, d)).toBeNull();
    expect(threadExcerpt(thread({ side: 'left', line: 99 }), CTX, d)).toBeNull();
  });

  it('cuts only the - lines when the 10-line limit falls inside a changed run', () => {
    // 6 modified rows = 12 Unified lines (6 `-`, then 6 `+`); the last 10 drop the first two `-`.
    const rows: DiffRow[] = Array.from({ length: 6 }, (_, i) => ({
      left: { number: i + 1, text: `old${i}` },
      right: { number: i + 1, text: `new${i}` },
      kind: 'modified' as const,
    }));
    const lines = threadExcerpt(thread({ line: 6, start_line: 1 }), CTX, diff(rows))!;
    expect(lines.map((l) => l.text)).toEqual([
      'old2', 'old3', 'old4', 'old5', 'new0', 'new1', 'new2', 'new3', 'new4', 'new5',
    ]);
    expect(lines.filter((l) => l.sign === '-')).toHaveLength(4);
  });

  it('keeps a LEFT range\'s commented - line in the cut', () => {
    const rows: DiffRow[] = Array.from({ length: 13 }, (_, i) => ({
      left: { number: i + 1, text: `old${i + 1}` },
      right: { number: i + 1, text: `new${i + 1}` },
      kind: 'modified' as const,
    }));
    const lines = threadExcerpt(thread({ side: 'left', line: 13, start_line: 4 }), CTX, diff(rows))!;
    expect(lines).toHaveLength(EXCERPT_MAX_LINES);
    expect(lines.map((l) => l.text)).toEqual(Array.from({ length: 10 }, (_, i) => `old${i + 4}`));
    expect(lines.at(-1)).toMatchObject({ sign: '-', base: 13 });
  });

  it('fills a short LEFT excerpt up to 10 lines with the lines after the commented one', () => {
    const rows: DiffRow[] = Array.from({ length: 3 }, (_, i) => ({
      left: { number: i + 1, text: `old${i + 1}` },
      right: { number: i + 1, text: `new${i + 1}` },
      kind: 'modified' as const,
    }));
    const lines = threadExcerpt(thread({ side: 'left', line: 2 }), CTX, diff(rows))!;
    expect(lines.map((l) => l.text)).toEqual(['old1', 'old2', 'new1', 'new2']);
  });

  it('lays a changed run out as all - lines before its + lines', () => {
    const rows: DiffRow[] = [
      { left: { number: 1, text: 'a' }, right: { number: 1, text: 'A' }, kind: 'modified' },
      { left: { number: 2, text: 'b' }, right: { number: 2, text: 'B' }, kind: 'modified' },
    ];
    const lines = threadExcerpt(thread({ line: 2 }), CTX, diff(rows))!;
    expect(lines.map((l) => l.sign + l.text)).toEqual(['-a', '-b', '+A', '+B']);
  });

  it('is null when the diff was computed for another head than the session\'s', () => {
    expect(threadExcerpt(thread(), CTX, diff(ctx(12), { head_sha: 'other' }))).toBeNull();
  });

  it('is null for a binary, too-large or not-yet-loaded diff', () => {
    expect(threadExcerpt(thread(), CTX, diff([], { binary: true }))).toBeNull();
    expect(threadExcerpt(thread(), CTX, diff([], { too_large: true }))).toBeNull();
    expect(threadExcerpt(thread(), CTX, undefined)).toBeNull();
  });

  it('collapses a range whose start is missing to its end line', () => {
    expect(threadRowSpan(thread({ line: 5, start_line: 99 }), CTX, d)).toEqual({ start: 4, end: 4 });
  });
});

describe('threadDeclKey', () => {
  const decl = (key: string, segments: [number, number][]): DeclEntry => ({ key, segments: segments.map(([start, end]) => ({ start, end })) }) as DeclEntry;
  const decls = [decl('f', [[0, 4]]), decl('g', [[4, 6], [9, 12]])];
  const d = diff(ctx(12), { decls });

  it('names the declaration whose rows hold the commented line', () => {
    expect(threadDeclKey(thread({ line: 3 }), CTX, d, decls)).toBe('f');
    expect(threadDeclKey(thread({ line: 11 }), CTX, d, decls)).toBe('g');
  });

  it('uses the row, so a LEFT-side comment resolves the same way', () => {
    expect(threadDeclKey(thread({ side: 'left', line: 5 }), CTX, d, decls)).toBe('g');
  });

  it('uses the last row of a range', () => {
    expect(threadDeclKey(thread({ line: 5, start_line: 2 }), CTX, d, decls)).toBe('g');
  });

  it('is null with no declarations, an unplaceable thread, or a line in no unit', () => {
    expect(threadDeclKey(thread({ line: 3 }), CTX, d, null)).toBeNull();
    expect(threadDeclKey(thread({ line: 3 }), MISMATCH, d, decls)).toBeNull();
    expect(threadDeclKey(thread({ outdated: true, line: null }), CTX, d, decls)).toBeNull();
    expect(threadDeclKey(thread({ line: 7 }), CTX, d, decls)).toBeNull();
  });
});
