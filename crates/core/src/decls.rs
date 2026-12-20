//! Mapping between a file's declaration outline ([`serpiff_lang`]) and its
//! diff rows ([`crate::diff::DiffRow`]): for each declaration unit, which
//! rows belong to it and whether it changed.
//!
//! This module is pure and knows nothing about persistence or git — see
//! docs/design.md §5. [`crate::session::SessionService`] is the only caller,
//! and is responsible for feeding it a matching `(base, head, rows)` triple
//! (all computed from the same pair of blobs) and for filling in
//! [`DeclEntry::viewed`]/[`DeclEntry::collapsed`]/
//! [`DeclEntry::changed_since_viewed`]/[`DeclEntry::since_viewed`] from
//! [`crate::store::DeclState`] afterward — [`align`] always returns those
//! four as their "never touched" defaults (`false`).

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

pub use serpiff_lang::{Decl, DeclKind};

use crate::diff::{DiffRow, RowKind};

/// Whether a declaration unit was added, deleted, modified, or left
/// unchanged by this diff.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclStatus {
    /// Present on the head side only.
    Added,
    /// Present on the base side only.
    Deleted,
    /// Present on both sides, with at least one row belonging to it that is
    /// not [`RowKind::Context`] — a [`RowKind::Whitespace`] row counts as a
    /// change here too (docs/design.md §2 "インデントだけの変更"/§5: only
    /// the row pairing and how a `Whitespace` row is drawn differ from the
    /// pre-#162 diff — counts, declaration status, and folding all keep
    /// their original meaning). A unit reindented only (e.g. a method
    /// whose containing type got wrapped in a new namespace) is
    /// `Modified`, same as any other real change — it stays in Viewed's
    /// scope, same as before #162.
    Modified,
    /// Present on both sides, with every row belonging to it a
    /// [`RowKind::Context`] row (including a unit with no rows at all,
    /// e.g. the header of a file whose diff is otherwise empty).
    Unchanged,
}

/// Why [`crate::diff::FileDiff::decls`] (or
/// [`crate::session::FileEntry::decls`]) is `None` for a file that would
/// otherwise show declarations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclsUnavailable {
    /// The file's extension is not a supported language.
    Unsupported,
    /// The file (on at least one side it has content on) did not parse
    /// cleanly; this also covers binary content, since
    /// [`serpiff_lang::outline`] treats non-UTF-8/NUL bytes as a parse
    /// error.
    ParseError,
}

/// A half-open range of [`crate::diff::FileDiff::rows`] indices:
/// `start..end`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Range {
    /// Inclusive start index into `rows`.
    pub start: usize,
    /// Exclusive end index into `rows`.
    pub end: usize,
}

/// One declaration unit's place in a file's diff: which rows belong to it,
/// whether it changed, and (filled in by the caller from
/// [`crate::store::DeclState`], not by [`align`] itself) its persisted
/// review state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeclEntry {
    /// Stable identifier within the file (see [`Decl::key`]).
    pub key: String,
    /// What kind of unit this is.
    pub kind: DeclKind,
    /// Human-readable name (see [`Decl::name`]).
    pub name: String,
    /// Whether this unit was added, deleted, modified, or left unchanged.
    pub status: DeclStatus,
    /// The row-index ranges belonging to this unit, in ascending order.
    /// Usually one range; more than one if the unit's rows are not
    /// contiguous (e.g. a declaration that moved within the file, so its
    /// removed-from-here and added-there rows land in different places in
    /// the row list). Empty if no row belongs to this unit at all (e.g. the
    /// header of an empty file, whose diff has no rows).
    pub segments: Vec<Range>,
    /// Whether this unit is marked reviewed. Always `false` from [`align`]
    /// itself; the caller fills this in from [`crate::store::DeclState`].
    pub viewed: bool,
    /// Whether this unit's rows are collapsed in the UI. Always `false`
    /// from [`align`] itself.
    pub collapsed: bool,
    /// Whether this unit changed since it was last marked viewed. Always
    /// `false` from [`align`] itself.
    pub changed_since_viewed: bool,
    /// Whether [`crate::session::SessionService::since_viewed_diff`] has
    /// something to show for this unit (docs/design.md §6 "前回 Viewed
    /// 時点との差分", Issue #113): `changed_since_viewed` and a saved
    /// `viewed_text` exist, and the unit is still present on the HEAD side
    /// (`added`/`modified` — a `deleted` unit has no head content to diff
    /// `viewed_text` against). Always `false` from [`align`] itself; the
    /// caller derives it alongside `viewed`/`collapsed`/`changed_since_viewed`
    /// from [`crate::store::DeclState`].
    pub since_viewed: bool,
    /// The name span of this unit's HEAD-side declaration (see
    /// docs/design.md §12: needed to ask gopls' `callHierarchy` about this
    /// exact declaration, since `prepareCallHierarchy` only answers over a
    /// declaration's own name). `None` for a `deleted` unit (no head-side
    /// decl exists at all to have a name span) and for the header/an empty
    /// grouped declaration (see [`serpiff_lang::Decl::name_span`]'s own
    /// doc) — never the BASE side's span, even though [`align`]'s `d` here
    /// is the base [`Decl`] for a deleted unit ([`all_decl_units`] returns
    /// base decls for those): looked up by key from `head` explicitly
    /// instead of read off `d` itself, so a deleted unit's (base-side, and
    /// so meaningless for a gopls request against the current worktree)
    /// span is never mistaken for one.
    pub name_span: Option<serpiff_lang::NameSpan>,
    /// The receiver's type as written, for a Go method only (see
    /// [`serpiff_lang::Decl::receiver`]); `None` otherwise, and left out of
    /// the JSON then. Taken from `d` itself, so a `deleted` unit carries its BASE-side
    /// receiver (the only declaration it has).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receiver: Option<String>,
}

/// Builds the ordered list of declaration units for a file's diff, from its
/// base/head outlines (`None` when that side has no content, e.g. an added
/// or deleted file) and its diff rows.
///
/// Every row belongs to at most one unit: a row with a head side
/// (`right.is_some()`) belongs to the head declaration covering
/// `right.number`; a row with no head side (`right.is_none()`) belongs to
/// the base declaration covering `left.number` — the *same* unit as a
/// same-keyed head declaration, if one exists, or a unit that only exists
/// on the base side ("deleted") otherwise. Units are returned ordered by
/// their first segment's row index (ties are not possible in practice: two
/// units cannot share a first row), which puts them in head-declaration
/// order with deleted-only units interleaved wherever their rows fall.
///
/// One consequence of that ordering rule is worth calling out for the UI
/// stage: a declaration that *moved* within the file (same key on both
/// sides) sorts at its *old* row position, not its new one, since that's
/// where its first (not only) segment starts.
///
/// A *renamed* declaration (a key-changing edit) has every one of its
/// rows, including its otherwise-unchanged body, attributed to the *new*
/// key (row ownership always prefers the head side when present) — so if
/// EVERY one of the old key's base rows ends up attributed elsewhere this
/// way, the old key would have no rows of its own at all. Such a unit is
/// dropped from the list entirely rather than shown as a `Deleted` unit
/// with `segments: []` (#166): there is nothing to open it onto, and its
/// content already appears on the left side of whichever unit's rows
/// absorbed it. The same thing can happen without any "rename" in
/// spirit at all — e.g. a deleted declaration's line(s) simply landing in
/// a `Modified` row alongside an unrelated added declaration's line(s),
/// which the line-diff algorithm is free to do purely based on position.
/// [`row_keys`] is where this is decided, and [`all_decl_units_for_diff`]
/// drops the same units for the same reason, so the two never disagree
/// about which units exist. The only unit that keeps `segments: []` is
/// the header of a file with no diff rows at all — see [`is_kept_unit`]
/// for exactly which units are exempt from the drop above (it's not
/// always `Unchanged`/`Added`: a wholly deleted file's units, including a
/// `Deleted` header, are exempt too).
///
/// A renamed `DeclKind::Section` (a Markdown heading, whose key is derived
/// from its text — see [`serpiff_lang::markdown`]) is a deliberate
/// exception to the dropped-unit paragraph above: see
/// [`renamed_section_pairs`] for when and how the old (base) and new
/// (head) sections are folded into a single `Modified` unit — keyed by the
/// head side — instead. A renamed heading that ISN'T paired that way
/// (moved far from where the old one was, or genuinely unrelated: the old
/// one simply deleted, a new one added elsewhere) still falls back to the
/// plain `Deleted` + `Added` pair above — UNLESS the old key's rows are
/// themselves all absorbed elsewhere the same way any other `deleted` unit's
/// can be (#166), in which case it's just the `Added` half, same as for a
/// Go rename. A Go declaration rename is never paired (Go has no
/// `Section`s), only ever subject to the drop above.
///
/// `state` fields ([`DeclEntry::viewed`]/[`DeclEntry::collapsed`]/
/// [`DeclEntry::changed_since_viewed`]/[`DeclEntry::since_viewed`]) are
/// always `false`; this function has no access to [`crate::store::DeclState`]
/// (that would make it non-pure and hard to unit test) — the caller fills
/// them in afterward by matching on [`DeclEntry::key`].
pub fn align(base: Option<&[Decl]>, head: Option<&[Decl]>, rows: &[DiffRow]) -> Vec<DeclEntry> {
    let pairs = renamed_section_pairs(base, head, rows);
    let paired_head_keys: HashSet<&str> = pairs.values().map(String::as_str).collect();
    let row_indices_by_key = row_keys(base, head, rows, &pairs);

    let head_has_key = |key: &str| head.is_some_and(|decls| decls.iter().any(|d| d.key == key));
    let base_has_key = |key: &str| base.is_some_and(|decls| decls.iter().any(|d| d.key == key));

    // A paired-away base section is dropped from the unit list entirely —
    // it's covered by its head partner's unit, not a unit of its own (see
    // `renamed_section_pairs`) — and so is a base-only ("deleted") unit
    // with no rows of its own at all, UNLESS `is_kept_unit` says it's
    // exempt (a wholly deleted file, or a unit that still has a head
    // counterpart — see that function's own doc; #166).
    let units: Vec<&Decl> = all_decl_units(base, head)
        .into_iter()
        .filter(|d| !pairs.contains_key(d.key.as_str()))
        .filter(|d| is_kept_unit(head, d.key.as_str(), &row_indices_by_key))
        .collect();

    let mut entries: Vec<DeclEntry> = units
        .into_iter()
        .map(|d| {
            let in_head = head_has_key(&d.key);
            let in_base = base_has_key(&d.key);
            let indices = row_indices_by_key.get(d.key.as_str());
            let status = if paired_head_keys.contains(d.key.as_str()) {
                // The head side of a renamed-and-paired section: always
                // `Modified` by construction, whether or not any row under
                // this key happens to be non-`Context` — the pairing rows
                // are how it's paired in the first place (a `Modified`
                // row; two different heading texts can never be
                // `Context`).
                DeclStatus::Modified
            } else {
                match (in_base, in_head) {
                    (false, true) => DeclStatus::Added,
                    (true, false) => DeclStatus::Deleted,
                    (true, true) => {
                        let modified = indices.is_some_and(|idxs| {
                            idxs.iter().any(|&i| {
                                rows[i].kind != RowKind::Context && !rows[i].split_context
                            })
                        });
                        if modified {
                            DeclStatus::Modified
                        } else {
                            DeclStatus::Unchanged
                        }
                    }
                    (false, false) => unreachable!("a unit always belongs to base and/or head"),
                }
            };
            // See `DeclEntry::name_span`'s own doc for why this looks the
            // HEAD declaration up by key rather than reading `d.name_span`
            // directly.
            let name_span = head
                .and_then(|decls| decls.iter().find(|hd| hd.key == d.key))
                .and_then(|hd| hd.name_span);
            DeclEntry {
                key: d.key.clone(),
                kind: d.kind,
                name: d.name.clone(),
                status,
                segments: merge_segments(indices),
                viewed: false,
                collapsed: false,
                changed_since_viewed: false,
                since_viewed: false,
                name_span,
                receiver: d.receiver.clone(),
            }
        })
        .collect();

    entries.sort_by_key(|e| e.segments.first().map(|r| r.start).unwrap_or(usize::MAX));
    entries
}

