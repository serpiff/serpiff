import { describe, expect, it } from 'vitest';

import { applyFolds, foldResetsOnLayoutSwitch, layoutFoldTarget, pendingFoldTarget, topFileSection } from './diffLayoutSwitch';

describe('foldResetsOnLayoutSwitch', () => {
  it('folds Viewed files and unfolds the rest, only where the fold differs', () => {
    expect(
      foldResetsOnLayoutSwitch([
        { path: 'viewed-open.go', viewed: true, generated: false, collapsed: false },
        { path: 'viewed-folded.go', viewed: true, generated: false, collapsed: true },
        { path: 'unviewed-folded.go', viewed: false, generated: false, collapsed: true },
        { path: 'unviewed-open.go', viewed: false, generated: false, collapsed: false },
      ]),
    ).toEqual([
      { path: 'viewed-open.go', collapsed: true },
      { path: 'unviewed-folded.go', collapsed: false },
    ]);
  });

  it('folds a generated file even when it is not Viewed (Issue #305)', () => {
    expect(
      foldResetsOnLayoutSwitch([
        { path: 'gen-open.go', viewed: false, generated: true, collapsed: false },
        { path: 'gen-folded.go', viewed: false, generated: true, collapsed: true },
        { path: 'gen-viewed-open.go', viewed: true, generated: true, collapsed: false },
      ]),
    ).toEqual([
      { path: 'gen-open.go', collapsed: true },
      { path: 'gen-viewed-open.go', collapsed: true },
    ]);
  });

  it('sends nothing when every fold already matches', () => {
    expect(foldResetsOnLayoutSwitch([{ path: 'a.go', viewed: false, generated: false, collapsed: false }])).toEqual([]);
    expect(foldResetsOnLayoutSwitch([])).toEqual([]);
  });
});

describe('layoutFoldTarget', () => {
  it('is Viewed, or generated', () => {
    expect(layoutFoldTarget({ viewed: false, generated: false })).toBe(false);
    expect(layoutFoldTarget({ viewed: true, generated: false })).toBe(true);
    expect(layoutFoldTarget({ viewed: false, generated: true })).toBe(true);
    expect(layoutFoldTarget({ viewed: true, generated: true })).toBe(true);
  });
});

describe('topFileSection', () => {
  const sections = [
    { path: 'a.go', top: -500, bottom: -12 },
    { path: 'b.go', top: 0, bottom: 300 },
    { path: 'c.go', top: 312, bottom: 900 },
  ];

  it('picks the first section still reaching below the pane top', () => {
    expect(topFileSection(sections, 100)).toBe('b.go');
    expect(topFileSection(sections, 0)).toBe('b.go');
  });

  it('picks the next card when the pane top falls in the gap between two', () => {
    expect(topFileSection(sections, 305)).toBe('c.go');
  });

  it('moves on to the next card when a section ends exactly at the pane top', () => {
    expect(topFileSection(sections, 300)).toBe('c.go');
    expect(topFileSection(sections, 299.5)).toBe('b.go');
  });

  it('is null when nothing reaches the pane top', () => {
    expect(topFileSection(sections, 1000)).toBeNull();
    expect(topFileSection([], 0)).toBeNull();
  });
});

describe('applyFolds', () => {
  const files = [
    { path: 'a.go', collapsed: false },
    { path: 'b.go', collapsed: true },
    { path: 'c.go', collapsed: false },
  ];

  it('sets the named folds and keeps every other entry as the same object', () => {
    const next = applyFolds(files, new Map([['a.go', true], ['b.go', false]]));
    expect(next.map((f) => f.collapsed)).toEqual([true, false, false]);
    expect(next[2]).toBe(files[2]);
  });

  it('returns the same list when nothing differs', () => {
    expect(applyFolds(files, new Map([['b.go', true]]))).toBe(files);
    expect(applyFolds(files, new Map())).toBe(files);
    expect(applyFolds(files, new Map([['missing.go', true]]))).toBe(files);
  });

  it('builds the batch write from foldResetsOnLayoutSwitch', () => {
    const entries = [
      { path: 'a.go', viewed: true, generated: false, collapsed: false },
      { path: 'b.go', viewed: false, generated: false, collapsed: true },
    ];
    const resets = foldResetsOnLayoutSwitch(entries);
    const next = applyFolds(entries, new Map(resets.map((r) => [r.path, r.collapsed])));
    expect(next.every((f) => f.collapsed === f.viewed)).toBe(true);
  });
});

describe('pendingFoldTarget', () => {
  it('keeps the planned fold while Viewed is unchanged', () => {
    expect(pendingFoldTarget(true, true, false)).toEqual({ collapsed: true, send: true });
  });

  it('follows a Viewed change, and sends nothing when that is the fold the file already had', () => {
    expect(pendingFoldTarget(false, true, false)).toEqual({ collapsed: false, send: false });
  });

  it('keeps the planned fold for a file no longer in the list', () => {
    expect(pendingFoldTarget(undefined, false, true)).toEqual({ collapsed: false, send: true });
  });
});
