import { describe, expect, it } from 'vitest';

import type { DeclSummary, FileEntry } from '../api/types';
import { matchedPaths, pruneTree } from './developFiles';
import { buildFileTree, fileDecls, fileFilterKeys, flattenFiles, flattenTreeRows, orderedPathsWithPlaceholder } from './fileTree';

function entry(path: string): FileEntry {
  return {
    path,
    kind: { type: 'modified' },
    added: 1,
    removed: 0,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
  };
}

describe('buildFileTree', () => {
  it('nests files under shared directory prefixes', () => {
    const tree = buildFileTree([
      entry('src/main.rs'),
      entry('src/lib.rs'),
      entry('README.md'),
    ]);

    expect(tree.map((n) => n.name)).toEqual(['src', 'README.md']);
    const srcDir = tree[0];
    if (srcDir.kind !== 'dir') throw new Error('expected dir');
    expect(srcDir.path).toBe('src');
    expect(srcDir.children.map((n) => n.name)).toEqual(['lib.rs', 'main.rs']);
  });

  it('sorts directories before files, each alphabetically', () => {
    const tree = buildFileTree([entry('b.txt'), entry('a/z.txt'), entry('a.txt')]);
    expect(tree.map((n) => n.name)).toEqual(['a', 'a.txt', 'b.txt']);
  });

  it('builds arbitrarily deep nesting', () => {
    const tree = buildFileTree([entry('a/b/c/d.txt')]);
    let node = tree[0];
    const names: string[] = [];
    while (node.kind === 'dir') {
      names.push(node.name);
      node = node.children[0];
    }
    names.push(node.name);
    expect(names).toEqual(['a', 'b', 'c', 'd.txt']);
  });

  it('handles an empty file list', () => {
    expect(buildFileTree([])).toEqual([]);
  });

  it('gives each directory node the full path from the root', () => {
    const tree = buildFileTree([entry('a/b/c.txt')]);
    const a = tree[0];
    if (a.kind !== 'dir') throw new Error('expected dir');
    expect(a.path).toBe('a');
    const b = a.children[0];
    if (b.kind !== 'dir') throw new Error('expected dir');
    expect(b.path).toBe('a/b');
  });
});

describe('flattenFiles', () => {
  it('flattens depth-first, matching display order', () => {
    const tree = buildFileTree([entry('b.txt'), entry('a/z.txt'), entry('a/y.txt')]);
    const flat = flattenFiles(tree);
    expect(flat.map((f) => f.path)).toEqual(['a/y.txt', 'a/z.txt', 'b.txt']);
  });

  it('is empty for an empty tree', () => {
    expect(flattenFiles([])).toEqual([]);
  });

  it('differs from raw (e.g. server bytewise) order for a mixed sample, matching the tree instead', () => {
    // `git diff --name-status` (and so the server's `files` response) lists
    // these in plain bytewise path order — top-level files interleaved
    // with nested ones. The diff pane must walk the same order as the
    // FileTree sidebar (dirs-first, alphabetical within each level), or
    // j/k navigation and the pane disagree on "next file".
    const serverOrder = [
      entry('README.md'),
      entry('a.txt'),
      entry('pkg/a.go'),
      entry('pkg/z.go'),
      entry('pkg/sub/deep.go'),
      entry('z.txt'),
    ];
    const flat = flattenFiles(buildFileTree(serverOrder));
    expect(flat.map((f) => f.path)).toEqual([
      // Within `pkg/`, its subdirectory sorts before its own files too
      // (dirs-before-files applies at every level, not just the root).
      'pkg/sub/deep.go',
      'pkg/a.go',
      'pkg/z.go',
      'a.txt',
      'README.md',
      'z.txt',
    ]);
    // Confirms the point: this is a genuinely different order from the
    // server's own, not a coincidentally-identical rearrangement.
    expect(flat.map((f) => f.path)).not.toEqual(serverOrder.map((e) => e.path));
  });
});

// `lib/useSearch.ts`'s reattach step needs to
// place a path that just dropped out of the session's file list — the
// deterministic tree order doesn't depend on history, so re-deriving it
// from the CURRENT list plus the missing path is always correct.
describe('orderedPathsWithPlaceholder', () => {
  it('splices a missing path in at its deterministic tree position', () => {
    const files = [entry('a.go'), entry('pkg/z.go')];
    // 'pkg/a.go' isn't in `files` at all (it dropped out of the diff) —
    // it still sorts before 'pkg/z.go' within `pkg/`, and both files sort
    // before the top-level 'a.go'.
    expect(orderedPathsWithPlaceholder(files, 'pkg/a.go')).toEqual(['pkg/a.go', 'pkg/z.go', 'a.go']);
  });

  it('is a no-op (same order) when the path is already present', () => {
    const files = [entry('a.go'), entry('b.go')];
    expect(orderedPathsWithPlaceholder(files, 'a.go')).toEqual(['a.go', 'b.go']);
  });

  it('handles an empty file list (the placeholder becomes the only entry)', () => {
    expect(orderedPathsWithPlaceholder([], 'only.go')).toEqual(['only.go']);
  });
});