/// All declaration units for a file, given its base/head outlines: the
/// authoritative [`Decl`] for each key, head declarations first (in file
/// order), then any base-only ("deleted") ones not already listed.
///
/// Shared by [`align`] (which further needs the diff rows to place each
/// unit's rows) and [`crate::session::SessionService`] (which needs just
/// the unit list itself, e.g. to propagate a file-level Viewed to every
/// unit, independent of any particular diff).
pub fn all_decl_units<'a>(base: Option<&'a [Decl]>, head: Option<&'a [Decl]>) -> Vec<&'a Decl> {
    let mut seen: HashSet<&str> = HashSet::new();
    let mut units = Vec::new();
    if let Some(decls) = head {
        for d in decls {
            seen.insert(d.key.as_str());
            units.push(d);
        }
    }
    if let Some(decls) = base {
        for d in decls {
            if seen.insert(d.key.as_str()) {
                units.push(d);
            }
        }
    }
    units
}

/// [`all_decl_units`], with two kinds of unit [`align`] never shows
/// dropped, so its unit list agrees with what [`align`] (and the
/// `DeclStatus`es it derives) actually shows:
///
/// - any base-side `DeclKind::Section` [`align`] pairs into a head-side
///   rename (see [`renamed_section_pairs`]) — a base section folded into
///   a head partner's unit is not a unit of its own
/// - a "deleted" unit (a base key with no same-key head counterpart, once
///   the above is excluded) with no rows of its own at all — every one of
///   its base rows was attributed to some *other* unit's segments instead
///   (see [`align`]'s own doc and [`row_keys`]; #166) — UNLESS it's exempt
///   from that drop per [`is_kept_unit`]: a unit that still has a head
///   counterpart is never dropped this way even with no rows, and neither
///   is ANY unit (including such a `deleted` one) in a wholly deleted file
///   (`head` is `None`) — the empty-file-header case, on either side.
///
/// Kept separate from [`all_decl_units`] itself (rather than adding `rows`
/// to its signature) since [`crate::session::SessionService`] is the only
/// caller that both enumerates/validates declaration keys AND has `rows`
/// in hand; used wherever [`crate::session::SessionService`] used to call
/// [`all_decl_units`] directly.
pub fn all_decl_units_for_diff<'a>(
    base: Option<&'a [Decl]>,
    head: Option<&'a [Decl]>,
    rows: &[DiffRow],
) -> Vec<&'a Decl> {
    let pairs = renamed_section_pairs(base, head, rows);
    let row_indices_by_key = row_keys(base, head, rows, &pairs);
    all_decl_units(base, head)
        .into_iter()
        .filter(|d| !pairs.contains_key(d.key.as_str()))
        .filter(|d| is_kept_unit(head, d.key.as_str(), &row_indices_by_key))
        .collect()
}

/// The base-side unit paired with each head-side unit of a file's diff
/// (docs/design.md §6 "保存", Issue #1430), keyed by the head unit's key: the
/// base declaration with the same key, or, for a Markdown section renamed in
/// place ([`renamed_section_pairs`]), the old section. A head unit with no
/// base counterpart (`added`) is absent. A unit only on the base side (`deleted`)
/// is its own counterpart.
///
/// `rows` must be the same rows [`align`] / [`all_decl_units_for_diff`] get.
pub fn base_counterparts<'a>(
    base: Option<&'a [Decl]>,
    head: Option<&[Decl]>,
    rows: &[DiffRow],
) -> HashMap<String, &'a Decl> {
    let Some(base_decls) = base else {
        return HashMap::new();
    };
    let mut out: HashMap<String, &Decl> = base_decls.iter().map(|d| (d.key.clone(), d)).collect();
    for (base_key, head_key) in renamed_section_pairs(base, head, rows) {
        if let Some(d) = base_decls.iter().find(|d| d.key == base_key) {
            out.insert(head_key, d);
        }
    }
    out
}

/// Whether unit `key` survives the #166 drop of a row-less `deleted` unit
/// — shared by [`align`] and [`all_decl_units_for_diff`] so the two agree
/// (same reason [`row_keys`] itself is shared). Kept unconditionally
/// when either:
///  - it still has a HEAD counterpart (added/modified/unchanged, or the
///    head side of a paired rename) — only a `deleted` unit's row count
///    is ever in question here; or
///  - `head` is `None` at all — a WHOLLY deleted file. Every one of its
///    units must stay regardless of rows, most importantly a deleted
///    EMPTY file's header (base-only, `segments: []`, since an empty
///    file's diff has no rows to begin with — docs/design.md §5 "削除
///    ファイルは全部 deleted"): without this, such a file would end up
///    with zero units at all — and so zero `DeclState`s — even though it
///    DOES have one real `deleted` (changed) unit; that emptiness reads
///    exactly like "a file with no changed unit" to
///    [`crate::session::SessionService::propagate_file_from_decls`],
///    whose fallback for THAT case (`!decl_states.is_empty() &&
///    decl_states.iter().all(viewed)`) is unconditionally `false` on an
///    empty `decl_states` — so the file could never be marked Viewed at
///    all (a regression caught in #166's own review).
///
/// Otherwise (a `deleted` unit in a file that DOES still exist on head,
/// just not under this key) kept only if [`row_keys`] gave it at least
/// one row of its own.
fn is_kept_unit(
    head: Option<&[Decl]>,
    key: &str,
    row_indices_by_key: &HashMap<&str, Vec<usize>>,
) -> bool {
    head.is_none_or(|decls| decls.iter().any(|d| d.key == key))
        || row_indices_by_key.contains_key(key)
}

