// Pure decision for M3's "hide viewed" toggle (`DiffView`'s eye-slash
// button, and the `h` shortcut — see `store.ts`'s `hideViewed`): whether
// ONE item — a file (`FileEntry`) or a declaration (`DeclEntry`/
// `DeclSummary`) — should disappear from the tree, the diff pane, and
// keyboard navigation while the toggle is on. Framework-free (like
// `decls.ts`) and shared by `FileTree`, `DiffView`/`SplitDiff` and
// `App.tsx`'s `KeyboardNav` so the four can't disagree about what's
// currently hidden.

import type { DeclStatus } from '../api/types';

/** The fields every hideable item (`FileEntry`, `DeclEntry`,
 * `DeclSummary`) carries. `status` is optional because only the two
 * declaration shapes have one — a `FileEntry` has no notion of "unchanged"
 * at all, and is never treated as one (see {@link isHiddenByViewed}). */
export interface ViewedFlags {
  viewed: boolean;
  changed_since_viewed: boolean;
  status?: DeclStatus;
}

/**
 * Whether `item` should be hidden right now.
 *
 * An `unchanged` declaration is NEVER hidden, full stop, regardless of
 * `viewed`/`changed_since_viewed`/`hideViewed` — checked first, before any
 * of those. This matters more than it looks: the server marks every
 * declaration in a Go file `viewed`, `unchanged` ones included, as a side
 * effect of ticking the FILE's own checkbox (and the file's own `viewed`
 * is re-derived from its CHANGED declarations only — see
 * `queries.ts`'s `optimisticFileViewed`). So after un-viewing one changed
 * declaration, or a push that clears `changed_since_viewed`→`viewed` on
 * one, a file comes back with `viewed: false` at the file level while its
 * `unchanged` units are still individually `viewed: true`. `unchanged`
 * units are also the ones `computeDisplayItems`/`SplitDiff` fold into
 * ordinary hunk-gap context rather than their own foldable unit
 * (docs/design.md §7) — if this function hid them too, hiding one changed
 * declaration's neighbourhood could erase an entire file's worth of
 * context/gap structure (no `⋯ N lines hidden` bars, nothing left to
 * expand) even though the tree still lists every declaration as present.
 *
 * Otherwise: hidden exactly when `hideViewed` is on, `viewed` is true, AND
 * `changed_since_viewed` is false. `changed_since_viewed` always wins over
 * `viewed` — that flag means "you marked this reviewed, then it changed
 * since", which is exactly the thing hiding must never bury (the whole
 * point of the flag is to flag it back up). It stays visible even while
 * `viewed` is (still) true. `hideViewed` false always returns `false` —
 * every caller can pass the live store value straight through without its
 * own `if (!hideViewed)` guard first.
 */
export function isHiddenByViewed(item: ViewedFlags, hideViewed: boolean): boolean {
  if (item.status === 'unchanged') return false;
  return hideViewed && item.viewed && !item.changed_since_viewed;
}

/**
 * Whether a JUMP TARGET — `file` (its `FileEntry`), optionally narrowed to
 * one of its declarations (`decl`, a `DeclEntry`/`DeclSummary`, or
 * `undefined` for a plain file-level target, or for a declaration key
 * that's gone stale — e.g. removed by a push — and so has no current
 * entry to check) — is currently hidden by `hideViewed`: either the file
 * itself (which drops the whole thing from the tree/diff, `decl` included)
 * OR, when a specific declaration is named, that declaration alone (a
 * partially-viewed file can hide one declaration while still showing
 * others). Used by `lib/useJumpTo.ts`'s reveal step (docs/design.md §7,
 * "h（hideViewed）": ジャンプ先が隠れていれば `hideViewed` を false にし
 * てから飛ぶ) and mirrors the check `App.tsx`'s `KeyboardNav` already does inline
 * to decide whether the CURRENT selection just became hidden.
 */
export function isTargetHidden(file: ViewedFlags, decl: ViewedFlags | undefined, hideViewed: boolean): boolean {
  return isHiddenByViewed(file, hideViewed) || (decl !== undefined && isHiddenByViewed(decl, hideViewed));
}
