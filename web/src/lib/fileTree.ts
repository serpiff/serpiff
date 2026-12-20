// Builds a nested directory tree out of a session's flat `FileEntry[]`, for
// the FileTree sidebar. Pure and framework-free.

import type { DeclSummary, FileEntry } from '../api/types';
import { isHiddenByViewed } from './hideViewed';

export interface FileTreeFileNode {
  kind: 'file';
  name: string;
  /** Full path, matching `FileEntry.path` (used as the diff/state API key). */
  path: string;
  entry: FileEntry;
}

export interface FileTreeDirNode {
  kind: 'dir';
  name: string;
  /** Full path of the directory (no trailing slash). */
  path: string;
  children: FileTreeNode[];
}

export type FileTreeNode = FileTreeFileNode | FileTreeDirNode;

/**
 * Builds a tree of directories/files from a flat list of changed files.
 * Directories are sorted before files at each level, both alphabetically.
 */
export function buildFileTree(files: FileEntry[]): FileTreeNode[] {
  interface MutableDir {
    dirs: Map<string, MutableDir>;
    files: FileTreeFileNode[];
  }

  const root: MutableDir = { dirs: new Map(), files: [] };

  for (const entry of files) {
    const segments = entry.path.split('/').filter((s) => s.length > 0);
    let node = root;
    let prefix = '';
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let child = node.dirs.get(seg);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(seg, child);
      }
      node = child;
    }
    const name = segments[segments.length - 1] ?? entry.path;
    node.files.push({ kind: 'file', name, path: entry.path, entry });
  }

  function toNodes(dir: MutableDir, dirPrefix: string): FileTreeNode[] {
    const dirNodes: FileTreeDirNode[] = Array.from(dir.dirs.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, child]) => {
        const path = dirPrefix ? `${dirPrefix}/${name}` : name;
        return { kind: 'dir' as const, name, path, children: toNodes(child, path) };
      });
    const fileNodes = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
    return [...dirNodes, ...fileNodes];
  }

  return toNodes(root, '');
}

/** Flattens a tree back into its file nodes, depth-first, in display order
 * — used for j/k keyboard navigation over the flattened file list. */
export function flattenFiles(nodes: readonly FileTreeNode[]): FileTreeFileNode[] {
  const out: FileTreeFileNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'file') {
      out.push(node);
    } else {
      out.push(...flattenFiles(node.children));
    }
  }
  return out;
}

/** A stand-in `FileEntry` for `orderedPathsWithPlaceholder` below — only
 * `path` is ever read (`buildFileTree`/`flattenFiles` sort and group by
 * `path` alone), so every other field is an arbitrary but validly-typed
 * placeholder. */
function placeholderFileEntry(path: string): FileEntry {
  return {
    path,
    kind: { type: 'modified' },
    added: 0,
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

/**
 * The screen order of `files`' own paths (`flattenFiles(buildFileTree(files))`,
 * mapped to `path`) — but with `path` itself spliced in first via a
 * placeholder entry, if `files` doesn't already have one for it.
 *
 * For a path that just dropped out of a session's changed-file list (a
 * push, or a mode change that narrows what's searched — `lib/useSearch.ts`
 * is the one caller), this finds where it would deterministically sit
 * without needing to remember any PREVIOUS file order: `buildFileTree`'s
 * ordering rule (directories first, then alphabetically, at every level) is
 * a pure function of the path strings involved, so recomputing it from the
 * CURRENT list plus the one missing path always reproduces the position it
 * used to occupy.
 */
export function orderedPathsWithPlaceholder(files: FileEntry[], path: string): string[] {
  const withPath = files.some((f) => f.path === path) ? files : [...files, placeholderFileEntry(path)];
  return flattenFiles(buildFileTree(withPath)).map((f) => f.path);
}

/**
 * The lower-case text each file's name filter is matched against (docs/design.md §13「ファイル名の絞り込み」): the path, and for a
 * renamed file the old path after a newline (a one-line query never spans the two). Made once per list (`lowerPaths` of the
 * Develop `Files` filter does the same for plain paths, §103), so a keystroke only searches them: pass it to `matchedPaths`.
 */
export function fileFilterKeys(files: readonly FileEntry[]): string[] {
  return files.map((f) => (f.kind.type === 'renamed' ? `${f.path}\n${f.kind.from}` : f.path).toLowerCase());
}

/** One line of the Files tree, flattened (docs/design.md §106): a directory, a file, or one of the open file's declarations. */
export type FileTreeRowItem =
  | { kind: 'dir'; path: string; name: string; depth: number }
  /** `hasDecls`: the file has a declaration left after `fileDecls` (it gets the disclosure chevron). */
  | { kind: 'file'; entry: FileEntry; depth: number; hasDecls: boolean }
  | { kind: 'decl'; entry: FileEntry; decl: DeclSummary; depth: number };

/**
 * The declarations a file's tree children list. `unchanged` ones are out of Viewed's scope (§6) and live in the diff's hunk gaps (§7), so
 * there is nothing to navigate to for one; a Viewed one `hideViewed` hides is left out too.
 */
export function fileDecls(entry: FileEntry, hideViewed: boolean): DeclSummary[] {
  return entry.decls?.filter((d) => d.status !== 'unchanged' && !isHiddenByViewed(d, hideViewed)) ?? [];
}

/**
 * The tree as one array of rows, in screen order (§106), for the virtualized list. A directory in `collapsedDirs` keeps its own row but not its
 * children, unless `frozen` (a filter is on: every directory is open and none folds). `expandedDeclFile` is the one file whose declarations follow
 * its row.
 */
export function flattenTreeRows(
  nodes: readonly FileTreeNode[],
  collapsedDirs: ReadonlySet<string>,
  frozen: boolean,
  expandedDeclFile: string | null,
  hideViewed: boolean,
): FileTreeRowItem[] {
  const out: FileTreeRowItem[] = [];
  const walk = (list: readonly FileTreeNode[], depth: number) => {
    for (const node of list) {
      if (node.kind === 'dir') {
        out.push({ kind: 'dir', path: node.path, name: node.name, depth });
        if (frozen || !collapsedDirs.has(node.path)) walk(node.children, depth + 1);
        continue;
      }
      const decls = fileDecls(node.entry, hideViewed);
      out.push({ kind: 'file', entry: node.entry, depth, hasDecls: decls.length > 0 });
      if (decls.length > 0 && expandedDeclFile === node.entry.path) {
        for (const decl of decls) out.push({ kind: 'decl', entry: node.entry, decl, depth });
      }
    }
  };
  walk(nodes, 0);
  return out;
}
