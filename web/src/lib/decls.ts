// Pure helpers for M2's declaration-level UI: which row anchors a
// declaration unit, whether a unit is currently folded, which unit a given
// row belongs to, and the cross-file n/p navigation order. Framework-free
// (like hunks.ts) so this is unit-testable without React or the
// virtualizer — see docs/design.md §7 for the rules these implement.

import type { DeclEntry, DeclRef, DeclStatus, DeclSummary, FileEntry } from '../api/types';
import { isHiddenByViewed } from './hideViewed';
import { isCPath, isCppPath, isKotlinPath, isPerlPath, isRustPath, isSwiftPath } from './langByExtension';

/**
 * The row index (into a file's `rows`) that a declaration unit's fold
 * toggle and `DeclControls` attach to: the unit's very first row. As of
 * 2026-09-20, that row is the unit's own leading doc comment (or its
 * declaration line, if it has none) — `crates/lang`'s unit-boundary rule
 * changed so that a unit owns the blank lines immediately AFTER it rather
 * than before it, so the blank line separating a unit from the previous
 * one now belongs to that PREVIOUS unit instead. The triangle, and the
 * A/M change markers, therefore sit directly on the doc comment/
 * declaration line rather than one row up on a separating blank. The code
 * here is unchanged (`segments[0].start`) — only what that first row *is*
 * changed, along with `crates/lang`'s boundaries. `null` if the unit has
 * no rows at all (`segments: []` — as of #166 this is only the header of
 * a file whose diff is otherwise empty; a `deleted`/renamed-away
 * declaration with no rows of its own is no longer a unit at all, so it
 * never reaches here) — docs/design.md §7 has that case render at the
 * file's end instead. Takes only `entry` — its own `segments` are enough
 * to answer this, the rows themselves are never consulted.
 */
export function anchorRow(entry: DeclEntry): number | null {
  if (entry.segments.length === 0) return null;
  return entry.segments[0].start;
}

/**
 * A user's own ▾/▸ click on a declaration in this viewing session
 * (`SplitDiff`'s local `declFolds` map), paired with the server `collapsed`
 * it was taken against — see {@link isFolded} for why `against` matters.
 */
export interface FoldOverride {
  /** Folded (`true`) or expanded (`false`) — what the user's click set. */
  folded: boolean;
  /** `entry.collapsed` at the moment this override was recorded. */
  against: boolean;
}

/**
 * Whether a declaration unit should render as its own single 22px
 * `{ type: 'folded' }` row, in priority order (see docs/design.md §7,
 * "unchanged の宣言は hunk gap に乗せる"):
 *  1. `override` — the user's own ▾ click in this viewing session, which
 *     wins over the server ONLY WHILE it's still fresh: `override.against`
 *     must still match `entry.collapsed` (the server's CURRENT value), not
 *     whatever it was when the override was taken. A manual fold/unfold is
 *     meant to be a temporary look, not a standing veto over the server —
 *     without this check, a later Viewed toggle that re-pairs `collapsed`
 *     with `viewed` server-side (the file checkbox, `v`, or the sticky
 *     strip's own checkbox — none of which know this override map exists,
 *     let alone clear it) would silently keep showing the stale manual
 *     state forever, making the unit look un-paired from Viewed. A stale
 *     override is simply ignored here (not removed from the map) — once
 *     `entry.collapsed` moves again and happens to match `against` once
 *     more, that'd be a coincidence indistinguishable from "still valid",
 *     but by then the override no longer reflects the user's actual last
 *     intent anyway, so treating it as fresh again is harmless.
 *  2. The server's persisted `collapsed` (kept in sync with Viewed — see
 *     docs/design.md §7, "Viewed と折りたたみの連動").
 *  3. Otherwise, expanded — this NO LONGER defaults an `unchanged` unit to
 *     folded (per docs/design.md §7, "unchanged の宣言は hunk gap に乗せ
 *     る"): an unchanged unit's rows are
 *     now ordinary context rows that flow through the normal hunk-gap logic
 *     (`hunks.ts`'s `computeDisplayItems`, CONTEXT=3) instead of each
 *     rendering its own folded row — a file with hundreds of untouched
 *     declarations no longer means hundreds of individual folded rows.
 */
