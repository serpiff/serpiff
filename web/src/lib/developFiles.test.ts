import { describe, expect, it } from 'vitest';

import { ancestorDirs, buildPathTree, diffMark, diffMarks, filterPaths, lowerPaths, matchedPaths, pruneTree, shownFilePath, visibleRows } from './developFiles';
import type { PathTreeNode } from './developFiles';

const PATHS = ['README.md', 'src/a.ts', 'src/lib/b.ts', 'src/lib/C.ts', 'docs/design.md'];

// docs/design.md §103 「範囲 `Files`」
describe('filterPaths', () => {
  it('is every path for a blank query', () => {
    expect(filterPaths(PATHS, '')).toBe(PATHS);
    expect(filterPaths(PATHS, '  ')).toBe(PATHS);
  });

  it('keeps the paths containing the query, ignoring case', () => {
    expect(filterPaths(PATHS, 'c.ts')).toEqual(['src/lib/C.ts']);
    expect(filterPaths(PATHS, 'READme')).toEqual(['README.md']);
  });

  it('searches the whole path, so a directory name matches the files under it', () => {
    expect(filterPaths(PATHS, 'lib/')).toEqual(['src/lib/b.ts', 'src/lib/C.ts']);
  });

  it('is empty when nothing matches', () => {
    expect(filterPaths(PATHS, 'zzz')).toEqual([]);
  });
});

describe('buildPathTree', () => {
  const names = (nodes: PathTreeNode[]) => nodes.map((n) => `${n.kind === 'dir' ? 'd' : 'f'}:${n.name}`);

  it('puts directories before files, each alphabetical', () => {
    const tree = buildPathTree(PATHS);
    expect(names(tree)).toEqual(['d:docs', 'd:src', 'f:README.md']);
    const src = tree[1];
    expect(src.kind === 'dir' && names(src.children)).toEqual(['d:lib', 'f:a.ts']);
  });

  it('carries the full path of every node', () => {
    const tree = buildPathTree(['a/b/c.ts']);
    const a = tree[0];
    expect(a.path).toBe('a');
    const b = a.kind === 'dir' ? a.children[0] : null;
    expect(b?.path).toBe('a/b');
    const c = b?.kind === 'dir' ? b.children[0] : null;
    expect(c).toEqual({ kind: 'file', name: 'c.ts', path: 'a/b/c.ts' });
  });

  it('is empty for no paths', () => {
    expect(buildPathTree([])).toEqual([]);
  });
});

describe('visibleRows', () => {
  const tree = buildPathTree(PATHS);
  const paths = (rows: ReturnType<typeof visibleRows>) => rows.map((r) => `${r.depth}:${r.node.path}`);

  it('shows only the top level while no directory is open', () => {
    expect(paths(visibleRows(tree, new Set(), false))).toEqual(['0:docs', '0:src', '0:README.md']);
  });

  it('shows the children of the opened directories', () => {
    expect(paths(visibleRows(tree, new Set(['src']), false))).toEqual(['0:docs', '0:src', '1:src/lib', '1:src/a.ts', '0:README.md']);
  });

  it('opens every directory with expandAll (a filter is on)', () => {
    expect(visibleRows(tree, new Set(), true)).toHaveLength(8);
  });

  it('opens the parents of the matched files while filtering', () => {
    const matched = buildPathTree(filterPaths(PATHS, 'b.ts'));
    expect(paths(visibleRows(matched, new Set(), true))).toEqual(['0:src', '1:src/lib', '2:src/lib/b.ts']);
  });
});

describe('diffMark', () => {
  it('is the letter of the diff file list', () => {
    expect(diffMark({ type: 'added' })).toBe('A');
    expect(diffMark({ type: 'modified' })).toBe('M');
    expect(diffMark({ type: 'deleted' })).toBe('D');
    expect(diffMark({ type: 'renamed', from: 'x' } as never)).toBe('R');
  });

  it('is by path', () => {
    const marks = diffMarks([
      { path: 'a.ts', kind: { type: 'modified' } },
      { path: 'b.ts', kind: { type: 'added' } },
    ]);
    expect(marks.get('a.ts')).toBe('M');
    expect(marks.get('b.ts')).toBe('A');
    expect(marks.get('c.ts')).toBeUndefined();
    expect(diffMarks(undefined).size).toBe(0);
  });
});

describe('shownFilePath', () => {
  it('is null when nothing is open', () => {
    expect(shownFilePath(null, { paths: PATHS, truncated: false })).toBeNull();
  });

  it('keeps the open file while the list is not known yet', () => {
    expect(shownFilePath('src/a.ts', undefined)).toBe('src/a.ts');
  });

  it('drops a file the whole list no longer has', () => {
    expect(shownFilePath('gone.ts', { paths: PATHS, truncated: false })).toBeNull();
    expect(shownFilePath('src/a.ts', { paths: PATHS, truncated: false })).toBe('src/a.ts');
  });

  it('keeps a file a cut list may simply not hold', () => {
    expect(shownFilePath('late.ts', { paths: PATHS, truncated: true })).toBe('late.ts');
  });
});

describe('ancestorDirs', () => {
  it('lists the directories above a path, outermost first', () => {
    expect(ancestorDirs('a/b/c.ts')).toEqual(['a', 'a/b']);
    expect(ancestorDirs('c.ts')).toEqual([]);
  });
});

describe('matchedPaths / pruneTree', () => {
  const tree = buildPathTree(PATHS);
  const match = (q: string) => matchedPaths(PATHS, lowerPaths(PATHS), q);

  it('has no set for a blank query and leaves the tree whole', () => {
    expect(match(' ')).toBeNull();
    expect(pruneTree(tree, null)).toBe(tree);
  });

  it('matches as filterPaths does', () => {
    for (const q of ['c.ts', 'LIB/', 'readme', 'zzz', 'src']) {
      expect([...(match(q) ?? [])].sort()).toEqual([...filterPaths(PATHS, q)].sort());
    }
  });

  it('prunes to the matched files and their parents, in the same order', () => {
    const pruned = pruneTree(tree, match('b.ts'));
    expect(pruned).toEqual(buildPathTree(filterPaths(PATHS, 'b.ts')));
  });

  it('is empty when nothing matches', () => {
    expect(pruneTree(tree, match('zzz'))).toEqual([]);
  });
});