/// Splits the `Modified` / `Whitespace` / `Context` rows of `diff` whose two sides
/// disagree on which declaration they belong to (docs/design.md §5 "キーの
/// 食い違う組はばらす", #650) into a `Removed` row and an `Added` row, so
/// that [`align`], [`all_decl_units_for_diff`] and the diff panes all see
/// the same rows. Call it once, right after the file's `rows` and
/// outline are known and before anything else reads `diff.rows`.
///
/// A pair is split when one side's line sits in a declaration whose key
/// exists on that side only and the other side's line sits in a
/// declaration whose key exists on BOTH sides. A pair whose two keys are
/// both one-sided (a Go rename, a Markdown heading whose text changed —
/// see [`renamed_section_pairs`]), a pair with the same key, and a pair
/// with a side outside every declaration are left alone. With no outline
/// on either side (`base` and `head` both `None`) nothing changes.
///
/// Ordering: a run of rows between "fixed" rows (every `Context` /
/// `Modified` / `Whitespace` row that is kept, i.e. not split) that contains at least one
/// split pair is rewritten by merging its base-only lines and its
/// head-only lines (each in original order) one at a time, preferring the
/// line that belongs to the same declaration as the row just placed (the
/// row before the run, for the first step) and the base line otherwise —
/// so each declaration's rows stay together while both sides' line
/// numbers stay ascending. Runs without a split pair are untouched. "The
/// same declaration" is judged by key string: a `renamed_section_pairs`
/// rename (A → B) counts as two declarations here, which only makes the
/// grouping a little less tidy, never wrong.
///
/// A `Context` pair is split under the same condition (#1498): moving an
/// old function's body into a new helper, or deleting a function right
/// after a changed one, makes the line diff pair lines of two different
/// declarations as unchanged, which would interleave their rows. Splitting
/// lets the re-ordering above group the rows per declaration. A `Context`
/// pair with the same key on both sides, or with a side outside every
/// declaration, stays a fixed `Context` row. The two rows made from a
/// `Context` pair carry `split_context` (git still sees context there, so
/// the comment range does not start from them, and [`align`] does not count
/// them as a change for a unit's status).
///
/// `diff.whitespace` is lowered by the number of split `Whitespace` rows;
/// `added` / `removed` stay for split `Modified` / `Whitespace` rows (they
/// counted as one of each, and so do the `Removed` + `Added` they become)
/// and grow by one each per split `Context` row (it was counted as neither).
pub fn split_mismatched_pairs(
    base: Option<&[Decl]>,
    head: Option<&[Decl]>,
    diff: &mut crate::diff::FileDiff,
) {
    if base.is_none() && head.is_none() {
        return;
    }
    let base_decls = base.unwrap_or(&[]);
    let head_decls = head.unwrap_or(&[]);
    let base_keys: HashSet<&str> = base_decls.iter().map(|d| d.key.as_str()).collect();
    let head_keys: HashSet<&str> = head_decls.iter().map(|d| d.key.as_str()).collect();

    let base_key = |n: u32| find_decl(base_decls, n).map(|d| d.key.as_str());
    let head_key = |n: u32| find_decl(head_decls, n).map(|d| d.key.as_str());
    // The declaration key a row is placed under (the head side wins when
    // there is one, same as `row_keys`).
    let row_key = |row: &DiffRow| match (&row.right, &row.left) {
        (Some(r), _) => head_key(r.number),
        (None, Some(l)) => base_key(l.number),
        (None, None) => None,
    };

    let should_split = |row: &DiffRow| -> bool {
        if !matches!(
            row.kind,
            RowKind::Modified | RowKind::Whitespace | RowKind::Context
        ) {
            return false;
        }
        let (Some(left), Some(right)) = (&row.left, &row.right) else {
            return false;
        };
        let (Some(b), Some(h)) = (base_key(left.number), head_key(right.number)) else {
            return false;
        };
        let base_side_only = !head_keys.contains(b);
        let head_side_only = !base_keys.contains(h);
        (base_side_only && !head_side_only) || (!base_side_only && head_side_only)
    };

    let split_flags: Vec<bool> = diff.rows.iter().map(should_split).collect();
    if !split_flags.contains(&true) {
        return;
    }

    // Closes `run`: with a split pair, merges its removed and added lines
    // (see the doc above); otherwise puts the rows back as they were.
    let flush = |out: &mut Vec<DiffRow>, run: &mut Vec<(DiffRow, bool)>| {
        if run.iter().any(|(_, split)| *split) {
            let mut removed = std::collections::VecDeque::new();
            let mut added = std::collections::VecDeque::new();
            for (row, split) in run.drain(..) {
                if split {
                    let from_context = row.kind == RowKind::Context;
                    removed.push_back(DiffRow {
                        left: row.left,
                        right: None,
                        kind: RowKind::Removed,
                        split_context: from_context,
                    });
                    added.push_back(DiffRow {
                        left: None,
                        right: row.right,
                        kind: RowKind::Added,
                        split_context: from_context,
                    });
                } else if row.kind == RowKind::Removed {
                    removed.push_back(row);
                } else {
                    added.push_back(row);
                }
            }
            let mut prev: Option<&str> = out.last().and_then(&row_key);
            while !removed.is_empty() || !added.is_empty() {
                let continues = |row: Option<&DiffRow>| match (row.and_then(&row_key), &prev) {
                    (Some(k), Some(p)) => k == *p,
                    _ => false,
                };
                let take_added = removed.is_empty()
                    || (!added.is_empty()
                        && continues(added.front())
                        && !continues(removed.front()));
                let row = if take_added {
                    added.pop_front()
                } else {
                    removed.pop_front()
                };
                if let Some(row) = row {
                    prev = row_key(&row);
                    out.push(row);
                }
            }
        } else {
            out.extend(run.drain(..).map(|(row, _)| row));
        }
    };

    let rows = std::mem::take(&mut diff.rows);
    let mut out: Vec<DiffRow> = Vec::with_capacity(rows.len() + 1);
    let mut run: Vec<(DiffRow, bool)> = Vec::new();
    let mut split_whitespace = 0u32;
    let mut split_context = 0u32;
    for (row, split) in rows.into_iter().zip(split_flags) {
        if split && row.kind == RowKind::Whitespace {
            split_whitespace += 1;
        }
        if split && row.kind == RowKind::Context {
            split_context += 1;
        }
        if split || matches!(row.kind, RowKind::Removed | RowKind::Added) {
            run.push((row, split));
        } else {
            flush(&mut out, &mut run);
            out.push(row);
        }
    }
    flush(&mut out, &mut run);
    diff.rows = out;
    diff.whitespace = diff.whitespace.saturating_sub(split_whitespace);
    diff.added += split_context;
    diff.removed += split_context;
}

/// Row → owning-unit-key assignment shared by [`align`] and
/// [`all_decl_units_for_diff`] (docs/design.md §5), so the two functions'
/// notions of "this unit has no rows" always agree (#166): a row with a
/// head side (`right.is_some()`) belongs to the head declaration covering
/// it; a row with no head side belongs to the base declaration covering
/// it, redirected to its head partner's key if `pairs` paired it away
/// (see [`renamed_section_pairs`]) so the merged unit's segments cover
/// both sides' rows — the pairing row itself (base heading on the left,
/// head heading on the right) already lands in the `right.is_some()`
/// branch and needs no redirection.
fn row_keys<'a>(
    base: Option<&'a [Decl]>,
    head: Option<&'a [Decl]>,
    rows: &[DiffRow],
    pairs: &'a HashMap<String, String>,
) -> HashMap<&'a str, Vec<usize>> {
    let mut row_indices_by_key: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, row) in rows.iter().enumerate() {
        let key = if let Some(right) = &row.right {
            head.and_then(|decls| find_decl(decls, right.number))
                .map(|d| d.key.as_str())
        } else if let Some(left) = &row.left {
            base.and_then(|decls| find_decl(decls, left.number))
                .map(|d| {
                    pairs
                        .get(d.key.as_str())
                        .map(String::as_str)
                        .unwrap_or(d.key.as_str())
                })
        } else {
            None
        };
        if let Some(key) = key {
            row_indices_by_key.entry(key).or_default().push(i);
        }
    }
    row_indices_by_key
}

/// Base → head [`Decl::key`] of every Markdown `Section` rename [`align`]
/// (and [`all_decl_units_for_diff`]) treats as ONE unit instead of the
/// unpaired fallback (a `Deleted` + `Added` pair, or just `Added` alone if
/// the old key's rows end up fully absorbed elsewhere — #166): a base
/// `Section` with no same-key head
/// `Section`, matched 1:1 with a head `Section` with no same-key base
/// `Section`, whose heading lines are "paired" by `rows` — one [`DiffRow`]
/// with the base heading's line on the left and the head heading's line on
/// the right (in practice always a `Modified` row: two different heading
/// texts can never make a `Context` OR a `Whitespace` row, both of which
/// require the two sides to be identical once at most their leading
/// whitespace is stripped — a different heading TITLE, which is what a
/// different key implies, always fails that regardless of indentation).
///
/// Same-key matching always takes priority: a `Section` (on either side)
/// that already has a same-key counterpart is never a candidate here, so
/// this can't interfere with the ordinary `Unchanged`/`Modified` case.
/// Matching is naturally 1:1 without any extra bookkeeping: a given line
/// number appears as at most one row's `left` (respectively `right`)
/// across the whole diff, so at most one head candidate can ever pair with
/// a given base candidate and vice versa. Only `DeclKind::Section` is ever
/// considered — Go has no `Section`s, so a Go rename is untouched.
fn renamed_section_pairs(
    base: Option<&[Decl]>,
    head: Option<&[Decl]>,
    rows: &[DiffRow],
) -> HashMap<String, String> {
    let (Some(base), Some(head)) = (base, head) else {
        return HashMap::new();
    };
    let base_lines: HashMap<u32, &str> = base
        .iter()
        .filter(|d| d.kind == DeclKind::Section && !head.iter().any(|h| h.key == d.key))
        .map(|d| (d.start_line, d.key.as_str()))
        .collect();
    if base_lines.is_empty() {
        return HashMap::new();
    }
    let head_lines: HashMap<u32, &str> = head
        .iter()
        .filter(|d| d.kind == DeclKind::Section && !base.iter().any(|b| b.key == d.key))
        .map(|d| (d.start_line, d.key.as_str()))
        .collect();
    if head_lines.is_empty() {
        return HashMap::new();
    }
    rows.iter()
        .filter_map(|row| {
            let left = row.left.as_ref()?.number;
            let right = row.right.as_ref()?.number;
            let base_key = base_lines.get(&left)?;
            let head_key = head_lines.get(&right)?;
            Some((base_key.to_string(), head_key.to_string()))
        })
        .collect()
}

/// Finds the declaration in `decls` (an ordered, gap-free partition of the
/// file, per [`serpiff_lang`]'s contract) covering 1-based `line`.
fn find_decl(decls: &[Decl], line: u32) -> Option<&Decl> {
    decls
        .iter()
        .find(|d| d.start_line <= line && line <= d.end_line)
}