export function isFolded(entry: Pick<DeclEntry, 'collapsed'>, override: FoldOverride | undefined): boolean {
  if (override !== undefined && override.against === entry.collapsed) return override.folded;
  return entry.collapsed;
}

/** Finds the declaration unit whose `segments` contain `rowIndex`, or
 * `null` if none does (shouldn't happen for a row index that actually came
 * from this file's `rows`, since `align()` assigns every row to some unit —
 * but `unitAtRow` is also handed indices derived from the virtualizer, so
 * this stays defensive rather than assuming that invariant holds). */
export function unitAtRow(entries: DeclEntry[], rowIndex: number): DeclEntry | null {
  for (const entry of entries) {
    for (const segment of entry.segments) {
      if (rowIndex >= segment.start && rowIndex < segment.end) return entry;
    }
  }
  return null;
}

/**
 * Whether a landing on a thread card (a `'thread'` landing's comment row, Issue #250) needs
 * `STRIP_HEIGHT_PX` of clearance on top of the header (docs/design.md §11
 * "着地", §20 "検索" "着地"). The card is its own display item BELOW `originRow`,
 * so landing its top under the header pushes the row — even a unit's anchor
 * row — off-screen, and `FileHeader`'s sticky strip shows over the card (a
 * comment item at the top counts as the row above it, `lib/stickyStrip.ts`).
 * The strip needs a unit covering the row (the same
 * `unitAtRow` it uses); without one no strip can show. Decided by ROW index,
 * so Split and Unified agree (Unified's two lines for a modified row share
 * the row index). Not for a peek card: its heading sticks under the file
 * header and the strip hides (Issue #1456), so a peek landing clears the
 * heading instead (`peekAlignClearance`).
 */
export function cardLandingNeedsStrip(
  decls: DeclEntry[] | null,
  originRow: number | null,
): boolean {
  return originRow !== null && decls !== null && unitAtRow(decls, originRow) !== null;
}

/**
 * One stop in the cross-file `n`/`p` declaration order: either a specific
 * declaration (`key` set) or, for a file with no per-declaration breakdown
 * at all (non-Go, unsupported, parse error, binary, too large — anywhere
 * `FileEntry.decls` is `null`/empty), the whole file as a single stop
 * (`key: null`) — a file with no declarations is treated as one unit for
 * navigation purposes.
 */
export interface DeclNavUnit {
  path: string;
  key: string | null;
}

/** Builds the flat `n`/`p` order from a session's files, in the same
 * (tree) order the caller's `orderedFiles` already uses — this doesn't
 * re-sort anything itself, just expands each file into its CHANGED
 * declarations (or itself, per `DeclNavUnit`'s own doc) in order.
 * `unchanged` declarations are skipped entirely — they're out of Viewed's
 * scope (docs/design.md §6, "unchanged の宣言は確認対象外"), so `n`/`p` never lands on
 * one. A file with declarations but none of them changed (every unit
 * `unchanged`) falls back to the same single whole-file stop as a file
 * with no declarations at all, rather than disappearing from the order.
 *
 * `hideViewed` (M3's hide-viewed toggle, `lib/hideViewed.ts`) additionally
 * drops whatever `isHiddenByViewed` says is currently hidden: a fully
 * hidden file (its own `viewed`, not `changed_since_viewed`) gets no stop
 * at all — not even its `key: null` one, since there's nothing left of it
 * on screen to land the cursor on — and a merely-partially-viewed file
 * keeps its file stop but drops each hidden declaration the same way
 * `unchanged` ones are already dropped. Defaults to `false`, matching
 * every other caller's behavior before this option existed. */
