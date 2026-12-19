import { describe, expect, it } from 'vitest';

import type { CallMark, CallMarksResponse } from '../api/types';
import { callDotKind, callDotsForLine, callMarksByLine, clipDots, pickerCallDot, readsCalls, reuseCallMarks, splitTokensAtAll } from './callMarks';

const mark = (over: Partial<CallMark> = {}): CallMark => ({
  line: 3,
  start: 0,
  end: 3,
  target: { path: 'a.go', key: 'k', name: 'Foo' },
  kind: 'changed',
  status: 'added',
  viewed: false,
  changed_since_viewed: false,
  ...over,
});

describe('callDotsForLine', () => {
  it('puts the dot after the name, counting by Unicode scalars (multibyte and surrogate pairs)', () => {
    const text = 'x = 😀あ(foo)';
    // scalars: x,space,=,space,😀,あ,( then foo at 7..10
    const dots = callDotsForLine([mark({ start: 7, end: 10 })], text)!;
    expect(dots).toHaveLength(1);
    expect(text.slice(0, dots[0].at)).toBe('x = 😀あ(foo');
    expect(dots[0].at).toBe(text.indexOf('foo') + 3);
  });
  it('sorts, and keeps one dot per position', () => {
    const text = 'a(b(c))';
    const dots = callDotsForLine([mark({ start: 2, end: 3 }), mark({ start: 0, end: 1 }), mark({ start: 2, end: 3, status: 'modified' })], text)!;
    expect(dots.map((d) => d.at)).toEqual([1, 3]);
    expect(dots[1]).toMatchObject({ status: 'added' });
  });
  it('drops empty ranges and ranges past the line, and is undefined with no mark', () => {
    expect(callDotsForLine([mark({ start: 2, end: 2 }), mark({ start: 0, end: 99 })], 'abc')).toBeUndefined();
    expect(callDotsForLine(undefined, 'abc')).toBeUndefined();
    expect(callDotsForLine([], 'abc')).toBeUndefined();
  });
  it('carries status, viewed and changed_since_viewed', () => {
    const [d] = callDotsForLine([mark({ end: 1, status: 'modified', viewed: true, changed_since_viewed: true })], 'f()')!;
    expect(d).toEqual({ at: 1, status: 'modified', viewed: true, changedSinceViewed: true });
  });
  it('carries the counts of an aggregate mark, and none on a plain one', () => {
    const [d] = callDotsForLine([mark({ end: 1, implementations: { changed: 3, not_viewed: 1, changed_since_viewed: 2 } })], 'f()')!;
    expect(d).toMatchObject({ implementations: { changed: 3, notViewed: 1, changedSinceViewed: 2 } });
    const [p] = callDotsForLine([mark({ end: 1 })], 'f()')!;
    expect('implementations' in p).toBe(false);
  });
  it('makes a ring of a mark that is not changed, one mark even through an interface (Issue #1367)', () => {
    const ring = (over: Partial<CallMark>) => mark({ status: null, viewed: null, changed_since_viewed: null, ...over });
    const text = 'a(b(c(d)))';
    const dots = callDotsForLine(
      [
        ring({ kind: 'outside', start: 0, end: 1 }),
        ring({ kind: 'unchanged', start: 2, end: 3 }),
        ring({ kind: 'unchanged', start: 4, end: 5, implementations: { changed: 0, not_viewed: 0, changed_since_viewed: 0 } }),
        mark({ start: 6, end: 7 }),
      ],
      text,
    )!;
    expect(dots).toEqual([
      { at: 1, ring: 'outside' },
      { at: 3, ring: 'unchanged' },
      { at: 5, ring: 'noImplementations' },
      { at: 7, status: 'added', viewed: false, changedSinceViewed: false },
    ]);
  });
  it('keeps the interface being outside the diff on a noImplementations ring, only (Issue #1477)', () => {
    const ring = (over: Partial<CallMark>) => mark({ status: null, viewed: null, changed_since_viewed: null, ...over });
    const none = { changed: 0, not_viewed: 0, changed_since_viewed: 0 };
    const dots = callDotsForLine(
      [
        ring({ kind: 'unchanged', start: 0, end: 1, implementations: none, target_outside: true }),
        ring({ kind: 'unchanged', start: 2, end: 3, implementations: none }),
        ring({ kind: 'outside', start: 4, end: 5, target_outside: true }),
        ring({ kind: 'unchanged', start: 6, end: 7 }),
      ],
      'a(b(c(d)))',
    )!;
    expect(dots).toEqual([
      { at: 1, ring: 'noImplementations', targetOutside: true },
      { at: 3, ring: 'noImplementations' },
      { at: 5, ring: 'outside' },
      { at: 7, ring: 'unchanged' },
    ]);
  });
  it('leaves target_outside off a filled dot through an interface (only a ring tells it, in its tooltip, Issue #1487)', () => {
    const counts = { changed: 1, not_viewed: 1, changed_since_viewed: 0 };
    const dots = callDotsForLine([mark({ start: 0, end: 1, implementations: counts, target_outside: true })], 'a()')!;
    expect(dots).toEqual([
      { at: 1, status: 'added', viewed: false, changedSinceViewed: false, implementations: { changed: 1, notViewed: 1, changedSinceViewed: 0 } },
    ]);
  });
  it('drops a changed mark whose status is null', () => {
    expect(callDotsForLine([mark({ status: null })], 'foo()')).toBeUndefined();
  });
});

