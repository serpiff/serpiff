import { describe, expect, it } from 'vitest';

import type { DeclRef, DiffRow, LineThread, QuestionThread } from '../api/types';
import { cardHeadMatches, placeCardComments } from './peekComments';
import { sliceDeclBodyIndexes, sliceDeclBodyRows } from './peekBody';

const ctx = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: `c${n}` }, right: { number: n, text: `c${n}` } });
const added = (n: number): DiffRow => ({ kind: 'added', left: null, right: { number: n, text: `a${n}` } });
const removed = (n: number): DiffRow => ({ kind: 'removed', left: { number: n, text: `r${n}` }, right: null });
const modified = (l: number, r: number): DiffRow => ({ kind: 'modified', left: { number: l, text: `o${l}` }, right: { number: r, text: `n${r}` } });

const decl = (start: number, end: number): DeclRef => ({ start_line: start, end_line: end }) as DeclRef;

const thread = (id: string, side: 'left' | 'right', line: number, over: Partial<LineThread> = {}): LineThread =>
  ({ id, path: 'f.ts', subject: 'line', side, line, start_line: null, original_line: line, outdated: false, resolved: false, resolved_by: null, can_resolve: true, comments: [], ...over }) as LineThread;
const question = (id: number, side: 'left' | 'right', line: number): QuestionThread =>
  ({ id, path: 'f.ts', side, line, start_line: null, head_sha: 'h', merge_base_sha: 'm', is_current: true, created_at: '', turns: [] }) as QuestionThread;

// File: 1 changed (outside the declaration), 2..4 context (within 3 of the change), then the declaration 3..6.
//   idx: 0 a1, 1 c2, 2 c3, 3 c4, 4 removed(left 5), 5 modified(left 6 / right 5), 6 a6, 7 c7
const FILE: DiffRow[] = [added(1), ctx(2), ctx(3), ctx(4), removed(5), modified(6, 5), added(6), ctx(7)];

describe('sliceDeclBodyIndexes', () => {
  it('names the file-wide index of each row sliceDeclBodyRows keeps', () => {
    const d = decl(3, 6);
    const indexes = sliceDeclBodyIndexes(d, FILE);
    expect(indexes).toEqual([2, 3, 5, 6]);
    expect(indexes.map((i) => FILE[i])).toEqual(sliceDeclBodyRows(d, { kind: 'diff', rows: FILE }));
  });
});

describe('cardHeadMatches', () => {
  it('is the diff\'s test plus the card diff\'s own head', () => {
    expect(cardHeadMatches(undefined, 'h', 'h')).toBe(true);
    expect(cardHeadMatches('h', 'h', 'h')).toBe(true);
    expect(cardHeadMatches('h', 'h', null)).toBe(true);
    expect(cardHeadMatches('h', 'h', undefined)).toBe(true);
    expect(cardHeadMatches('old', 'h', 'h')).toBe(false);
    expect(cardHeadMatches('h', 'h', 'old')).toBe(false);
    expect(cardHeadMatches('h', undefined, 'h')).toBe(false);
  });
});

describe('placeCardComments', () => {
  const d = decl(3, 6);
  const idx = sliceDeclBodyIndexes(d, FILE); // card rows: c3, c4, modified 5, a6

  it('keys threads by the card row, by side', () => {
    const placed = placeCardComments(FILE, idx, [thread('T1', 'right', 4), thread('T2', 'left', 6), thread('T3', 'right', 5)], [], true);
    expect([...placed.keys()].sort()).toEqual([1, 2]);
    expect(placed.get(1)!.right.map((t) => t.id)).toEqual(['T1']);
    expect(placed.get(2)!.left.map((t) => t.id)).toEqual(['T2']);
    expect(placed.get(2)!.right.map((t) => t.id)).toEqual(['T3']);
  });

  it('leaves out a thread on a removed row (the card has no such row)', () => {
    expect(placeCardComments(FILE, idx, [thread('T', 'left', 5)], [], true).size).toBe(0);
  });

  it('leaves out threads on rows the card does not have', () => {
    const placed = placeCardComments(FILE, idx, [thread('out', 'right', 1), thread('out2', 'right', 7)], [], true);
    expect(placed.size).toBe(0);
  });

  it('places nothing when the head does not match (the diff\'s rule)', () => {
    expect(placeCardComments(FILE, idx, [thread('T', 'right', 4)], [], false).size).toBe(0);
  });

  it('leaves outdated threads out', () => {
    expect(placeCardComments(FILE, idx, [thread('T', 'right', 4, { outdated: true })], [], true).size).toBe(0);
  });

  it('places questions beside the threads', () => {
    const placed = placeCardComments(FILE, idx, [thread('T', 'right', 4)], [question(1, 'right', 4), question(2, 'left', 6)], true);
    expect(placed.get(1)!.rightQuestions.map((q) => q.id)).toEqual([1]);
    expect(placed.get(1)!.right.map((t) => t.id)).toEqual(['T']);
    expect(placed.get(2)!.leftQuestions.map((q) => q.id)).toEqual([2]);
  });

  it('is empty with nothing to place', () => {
    expect(placeCardComments(FILE, idx, [], [], true).size).toBe(0);
  });
});