export function buildDeclNavUnits(files: FileEntry[], hideViewed = false): DeclNavUnit[] {
  const units: DeclNavUnit[] = [];
  for (const file of files) {
    if (isHiddenByViewed(file, hideViewed)) continue;
    // Every file is a stop of its own (`key: null`) BEFORE its
    // declarations, so n/p pause at each file boundary — without that,
    // crossing from one file's last declaration straight into the next
    // file's first was easy to miss. `unchanged` units are out of the
    // review scope and get no stop (docs/design.md §6).
    units.push({ path: file.path, key: null });
    const changed = (file.decls as DeclSummary[] | null | undefined)?.filter(
      (d) => d.status !== 'unchanged' && !isHiddenByViewed(d, hideViewed),
    );
    if (changed) for (const decl of changed) units.push({ path: file.path, key: decl.key });
  }
  return units;
}

/**
 * Every `since_viewed` unit across `files` (docs/design.md §6 "キー `s`") —
 * `App.tsx`'s `KeyboardNav` feeds this straight to `store.ts`'s
 * `decideAllSinceViewedVsBase`/`setAllSinceViewedVsBase` for the `s`
 * shortcut's bulk switch. Unlike `buildDeclNavUnits`, this does NOT filter
 * by `hideViewed` (or anything else) — the `s` key affects every
 * `since_viewed` unit in the session regardless of scroll/mount position,
 * same as that key's own doc says, not just the currently-navigable ones.
 */
export function sinceViewedUnitsIn(files: FileEntry[]): { path: string; key: string }[] {
  const units: { path: string; key: string }[] = [];
  for (const file of files) {
    // Issue #1510: a file without declaration units is one unit, key `""`.
    if (file.since_viewed && file.decls == null) units.push({ path: file.path, key: '' });
    for (const d of file.decls ?? []) {
      if (d.since_viewed) units.push({ path: file.path, key: d.key });
    }
  }
  return units;
}

function sameUnit(a: DeclNavUnit, b: { path: string; key: string | null }): boolean {
  return a.path === b.path && a.key === b.key;
}

/**
 * The next stop after `current` in `units`, clamped at the end (never
 * wraps) — mirrors `KeyboardNav`'s existing j/k clamping in App.tsx. `null`
 * `current` (nothing selected yet) starts at the first unit, same as j/k's
 * own `currentIndex === -1` case. Since every file has its own `key: null`
 * stop, a plain file-level selection always matches exactly; only a
 * `current` whose `path` is no longer in `units` (a stale/removed file)
 * falls back to the very start.
 */
export function nextDecl(units: DeclNavUnit[], current: { path: string; key: string | null } | null): DeclNavUnit | null {
  if (units.length === 0) return null;
  if (current === null) return units[0];
  const exactIndex = units.findIndex((u) => sameUnit(u, current));
  if (exactIndex !== -1) return units[Math.min(exactIndex + 1, units.length - 1)];
  const firstOfFile = units.findIndex((u) => u.path === current.path);
  return units[firstOfFile === -1 ? 0 : firstOfFile];
}

/** The previous stop before `current` in `units`, clamped at the start —
 * see {@link nextDecl}. */
export function prevDecl(units: DeclNavUnit[], current: { path: string; key: string | null } | null): DeclNavUnit | null {
  if (units.length === 0) return null;
  if (current === null) return units[0];
  const exactIndex = units.findIndex((u) => sameUnit(u, current));
  if (exactIndex !== -1) return units[Math.max(exactIndex - 1, 0)];
  const firstOfFile = units.findIndex((u) => u.path === current.path);
  return units[firstOfFile === -1 ? 0 : Math.max(firstOfFile - 1, 0)];
}