describe('callDotKind', () => {
  it('lets a change since viewed win over viewed', () => {
    expect(callDotKind({ viewed: false, changedSinceViewed: false })).toBe('unviewed');
    expect(callDotKind({ viewed: true, changedSinceViewed: false })).toBe('viewed');
    expect(callDotKind({ viewed: true, changedSinceViewed: true })).toBe('changed');
  });
});

describe('clipDots', () => {
  const dots = callDotsForLine([mark({ start: 0, end: 3 }), mark({ start: 6, end: 9 })], 'foo(1) bar(2)')!;
  it('keeps dots whose preceding char is in the range, relative to its start', () => {
    expect(clipDots(dots, 0, 3)?.map((d) => d.at)).toEqual([3]);
    expect(clipDots(dots, 3, 13)?.map((d) => d.at)).toEqual([6]);
    expect(clipDots(dots, 3, 8)).toBeUndefined();
  });
});

describe('splitTokensAtAll', () => {
  it('cuts tokens at the offsets and keeps colours and text', () => {
    const out = splitTokensAtAll([{ content: 'const ', color: '#1' }, { content: 'foobar()', color: '#2' }], [9, 6, 6]);
    expect(out.map((t) => t.content)).toEqual(['const ', 'foo', 'bar()']);
    expect(out.map((t) => t.color)).toEqual(['#1', '#2', '#2']);
    expect(out.map((t) => t.content).join('')).toBe('const foobar()');
  });
  it('cuts one token at several places', () => {
    expect(splitTokensAtAll([{ content: 'abcdef' }], [2, 4]).map((t) => t.content)).toEqual(['ab', 'cd', 'ef']);
  });
});

describe('callMarksByLine', () => {
  const res = (over: Partial<CallMarksResponse>): CallMarksResponse => ({ state: 'ready', head_sha: 'h1', marks: [mark(), mark({ line: 5 }), mark({ line: 3, start: 5, end: 7 })], ...over });
  it('groups by line for a ready response of the same head', () => {
    const m = callMarksByLine(res({}), 'h1')!;
    expect([...m.keys()]).toEqual([3, 5]);
    expect(m.get(3)).toHaveLength(2);
  });
  it('is undefined for another head, a pending / unavailable state or no marks', () => {
    expect(callMarksByLine(res({}), 'h2')).toBeUndefined();
    expect(callMarksByLine(res({}), undefined)).toBeUndefined();
    expect(callMarksByLine(res({ state: 'pending' }), 'h1')).toBeUndefined();
    expect(callMarksByLine(res({ state: 'unavailable' }), 'h1')).toBeUndefined();
    expect(callMarksByLine(res({ marks: [] }), 'h1')).toBeUndefined();
    expect(callMarksByLine(undefined, 'h1')).toBeUndefined();
  });
});

describe('clipDots edges', () => {
  const dots = callDotsForLine([mark({ start: 0, end: 3 })], 'foo(1)')!;
  it('puts a dot at the range end in the next piece when asked', () => {
    expect(clipDots(dots, 0, 3, { endExclusive: true })).toBeUndefined();
    expect(clipDots(dots, 3, 6, { startInclusive: true })?.map((d) => d.at)).toEqual([0]);
    expect(clipDots(dots, 3, 6)).toBeUndefined();
  });
});

