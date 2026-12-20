import { describe, expect, it } from 'vitest';
import type { DeclEntry, DeclSummary } from '../api/types';
import type { FoldOverride } from './decls';
import { canFoldAll, collapsedFolds, expandedFolds, foldAllMode, foldUnits, type FoldUnit } from './foldAll';

function unit(key: string, o: Partial<FoldUnit> = {}): FoldUnit {
  return { key, status: 'modified', viewed: false, changed_since_viewed: false, collapsed: false, ...o };
}
function summary(key: string, o: Partial<DeclSummary> = {}): DeclSummary {
  return {
    key,
    kind: 'func',
    name: key,
    status: 'modified',
    viewed: false,
    changed_since_viewed: false,
    since_viewed: false,
    ...o,
  };
}
const noFolds = new Map<string, FoldOverride>();

describe('canFoldAll', () => {
  it('needs at least one changed declaration', () => {
    expect(canFoldAll(null)).toBe(false);
    expect(canFoldAll(undefined)).toBe(false);
    expect(canFoldAll([])).toBe(false);
    expect(canFoldAll([summary('u', { status: 'unchanged' })])).toBe(false);
    expect(canFoldAll([summary('a', { status: 'unchanged' }), summary('b', { status: 'unchanged' })])).toBe(false);
    expect(canFoldAll([summary('a')])).toBe(true);
    expect(canFoldAll([summary('a'), summary('b', { status: 'unchanged' })])).toBe(true);
    expect(canFoldAll([summary('a'), summary('b', { status: 'added' })])).toBe(true);
    expect(canFoldAll([summary('a'), summary('b', { status: 'unchanged' }), summary('c', { status: 'deleted' })])).toBe(true);
  });
});

describe('foldUnits', () => {
  it('uses the fetched DeclEntrys as they are', () => {
    const d = [unit('a', { collapsed: true })] as unknown as DeclEntry[];
    expect(foldUnits([summary('a')], d)).toBe(d);
  });
  it('approximates collapsed from the summary when no diff is fetched', () => {
    const u = foldUnits(
      [
        summary('a', { viewed: true }),
        summary('b'),
        summary('c', { viewed: true, changed_since_viewed: true }),
      ],
      undefined,
    );
    expect(u.map((x) => x.collapsed)).toEqual([true, false, false]);
    expect(foldUnits(null, undefined)).toEqual([]);
  });
});

describe('foldAllMode', () => {
  it('is expand when the file is collapsed, whatever the declarations say', () => {
    expect(foldAllMode(true, [unit('a'), unit('b')], noFolds, false)).toBe('expand');
  });
  it('is collapse when no target is folded', () => {
    expect(foldAllMode(false, [unit('a'), unit('b')], noFolds, false)).toBe('collapse');
  });
  it('is expand when a Viewed-collapsed declaration exists', () => {
    expect(foldAllMode(false, [unit('a'), unit('b', { collapsed: true, viewed: true })], noFolds, false)).toBe('expand');
  });
  it('is expand when a declaration was folded by hand', () => {
    const folds = new Map([['b', { folded: true, against: false }]]);
    expect(foldAllMode(false, [unit('a'), unit('b')], folds, false)).toBe('expand');
  });
  it('lets a hand-opened override beat a Viewed collapse', () => {
    const folds = new Map([['b', { folded: false, against: true }]]);
    expect(foldAllMode(false, [unit('a'), unit('b', { collapsed: true, viewed: true })], folds, false)).toBe('collapse');
  });
  it('ignores a stale override (against differs from collapsed)', () => {
    const folds = new Map([['b', { folded: true, against: true }]]);
    expect(foldAllMode(false, [unit('a'), unit('b')], folds, false)).toBe('collapse');
  });
  it('ignores unchanged declarations and ones hidden by hideViewed', () => {
    const units = [
      unit('a'),
      unit('u', { status: 'unchanged', collapsed: true }),
      unit('h', { viewed: true, collapsed: true }),
    ];
    expect(foldAllMode(false, units, noFolds, true)).toBe('collapse');
    expect(foldAllMode(false, units, noFolds, false)).toBe('expand');
  });
  it('is collapse when every target is hidden by hideViewed', () => {
    const units = [unit('h1', { viewed: true, collapsed: true }), unit('h2', { viewed: true, collapsed: true })];
    expect(foldAllMode(false, units, noFolds, true)).toBe('collapse');
    const prev = new Map<string, FoldOverride>([
      ['u', { folded: false, against: false }],
      ['h1', { folded: false, against: true }],
    ]);
    const next = collapsedFolds(prev, [...units, unit('u', { status: 'unchanged' })], true);
    expect([...next.keys()]).toEqual(['h1']);
    expect(next.get('h1')).toEqual({ folded: false, against: true });
  });
  it('treats a hidden declaration as visible when changed_since_viewed', () => {
    const units = [unit('h', { viewed: false, changed_since_viewed: true, collapsed: true })];
    expect(foldAllMode(false, units, noFolds, true)).toBe('expand');
  });
});

describe('expandedFolds', () => {
  it('opens visible changed declarations against their collapsed, keeping the rest', () => {
    const prev = new Map<string, FoldOverride>([
      ['u', { folded: false, against: false }],
      ['h', { folded: true, against: true }],
      ['gone', { folded: true, against: false }],
    ]);
    const units = [
      unit('a', { collapsed: true, viewed: false }),
      unit('b'),
      unit('u', { status: 'unchanged' }),
      unit('h', { viewed: true, collapsed: true }),
    ];
    const next = expandedFolds(prev, units, true);
    expect(next.get('a')).toEqual({ folded: false, against: true });
    expect(next.get('b')).toEqual({ folded: false, against: false });
    expect(next.get('u')).toEqual({ folded: false, against: false });
    expect(next.get('h')).toEqual({ folded: true, against: true });
    expect(next.get('gone')).toEqual({ folded: true, against: false });
    expect(prev.has('a')).toBe(false);
  });
  it('replaces a stale override with a fresh one', () => {
    const prev = new Map([['a', { folded: true, against: false }]]);
    const next = expandedFolds(prev, [unit('a', { collapsed: true })], false);
    expect(next.get('a')).toEqual({ folded: false, against: true });
  });
});

describe('collapsedFolds', () => {
  it('folds visible changed declarations, drops unchanged overrides, keeps hidden ones', () => {
    const units = [
      unit('a', { collapsed: true, viewed: false }),
      unit('b'),
      unit('u', { status: 'unchanged' }),
      unit('h', { viewed: true, collapsed: true }),
    ];
    const prev = new Map<string, FoldOverride>([
      ['b', { folded: false, against: false }],
      ['u', { folded: false, against: false }],
      ['h', { folded: false, against: true }],
    ]);
    const next = collapsedFolds(prev, units, true);
    expect(next.get('a')).toEqual({ folded: true, against: true });
    expect(next.get('b')).toEqual({ folded: true, against: false });
    expect(next.has('u')).toBe(false);
    expect(next.get('h')).toEqual({ folded: false, against: true });
    expect(prev.has('u')).toBe(true);
  });
  it('writes a folded override for a Viewed-collapsed declaration too (against its collapsed)', () => {
    const units = [unit('a', { collapsed: true, viewed: true }), unit('b')];
    const next = collapsedFolds(noFolds, units, false);
    expect(foldAllMode(false, units, next, false)).toBe('expand');
    expect(next.get('a')).toEqual({ folded: true, against: true });
  });
});
