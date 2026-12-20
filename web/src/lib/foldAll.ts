// Pure decisions for the file header's "expand / collapse all declarations"
// toggle (Issue #137, docs/design.md §7 "ファイルの宣言の一括開閉"). Framework-
// free (like `decls.ts` / `hideViewed.ts`): the toggle button, `FileDiffSection`
// and the store operations all go through these so they can't disagree about
// which declarations the toggle covers. Only CHANGED declarations that
// `hideViewed` isn't hiding are ever folded or unfolded here — `unchanged`
// ones ride the hunk gaps (§7), and a hidden one is the reader's explicit
// "don't show me" (`h`).

import type { DeclEntry, DeclSummary } from '../api/types';
import { isFolded, type FoldOverride } from './decls';
import { isHiddenByViewed } from './hideViewed';

/** One declaration as the fold-all decisions see it: the fields every
 * `DeclEntry`/`DeclSummary` shares, plus the server `collapsed` (resolved by
 * {@link foldUnits}). */
export interface FoldUnit {
  key: string;
  status: DeclEntry['status'];
  viewed: boolean;
  changed_since_viewed: boolean;
  collapsed: boolean;
}

/**
 * The declarations the toggle decides over. With the file's diff fetched
 * (`diffDecls`), that's its `DeclEntry`s and their real `collapsed`. Without
 * it (the file is collapsed, or the diff is still loading) it's `summaries`
 * with `collapsed` APPROXIMATED as `viewed && !changed_since_viewed`: the
 * server writes a changed declaration's `collapsed` together with `viewed`
 * (docs/design.md §7 "Viewed と折りたたみの連動"), and a push that changes a
 * viewed declaration's content (hash) un-views and re-opens it. Known
 * exceptions: an auto-Viewed generated file (`overlay_auto_decl_entry` sets
 * `viewed` only, `collapsed` stays as stored), and a declaration that was
 * unchanged when its file was marked Viewed, then became changed by a base
 * move with the same hash (`viewed: true`, `collapsed: false`). The
 * approximation is only used while the file is open but its diff is loading,
 * for the mode display and for collapsing; there collapsing is best effort
 * (an override whose `against` is off is ignored by `isFolded`, so that
 * declaration stays open). No summaries (not a declaration-unit language)
 * gives no units.
 */
export function foldUnits(summaries: DeclSummary[] | null | undefined, diffDecls: DeclEntry[] | undefined): FoldUnit[] {
  if (diffDecls !== undefined) return diffDecls;
  return (summaries ?? []).map((d) => ({
    key: d.key,
    status: d.status,
    viewed: d.viewed,
    changed_since_viewed: d.changed_since_viewed,
    collapsed: d.viewed && !d.changed_since_viewed,
  }));
}

/** The changed declarations the toggle acts on: not `unchanged`, not hidden by `hideViewed`. */
function targets(units: FoldUnit[], hideViewed: boolean): FoldUnit[] {
  return units.filter((u) => u.status !== 'unchanged' && !isHiddenByViewed(u, hideViewed));
}

/** Whether the toggle is offered: at least one changed declaration (the same
 * condition as the header's `k / n decls`). Even with just one, its own ▾ / ▸
 * can't reopen a collapsed file or fold the hand-opened gaps and `unchanged`
 * declarations in one press. Counts `entry.decls`, so it works while the file
 * is collapsed and its diff isn't fetched. */
export function canFoldAll(summaries: DeclSummary[] | null | undefined): boolean {
  return (summaries ?? []).some((d) => d.status !== 'unchanged');
}

/**
 * The toggle's state: `'expand'` (pressing it opens) when the file is
 * collapsed or any target declaration is currently folded (`isFolded` — a
 * Viewed-collapsed one and a hand-folded one alike), else `'collapse'`.
 */
export function foldAllMode(
  fileCollapsed: boolean,
  units: FoldUnit[],
  folds: Map<string, FoldOverride>,
  hideViewed: boolean,
): 'expand' | 'collapse' {
  if (fileCollapsed) return 'expand';
  return targets(units, hideViewed).some((u) => isFolded(u, folds.get(u.key))) ? 'expand' : 'collapse';
}

/** Expand: every target declaration gets `{ folded: false, against: collapsed }`.
 * Every other override (`unchanged`, hidden by `hideViewed`, stale keys) is kept. */
export function expandedFolds(
  prev: Map<string, FoldOverride>,
  units: FoldUnit[],
  hideViewed: boolean,
): Map<string, FoldOverride> {
  const next = new Map(prev);
  for (const u of targets(units, hideViewed)) next.set(u.key, { folded: false, against: u.collapsed });
  return next;
}

/** Collapse: every target declaration gets `{ folded: true, against: collapsed }`,
 * and an `unchanged` declaration's override (a temporary opening) is dropped.
 * Overrides of hidden declarations (and stale keys) are kept. */
export function collapsedFolds(
  prev: Map<string, FoldOverride>,
  units: FoldUnit[],
  hideViewed: boolean,
): Map<string, FoldOverride> {
  const next = new Map(prev);
  for (const u of units) if (u.status === 'unchanged') next.delete(u.key);
  for (const u of targets(units, hideViewed)) next.set(u.key, { folded: true, against: u.collapsed });
  return next;
}