describe('readsCalls', () => {
  it('is the extensions of Go, Rust, TypeScript, JavaScript, Python, C#, Java, C, C++, Kotlin, Swift and Perl', () => {
    for (const p of ['a.go', 'a.rs', 'a.ts', 'a.tsx', 'a.mts', 'a.cts', 'a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'x/y.d.ts', 'a.py', 'x/y.pyi', 'a.cs', 'a.java', 'a.swift', 'a.cpp', 'a.cc', 'a.cxx', 'a.c++', 'a.hpp', 'a.hh', 'a.hxx', 'a.h++', 'a.ipp', 'a.inl', 'a.tpp', 'a.cppm', 'a.h', 'a.c', 'a.kt', 'build.gradle.kts', 'a.pl', 'a.pm', 'a.t', 'Makefile.PL', 'app.psgi']) expect(readsCalls(p), p).toBe(true);
    for (const p of ['a.md', 'a.RS', 'a.json', 'a.TS', 'a.PY', 'a.pyc', 'a.CS', 'a.cshtml', 'a.csproj', 'a.JAVA', 'a.SWIFT', 'go', 'a.C', 'a.CPP', 'a.H', 'a.hxx~', 'a.hx', 'a.KT', 'a.ktm', 'a.PM', 'a.pod', 'a.PSGI', 'a.pl.bak']) expect(readsCalls(p), p).toBe(false);
  });
});

describe('reuseCallMarks', () => {
  const m = (line: number, viewed = false) => mark({ line, viewed });
  const map = (...ms: CallMark[]) => callMarksByLine({ state: 'ready', head_sha: 'h', marks: ms }, 'h');
  it('keeps the arrays of the lines whose marks did not change, and the whole map when none did', () => {
    const prev = map(m(1), m(2))!;
    const same = reuseCallMarks(prev, map(m(1), m(2)));
    expect(same).toBe(prev);
    const next = reuseCallMarks(prev, map(m(1), m(2, true)))!;
    expect(next).not.toBe(prev);
    expect(next.get(1)).toBe(prev.get(1));
    expect(next.get(2)).not.toBe(prev.get(2));
    expect(next.get(2)?.[0].viewed).toBe(true);
  });
  it('sees a change of the counts alone (the colour stays grey)', () => {
    const agg = (not_viewed: number) => mark({ line: 1, implementations: { changed: 3, not_viewed, changed_since_viewed: 0 } });
    const prev = map(agg(2))!;
    expect(reuseCallMarks(prev, map(agg(2)))).toBe(prev);
    const next = reuseCallMarks(prev, map(agg(1)))!;
    expect(next).not.toBe(prev);
    expect(next.get(1)?.[0].implementations?.not_viewed).toBe(1);
  });
  it('sees a change of the kind alone', () => {
    const ring = (kind: 'outside' | 'unchanged') => mark({ line: 1, kind, status: null, viewed: null, changed_since_viewed: null });
    const prev = map(ring('outside'))!;
    expect(reuseCallMarks(prev, map(ring('outside')))).toBe(prev);
    expect(reuseCallMarks(prev, map(ring('unchanged')))).not.toBe(prev);
  });
  it('sees a change of target_outside alone', () => {
    const ring = (out: boolean) =>
      mark({ line: 1, kind: 'unchanged', status: null, viewed: null, changed_since_viewed: null, implementations: { changed: 0, not_viewed: 0, changed_since_viewed: 0 }, ...(out ? { target_outside: true as const } : {}) });
    const prev = map(ring(true))!;
    expect(reuseCallMarks(prev, map(ring(true)))).toBe(prev);
    expect(reuseCallMarks(prev, map(ring(false)))).not.toBe(prev);
  });
  it('is the new map when a line appeared or went, or when there was none', () => {
    const prev = map(m(1), m(2))!;
    expect(reuseCallMarks(prev, map(m(1)))?.size).toBe(1);
    expect(reuseCallMarks(prev, map(m(1), m(2), m(3)))?.size).toBe(3);
    expect(reuseCallMarks(undefined, prev)).toBe(prev);
    expect(reuseCallMarks(prev, undefined)).toBeUndefined();
  });
});

describe('pickerCallDot', () => {
  const base = { in_diff: true, key: 'func:F', status: 'modified' as const, viewed: false, changed_since_viewed: false };
  it('gives the dot state of an added / modified declaration in the diff', () => {
    expect(pickerCallDot(base)).toEqual({ status: 'modified', viewed: false, changedSinceViewed: false });
    expect(pickerCallDot({ ...base, status: 'added', viewed: true, changed_since_viewed: true })).toEqual({ status: 'added', viewed: true, changedSinceViewed: true });
  });
  it('gives none when a Viewed flag is null (Commits / Develop: no Viewed state)', () => {
    expect(pickerCallDot({ ...base, viewed: null, changed_since_viewed: null })).toBeUndefined();
    expect(pickerCallDot({ ...base, viewed: null })).toBeUndefined();
    expect(pickerCallDot({ ...base, changed_since_viewed: null })).toBeUndefined();
  });
  it('gives none for other rows', () => {
    expect(pickerCallDot({ ...base, status: 'unchanged' })).toBeUndefined();
    expect(pickerCallDot({ ...base, status: 'deleted' })).toBeUndefined();
    expect(pickerCallDot({ ...base, status: null })).toBeUndefined();
    expect(pickerCallDot({ ...base, in_diff: false })).toBeUndefined();
    expect(pickerCallDot({ ...base, key: null })).toBeUndefined();
  });
});
