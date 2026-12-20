// The Develop screen's `Files` range (docs/design.md §103 「範囲 `Files`」): the rules of the file tree on the right rail — the path
// filter, the tree built from the snapshot's paths, the rows shown, and the state marks. Pure, so they are tested without React.

import type { ChangeKind, FileEntry } from '../api/types';

export interface PathTreeFile {
  kind: 'file';
  name: string;
  /** The full path from the repository's root. */
  path: string;
}

export interface PathTreeDir {
  kind: 'dir';
  name: string;
  /** The directory's full path (no trailing slash). */
  path: string;
  children: PathTreeNode[];
}

export type PathTreeNode = PathTreeFile | PathTreeDir;

const collator = new Intl.Collator();

/**
 * The paths whose text contains `query` — a substring, case-insensitive (§103). A blank query is every path (the same array).
 * The whole path is searched, so a directory's name matches the files under it.
 */
export function filterPaths(paths: readonly string[], query: string): readonly string[] {
  const q = query.trim().toLowerCase();
  if (q === '') return paths;
  return paths.filter((p) => p.toLowerCase().includes(q));
}

/** The paths in lower case, made once per list so each keystroke of the filter only searches them (§103). */
export function lowerPaths(paths: readonly string[]): string[] {
  return paths.map((p) => p.toLowerCase());
}

/**
 * The paths the filter keeps, as a set (`null`: no filter). `lower` is `lowerPaths(paths)`. Same match as `filterPaths`; the tree is built
 * once for every path and pruned to this set (`pruneTree`), so a keystroke sorts nothing again.
 */
export function matchedPaths(paths: readonly string[], lower: readonly string[], query: string): ReadonlySet<string> | null {
  const q = query.trim().toLowerCase();
  if (q === '') return null;
  const kept = new Set<string>();
  for (let i = 0; i < paths.length; i++) if (lower[i].includes(q)) kept.add(paths[i]);
  return kept;
}

/** What `pruneTree` needs of a tree node: a file, or a directory with its children (`PathTreeNode`, and the diff Files tree's `FileTreeNode`). */
export type PrunableNode = { kind: 'file'; path: string } | { kind: 'dir'; path: string; children: readonly PrunableNode[] };

/**
 * The tree cut down to the files in `keep` and the directories that still hold one. A blank filter (`null`) leaves it whole. Shared by the
 * Develop `Files` tree (§103) and the diff Files tree's name filter (§13「ファイル名の絞り込み」).
 */
export function pruneTree<N extends PrunableNode>(tree: readonly N[], keep: ReadonlySet<string> | null): readonly N[] {
  if (keep === null) return tree;
  const out: N[] = [];
  for (const node of tree) {
    if (node.kind === 'file') {
      if (keep.has(node.path)) out.push(node);
    } else {
      const children = pruneTree(node.children as readonly N[], keep);
      if (children.length > 0) out.push({ ...node, children } as N);
    }
  }
  return out;
}

/**
 * Builds the tree out of flat paths: at each level the directories come first, then the files, each alphabetical — the same order as
 * `buildFileTree` (the diff's Files tree).
 */
export function buildPathTree(paths: readonly string[]): PathTreeNode[] {
  interface MutableDir {
    dirs: Map<string, MutableDir>;
    files: PathTreeFile[];
  }
  const root: MutableDir = { dirs: new Map(), files: [] };
  for (const path of paths) {
    const segments = path.split('/').filter((s) => s.length > 0);
    let node = root;
    for (let i = 0; i < segments.length - 1; i++) {
      let child = node.dirs.get(segments[i]);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(segments[i], child);
      }
      node = child;
    }
    node.files.push({ kind: 'file', name: segments[segments.length - 1] ?? path, path });
  }
  function toNodes(dir: MutableDir, prefix: string): PathTreeNode[] {
    const dirs: PathTreeDir[] = Array.from(dir.dirs.entries())
      .sort(([a], [b]) => collator.compare(a, b))
      .map(([name, child]) => {
        const path = prefix === '' ? name : `${prefix}/${name}`;
        return { kind: 'dir' as const, name, path, children: toNodes(child, path) };
      });
    const files = [...dir.files].sort((a, b) => collator.compare(a.name, b.name));
    return [...dirs, ...files];
  }
  return toNodes(root, '');
}

/** One drawn row of the tree: a directory or a file at a depth. */
export interface PathTreeRow {
  node: PathTreeNode;
  depth: number;
}

/**
 * The rows the tree draws, top to bottom. A directory shows its children when it is in `expanded` — or whatever `expanded` says, when
 * `expandAll` is on (a filter is on: the parents of the matched files are all open, §103). Only these rows are drawn, so 100,000 files
 * stay cheap while the directories are closed.
 */
export function visibleRows(tree: readonly PathTreeNode[], expanded: ReadonlySet<string>, expandAll: boolean): PathTreeRow[] {
  const rows: PathTreeRow[] = [];
  function walk(nodes: readonly PathTreeNode[], depth: number) {
    for (const node of nodes) {
      rows.push({ node, depth });
      if (node.kind === 'dir' && (expandAll || expanded.has(node.path))) walk(node.children, depth + 1);
    }
  }
  walk(tree, 0);
  return rows;
}

/** The letter a file of the `Branch` diff is marked with (§103): the same as the diff's file list. */
export function diffMark(kind: ChangeKind): 'A' | 'M' | 'D' | 'R' {
  switch (kind.type) {
    case 'added':
      return 'A';
    case 'modified':
      return 'M';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
  }
}

/** The marks by path, from the `Branch` diff's file list. */
export function diffMarks(files: readonly Pick<FileEntry, 'path' | 'kind'>[] | undefined): Map<string, ReturnType<typeof diffMark>> {
  const marks = new Map<string, ReturnType<typeof diffMark>>();
  for (const f of files ?? []) marks.set(f.path, diffMark(f.kind));
  return marks;
}

/**
 * The file `Files` shows in the middle: the one the reader opened, but not one the snapshot made again no longer has (the list is whole;
 * a list cut at the limit may simply not hold it). `null` when none.
 */
export function shownFilePath(open: string | null, tree: { paths: readonly string[]; truncated: boolean } | undefined): string | null {
  if (open === null) return null;
  if (tree === undefined || tree.truncated) return open;
  return tree.paths.includes(open) ? open : null;
}

/** The directories above `path`, outermost first (`a/b/c.ts` → `a`, `a/b`): what is opened to show the file. */
export function ancestorDirs(path: string): string[] {
  const segments = path.split('/').filter((s) => s.length > 0);
  const out: string[] = [];
  for (let i = 1; i < segments.length; i++) out.push(segments.slice(0, i).join('/'));
  return out;
}