/**
 * Display label for a declaration unit — `<name>` alone for `kind ===
 * 'header'` (a file's top-level "package" unit; Go's `serpiff-lang`
 * already names it e.g. `package foo`, so prefixing the raw `DeclKind`
 * string too would read as "header package foo" — but TypeScript's and
 * Markdown's own header units always have `name === ''` (no package clause
 * to name it after), so an empty `name` here falls back to the literal
 * string `header` instead of rendering as a blank badge), `kind ===
 * 'section'` (a Markdown heading — `name` is already the heading's own
 * text, e.g. `設計`, so prefixing the kind would read as "section 設計"
 * instead of just the heading), or `kind === 'stmt'` (a TypeScript
 * top-level call statement or CommonJS member assignment — `name` is already
 * the statement written out, e.g. `describe 'a thing'`, `createRoot` or
 * `exports.f`, so `stmt describe 'a thing'` would
 * read like the kind itself was part of the call). `<kind> <name>` for
 * everything else, including TypeScript's `class`/`interface`/`enum`/
 * `namespace` and a `default`-named unit (`func default`, `class
 * default`, ...) — for all of these the bare `name` alone wouldn't say
 * what's being shown, so the kind stays genuinely useful context (same
 * reasoning as Go's own `func`/`method`/`type`/`const`/`var`). One helper
 * shared by the folded row, the sticky strip, and the FileTree's
 * declaration children, so the three can't drift.
 *
 * `path`, when given, additionally special-cases Rust (`isRustPath`,
 * exact-case `.rs`): `func` labels as `fn <name>` and `var` as `static
 * <name>` — Rust's own `Func`/`Var` kinds are always spelled `fn`/`static`
 * in source (Rust has no bare `func`/`var` keyword, unlike Go, and
 * `DeclKind::Var` is ONLY ever emitted for a `static` there — see
 * `crates/lang/src/rust.rs`'s module doc), while every other Rust kind
 * (`struct`, `trait`, `impl`, `macro`, `mod`, `use`, and reused `method`/
 * `enum`/`type`/`const`) already reads right as `<kind> <name>` (`impl
 * Display for Foo`, `mod tests`, `use std::fmt`) and needs no special
 * case; `stmt` stays name-only same as TypeScript's. Kotlin (`isKotlinPath`,
 * exact-case `.kt`/`.kts`, Issue #245 stage 1) similarly relabels `func` as
 * `fun <name>` and `const` as `val <name>` (Kotlin's own top-level function/
 * property keywords — a plain `val` and a `const val` are both
 * `DeclKind::Const`, see `crates/lang/src/kotlin.rs`'s module doc, so this
 * can't tell them apart either, same trade-off as Rust's `var`/`static`)
 * and `type` as `typealias <name>` (Kotlin's own alias keyword — unlike
 * Rust/TypeScript, where the reused `type` kind already IS the right
 * keyword); `class`/`method`/`interface`/`stmt` read right unlabeled or as
 * `<kind> <name>` already. A Swift file's `const` (`isSwiftPath`, exact-case
 * `.swift`, Issue #246 stage 1 — only ever a top-level `let`, see
 * `crates/lang/src/swift.rs`) is spelled `let`; every other Swift kind
 * (`struct`, `extension`, `protocol`, `actor`, `method`, `var`, ...) already
 * reads right. A Kotlin `object`/`companion object`
 * (`DeclKind::Class` with an `object:`-keyed name, by design — see that
 * same module doc) instead labels as `object <name>` regardless of
 * `path` — checked directly off `entry.key`'s own `object:` prefix (a shape
 * no other language's `Class` unit ever produces), so this doesn't need a
 * Kotlin-specific path check the way the keyword relabelings above do.
 * `key` is optional, same as `path` (see below) — a caller with neither
 * still gets a plain `class <name>`.
 *
 * A C++ or C file's `macro` unit (`isCppPath` / `isCPath`, Issues #334 and #336 — a gtest-style
 * `TEST(Suite, Name) { }`, doctest's `TEST_CASE("x") { }`, or a C `TEST_IMPL(x) { }`) is labeled with
 * its name alone, which already is the macro call as written; every other
 * C++ kind (`func`, `method`, `class`, `struct`, `union`, `enum`, `type`,
 * `var`, `define`) reads right as `<kind> <name>`, and `stmt` stays
 * name-only.
 *
 * `path` is optional (defaulted to omitted) rather than required only
 * because `DeclEntry`-shaped callers with no filesystem path of their own
 * exist in principle — every REAL caller does pass it, including
 * `peekLabel` below (Issue #245 review: this used to be a
 * pre-existing gap — `peekLabel` didn't pass `path` at all, so Rust's
 * `fn`/`static` and Kotlin's `fun`/`val`/`typealias` relabeling never
 * showed up in a peek label — fixed alongside Kotlin's own LSP entry
 * landing; a peek's target can be a Swift file too since docs/design.md §8's
 * Swift entry) and `CallsTree`'s root, which follows the cursor across ANY
 * file in the diff, LSP-resolved or not.
 */
