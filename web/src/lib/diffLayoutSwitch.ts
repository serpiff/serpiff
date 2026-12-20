// Issue #229 (docs/design.md §2 "Unified 表示" "切り替えたら表示の状態は
// 初期状態に戻す"): the two halves of a Split ⇄ Unified switch that live
// outside the store — the file folds (server state, a PUT per file) and
// the scroll position (the file whose header was at the top stays there).
// Pure, like `sinceViewedScrollAnchor.ts`'s `chooseScrollAnchor`; the DOM
// reads and the PUTs themselves are `DiffView.tsx`'s.

import type { FileEntry } from '../api/types';

/** One file fold to send on a switch: `PUT state { collapsed }`. */
export interface FoldReset {
  path: string;
  collapsed: boolean;
}

/** The fold a layout switch gives a file: folded when Viewed, and — Issue
 * #305, docs/design.md §23 "最初から畳む" — also when generated, Viewed or
 * not; open otherwise. */
export function layoutFoldTarget(file: Pick<FileEntry, 'viewed' | 'generated'>): boolean {
  return file.generated || file.viewed;
}

/** The files whose fold doesn't already match `layoutFoldTarget` — a
 * switch folds every Viewed (or generated) file and unfolds every other
 * one, and only those that differ need a PUT. */
export function foldResetsOnLayoutSwitch(
  files: readonly Pick<FileEntry, 'path' | 'viewed' | 'generated' | 'collapsed'>[],
): FoldReset[] {
  return files.flatMap((f) => {
    const collapsed = layoutFoldTarget(f);
    return f.collapsed !== collapsed ? [{ path: f.path, collapsed }] : [];
  });
}

/** A file section's on-screen box, in `getBoundingClientRect()` space. */
export interface FileSectionBox {
  path: string;
  top: number;
  bottom: number;
}

/** The file at the top of the pane: the first section (in display order)
 * whose bottom is still below the pane's top — its header is the one
 * showing there (sticky), or, when the pane's top falls in the gap
 * between two cards, the next card's. `null` when no section reaches that
 * far (nothing rendered, or scrolled into the trailing spacer). */
export function topFileSection(sections: readonly FileSectionBox[], paneTop: number): string | null {
  return sections.find((s) => s.bottom > paneTop)?.path ?? null;
}

/** The file list with each `folds` path's `collapsed` set to the value
 * given — the one-shot optimistic write for a layout switch's fold resets
 * (and, with the pre-switch values, its rollback). Entries not named, or
 * already at that value, are kept as the same objects; the list itself is
 * returned unchanged when nothing differs. */
export function applyFolds<T extends Pick<FileEntry, 'path' | 'collapsed'>>(
  files: readonly T[],
  folds: ReadonlyMap<string, boolean>,
): readonly T[] {
  let changed = false;
  const next = files.map((f) => {
    const collapsed = folds.get(f.path);
    if (collapsed === undefined || collapsed === f.collapsed) return f;
    changed = true;
    return { ...f, collapsed };
  });
  return changed ? next : files;
}

/** Re-checks one pending fold against the file's CURRENT target
 * (`layoutFoldTarget`) right before its PUT (and whenever the batch
 * rewrites the cache): a refetch may have changed `viewed` since the switch
 * (a GitHub Viewed import, a settings change), and the rule is still "fold
 * exactly the Viewed or generated files". `currentTarget` (the file's `layoutFoldTarget`) is
 * `undefined` when the file isn't in the cached list any more — the planned
 * fold stands then. `send` is false when the target is the fold the file
 * already had before the switch (`previous`, the server's value then) —
 * nothing to change on the server. */
export function pendingFoldTarget(
  currentTarget: boolean | undefined,
  planned: boolean,
  previous: boolean,
): { collapsed: boolean; send: boolean } {
  const collapsed = currentTarget ?? planned;
  return { collapsed, send: collapsed !== previous };
}