/// Merges a unit's (already-ascending) row indices into contiguous
/// half-open [`Range`]s.
fn merge_segments(indices: Option<&Vec<usize>>) -> Vec<Range> {
    let Some(indices) = indices else {
        return Vec::new();
    };
    let mut segments = Vec::new();
    let mut iter = indices.iter().copied();
    let Some(first) = iter.next() else {
        return segments;
    };
    let mut start = first;
    let mut prev = first;
    for i in iter {
        if i == prev + 1 {
            prev = i;
            continue;
        }
        segments.push(Range {
            start,
            end: prev + 1,
        });
        start = i;
        prev = i;
    }
    segments.push(Range {
        start,
        end: prev + 1,
    });
    segments
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::Line;

    fn decl(kind: DeclKind, key: &str, start_line: u32, end_line: u32) -> Decl {
        Decl {
            receiver: None,
            kind,
            name: key.to_string(),
            key: key.to_string(),
            start_line,
            end_line,
            hash: format!("hash-of-{key}-{start_line}-{end_line}"),
            name_span: None,
        }
    }

    fn context(left: u32, right: u32) -> DiffRow {
        DiffRow {
            left: Some(Line {
                number: left,
                text: String::new(),
            }),
            right: Some(Line {
                number: right,
                text: String::new(),
            }),
            kind: RowKind::Context,
            split_context: false,
        }
    }

    /// A row whose two sides differ only in leading whitespace — the
    /// actual shape a real `Whitespace` row has (docs/design.md §2
    /// "インデントだけの変更"), not just a `kind` tag on otherwise-empty
    /// text: `left`'s content sits one level shallower than `right`'s,
    /// as if its containing scope had gained a level of indentation.
    fn whitespace(left: u32, right: u32) -> DiffRow {
        DiffRow {
            left: Some(Line {
                number: left,
                text: "x".to_string(),
            }),
            right: Some(Line {
                number: right,
                text: "    x".to_string(),
            }),
            kind: RowKind::Whitespace,
            split_context: false,
        }
    }

    fn added(right: u32) -> DiffRow {
        DiffRow {
            left: None,
            right: Some(Line {
                number: right,
                text: String::new(),
            }),
            kind: RowKind::Added,
            split_context: false,
        }
    }

    fn removed(left: u32) -> DiffRow {
        DiffRow {
            left: Some(Line {
                number: left,
                text: String::new(),
            }),
            right: None,
            kind: RowKind::Removed,
            split_context: false,
        }
    }

    fn modified(left: u32, right: u32) -> DiffRow {
        DiffRow {
            left: Some(Line {
                number: left,
                text: String::new(),
            }),
            right: Some(Line {
                number: right,
                text: String::new(),
            }),
            kind: RowKind::Modified,
            split_context: false,
        }
    }

    fn find<'a>(entries: &'a [DeclEntry], key: &str) -> &'a DeclEntry {
        entries
            .iter()
            .find(|e| e.key == key)
            .unwrap_or_else(|| panic!("no entry with key {key:?} in {entries:#?}"))
    }

    #[test]
    fn unchanged_file_everything_unchanged_and_context_only() {
        // header (1) + func:Foo (2..=3), identical both sides.
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Foo", 2, 3),
        ];
        let head = base.clone();
        let rows = vec![context(1, 1), context(2, 2), context(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert_eq!(entries.len(), 2);
        for e in &entries {
            assert_eq!(e.status, DeclStatus::Unchanged);
            assert!(!e.viewed && !e.collapsed && !e.changed_since_viewed);
        }
        assert_eq!(
            find(&entries, "header").segments,
            vec![Range { start: 0, end: 1 }]
        );
        assert_eq!(
            find(&entries, "func:Foo").segments,
            vec![Range { start: 1, end: 3 }]
        );
    }

    /// docs/design.md §2 "インデントだけの変更"/§5:
    /// a unit whose rows are ALL `Whitespace` (e.g. a method reindented
    /// because its containing type got wrapped in a new namespace) is
    /// `Modified`, same as any other real change — counts/status/folding
    /// keep their pre-#162 meaning, so a reindent still puts the unit back
    /// in Viewed's scope (only the row PAIRING and how a `Whitespace` row
    /// is DRAWN differ from the plain, un-normalized diff).
    #[test]
    fn whitespace_only_declaration_is_modified() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Foo", 2, 3),
        ];
        let head = base.clone();
        // header's own row stays plain Context (unaffected); func:Foo's
        // two rows are both reindented (Whitespace) but otherwise
        // identical.
        let rows = vec![context(1, 1), whitespace(2, 2), whitespace(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert_eq!(find(&entries, "header").status, DeclStatus::Unchanged);
        assert_eq!(find(&entries, "func:Foo").status, DeclStatus::Modified);
    }

    /// A unit whose rows are a mix of `Whitespace` and plain `Context` is
    /// still `Modified` — a SINGLE `Whitespace` row is already enough,
    /// same as a single `Added`/`Removed`/`Modified` row would be.
    #[test]
    fn whitespace_mixed_with_context_is_still_modified() {
        let base = vec![decl(DeclKind::Func, "func:Foo", 1, 2)];
        let head = base.clone();
        let rows = vec![whitespace(1, 1), context(2, 2)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert_eq!(find(&entries, "func:Foo").status, DeclStatus::Modified);
    }

    #[test]
    fn declaration_added() {
        // base: header(1) only. head: header(1) + func:New(2..=3).
        let base = vec![decl(DeclKind::Header, "header", 1, 1)];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:New", 2, 3),
        ];
        let rows = vec![context(1, 1), added(2), added(3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert_eq!(find(&entries, "header").status, DeclStatus::Unchanged);
        let new = find(&entries, "func:New");
        assert_eq!(new.status, DeclStatus::Added);
        assert_eq!(new.segments, vec![Range { start: 1, end: 3 }]);
        // Ordered after the header, matching head declaration order.
        assert_eq!(
            entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(),
            vec!["header", "func:New"]
        );
    }

    /// `DeclEntry::name_span` comes from the HEAD-side decl only (see
    /// docs/design.md §5) — present for a unit that still exists on
    /// head, `None` for one that's `deleted` (head has no decl for it at
    /// all to take a span from), even though [`all_decl_units`] hands
    /// [`align`] the BASE decl for that key.
    #[test]
    fn name_span_comes_from_head_only_and_is_none_for_deleted() {
        let base_span = serpiff_lang::NameSpan {
            line: 2,
            start_char: 0,
            end_char: 3,
        };
        let head_span = serpiff_lang::NameSpan {
            line: 2,
            start_char: 5,
            end_char: 8,
        };
        let old_base_span = serpiff_lang::NameSpan {
            line: 3,
            start_char: 0,
            end_char: 3,
        };
        let mut kept_base = decl(DeclKind::Func, "func:Kept", 2, 2);
        kept_base.name_span = Some(base_span); // Base's own span — must NOT win over head's.
        let mut kept_head = decl(DeclKind::Func, "func:Kept", 2, 2);
        kept_head.name_span = Some(head_span); // Head's own span — the one that must win.
        let mut old = decl(DeclKind::Func, "func:Old", 3, 3); // base-only ("deleted"); no head decl for this key exists at all.
        old.name_span = Some(old_base_span); // Its OWN span is Some — must still read as None (no head decl to take one from), proving the deleted case isn't just trivially None because nothing ever set it.

        let base = vec![kept_base, old];
        let head = vec![kept_head];
        let rows = vec![context(2, 2), removed(3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert_eq!(find(&entries, "func:Kept").name_span, Some(head_span));
        assert_eq!(find(&entries, "func:Old").name_span, None);
    }

    #[test]
    fn declaration_deleted() {
        // base: header(1) + func:Old(2..=3). head: header(1) only.
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Old", 2, 3),
        ];
        let head = vec![decl(DeclKind::Header, "header", 1, 1)];
        let rows = vec![context(1, 1), removed(2), removed(3)];

        let entries = align(Some(&base), Some(&head), &rows);
        let old = find(&entries, "func:Old");
        assert_eq!(old.status, DeclStatus::Deleted);
        assert_eq!(old.segments, vec![Range { start: 1, end: 3 }]);
        // Deleted-only unit is still inserted where its rows fall.
        assert_eq!(
            entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(),
            vec!["header", "func:Old"]
        );
        // A `deleted` unit with rows of its own (unlike #166's dropped
        // case) is still a unit `all_decl_units_for_diff` agrees exists.
        let units = all_decl_units_for_diff(Some(&base), Some(&head), &rows);
        assert!(units.iter().any(|d| d.key == "func:Old"));
    }

    #[test]
    fn declaration_modified() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Foo", 2, 2),
        ];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Foo", 2, 2),
        ];
        let rows = vec![context(1, 1), modified(2, 2)];

        let entries = align(Some(&base), Some(&head), &rows);
        let foo = find(&entries, "func:Foo");
        assert_eq!(foo.status, DeclStatus::Modified);
        assert_eq!(foo.segments, vec![Range { start: 1, end: 2 }]);
    }

    #[test]
    fn declaration_moved_within_file_gets_two_segments() {
        // A function whose key is unchanged but whose rows land in two
        // separate places in the diff (modeling a move: its old-position
        // rows are removed, its new-position rows are added elsewhere),
        // interleaved with an unrelated unchanged declaration in between.
        let base = vec![
            decl(DeclKind::Func, "func:Moved", 1, 1),
            decl(DeclKind::Func, "func:Stable", 2, 2),
        ];
        let head = vec![
            decl(DeclKind::Func, "func:Stable", 1, 1),
            decl(DeclKind::Func, "func:Moved", 2, 2),
        ];
        // Row 0: func:Moved's old line, removed.
        // Row 1: func:Stable's line, now at head line 1 (context).
        // Row 2: func:Moved's new line, added.
        let rows = vec![removed(1), context(2, 1), added(2)];

        let entries = align(Some(&base), Some(&head), &rows);
        let moved = find(&entries, "func:Moved");
        assert_eq!(
            moved.segments,
            vec![Range { start: 0, end: 1 }, Range { start: 2, end: 3 }]
        );
        assert_eq!(moved.status, DeclStatus::Modified);
        assert_eq!(find(&entries, "func:Stable").status, DeclStatus::Unchanged);
    }

    #[test]
    fn header_only_file_no_other_declarations() {
        let base = vec![decl(DeclKind::Header, "header", 1, 3)];
        let head = vec![decl(DeclKind::Header, "header", 1, 3)];
        let rows = vec![context(1, 1), context(2, 2), modified(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].key, "header");
        assert_eq!(entries[0].status, DeclStatus::Modified);
    }

    #[test]
    fn empty_file_header_has_no_rows() {
        let base = vec![decl(DeclKind::Header, "header", 1, 1)];
        let head = vec![decl(DeclKind::Header, "header", 1, 1)];
        let entries = align(Some(&base), Some(&head), &[]);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].segments, vec![]);
        assert_eq!(entries[0].status, DeclStatus::Unchanged);
    }

    #[test]
    fn deleted_file_every_unit_is_deleted() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Foo", 2, 3),
        ];
        let rows = vec![removed(1), removed(2), removed(3)];

        let entries = align(Some(&base), None, &rows);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|e| e.status == DeclStatus::Deleted));
    }

    /// Deleting an EMPTY file (a bare header, no other declarations, and
    /// so no diff rows at all — same shape as
    /// [`empty_file_header_has_no_rows`], but with `head: None` instead of
    /// `Some`) must NOT drop its header unit down to zero units (a
    /// regression #166's review caught): `is_kept_unit` keeps every unit
    /// of a wholly deleted file (`head: None`) regardless of rows, so the
    /// header still comes back as a single `Deleted`, `segments: []`
    /// unit — not dropped the way a row-less `deleted` unit in a file that
    /// still exists on head would be. `all_decl_units_for_diff` must agree
    /// (`SessionService::propagate_file_from_decls`'s "no changed unit"
    /// fallback needs at least one unit to exist to ever mark such a file
    /// Viewed at all).
    #[test]
    fn deleted_empty_file_keeps_its_header_unit_with_no_rows() {
        let base = vec![decl(DeclKind::Header, "header", 1, 1)];

        let entries = align(Some(&base), None, &[]);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].key, "header");
        assert_eq!(entries[0].status, DeclStatus::Deleted);
        assert_eq!(entries[0].segments, Vec::<Range>::new());

        let units = all_decl_units_for_diff(Some(&base), None, &[]);
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].key, "header");
    }

    #[test]
    fn added_file_every_unit_is_added() {
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Foo", 2, 3),
        ];
        let rows = vec![added(1), added(2), added(3)];

        let entries = align(None, Some(&head), &rows);
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().all(|e| e.status == DeclStatus::Added));
    }

    /// A renamed Markdown heading (`## Usage` → `## Usage and flags`, a
    /// key-changing edit — see [`serpiff_lang::markdown`]) whose heading
    /// line is paired by a `Modified` row folds into ONE `Modified` entry
    /// under the HEAD key, combining both sides' rows — not a `Deleted`
    /// `h2:usage` (with `segments: []`) plus an `Added`
    /// `h2:usage-and-flags`, per [`renamed_section_pairs`]'s own doc.
    #[test]
    fn renamed_markdown_section_paired_in_a_modified_row_is_one_modified_entry() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Section, "h2:usage", 2, 3),
        ];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Section, "h2:usage-and-flags", 2, 3),
        ];
        // Row 0: header, unchanged. Row 1: the heading line itself,
        // changed text, paired head-to-head into one `Modified` row. Row
        // 2: the section's body, unchanged text, so still `Context`.
        let rows = vec![context(1, 1), modified(2, 2), context(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert!(
            entries.iter().all(|e| e.key != "h2:usage"),
            "the old key must not show up as a separate entry: {entries:#?}"
        );
        let merged = find(&entries, "h2:usage-and-flags");
        assert_eq!(merged.status, DeclStatus::Modified);
        assert_eq!(merged.kind, DeclKind::Section);
        // Both the (paired) heading row and the unchanged body row belong
        // to the merged entry.
        assert_eq!(merged.segments, vec![Range { start: 1, end: 3 }]);
        assert_eq!(
            entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(),
            vec!["header", "h2:usage-and-flags"]
        );
    }

    /// A renamed Markdown heading whose old and new lines are NOT paired by
    /// a single `Modified` row (e.g. moved far enough that the line diff
    /// produces a separate `Removed` and `Added` row instead of zipping
    /// them together) falls back to the plain `Deleted` + `Added` pair —
    /// same as an unrelated old section simply being deleted while a new
    /// one is added elsewhere in the file. The old key here keeps its own
    /// `Removed` row (so it stays `Deleted`, not dropped by #166) — had its
    /// row(s) instead been fully absorbed into some other unit's `Modified`
    /// row, it would drop out entirely and this would read as just `Added`,
    /// the same as any other row-less `deleted` unit.
    #[test]
    fn renamed_markdown_section_not_paired_stays_deleted_and_added() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Section, "h2:usage", 2, 3),
        ];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Section, "h2:usage-and-flags", 2, 3),
        ];
        // Same net text change as the previous test, but the heading lines
        // land in separate `Removed`/`Added` rows rather than one
        // `Modified` row — e.g. because unrelated lines were interleaved
        // by the line-diff algorithm. Not "paired" per `align`'s rule.
        let rows = vec![context(1, 1), removed(2), added(2), context(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        let old = find(&entries, "h2:usage");
        assert_eq!(old.status, DeclStatus::Deleted);
        let new = find(&entries, "h2:usage-and-flags");
        assert_eq!(new.status, DeclStatus::Added);
    }

    /// Two adjacent, unmatched base `Section`s whose lines are both
    /// absorbed (line-for-line) into ONE unmatched head `Section` show how
    /// `renamed_section_pairs`'s exclusion and #166's row-based drop are
    /// two independent mechanisms that can both fire in the same diff,
    /// each on a different old key:
    ///  - `h2:Old1`'s heading line (2) IS `renamed_section_pairs`'s pairing
    ///    row (it's the base candidate whose line matches `h2:Brand`'s own
    ///    `start_line`), so it's excluded via `pairs` and folded away —
    ///    same as the paired-rename test above, just keyed to an unrelated
    ///    head section rather than a "real" rename.
    ///  - `h2:Old2`'s line (3) is NOT a pairing row at all — it isn't any
    ///    head section's `start_line` (it's `h2:Brand`'s BODY line), so
    ///    `renamed_section_pairs` never considers it. But `row_keys` still
    ///    attributes that row to `h2:Brand` (row ownership prefers the
    ///    head side), leaving `h2:Old2` with no rows of its own — dropped
    ///    by #166's separate rule instead.
    ///
    /// Both old keys end up gone from `align`'s AND
    /// `all_decl_units_for_diff`'s output, but by two different routes.
    #[test]
    fn unpaired_markdown_section_absorbed_into_an_unrelated_head_section_is_dropped_by_166_not_pairing()
     {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Section, "h2:Old1", 2, 2),
            decl(DeclKind::Section, "h2:Old2", 3, 3),
        ];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Section, "h2:Brand", 2, 3),
        ];
        let rows = vec![context(1, 1), modified(2, 2), modified(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert!(
            entries
                .iter()
                .all(|e| e.key != "h2:Old1" && e.key != "h2:Old2"),
            "both old keys must be gone, by whichever mechanism: {entries:#?}"
        );
        let brand = find(&entries, "h2:Brand");
        assert_eq!(brand.status, DeclStatus::Modified);
        assert_eq!(brand.segments, vec![Range { start: 1, end: 3 }]);
        assert_eq!(
            entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>(),
            vec!["header", "h2:Brand"]
        );

        let units = all_decl_units_for_diff(Some(&base), Some(&head), &rows);
        assert!(
            units
                .iter()
                .all(|d| d.key != "h2:Old1" && d.key != "h2:Old2"),
            "all_decl_units_for_diff must agree: {units:#?}"
        );
    }

    /// The same shape as
    /// [`renamed_markdown_section_paired_in_a_modified_row_is_one_modified_entry`],
    /// but with `DeclKind::Func` (Go) instead of `DeclKind::Section` —
    /// [`renamed_section_pairs`] only ever considers `Section`s, so a Go
    /// rename is never folded into one `Modified` entry the way a Markdown
    /// section rename is. But it's still NOT shown as a separate `Deleted`
    /// `func:Old` entry (#166): every one of `func:Old`'s base rows is
    /// attributed to `func:New` instead (row ownership always prefers the
    /// head side), so `func:Old` ends up with no rows of its own at all and
    /// is dropped from the list entirely, same as
    /// [`declaration_deleted_with_rows_absorbed_by_an_unrelated_added_declaration_is_dropped`].
    #[test]
    fn renamed_go_declaration_is_unaffected_by_section_pairing() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Old", 2, 3),
        ];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:New", 2, 3),
        ];
        let rows = vec![context(1, 1), modified(2, 2), context(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert!(
            entries.iter().all(|e| e.key != "func:Old"),
            "func:Old has no rows of its own and must not appear: {entries:#?}"
        );
        let new = find(&entries, "func:New");
        assert_eq!(new.status, DeclStatus::Added);
        assert_eq!(new.segments, vec![Range { start: 1, end: 3 }]);
        let units = all_decl_units_for_diff(Some(&base), Some(&head), &rows);
        assert!(
            units.iter().all(|d| d.key != "func:Old"),
            "all_decl_units_for_diff must agree: {units:#?}"
        );
    }

    /// A deleted declaration's row(s) can be absorbed into a `Modified`
    /// row that belongs to an entirely unrelated ADDED declaration — no
    /// rename in spirit at all, just the line-diff algorithm pairing a
    /// removed line with an added line purely by position. Both deleted
    /// units end up with no rows of their own and are dropped (#166),
    /// exactly like a rename's old key.
    #[test]
    fn declaration_deleted_with_rows_absorbed_by_an_unrelated_added_declaration_is_dropped() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Old1", 2, 2),
            decl(DeclKind::Func, "func:Old2", 3, 3),
        ];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Brand", 2, 3),
        ];
        // Both of `func:Old1`/`func:Old2`'s lines are paired, line for
        // line, with `func:Brand`'s lines — a `Modified` row each time, so
        // both rows are attributed to `func:Brand` (the head side).
        let rows = vec![context(1, 1), modified(2, 2), modified(3, 3)];

        let entries = align(Some(&base), Some(&head), &rows);
        assert!(
            entries
                .iter()
                .all(|e| e.key != "func:Old1" && e.key != "func:Old2"),
            "neither absorbed deleted unit has rows of its own: {entries:#?}"
        );
        let brand = find(&entries, "func:Brand");
        assert_eq!(brand.status, DeclStatus::Added);
        assert_eq!(brand.segments, vec![Range { start: 1, end: 3 }]);

        let units = all_decl_units_for_diff(Some(&base), Some(&head), &rows);
        assert!(
            units
                .iter()
                .all(|d| d.key != "func:Old1" && d.key != "func:Old2"),
            "all_decl_units_for_diff must agree: {units:#?}"
        );
    }

    #[test]
    fn all_decl_units_orders_head_first_then_base_only() {
        let base = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:Gone", 2, 2),
        ];
        let head = vec![
            decl(DeclKind::Header, "header", 1, 1),
            decl(DeclKind::Func, "func:New", 2, 2),
        ];
        let units = all_decl_units(Some(&base), Some(&head));
        assert_eq!(
            units.iter().map(|d| d.key.as_str()).collect::<Vec<_>>(),
            vec!["header", "func:New", "func:Gone"]
        );
    }

    /// Which lines meet in a `Modified` row decides which unit a row belongs
    /// to and whether a renamed heading is folded into one unit (docs/design.md
    /// §2 "行内差分" stage p2: pairing by similarity instead of head to head).
    /// Real `diff_text` rows and real Markdown declarations.
    ///
    /// Base `# Top / (blank) / ## Alpha / (blank) / text a`, head `# Top /
    /// (blank) / intro line new / ## Alpha beta / (blank) / text a`:
    ///  - head to head (before p2) the removed `## Alpha` met the added
    ///    `intro line new`, and `## Alpha beta` was left alone as `Added`
    ///    (the old `h2:alpha` fell out under #166, its row absorbed by the
    ///    `Modified` row of `intro line new`);
    ///  - by similarity (now) `## Alpha` meets `## Alpha beta` in a
    ///    `Modified` row, so the rename is recognised: ONE `Modified` unit
    ///    `h2:alpha-beta`, and `intro line new` stands alone as an added
    ///    line.
    #[test]
    fn an_inserted_line_before_a_renamed_heading_no_longer_hides_the_rename() {
        let base = "# Top\n\n## Alpha\n\ntext a\n";
        let head = "# Top\n\nintro line new\n## Alpha beta\n\ntext a\n";
        let diff = crate::diff::diff_text(Some(base), Some(head));
        let kinds: Vec<(RowKind, Option<u32>, Option<u32>)> = diff
            .rows
            .iter()
            .map(|r| {
                (
                    r.kind,
                    r.left.as_ref().map(|l| l.number),
                    r.right.as_ref().map(|l| l.number),
                )
            })
            .collect();
        assert_eq!(
            kinds,
            [
                (RowKind::Context, Some(1), Some(1)),
                (RowKind::Context, Some(2), Some(2)),
                (RowKind::Added, None, Some(3)),
                (RowKind::Modified, Some(3), Some(4)),
                (RowKind::Context, Some(4), Some(5)),
                (RowKind::Context, Some(5), Some(6)),
            ]
        );
        let decls = |text: &str| match serpiff_lang::outline("doc.md", text.as_bytes()) {
            serpiff_lang::Outline::Decls(d) => d,
            other => panic!("{other:?}"),
        };
        let (base_decls, head_decls) = (decls(base), decls(head));
        let entries = align(Some(&base_decls), Some(&head_decls), &diff.rows);
        let keys: Vec<&str> = entries.iter().map(|e| e.key.as_str()).collect();
        assert!(!keys.contains(&"h2:alpha"), "{keys:?}");
        let renamed = entries
            .iter()
            .find(|e| e.kind == DeclKind::Section && e.key.contains("alpha-beta"))
            .unwrap_or_else(|| panic!("no merged unit: {keys:?}"));
        assert_eq!(renamed.status, DeclStatus::Modified);
    }

    // ---- split_mismatched_pairs (#650) ----

    fn outline_of(path: &str, text: &str) -> Vec<Decl> {
        match serpiff_lang::outline(path, text.as_bytes()) {
            serpiff_lang::Outline::Decls(d) => d,
            other => panic!("{other:?}"),
        }
    }

    /// `(kind, left number, right number)` per row, for compact assertions.
    fn shape(rows: &[DiffRow]) -> Vec<(RowKind, Option<u32>, Option<u32>)> {
        rows.iter()
            .map(|r| {
                (
                    r.kind,
                    r.left.as_ref().map(|l| l.number),
                    r.right.as_ref().map(|l| l.number),
                )
            })
            .collect()
    }

    /// The README case: the front matter gains two lines and the section
    /// right after it is deleted. `RowBuilder` pairs the deleted heading
    /// with the first added front-matter line (a `Modified` row); split,
    /// the deleted section's segments start at its heading and the front
    /// matter is one segment.
    const README_BASE: &str = "intro line\nsecond\n\n## Gone\n\nbody\n\n## Stay\n\nkeep\n";
    const README_HEAD: &str = "intro line\nsecond\nadded one\nadded two\n## Stay\n\nkeep\n";

    #[test]
    fn readme_shape_deleted_section_starts_at_its_heading() {
        let (b, h) = (
            outline_of("a.md", README_BASE),
            outline_of("a.md", README_HEAD),
        );
        let mut diff = crate::diff::diff_text(Some(README_BASE), Some(README_HEAD));
        let (added, removed) = (diff.added, diff.removed);
        let before = shape(&diff.rows);
        // Before: a pair crosses the declaration boundary.
        assert!(
            before
                .iter()
                .any(|r| r.0 == RowKind::Modified && r.1 == Some(4)),
            "{before:?}"
        );
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_eq!((diff.added, diff.removed), (added, removed));
        let rows = shape(&diff.rows);
        // The pair for line 3 (same `header`) stays; the heading pair is split.
        assert!(
            rows.contains(&(RowKind::Modified, Some(3), Some(3))),
            "{rows:?}"
        );
        assert!(
            !rows
                .iter()
                .any(|r| r.0 == RowKind::Modified && r.1 == Some(4))
        );

        assert_eq!(
            rows,
            [
                (RowKind::Context, Some(1), Some(1)),
                (RowKind::Context, Some(2), Some(2)),
                (RowKind::Modified, Some(3), Some(3)),
                (RowKind::Added, None, Some(4)),
                (RowKind::Removed, Some(4), None),
                (RowKind::Removed, Some(5), None),
                (RowKind::Removed, Some(6), None),
                (RowKind::Removed, Some(7), None),
                (RowKind::Context, Some(8), Some(5)),
                (RowKind::Context, Some(9), Some(6)),
                (RowKind::Context, Some(10), Some(7)),
            ]
        );
        let entries = align(Some(&b), Some(&h), &diff.rows);
        let gone = entries.iter().find(|e| e.key == "h2:gone").unwrap();
        assert_eq!(gone.status, DeclStatus::Deleted);
        let row = &diff.rows[gone.segments[0].start];
        assert_eq!(row.kind, RowKind::Removed);
        assert_eq!(row.left.as_ref().map(|l| l.number), Some(4));
        assert_eq!(gone.segments.len(), 1, "{:?}", gone.segments);

        let header = entries.iter().find(|e| e.key == "header").unwrap();
        assert_eq!(header.segments.len(), 1, "{:?} {rows:?}", header.segments);
        let seg = &header.segments[0];
        let added_rows: Vec<u32> = (seg.start..seg.end)
            .filter(|&i| diff.rows[i].kind == RowKind::Added)
            .filter_map(|i| diff.rows[i].right.as_ref().map(|l| l.number))
            .collect();
        assert!(added_rows.contains(&4), "{added_rows:?} {rows:?}");
    }

    #[test]
    fn receiver_comes_from_the_unit_decl_and_is_left_out_of_json_when_none() {
        // `Gone` exists only in base (deleted: its entry comes from the base
        // decl); `Keep` changes its receiver from a value to a pointer.
        let base = "package p\n\nfunc (s S) Keep() {}\n\nfunc (s *S) Gone() {}\n\nfunc F() {}\n";
        let head = "package p\n\nfunc (s *S) Keep() {}\n\nfunc F() {}\n";
        let (b, h) = (outline_of("a.go", base), outline_of("a.go", head));
        let diff = crate::diff::diff_text(Some(base), Some(head));
        let entries = align(Some(&b), Some(&h), &diff.rows);
        let find = |k: &str| entries.iter().find(|e| e.key == k).expect(k);
        // Head-side decl wins for a unit present on both sides.
        assert_eq!(find("method:S.Keep").receiver.as_deref(), Some("*S"));
        assert_eq!(find("method:S.Gone").status, DeclStatus::Deleted);
        assert_eq!(find("method:S.Gone").receiver.as_deref(), Some("*S"));
        assert_eq!(find("func:F").receiver, None);
        let json = serde_json::to_value(find("func:F")).unwrap();
        assert!(json.get("receiver").is_none(), "{json}");
        let json = serde_json::to_value(find("method:S.Keep")).unwrap();
        assert_eq!(json["receiver"], "*S");
        // An older payload without the key still reads.
        let mut old = json.clone();
        old.as_object_mut().unwrap().remove("receiver");
        let back: DeclEntry = serde_json::from_value(old).unwrap();
        assert_eq!(back.receiver, None);
    }

    #[test]
    fn go_rename_stays_a_modified_pair() {
        let base = "package p\n\nfunc Old() int {\n\treturn 1\n}\n";
        let head = "package p\n\nfunc New() int {\n\treturn 1\n}\n";
        let (b, h) = (outline_of("a.go", base), outline_of("a.go", head));
        let mut diff = crate::diff::diff_text(Some(base), Some(head));
        let before = diff.rows.clone();
        assert!(before.iter().any(|r| r.kind == RowKind::Modified));
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_eq!(diff.rows, before);
    }

    #[test]
    fn markdown_heading_text_change_stays_one_modified_unit() {
        let base = "# Top\n\nintro\n## Alpha\n\ntext a\n";
        let head = "# Top\n\nintro\n## Alpha beta\n\ntext a\n";
        let (b, h) = (outline_of("a.md", base), outline_of("a.md", head));
        let mut diff = crate::diff::diff_text(Some(base), Some(head));
        let before = diff.rows.clone();
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_eq!(diff.rows, before);
        let entries = align(Some(&b), Some(&h), &diff.rows);
        let renamed = entries
            .iter()
            .find(|e| e.key.contains("alpha-beta"))
            .unwrap();
        assert_eq!(renamed.status, DeclStatus::Modified);
        assert!(!entries.iter().any(|e| e.key == "h2:alpha"));
    }

    #[test]
    fn same_key_modified_is_untouched() {
        let base = "package p\n\nfunc F() int {\n\treturn 1\n}\n";
        let head = "package p\n\nfunc F() int {\n\treturn 2\n}\n";
        let (b, h) = (outline_of("a.go", base), outline_of("a.go", head));
        let mut diff = crate::diff::diff_text(Some(base), Some(head));
        let before = diff.rows.clone();
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_eq!(diff.rows, before);
    }

    #[test]
    fn no_outline_leaves_rows_alone() {
        let mut diff = crate::diff::diff_text(Some(README_BASE), Some(README_HEAD));
        let before = diff.rows.clone();
        split_mismatched_pairs(None, None, &mut diff);
        assert_eq!(diff.rows, before);
    }

    #[test]
    fn splitting_a_whitespace_pair_lowers_the_whitespace_count() {
        // Front matter line 3 is re-indented while the next section is
        // deleted: hand-build the rows so the pair crosses the boundary.
        let b = outline_of("a.md", "# T\n\nintro\n## Gone\n\nbody\n## Stay\n\nkeep\n");
        let h = outline_of("a.md", "# T\n\n  intro\n## Stay\n\nkeep\n");
        let line = |n: u32, t: &str| crate::diff::Line {
            number: n,
            text: t.to_string(),
        };
        let mut diff = crate::diff::diff_text(Some("x\n"), Some("x\n"));
        diff.rows = vec![DiffRow {
            left: Some(line(4, "## Gone")),
            right: Some(line(3, "  intro")),
            kind: RowKind::Whitespace,
            split_context: false,
        }];
        diff.added = 1;
        diff.removed = 1;
        diff.whitespace = 1;
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_eq!(
            shape(&diff.rows),
            [
                (RowKind::Removed, Some(4), None),
                (RowKind::Added, None, Some(3))
            ]
        );
        assert_eq!((diff.added, diff.removed, diff.whitespace), (1, 1, 0));
    }

    // ---- split_mismatched_pairs: hand-built rows ----

    fn line(n: u32) -> crate::diff::Line {
        crate::diff::Line {
            number: n,
            text: String::new(),
        }
    }

    fn row(kind: RowKind, left: Option<u32>, right: Option<u32>) -> DiffRow {
        DiffRow {
            left: left.map(line),
            right: right.map(line),
            kind,
            split_context: false,
        }
    }

    fn diff_with(rows: Vec<DiffRow>) -> crate::diff::FileDiff {
        let mut diff = crate::diff::diff_text(Some("x\n"), Some("x\n"));
        diff.rows = rows;
        diff
    }

    fn sec(key: &str, start: u32, end: u32) -> Decl {
        decl(DeclKind::Section, key, start, end)
    }

    use RowKind::{Added as A, Context as C, Modified as M, Removed as R};

    /// base: header 1-2, gone 3-4, stay 5-6. head: header 1-3, stay 4-5.
    fn fixture() -> (Vec<Decl>, Vec<Decl>) {
        (
            vec![sec("header", 1, 2), sec("gone", 3, 4), sec("stay", 5, 6)],
            vec![sec("header", 1, 3), sec("stay", 4, 5)],
        )
    }

    fn split(
        base: Option<&[Decl]>,
        head: Option<&[Decl]>,
        rows: Vec<DiffRow>,
    ) -> crate::diff::FileDiff {
        let mut diff = diff_with(rows);
        split_mismatched_pairs(base, head, &mut diff);
        diff
    }

    #[test]
    fn a_split_run_keeps_the_declaration_of_the_previous_row_together() {
        let (b, h) = fixture();
        // Context in the header, then a gone-heading ↔ header-line pair,
        // then the rest of the deleted section.
        let diff = split(
            Some(&b),
            Some(&h),
            vec![
                row(C, Some(1), Some(1)),
                row(C, Some(2), Some(2)),
                row(M, Some(3), Some(3)),
                row(R, Some(4), None),
                row(C, Some(5), Some(4)),
            ],
        );
        assert_eq!(
            shape(&diff.rows),
            [
                (C, Some(1), Some(1)),
                (C, Some(2), Some(2)),
                (A, None, Some(3)),
                (R, Some(3), None),
                (R, Some(4), None),
                (C, Some(5), Some(4)),
            ]
        );
    }

    #[test]
    fn consecutive_splits_keep_both_lists_in_order() {
        let (b, h) = fixture();
        let diff = split(
            Some(&b),
            Some(&h),
            vec![
                row(C, Some(2), Some(1)),
                row(M, Some(3), Some(2)),
                row(M, Some(4), Some(3)),
            ],
        );
        assert_eq!(
            shape(&diff.rows),
            [
                (C, Some(2), Some(1)),
                (A, None, Some(2)),
                (A, None, Some(3)),
                (R, Some(3), None),
                (R, Some(4), None),
            ]
        );
    }

    #[test]
    fn a_run_with_no_previous_row_or_no_continuation_puts_base_first() {
        // Start of the file: nothing precedes the run.
        let (b, h) = fixture();
        let diff = split(Some(&b), Some(&h), vec![row(M, Some(3), Some(1))]);
        assert_eq!(shape(&diff.rows), [(R, Some(3), None), (A, None, Some(1))]);
        // The previous row's declaration matches neither side's front.
        let b = vec![sec("other", 1, 1), sec("gone", 2, 3), sec("keep", 4, 4)];
        let h = vec![sec("other", 1, 1), sec("keep", 2, 4)];
        let diff = split(
            Some(&b),
            Some(&h),
            vec![row(C, Some(1), Some(1)), row(M, Some(2), Some(2))],
        );
        assert_eq!(
            shape(&diff.rows),
            [
                (C, Some(1), Some(1)),
                (R, Some(2), None),
                (A, None, Some(2))
            ]
        );
    }

    #[test]
    fn a_kept_modified_row_separates_runs_and_a_run_without_splits_is_untouched() {
        let (b, h) = fixture();
        let rows = vec![
            row(C, Some(1), Some(1)),
            // Added before Removed, no split in this run: order is kept.
            row(A, None, Some(2)),
            row(R, Some(2), None),
            // Same key on both sides (header): kept, ends the run.
            row(M, Some(2), Some(3)),
            row(C, Some(5), Some(4)),
        ];
        let diff = split(Some(&b), Some(&h), rows.clone());
        assert_eq!(diff.rows, rows);
    }

    #[test]
    fn a_split_run_after_a_kept_modified_row_is_reordered_on_its_own() {
        let (b, h) = fixture();
        let diff = split(
            Some(&b),
            Some(&h),
            vec![
                row(A, None, Some(1)),
                row(R, Some(1), None),
                row(M, Some(2), Some(2)),
                row(M, Some(3), Some(3)),
            ],
        );
        assert_eq!(
            shape(&diff.rows),
            [
                // The first run has no split, so it is as it came.
                (A, None, Some(1)),
                (R, Some(1), None),
                (M, Some(2), Some(2)),
                (A, None, Some(3)),
                (R, Some(3), None),
            ]
        );
    }

    #[test]
    fn a_side_outside_every_declaration_or_a_missing_outline_does_not_split() {
        // Base decls cover only lines 1-2; line 5 is outside them.
        let b = vec![sec("gone", 1, 2)];
        let h = vec![sec("header", 1, 3)];
        let rows = vec![row(M, Some(5), Some(1))];
        let diff = split(Some(&b), Some(&h), rows.clone());
        assert_eq!(diff.rows, rows);
        // Only one side has an outline: the other side's lines have no
        // declaration, so nothing can be judged.
        let rows = vec![row(M, Some(1), Some(1))];
        let diff = split(None, Some(&h), rows.clone());
        assert_eq!(diff.rows, rows);
        let diff = split(Some(&b), None, rows.clone());
        assert_eq!(diff.rows, rows);
    }

    #[test]
    fn a_heading_rename_pair_survives_a_split_elsewhere_in_the_file() {
        let base = "intro\n## Gone\nbody\n## Alpha\ntext a\n## Stay\nkeep\n";
        let head = "intro\nadd a\nadd b\n## Alpha beta\ntext a\n## Stay\nkeep\n";
        let (b, h) = (outline_of("a.md", base), outline_of("a.md", head));
        let mut diff = crate::diff::diff_text(Some(base), Some(head));
        let before = diff.rows.clone();
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_ne!(diff.rows, before, "nothing was split: {:?}", shape(&before));
        let entries = align(Some(&b), Some(&h), &diff.rows);
        let keys: Vec<&str> = entries.iter().map(|e| e.key.as_str()).collect();
        assert!(
            !keys.contains(&"h2:alpha"),
            "{keys:?} {:?}",
            shape(&diff.rows)
        );
        let renamed = entries
            .iter()
            .find(|e| e.key.contains("alpha-beta"))
            .unwrap();
        assert_eq!(renamed.status, DeclStatus::Modified);
        let gone = entries.iter().find(|e| e.key == "h2:gone").unwrap();
        assert_eq!(
            diff.rows[gone.segments[0].start]
                .left
                .as_ref()
                .map(|l| l.number),
            Some(2),
            "{:?}",
            shape(&diff.rows)
        );
    }

    #[test]
    fn when_both_fronts_continue_the_previous_declaration_base_goes_first() {
        let (b, h) = fixture();
        // Previous row is in the header (head side); the run's first
        // removed line is a header line too, and the split pair's head
        // line is a header line: both fronts continue.
        let diff = split(
            Some(&b),
            Some(&h),
            vec![
                row(C, Some(1), Some(1)),
                row(R, Some(2), None),
                row(M, Some(3), Some(2)),
            ],
        );
        assert_eq!(
            shape(&diff.rows),
            [
                (C, Some(1), Some(1)),
                (R, Some(2), None),
                (A, None, Some(2)),
                (R, Some(3), None),
            ]
        );
    }

    // ---- split_mismatched_pairs: Context pairs (#1498) ----

    /// `(key, status, segment count)` per unit after splitting `rows`.
    fn unit_segments(
        base: &str,
        head: &str,
    ) -> (crate::diff::FileDiff, Vec<(String, DeclStatus, usize)>) {
        let (b, h) = (outline_of("a.go", base), outline_of("a.go", head));
        let mut diff = crate::diff::diff_text(Some(base), Some(head));
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        let entries = align(Some(&b), Some(&h), &diff.rows);
        let out = entries
            .iter()
            .map(|e| (e.key.clone(), e.status, e.segments.len()))
            .collect();
        (diff, out)
    }

    #[test]
    fn context_pairs_across_a_moved_body_are_split_and_units_stay_whole() {
        // The old IdentityToken body moves into the new helper `get`.
        let base = "package p\n\nfunc IdentityToken(a string) (string, error) {\n\thost := m.Host\n\tclient := pick(m)\n\tq := query(a)\n\treq := build(host, q)\n\tres := client.Do(req)\n\tif res.bad {\n\t\treturn \"\", wrap(res)\n\t}\n\ttok := trim(res)\n\treturn tok, nil\n}\n";
        let head = "package p\n\nfunc IdentityToken(a string) (string, error) {\n\tq := query(a)\n\tbody, err := m.get(q)\n\tif err != nil {\n\t\treturn \"\", err\n\t}\n\ttok := trim(body)\n\treturn tok, nil\n}\n\nfunc (m M) get(q string) ([]byte, error) {\n\thost := m.Host\n\treq := build(host, q)\n\tres := httpClient(m).Do(req)\n\tif res.bad {\n\t\treturn nil, wrap(res)\n\t}\n\treturn res.body, nil\n}\n\nfunc httpClient(c *C) *C {\n\tif c == nil {\n\t\treturn &C{}\n\t}\n\treturn c\n}\n";
        let (diff, units) = unit_segments(base, head);
        assert!(
            units.iter().all(|(_, _, n)| *n == 1),
            "{units:?} {:?}",
            shape(&diff.rows)
        );
        assert_eq!(units.len(), 4, "{units:?}");
        // Each split Context row adds one removed and one added over the
        // counts before splitting.
        let before = crate::diff::diff_text(Some(base), Some(head));
        let split_context = diff.rows.iter().filter(|r| r.split_context).count() as u32 / 2;
        assert!(split_context > 0, "{:?}", shape(&diff.rows));
        assert_eq!(diff.added, before.added + split_context);
        assert_eq!(diff.removed, before.removed + split_context);
    }

    #[test]
    fn deleting_a_function_right_after_a_changed_one_keeps_both_units_whole() {
        let base = "package p\n\nfunc Foo() int {\n\tx := 1\n\treturn x\n}\n\nfunc Bar() int {\n\ty := 2\n\treturn y\n}\n";
        let head = "package p\n\nfunc Foo() int {\n\tx := 1\n\tz := 3\n\treturn x + z\n}\n";
        let (diff, units) = unit_segments(base, head);
        let find = |k: &str| {
            units
                .iter()
                .find(|u| u.0 == k)
                .unwrap_or_else(|| panic!("{k}: {units:?}"))
        };
        assert_eq!(find("func:Foo").2, 1, "{units:?} {:?}", shape(&diff.rows));
        assert_eq!(find("func:Bar").1, DeclStatus::Deleted, "{units:?}");
        assert_eq!(find("func:Bar").2, 1, "{units:?} {:?}", shape(&diff.rows));
    }

    #[test]
    fn a_function_deleted_before_a_changed_tail_keeps_its_own_unit() {
        let base = "package nest\n\nfunc Run() error {\n\tif err := step1(); err != nil {\n\t\treturn err\n\t}\n\treturn nil\n}\n\nfunc legacy() error {\n\tif err := oldStep(); err != nil {\n\t\treturn err\n\t}\n\treturn nil\n}\n";
        let head = "package nest\n\nfunc Run() error {\n\tif err := step1(); err != nil {\n\t\treturn err\n\t}\n\tif err := step2(); err != nil {\n\t\treturn err\n\t}\n\treturn nil\n}\n";
        let (diff, units) = unit_segments(base, head);
        let find = |k: &str| {
            units
                .iter()
                .find(|u| u.0 == k)
                .unwrap_or_else(|| panic!("{k}: {units:?}"))
        };
        assert_eq!(find("func:Run").2, 1, "{units:?} {:?}", shape(&diff.rows));
        assert_eq!(find("func:legacy").1, DeclStatus::Deleted);
        assert_eq!(
            find("func:legacy").2,
            1,
            "{units:?} {:?}",
            shape(&diff.rows)
        );
    }

    #[test]
    fn context_pairs_with_the_same_key_outside_a_declaration_or_both_one_sided_stay() {
        // Same key on both sides.
        let b = vec![sec("a", 1, 3)];
        let h = vec![sec("a", 1, 3)];
        let rows = vec![row(C, Some(1), Some(1)), row(C, Some(2), Some(2))];
        assert_eq!(split(Some(&b), Some(&h), rows.clone()).rows, rows);
        // A side outside every declaration: the outlines here are hand-built
        // with a gap at line 3 (a real outline has no gap), to test the rule
        // for a line no declaration covers.
        let b = vec![sec("a", 1, 2), sec("gone", 4, 5)];
        let h = vec![sec("a", 1, 2), sec("new", 4, 5)];
        let rows = vec![row(C, Some(3), Some(1))];
        assert_eq!(split(Some(&b), Some(&h), rows.clone()).rows, rows);
        // Both one-sided (rename): not split.
        let rows = vec![row(C, Some(4), Some(4))];
        let mut diff = diff_with(rows.clone());
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_eq!(diff.rows, rows);
        assert_eq!((diff.added, diff.removed), (0, 0));
    }

    #[test]
    fn a_split_context_pair_counts_as_one_removed_and_one_added() {
        let (b, h) = fixture();
        // base line 3 (gone) paired as unchanged with head line 1 (header, both sides).
        let diff = split(Some(&b), Some(&h), vec![row(C, Some(3), Some(1))]);
        assert_eq!(shape(&diff.rows), [(R, Some(3), None), (A, None, Some(1))]);
        assert_eq!((diff.added, diff.removed), (1, 1));
    }

    #[test]
    fn tmp_cross() {
        let base = "package p\n\nfunc Gone() int {\n\tx := 1\n\treturn x\n}\n\nfunc Foo() int {\n\tx := 1\n\treturn x\n}\n";
        let head = "package p\n\nfunc Foo() int {\n\tx := 1\n\treturn x\n}\n";
        let (diff, units) = unit_segments(base, head);
        eprintln!("CROSS {units:?} {:?}", shape(&diff.rows));
        let _ = diff;
    }

    #[test]
    fn a_split_context_pair_does_not_make_an_unchanged_unit_modified() {
        // base: a 1-2, gone 3. head: a 1-2. Base line 3 (gone) is paired as
        // unchanged with head line 2 (a), which splits.
        let b = vec![sec("a", 1, 2), sec("gone", 3, 3)];
        let h = vec![sec("a", 1, 2)];
        let diff = split(
            Some(&b),
            Some(&h),
            vec![row(C, Some(1), Some(1)), row(C, Some(3), Some(2))],
        );
        assert_eq!(diff.rows.iter().filter(|r| r.split_context).count(), 2);
        let entries = align(Some(&b), Some(&h), &diff.rows);
        let a = entries.iter().find(|e| e.key == "a").unwrap();
        assert_eq!(a.status, DeclStatus::Unchanged);
        // A Modified row split the same way still counts as a change.
        let diff = split(
            Some(&b),
            Some(&h),
            vec![row(C, Some(1), Some(1)), row(M, Some(3), Some(2))],
        );
        assert!(diff.rows.iter().all(|r| !r.split_context));
        let entries = align(Some(&b), Some(&h), &diff.rows);
        let a = entries.iter().find(|e| e.key == "a").unwrap();
        assert_eq!(a.status, DeclStatus::Modified);
    }

    #[test]
    fn a_renamed_markdown_heading_keeps_its_context_pair_unsplit() {
        // Both headings exist on one side only (a rename), so the Context
        // pair of their body lines is not split.
        let base = "# T\n\n## Alpha\ntext a\n\n## Stay\nkeep\n";
        let head = "# T\n\n## Beta\ntext a\n\n## Stay\nkeep\n";
        let (b, h) = (outline_of("a.md", base), outline_of("a.md", head));
        let mut diff = crate::diff::diff_text(Some(base), Some(head));
        let before = diff.rows.clone();
        split_mismatched_pairs(Some(&b), Some(&h), &mut diff);
        assert_eq!(diff.rows, before, "{:?}", shape(&before));
        assert!(diff.rows.iter().all(|r| !r.split_context));
    }
}