export function declLabel(
  entry: Pick<DeclEntry, 'kind' | 'name'> & Partial<Pick<DeclEntry, 'key' | 'receiver'>>,
  path?: string,
): string {
  if (entry.kind === 'header') return entry.name === '' ? 'header' : entry.name;
  if (entry.kind === 'section' || entry.kind === 'stmt') return entry.name;
  // A Go method with its receiver (docs/design.md §4, Issue #1036) reads as a
  // method expression: `func (*Server).Handle`. Judged off `kind` and
  // `receiver`, not the path; the method name is what follows `name`'s last
  // `.`. An empty receiver falls through to `method X.Y`.
  if (entry.kind === 'method' && entry.receiver) {
    return `func (${entry.receiver}).${entry.name.slice(entry.name.lastIndexOf('.') + 1)}`;
  }
  if (entry.kind === 'class' && entry.key?.startsWith('object:')) return `object ${entry.name}`;
  // A Perl package head (`package:X`, Issue #423) reads as `package X`; its
  // 5.38 `class:X` keeps the plain `class X`. Checked off the key's own
  // `package:` prefix, a shape no other language's `Class` unit produces.
  if (entry.kind === 'class' && entry.key?.startsWith('package:')) return `package ${entry.name}`;
  // A C++ or C `macro` unit is a function-shaped macro (`TEST(Suite, Name)`): its
  // name already reads as the code, so no `macro ` prefix (unlike Rust's
  // `macro_rules!`, which keeps `macro <name>`).
  if (entry.kind === 'macro' && path !== undefined && (isCppPath(path) || isCPath(path))) return entry.name;
  if (path !== undefined && isRustPath(path)) {
    if (entry.kind === 'func') return `fn ${entry.name}`;
    if (entry.kind === 'var') return `static ${entry.name}`;
  }
  if (path !== undefined && isKotlinPath(path)) {
    if (entry.kind === 'func') return `fun ${entry.name}`;
    if (entry.kind === 'const') return `val ${entry.name}`;
    if (entry.kind === 'type') return `typealias ${entry.name}`;
  }
  if (path !== undefined && isSwiftPath(path) && entry.kind === 'const') return `let ${entry.name}`;
  // Perl (`isPerlPath`, Issue #423): a `func` is a `sub`, in a package block or
  // a 5.38 `class` too (`method m` is a `func` unit as well).
  if (path !== undefined && isPerlPath(path) && entry.kind === 'func') return `sub ${entry.name}`;
  return `${entry.kind} ${entry.name}`;
}

/**
 * Whether `target` is the declaration that `path:line` sits inside — i.e. a
 * Ctrl/Cmd+click's `definition` resolved back to the very declaration the
 * reader is already looking at (its own name, a parameter, a `:=` local, a
 * recursive call, ...). A peek of that declaration would show only the
 * code already on screen at `line`, so the caller opens nothing instead
 * (2026-09-19, from the real app). `line` is 1-based, the same line number
 * sent to `/lsp/definition`; `target.start_line`/`end_line` are 1-based
 * and inclusive, so a single-line declaration (`start_line === end_line`)
 * still matches on that one line. The end is the unit's own (`head_end_line`), not the end of
 * the whole type a peek on a type's name was extended to (docs/design.md §10, #952): from inside
 * a method, a click on the type's own name still opens the type's card.
 */
export function declContains(target: DeclRef, path: string, line: number): boolean {
  return target.path === path && target.start_line <= line && line <= (target.head_end_line ?? target.end_line);
}

/** A declaration's status/viewed/changed, as `DeclControls` renders them. */
export interface LiveDeclState {
  status: DeclStatus | null;
  viewed: boolean | null;
  changed: boolean;
}