// docs/design.md §13「ファイル名の絞り込み」(Issue #1557): the keys the name filter is matched against, and the tree cut to what it keeps.
describe('the file name filter', () => {
  const renamed: FileEntry = { ...entry('src/new.ts'), kind: { type: 'renamed', from: 'lib/Old.ts', similarity: 90 } };
  const files = [entry('src/app/Main.ts'), entry('src/app/util.ts'), entry('large/doc/x.md'), renamed];
  const keys = fileFilterKeys(files);
  const matches = (query: string) => matchedPaths(files.map((f) => f.path), keys, query);

  it('lower-cases the path, and adds a renamed file\'s old path', () => {
    expect(keys).toEqual(['src/app/main.ts', 'src/app/util.ts', 'large/doc/x.md', 'src/new.ts\nlib/old.ts']);
  });

  it('matches a substring of the whole path, ignoring case and surrounding spaces; a blank query keeps everything', () => {
    expect([...matches(' MAIN ')!]).toEqual(['src/app/Main.ts']);
    expect([...matches('large/doc')!]).toEqual(['large/doc/x.md']);
    expect([...matches('app')!]).toEqual(['src/app/Main.ts', 'src/app/util.ts']);
    expect(matches('  ')).toBeNull();
  });

  it('matches a renamed file by its old path too, but not across the two paths', () => {
    expect([...matches('old.ts')!]).toEqual(['src/new.ts']);
    expect([...matches('new.tslib')!]).toEqual([]);
    expect([...matches('ts lib')!]).toEqual([]);
  });

  it('prunes the tree to the matched files and the directories that hold them, in the tree\'s order', () => {
    const tree = buildFileTree(files);
    const pruned = pruneTree(tree, matches('app'));
    expect(flattenFiles(pruned).map((f) => f.path)).toEqual(['src/app/Main.ts', 'src/app/util.ts']);
    expect(pruned.map((n) => n.path)).toEqual(['src']);
    expect(pruneTree(tree, matches('zzz'))).toEqual([]);
    expect(pruneTree(tree, null)).toBe(tree);
  });
});

describe('flattenTreeRows', () => {
  const decl = (key: string, extra: Partial<DeclSummary> = {}): DeclSummary => ({
    key,
    kind: 'func',
    name: key,
    status: 'modified',
    viewed: false,
    changed_since_viewed: false,
    since_viewed: false,
    ...extra,
  });
  const withDecls = (path: string, decls: DeclSummary[]): FileEntry => ({ ...entry(path), decls });
  const tree = buildFileTree([
    entry('README.md'),
    withDecls('src/a/x.ts', [decl('f1'), decl('f2', { status: 'unchanged' }), decl('f3', { viewed: true })]),
    entry('src/a/y.ts'),
    entry('src/z.ts'),
  ]);
  const shape = (rows: ReturnType<typeof flattenTreeRows>) =>
    rows.map((r) => `${r.depth}:${r.kind}:${r.kind === 'dir' ? r.path : r.kind === 'file' ? r.entry.path : r.decl.key}`);

  it('lists directories before files with their depth, children following their directory', () => {
    expect(shape(flattenTreeRows(tree, new Set(), false, null, false))).toEqual([
      '0:dir:src',
      '1:dir:src/a',
      '2:file:src/a/x.ts',
      '2:file:src/a/y.ts',
      '1:file:src/z.ts',
      '0:file:README.md',
    ]);
  });

  it('leaves out the children of a collapsed directory, unless frozen', () => {
    const collapsed = new Set(['src/a']);
    expect(shape(flattenTreeRows(tree, collapsed, false, null, false))).toEqual(['0:dir:src', '1:dir:src/a', '1:file:src/z.ts', '0:file:README.md']);
    expect(flattenTreeRows(tree, collapsed, true, null, false)).toHaveLength(6);
  });

  it('follows only the expanded file with its declarations, leaving out unchanged ones', () => {
    const rows = flattenTreeRows(tree, new Set(), false, 'src/a/x.ts', false);
    expect(shape(rows)).toContain('2:decl:f1');
    expect(shape(rows)).toContain('2:decl:f3');
    expect(shape(rows)).not.toContain('2:decl:f2');
    expect(flattenTreeRows(tree, new Set(), false, 'src/a/y.ts', false).some((r) => r.kind === 'decl')).toBe(false);
  });

  it('drops a Viewed declaration when hideViewed is on, and the file loses its chevron when none is left', () => {
    const rows = flattenTreeRows(tree, new Set(), false, 'src/a/x.ts', true);
    expect(shape(rows)).not.toContain('2:decl:f3');
    const only = buildFileTree([withDecls('a.ts', [decl('v', { viewed: true }), decl('u', { status: 'unchanged' })])]);
    const file = flattenTreeRows(only, new Set(), false, 'a.ts', true);
    expect(file).toEqual([expect.objectContaining({ kind: 'file', hasDecls: false })]);
    expect(fileDecls(only[0].kind === 'file' ? only[0].entry : entry('x'), true)).toEqual([]);
    expect(flattenTreeRows(tree, new Set(), false, null, false).find((r) => r.kind === 'file' && r.entry.path === 'src/a/x.ts')).toMatchObject({ hasDecls: true });
  });
});