/**
 * The live status/viewed/changed for a peek's `DeclControls` — read from
 * `entry`, the declaration's own `DeclEntry` in its file's CURRENT
 * `FileDiff.decls` (keyed by `decl.key`), rather than `decl`'s own
 * `status`/`viewed`/`changed_since_viewed`. Those fields on a `DeclRef` are
 * a snapshot frozen at the moment `/lsp/definition` (or `/lsp/hover`)
 * resolved it and never refresh — so a peek reading them directly neither
 * reflects its OWN Viewed toggle (the mutation goes out, but the card kept
 * rendering the stale snapshot) nor a toggle made anywhere else on the same
 * declaration (the main diff, or another peek of it). Reading `entry`
 * instead means every place showing this declaration is driven by the same
 * `keys.fileDiff(id, path)` cache entry that `useSetFileState`'s optimistic
 * update patches, so a toggle anywhere is visible everywhere at once
 * (2026-09-19, from the real app).
 *
 * Falls back to `decl`'s own frozen fields whenever there's no live entry
 * to read yet: `decl.in_diff` is false (the declaration isn't part of this
 * session's diff at all, so no `DeclEntry` for it exists anywhere),
 * `decl.key` is null (no declaration matched at the resolved location), or
 * `entry` itself is `undefined` (the file's diff hasn't loaded yet, or its
 * `decls` came back `null`/without this key — e.g. a parse error, a
 * binary/too-large diff, or a key gone stale after an edit). `status`/
 * `viewed` land `null` together in the fallback (same as `DeclRef`'s own
 * doc), which is what the caller's render condition already checks for
 * before showing `DeclControls` at all.
 */
export function liveDeclState(decl: DeclRef, entry: DeclEntry | undefined): LiveDeclState {
  if (decl.in_diff && decl.key !== null && entry !== undefined) {
    return { status: entry.status, viewed: entry.viewed, changed: entry.changed_since_viewed };
  }
  return { status: decl.status, viewed: decl.viewed, changed: decl.changed_since_viewed ?? false };
}

/**
 * A peek-chain link's Viewed as `viewedSuffixStart` / `wasTicked` read it: `live.viewed`, except
 * `null` (nothing to review) for an `unchanged` declaration, which is out of Viewed's scope
 * (docs/design.md §6, #606) even though a file-level check sets its `viewed` to `true`.
 * `liveDeclState` itself keeps the real value: `PeekPanel` still shows the status badge.
 */
export function chainLinkViewed(live: LiveDeclState): boolean | null {
  return live.status === 'unchanged' ? null : live.viewed;
}

/**
 * Whether marking `key`'s declaration Viewed is ABOUT to flip `entry`'s own
 * derived `viewed` to `true` too: `entry` isn't already viewed, `key` names
 * one of its CHANGED declarations that isn't already viewed itself, and
 * every OTHER changed declaration already is (docs/design.md §6 "伝播": a
 * Go file's `viewed` derives from its changed declarations alone). `false`
 * for a `key` that isn't a changed declaration of `entry` at all (not
 * found, or `unchanged`).
 *
 * Used wherever a declaration's own Viewed can be ticked — the keyboard `v`
 * handler and the mouse checkbox (`FileDiffSection.tsx`'s
 * `onToggleDeclViewed`) — to decide, before the PUT round-trips, whether
 * this toggle is the one that also folds the whole file (§7 "Viewed と折
 * りたたみの連動"). That fold doesn't scroll anything on its own: keyboard
 * `v` never has, `DiffView.module.css`'s `.scrollPane` disables
 * `overflow-anchor`, and `scrollCompensation` (§15) only ever compensates a
 * section entirely ABOVE the viewport — never one straddling its top edge,
 * which the folding file always is here (its own declaration was on
 * screen). So the section just shrinks to its header in place and
 * `scrollTop` stays exactly where it was, meaning whatever now falls at
 * that same offset (the rest of this file if any is left, otherwise
 * whatever comes after it) is what ends up on screen instead — stranding a
 * cursor left on the now-hidden declaration, with nothing left to find it.
 * Both callers move the cursor to the FILE instead when this is true
 * (GitHub Issue #107). The keyboard `v` handler does it with `selectPath`,
 * which gives `DiffView.tsx`'s scroll-to-file effect a real target to
 * `scrollIntoView` (and keep following for a bit); the mouse entry points
 * use `focusUnit` (`scroll: false`) and leave the scroll position alone
 * (docs/design.md §7, Issue #759).
 *
 * Mirrors `api/queries.ts`'s own `optimisticFileViewed`, which the cache
 * update uses for the same propagation rule — kept separate rather than
 * shared, since that one also handles un-viewing and whole-file patches,
 * neither of which either caller here ever asks about: only un→viewed on a
 * single declaration can fold a file out from under a declaration-level
 * cursor (un-viewing always un-folds it, and a whole-file toggle has no
 * declaration-level cursor to move in the first place).
 */
export function willViewingFlipFileViewed(entry: Pick<FileEntry, 'viewed' | 'decls'>, key: string): boolean {
  if (entry.viewed) return false;
  const changed = entry.decls?.filter((d) => d.status !== 'unchanged');
  if (!changed) return false;
  const target = changed.find((d) => d.key === key);
  if (!target || target.viewed) return false;
  return changed.every((d) => d.key === key || d.viewed);
}

/** `chain[depth]`'s header/band text — `declLabel` when it has a real
 * declaration key/name/kind, else `line N` for a location LSP resolved but
 * `lang::outline` didn't recognise as a declaration boundary (matches the
 * `DeclRef` doc's own note that `key`/`name`/`kind` are `null` together).
 * Shared by `PeekPanel`'s own header and `PeekBand`'s collapsed row so the
 * two always agree on what a given depth is called. `decl.path` IS passed
 * to `declLabel` (Issue #245 review — a pre-existing gap noted since Issue
 * #164/#40: a peek only ever exists over a location a language server
 * resolved, and Rust/Kotlin both joined that table before this was fixed,
 * so `declLabel`'s `fn`/`static` (Rust) and `fun`/`val`/`typealias`
 * (Kotlin) keyword relabeling now actually shows up in a peek label, not
 * just the plain `<kind> <name>` shape).
 *
 * A NARROWED reference (`decl.narrowed` — docs/design.md §12, Issue #40
 * stage 3, review fixes r1/r2/r3) skips `declLabel`'s usual `"<kind>
 * <name>"` shape and shows just the plain name: `core::refs` already
 * overwrote `decl.name` with the resolved position's OWN name for this case
 * (`crates/core/src/refs.rs`'s `decl_ref_from_bytes`, 2026-09-27 design
 * change), but `decl.kind` still names the ENCLOSING declaration
 * (`namespace`, `const`, ... — there's no per-position `kind` a language
 * server's `outgoingCalls`/`definition` response carries to use instead),
 * so `declLabel({kind: decl.kind, ...})` would misdescribe the position
 * itself (`"namespace useState"`).
 *
 * Gating on `decl.narrowed` specifically — NOT `decl.key !== null &&
 * !decl.is_definition_site`, which this used to do — matters: an ORDINARY
 * (non-narrowed) target that simply isn't ON the covering declaration's own
 * name (a function parameter or a Go `x := 1` local, say) is ALSO
 * `is_definition_site: false` with a real `key`, but `decl.name` there still
 * correctly names the ENCLOSING declaration (the function) — the earlier,
 * `is_definition_site`-based version of this check wrongly showed a bare
 * `"S"` for a Go struct field (before Issue #319 narrowed those) instead. */
export function peekLabel(decl: DeclRef): string {
  if (decl.key !== null && decl.name !== null && decl.narrowed) return decl.name;
  return decl.key !== null && decl.name !== null && decl.kind !== null
    ? declLabel({ kind: decl.kind, name: decl.name, key: decl.key, receiver: decl.receiver }, decl.path)
    : `line ${decl.start_line}`;
}
