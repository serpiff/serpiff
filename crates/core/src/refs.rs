//! Turning a position (from an LSP request or response) into a rich
//! declaration reference, and reading a worktree file safely for the
//! `source` peek API. See docs/design.md §8, "`DeclRef`（`core::refs`）".
//!
//! This module is the only place `serpiff_lsp` types ([`serpiff_lsp::Location`])
//! meet [`crate::session::SessionService`] and [`serpiff_lang::outline`]:
//! [`resolve`] reads whatever file a [`serpiff_lsp::Location`] points at
//! straight from the worktree (the same file gopls itself reads — serpiff
//! never sends `textDocument/didOpen`, see `crates/lsp`'s docs), finds the
//! declaration unit covering it via [`serpiff_lang::outline`], and — if
//! that file is part of the session's current diff — joins in its
//! Viewed/status state exactly as [`crate::session::SessionService::file_diff`]
//! would show it in the diff view. A hover/definition/call-hierarchy result
//! about a declaration should look and behave the same whether the
//! reviewer got there by scrolling the diff or by jumping through gopls.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::decls::{DeclKind, DeclStatus};
use crate::diff::{FileDiff, split_lines};
use crate::error::{Error, Result};
use crate::git::Sha;
use crate::lsp::CharRange;
use crate::model::SessionId;
use crate::session::SessionService;

/// A resolved reference to a declaration (or, failing that, just a line) at
/// some location: the result of turning a [`serpiff_lsp::Location`] (from
/// gopls, via `hover`/`definition`/`outgoing_calls`) into something a
/// reviewer-facing API can show, joined with this session's diff/Viewed
/// state when the location falls inside it.
///
/// `key`/`name`/`kind` are `None` together, never individually: either
/// [`serpiff_lang::outline`] found a declaration covering the location (all
/// three `Some`), or it didn't (all three `None`, e.g. a non-Go file, a
/// parse error, or a location outside the repository entirely) — see
/// [`resolve`].
///
/// The outline behind `key`/`name`/`kind`/`start_line`/`end_line` is
/// computed from the worktree's *current* bytes on disk, not from a stored
/// blob at the session's recorded `head_sha` — for a managed worktree the
/// two agree except in a brief window around a push-follow restart, but
/// for an `external`/stale worktree (see `WorktreeStatus`) they can differ
/// for as long as the reviewer leaves it that way. That mismatch is also
/// why `status`/`viewed`/`changed_since_viewed` can legitimately come back
/// `None` for a declaration `key` that genuinely exists in the diff: those
/// three are joined in from [`crate::session::SessionService::file_diff`]
/// by matching `key` against what *it* (re-)computes from the stored head,
/// which won't have an entry for a key the on-disk outline just made up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeclRef {
    /// The location's file: worktree-relative when [`DeclRef::in_repo`],
    /// else an absolute path (GOROOT, the module cache, ...) — same
    /// convention as [`serpiff_lsp::Location::path`].
    pub path: String,
    /// The covering declaration's stable key (see
    /// [`serpiff_lang::Decl::key`]), or `None` if there isn't one (see the
    /// struct doc).
    pub key: Option<String>,
    /// The covering declaration's human-readable name — see
    /// [`DeclRef::narrowed`] for the one case this ISN'T the covering
    /// declaration's own name.
    pub name: Option<String>,
    /// The covering declaration's kind. Even when [`DeclRef::narrowed`] is
    /// `true`, this is still the COVERING declaration's own kind, never the
    /// narrowed callee's (the language server's responses this crate reads
    /// don't carry one) — a caller that formats `(kind, name)` together
    /// (`declLabel` in the web) must check `narrowed` first and skip that
    /// pairing when it's `true`, since the two would then describe
    /// different things.
    pub kind: Option<DeclKind>,
    /// First line of the covering declaration, 1-based — or, when
    /// [`DeclRef::narrowed`] is `true` AND a narrower range was found (the
    /// language server's fuller range, or tree-sitter's `member_span`), the
    /// NARROWED member's own first line instead (see `narrowed`'s own doc). When
    /// `key` is `None`, this is just the location's own line (a
    /// single-line span: `start_line == end_line`).
    pub start_line: u32,
    /// Last line of the covering declaration, 1-based, inclusive — or the
    /// narrowed member's own last line. See `start_line`/`narrowed`. When
    /// the position is on a type's own name ([`DeclRef::is_definition_site`]),
    /// it is extended past the head unit to the end of the whole type
    /// declaration (docs/design.md §10, "型の宣言へのピーク", Issue #952).
    pub end_line: u32,
    /// Whether `path` is inside this session's worktree at all (`false`
    /// for GOROOT, a module-cache dependency, or anything else gopls
    /// resolved outside `root` — see [`serpiff_lsp::Location`]'s doc
    /// comment). No file is read and every other field beyond `path` is a
    /// line/`None` placeholder when this is `false`.
    pub in_repo: bool,
    /// Whether `path` is one of this session's currently changed files
    /// (merge-base to head) — the same check
    /// [`crate::session::SessionService::list_files`] uses. Always `false`
    /// when `in_repo` is `false`.
    pub in_diff: bool,
    /// This declaration's status in the diff, when `in_diff` and `key` are
    /// both present. `None` otherwise (including: `in_diff` but `key` is
    /// `None` — a location outside any declaration in a changed file has
    /// no declaration-level status of its own to report).
    pub status: Option<DeclStatus>,
    /// This declaration's persisted Viewed state, under the same condition
    /// as `status`.
    pub viewed: Option<bool>,
    /// This declaration's persisted `changed_since_viewed` state, under the
    /// same condition as `status`.
    pub changed_since_viewed: Option<bool>,
    /// Whether the position this ref was resolved *from* falls inside the
    /// covering declaration's own name (its [`serpiff_lang::Decl::name_span`]),
    /// not merely somewhere in its body. Always `false` when `key` is
    /// `None` (no declaration, hence no name span to be inside).
    ///
    /// For [`resolve`]/[`resolve_many`] over a `definition` target (a
    /// gopls/tsc-returned [`serpiff_lsp::Location`]) that position is the
    /// location's own start — which for a well-behaved
    /// `textDocument/definition` usually *is* the declaration's name, so
    /// this is typically `true` there. For [`resolve_at_line`] the position
    /// is whatever the caller passed in directly — the hover route's own
    /// request position, which is the one case this field originally
    /// existed for: telling apart a hover on a declaration's own name
    /// (nothing new to show — the signature is already on screen) from a
    /// hover on, say, a recursive call to that same name inside the
    /// declaration's body.
    ///
    /// `false` means the resolved position is NESTED inside a bigger
    /// declaration unit `serpiff_lang` doesn't split any further (a
    /// `.d.ts` `namespace`'s members, an interface method, a struct field,
    /// an inner function, ... — see [`DeclRef::narrowed`]'s own doc for
    /// what a `false` here can then trigger). The `calls` route's own
    /// `CallRef` (docs/design.md §12, Issue #40 stage 3) relies on this
    /// deliberately: it resolves each callee from its OWN name
    /// (`serpiff_lsp::CallTarget::selection`), so `false` there means the
    /// callee is nested — see [`DeclRef::resolved_line`]/[`DeclRef::resolved_char`].
    pub is_definition_site: bool,
    /// The covering declaration's own name span (see docs/design.md §4,
    /// "name_span") — `None` when there's no covering declaration at all (`key` is also
    /// `None` then), and ALSO `None` for a declaration that has no name of
    /// its own to point at even though it does have a `key`: the header
    /// unit, or an empty grouped `type ()`/`const ()`/`var ()` (see
    /// [`serpiff_lang::Decl::name_span`]'s own doc) — so this is `Some`
    /// only when the covering [`serpiff_lang::Decl`] itself has a
    /// `name_span`, a strictly narrower condition than "`key` is `Some`".
    /// The Calls tab queries `callHierarchy` at `(path, name_span.line,
    /// name_span.start_char)` for an ORDINARY node — see
    /// [`DeclRef::resolved_line`]/[`DeclRef::resolved_char`] below for why a
    /// callee nested inside a bigger declaration unit must NOT use this
    /// field for that same purpose.
    pub name_span: Option<serpiff_lang::NameSpan>,
    /// The receiver's type as written, for a Go method only (see
    /// [`serpiff_lang::Decl::receiver`]); `None` otherwise, and left out of
    /// the JSON then. `None` as well when `narrowed` (then `name` describes the resolved
    /// position's own identity, not the declaration's).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receiver: Option<String>,
    /// The 1-based line / 0-based `char` index (this crate's own
    /// convention, never UTF-16) that [`resolve`]/[`resolve_many`]/
    /// [`resolve_at_line`] actually resolved this `DeclRef` FROM.
    /// `resolved_line` is always meaningful, `in_repo` or not (for an
    /// out-of-repo location it's simply that location's own line, same
    /// convention [`DeclRef::start_line`]/[`DeclRef::end_line`] already
    /// follow); `resolved_char` is meaningless (`0`) when `in_repo` is
    /// `false` — no file was read to convert it against. For most callers
    /// this pair is redundant with
    /// `name_span`/`is_definition_site` (a `hover`/`definition` request
    /// position, or a `calls` root, is already ON the declaration's own
    /// name in the overwhelming case) — it earns its keep for the `calls`
    /// route's own `CallRef` (`crates/server/src/routes/lsp.rs`), one per
    /// language's `outgoingCalls` response entry, docs/design.md §12
    /// (Issue #40 stage 3, "入れ子になった呼び出し先"): resolving a callee
    /// from its OWN name (`serpiff_lsp::CallTarget::selection`, not
    /// `location`'s full declaration range) can land inside a declaration
    /// unit `serpiff_lang` doesn't split any further than that (a `.d.ts`
    /// `namespace`'s members, say) — `name_span` then names the ENCLOSING
    /// unit's own name (`React`), not the callee's (`useRef`), so a caller
    /// that needs to query the language server FURTHER from the callee's
    /// own position (not the covering declaration's name) reads this pair
    /// instead. See [`DeclRef::is_definition_site`] for exactly when the
    /// two diverge.
    pub resolved_line: u32,
    pub resolved_char: usize,
    /// Whether `name` (and possibly `start_line`/`end_line`) were
    /// overridden away from the covering declaration's own, to describe the
    /// resolved position's OWN identity instead (docs/design.md §12, Issue
    /// #40 stage 3, review fixes r1/r2/r3, 2026-09-27; Issue #319) — set by
    /// [`decl_ref_from_bytes`] whenever the position is nested (`key.is_some()
    /// && !is_definition_site`) AND either a `calls` callee (its
    /// `target_range` is always `Some`, via `CallTarget.location`), or a
    /// distinguishable fuller range (a tsc `LocationLink`'s `target_range`),
    /// or a member declaration found by `serpiff_lang::member_span` (Go /
    /// Java / C# / Kotlin / Swift, for a plain `Location`) was available for it.
    /// Always
    /// `false` for an ordinary (non-nested) `DeclRef`, for one resolved via
    /// [`resolve_at_line`] (hover's own request position, a `calls` root —
    /// neither is ever "nested" relative to itself), and for one outside
    /// the repository (`in_repo: false`, no file read at all).
    ///
    /// Exists because `key.is_some() && !is_definition_site` ALONE is a
    /// much weaker signal than it looks: an ordinary `hover`/`definition`
    /// target that simply isn't ON the covering declaration's own name
    /// (a function parameter, a local variable, a field in a language
    /// `serpiff_lang::member_span` doesn't cover, ...) is *also*
    /// `is_definition_site: false` with a real `key` — but there `name`
    /// still correctly names the ENCLOSING declaration, and must NOT be
    /// read as if it named the clicked position itself. `narrowed` is the
    /// one place that distinction gets recorded.
    ///
    /// It is set when the language server sent a `target_range` differing
    /// from the selection (tsc), for any `calls` callee whose
    /// `target_range` is `Some` (name overwritten, even when no narrower
    /// lines are found), and, for a location without a `target_range`
    /// (gopls / jdtls / Roslyn / kotlin-lsp / sourcekit-lsp `definition`), when
    /// `serpiff_lang::member_span` finds a member declaration narrower than
    /// the covering unit (Issue #319: a Go struct field now gets
    /// `narrowed: true`, the field's name and its own line; a Go local
    /// `x := 1` or a parameter stays `false`). `start_line`/`end_line` are
    /// narrowed only when a narrower range was actually found (from the
    /// server or from tree-sitter); a gopls interface method reached via
    /// `calls` whose range can't be found keeps the enclosing unit's lines
    /// with the callee's `name`.
    pub narrowed: bool,
    /// The head unit's own last line, only when `end_line` was extended to
    /// the end of a whole type declaration (docs/design.md §10, "型の宣言への
    /// ピーク", Issue #952): `Some(end_line before the extension)`. `None`
    /// otherwise. `start_line..head_end_line.unwrap_or(end_line)` is the
    /// range of the unit itself; the web's "already inside this declaration"
    /// test uses that, so a Ctrl+click on a type's name from inside one of
    /// its methods still opens the type's card.
    pub head_end_line: Option<u32>,
}

/// One outgoing call target: the callee's declaration plus the bare name
/// gopls reported for it (`callHierarchy/outgoingCalls`'s `to.name`) —
/// kept alongside `decl.name` rather than folded into it, since it's always
/// present straight from gopls even when `decl.key`/`decl.name` are `None`
/// (a callee outside any declaration `lang::outline` recognizes, or in a
/// non-Go/unparseable file).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CallRef {
    /// The callee's resolved declaration reference.
    pub decl: DeclRef,
    /// The callee's name, from gopls.
    pub name: String,
    /// Where THIS call is actually made, in the CALLER's own file (see
    /// docs/design.md §12, "実際の呼び出し行") —
    /// [`serpiff_lsp::CallTarget::from_ranges`] converted to the
    /// frontend's `char`-counted coordinates, source order. Never empty
    /// (gopls always returns at least one call site per outgoing call):
    /// `[0]` is what the Calls tab anchors a peek at when a reader
    /// clicks an out-of-diff node.
    pub from_ranges: Vec<CharRange>,
}

/// Which diff a [`DeclRef`]'s `in_diff` / `status` / Viewed state come from
/// (docs/design.md §28 "LSP"): the session's own (`Head`), or one commit of
/// the Commits view (`Commit(sha)`, a full sha already checked against the
/// session's commit list). For `Commit`, `in_diff` / `status` come from the
/// commit's diff against its first parent and `viewed` /
/// `changed_since_viewed` stay `None` (a commit carries no review state);
/// the `worktree` passed alongside is the commit's own worktree.
///
/// A Develop worktree's snapshot (docs/design.md §69) is also a `Commit`:
/// `commit` is the snapshot's tree and `base` its left side (from
/// [`SessionService::check_snapshot`]); the `worktree` is the session's own
/// and the diff, being tree-ish on both ends, is read the same way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefScope<'a> {
    Head,
    /// `commit` and the revision its diff's left side reads from (its first
    /// parent, or the empty tree for a root commit), as returned by
    /// [`SessionService::check_commit`] — already checked against the
    /// session's commit list, so nothing here lists commits again.
    Commit {
        commit: &'a Sha,
        base: &'a Sha,
    },
}

/// Resolves `location` (typically a [`serpiff_lsp::LspServer::definition`]
/// result, or the position underlying a `hover`/`outgoing_calls` request)
/// against `session`'s worktree (`worktree`, the same root the session's
/// [`serpiff_lsp::LspServer`] was started against) into a [`DeclRef`].
///
/// A thin wrapper over [`resolve_many`] for the common single-location
/// case; see that function's doc for what actually happens, and for why a
/// route resolving *several* locations from one LSP response (`definition`'s
/// targets, `calls`'s `from` plus every `to`) should call it directly
/// instead of this in a loop.
pub fn resolve(
    service: &SessionService,
    session: SessionId,
    scope: RefScope,
    worktree: &Path,
    location: &serpiff_lsp::Location,
) -> Result<DeclRef> {
    let mut resolved = resolve_many(
        service,
        session,
        scope,
        worktree,
        std::slice::from_ref(location),
    )?;
    Ok(resolved.remove(0))
}

/// Resolves every location in `locations` (all from one LSP response)
/// against the same session/worktree in a single pass — cheaper than
/// calling [`resolve`] once per location, in two ways:
///
/// 1. Whether a path is part of `session`'s current diff is decided from
///    one [`crate::git::Repo::diff_name_status`] call shared by the whole
///    batch (`diff_paths`, below), not re-derived per location. Since most
///    `definition`/`outgoing_calls` targets land *outside* the diff (a
///    callee in an unrelated, unchanged file is the common case, not the
///    exception), this alone means [`crate::session::SessionService::file_diff`]
///    — itself several git subprocesses plus a SQLite query — is never
///    even called for them.
/// 2. For a path that *is* in the diff, `file_diff` is still the one doing
///    the actual work (reading blobs, diffing, joining `DeclState`) and is
///    memoized per distinct path for the rest of this call: ten locations
///    landing in the same file cost one `file_diff` call, not ten.
///    (`file_diff` still re-derives its own change list internally for
///    whichever paths it *is* called for, duplicating a little of what
///    `diff_paths` already did — sharing that too would need a
///    lower-level entry point on [`SessionService`] than exists today, and
///    isn't worth adding just for this.)
///
/// A location outside the worktree (`location.path` absolute — see
/// [`serpiff_lsp::Location`]'s doc comment) is resolved without reading
/// any file or touching `diff_paths`/`file_diff` at all: `in_repo: false`,
/// `key`/`name`/`kind`/`in_diff`/`status`/`viewed`/`changed_since_viewed`
/// all `None`/`false`, `start_line == end_line == location`'s own
/// (1-based) line.
///
/// Otherwise, reads the location's `path` from `worktree` (rejecting one
/// that tries to escape it, or that doesn't exist — see
/// [`resolve_worktree_path`], whose [`Error::PathNotFound`] this
/// propagates unchanged for the latter: this can genuinely happen, not
/// just from a hostile path, if the worktree gets re-checked-out — a
/// push-follow restart — in the window between gopls answering and this
/// running), runs [`serpiff_lang::outline`] on it to find the declaration
/// covering `location.range.start`'s line (`None` for all three of
/// `key`/`name`/`kind` if the file isn't Go, fails to parse, or the line
/// falls in a gap `outline` doesn't cover — which, per `serpiff_lang`'s
/// "gap-free partition" contract, should only really happen for the first
/// two), and, per the diff-membership check above, joins in that
/// declaration's `status`/`viewed`/`changed_since_viewed`.
pub fn resolve_many(
    service: &SessionService,
    session: SessionId,
    scope: RefScope,
    worktree: &Path,
    locations: &[serpiff_lsp::Location],
) -> Result<Vec<DeclRef>> {
    Resolver::new(service, session, scope).resolve_many(worktree, locations)
}

/// [`resolve_many`] and [`resolve_at_line`] over one shared state: the
/// session's (or the commit's) changed-file list is made once, on first
/// need, and each file's diff is made once — for a route that resolves its
/// request position and then the targets of the language server's answer
/// (`calls`, `callers`). The list is not made at all while every location
/// is outside the worktree (absolute — GOROOT, the module cache, ...),
/// which keeps a lone out-of-repo `resolve` free of git subprocesses.
pub struct Resolver<'a> {
    service: &'a SessionService,
    session: SessionId,
    scratch: DiffScratch<'a>,
}

impl<'a> Resolver<'a> {
    pub fn new(service: &'a SessionService, session: SessionId, scope: RefScope<'a>) -> Self {
        Resolver {
            service,
            session,
            scratch: DiffScratch {
                scope,
                paths: None,
                cache: HashMap::new(),
            },
        }
    }

    /// See the free function [`resolve_many`].
    pub fn resolve_many(
        &mut self,
        worktree: &Path,
        locations: &[serpiff_lsp::Location],
    ) -> Result<Vec<DeclRef>> {
        self.resolve_each(worktree, locations, |_| true)
    }

    /// [`Resolver::resolve_many`] where `extend_type[i]` says whether
    /// `locations[i]` may extend to the whole type declaration when it is on
    /// a type's name (docs/design.md §10, "型の宣言へのピーク"). A row that
    /// is a split "unit holding a use" (Usages / Callers) passes `false`:
    /// it shows its own unit, and the use marks sit in the head only.
    /// `extend_type` must be as long as `locations`.
    pub fn resolve_many_with(
        &mut self,
        worktree: &Path,
        locations: &[serpiff_lsp::Location],
        extend_type: &[bool],
    ) -> Result<Vec<DeclRef>> {
        assert_eq!(locations.len(), extend_type.len());
        self.resolve_each(worktree, locations, |i| extend_type[i])
    }

    fn resolve_each(
        &mut self,
        worktree: &Path,
        locations: &[serpiff_lsp::Location],
        extend_type: impl Fn(usize) -> bool,
    ) -> Result<Vec<DeclRef>> {
        locations
            .iter()
            .enumerate()
            .map(|(i, location)| {
                resolve_one(
                    self.service,
                    self.session,
                    worktree,
                    location,
                    extend_type(i),
                    &mut self.scratch,
                )
            })
            .collect()
    }

    /// See the free function [`resolve_at_line`].
    pub fn resolve_at_line(
        &mut self,
        path: &str,
        bytes: &[u8],
        line: u32,
        character: usize,
    ) -> Result<DeclRef> {
        decl_ref_from_bytes(
            self.service,
            self.session,
            path.to_string(),
            bytes,
            ResolvedPosition {
                line,
                character,
                // Never narrowed: the caller's own request position (hover's
                // own identifier, a `calls` root) is never "nested" relative
                // to itself — see [`DeclRef::narrowed`]'s own doc.
                narrow: None,
                // The request position / Usages and Callers root: extended.
                extend_type: true,
            },
            &mut self.scratch,
        )
    }
}

/// The diff-membership set (made on first need) and per-path memoized
/// [`FileDiff`] cache [`resolve_one`]/[`decl_ref_from_bytes`] share for one
/// [`Resolver`] — bundled into one value (rather than parameters threaded
/// through every call in this module) to keep [`decl_ref_from_bytes`] under
/// clippy's argument-count lint.
struct DiffScratch<'a> {
    scope: RefScope<'a>,
    paths: Option<HashSet<String>>,
    cache: HashMap<String, FileDiff>,
}

impl DiffScratch<'_> {
    fn contains(
        &mut self,
        service: &SessionService,
        session: SessionId,
        path: &str,
    ) -> Result<bool> {
        if self.paths.is_none() {
            self.paths = Some(diff_paths(service, session, self.scope)?);
        }
        Ok(self
            .paths
            .as_ref()
            .is_some_and(|paths| paths.contains(path)))
    }
}

/// Resolves the declaration at `path`/`line` (1-based) using `bytes` the
/// caller has already read off disk — for a route that just read this
/// exact file for another reason (typically
/// [`crate::lsp::resolve_request_position`], for the very request position
/// a `hover`/`calls` route uses to talk to gopls in the first place) and
/// would otherwise have [`resolve`] read it a second time just to resolve
/// that same position's own declaration.
///
/// `path` must already be worktree-relative and safe (the request's own
/// `path`, as validated by [`crate::lsp::resolve_request_position`]/
/// [`crate::refs::resolve_worktree_path`], always is) — there is no
/// absolute-path/outside-the-repository case here, unlike [`resolve`]:
/// that only ever arises from a *response* location gopls handed back, not
/// from the request's own position, which is why this takes `path`/`bytes`
/// directly instead of a [`serpiff_lsp::Location`].
///
/// `character` is a 0-based `char` index (this API's own convention, per
/// docs/design.md §8 "座標"'s "フロントに UTF-16 を意識させない" — never UTF-16), used
/// only for [`DeclRef::is_definition_site`]: whether `(line, character)`
/// itself lands on the covering declaration's name.
pub fn resolve_at_line(
    service: &SessionService,
    session: SessionId,
    scope: RefScope,
    path: &str,
    bytes: &[u8],
    line: u32,
    character: usize,
) -> Result<DeclRef> {
    Resolver::new(service, session, scope).resolve_at_line(path, bytes, line, character)
}

/// The declaration units of `bytes` (the file `rel_path`) via
/// [`serpiff_lang::outline`] — `None` for a language `serpiff_lang` doesn't
/// outline or a file that fails to parse. For the `callers` route, which
/// names the unit around each call site when the language server reports the
/// caller as a whole file (docs/design.md §12 "呼び出し元（incoming、Issue
/// #55）"); one outline per file, then [`decl_unit_in`] per position.
pub fn decl_units(rel_path: &str, bytes: &[u8]) -> Option<Vec<serpiff_lang::Decl>> {
    match serpiff_lang::outline(rel_path, bytes) {
        serpiff_lang::Outline::Decls(decls) => Some(decls),
        serpiff_lang::Outline::Unsupported | serpiff_lang::Outline::ParseError => None,
    }
}

/// The unit of `decls` ([`decl_units`]) covering 1-based `line`.
pub fn decl_unit_in(decls: &[serpiff_lang::Decl], line: u32) -> Option<&serpiff_lang::Decl> {
    decl_containing_line(decls, line)
}

/// The paths changed between `base` and `head` in `session`'s repository: one
/// `git diff --name-status`. For the call marks' `file_not_in_diff` check
/// (docs/design.md §72), which is made for the shas its cache is keyed by, not
/// for whatever the session's record says by the time this runs.
pub fn session_diff_paths(
    service: &SessionService,
    session: SessionId,
    base: &crate::git::Sha,
    head: &crate::git::Sha,
) -> Result<HashSet<String>> {
    let record = service
        .store()
        .get_session(session)?
        .ok_or(Error::NotFound("session", session.0))?;
    let repo = service
        .store()
        .get_repo(record.repo_id)?
        .ok_or(Error::NotFound("repo", record.repo_id.0))?;
    let git_repo = crate::session::open_registered_clone(&repo.path)?;
    let changes = git_repo.diff_name_status(base, head)?;
    Ok(changes.into_iter().map(|c| c.path).collect())
}

/// The set of paths currently in `session`'s diff (merge-base to head;
/// head-side path, or the base-side path for a deleted file) — one
/// `git diff --name-status` call ([`Repo::diff_name_status`]), computed
/// once and shared by every location [`resolve_many`] resolves in the same
/// call. See [`resolve_many`]'s own doc for why this exists separately
/// from [`crate::session::SessionService::file_diff`] (which computes the
/// same list internally, but only after already committing to reading and
/// diffing one specific file).
fn diff_paths(
    service: &SessionService,
    session: SessionId,
    scope: RefScope,
) -> Result<HashSet<String>> {
    if let RefScope::Commit { commit, base } = scope {
        return service.commit_changed_paths(session, commit, base);
    }
    let record = service
        .store()
        .get_session(session)?
        .ok_or(Error::NotFound("session", session.0))?;
    let repo = service
        .store()
        .get_repo(record.repo_id)?
        .ok_or(Error::NotFound("repo", record.repo_id.0))?;
    let git_repo = crate::session::open_registered_clone(&repo.path)?;
    let changes = git_repo.diff_name_status(&record.merge_base_sha, &record.head_sha)?;
    Ok(changes.into_iter().map(|c| c.path).collect())
}

/// One location's worth of [`resolve_many`]'s work: reads its file (unless
/// it's outside the worktree entirely) and delegates the rest to
/// [`decl_ref_from_bytes`].
fn resolve_one(
    service: &SessionService,
    session: SessionId,
    worktree: &Path,
    location: &serpiff_lsp::Location,
    extend_type: bool,
    scratch: &mut DiffScratch,
) -> Result<DeclRef> {
    if location.path.is_absolute() {
        let line = location.range.start.line + 1;
        return Ok(DeclRef {
            path: location.path.to_string_lossy().into_owned(),
            key: None,
            name: None,
            kind: None,
            start_line: line,
            end_line: line,
            in_repo: false,
            in_diff: false,
            status: None,
            viewed: None,
            changed_since_viewed: None,
            is_definition_site: false,
            name_span: None,
            receiver: None,
            // No file was read (nothing to convert `character` against) —
            // `resolved_char` is meaningless here, `0` per this field's own
            // doc. `resolved_line` is still `line`: harmless (never actually
            // read for an out-of-repo `DeclRef`, since `calls`' children only
            // ever query `in_repo` nodes — `web/src/lib/callsTree.ts`'s
            // `shownCalls` drops the rest before they'd reach it).
            resolved_line: line,
            resolved_char: 0,
            // No file was read, hence nothing to narrow — see this field's
            // own doc.
            narrowed: false,
            head_end_line: None,
        });
    }

    let rel_path = location.path.to_string_lossy().into_owned();
    let abs_path = resolve_worktree_path(worktree, &rel_path)?;
    let bytes = match std::fs::read(&abs_path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(Error::PathNotFound(abs_path));
        }
        Err(e) => return Err(Error::Io(e)),
    };

    let line = location.range.start.line + 1;
    // `location.range.start.character` is UTF-16 (it came straight from
    // gopls); [`decl_ref_from_bytes`] needs this crate's own `char`-index
    // convention, same as every other position in `serpiff-core`.
    let character = char_index_for_position(&bytes, line, location.range.start);
    decl_ref_from_bytes(
        service,
        session,
        rel_path,
        &bytes,
        ResolvedPosition {
            line,
            character,
            // `location.range` is always THIS location's own "selection"
            // (the exact identifier a `calls` callee or a `definition`
            // target was resolved from — see `serpiff_lsp::Location`'s own
            // doc and `CallTarget`'s); `location.target_range` is `Some`
            // only when the caller/language server also supplied a fuller
            // range for the SAME location (a `calls` callee always does; a
            // `definition`/hover target does only for a tsc `LocationLink`
            // — see `convert::normalize_definition`). See
            // [`DeclRef::narrowed`]'s own doc for what `decl_ref_from_bytes`
            // does with this.
            narrow: Some(NarrowSource {
                selection: location.range,
                target_range: location.target_range,
            }),
            extend_type,
        },
        scratch,
    )
}

/// Converts `pos`'s UTF-16 `character` (as gopls reports it, e.g.
/// [`serpiff_lsp::Location::range`]'s start) to this crate's `char`-index
/// convention, using `bytes`' own text for the line `pos` points at — the
/// same conversion [`crate::lsp::char_range_from_text`] does for a hover
/// *response* range, needed here for a resolved *location* instead.
///
/// Falls back to `pos.character` itself if `bytes` isn't valid UTF-8 or the
/// line doesn't exist: [`serpiff_lang::outline`] already turns either case
/// into [`serpiff_lang::Outline::ParseError`]/`Unsupported` (no declaration,
/// hence no name span), so the exact fallback value is never actually
/// compared against anything — only its being *some* usable `usize` matters.
fn char_index_for_position(bytes: &[u8], line: u32, pos: serpiff_lsp::Position) -> usize {
    match std::str::from_utf8(bytes)
        .ok()
        .and_then(|text| line_text(text, line))
    {
        Some(line_text) => serpiff_lsp::char_index_from_position(pos, line_text),
        None => pos.character as usize,
    }
}

/// What a resolved LOCATION brings for [`DeclRef::narrowed`]'s narrowing
/// (docs/design.md §12, Issue #40 stage 3, review fixes r1/r2/r3,
/// 2026-09-27) — see [`ResolvedPosition::narrow`]'s own doc for how
/// [`resolve_one`] builds one, and [`decl_ref_from_bytes`] for how it's
/// used.
struct NarrowSource {
    /// The exact identifier this location was resolved from (a `calls`
    /// callee's `CallTarget::selection`; a `definition`/hover target's own
    /// range, gopls or tsc alike). Always present — this is just
    /// `serpiff_lsp::Location::range`, which every location has.
    selection: serpiff_lsp::Range,
    /// A fuller range for the SAME location, when the language server (or,
    /// for a `calls` callee, `CallTarget::location`) supplied one — `None`
    /// for a plain `Location` (gopls / jdtls / Roslyn / kotlin-lsp / sourcekit-lsp
    /// `definition` send only the identifier), `Some` for a tsc
    /// `LocationLink`'s `target_range` or any `calls` callee (it may equal
    /// `selection`, as with gopls and sourcekit-lsp). `None` and "equal to
    /// `selection`" both mean the server gave no fuller range, and
    /// [`decl_ref_from_bytes`] then asks `serpiff_lang::member_span`
    /// (Issue #319).
    target_range: Option<serpiff_lsp::Range>,
}

/// The position [`decl_ref_from_bytes`] resolves from, in this crate's own
/// (never UTF-16) coordinates, plus whatever [`NarrowSource`]
/// [`resolve_one`] built for it (`None` from [`resolve_at_line`], whose
/// caller-supplied position is never "nested" relative to itself — see
/// [`DeclRef::narrowed`]'s own doc). Bundled into one value (rather than
/// three separate parameters) to keep [`decl_ref_from_bytes`] under
/// clippy's argument-count lint — same reasoning as [`DiffScratch`].
struct ResolvedPosition {
    line: u32,
    character: usize,
    narrow: Option<NarrowSource>,
    /// Whether a position on a type's own name may extend `end_line` to the
    /// whole type declaration (docs/design.md §10, "型の宣言へのピーク",
    /// #952). `false` for the rows of Usages / Callers that are a split
    /// "unit holding the use" (the unit's own range is what they show).
    extend_type: bool,
}

/// Extracts the exact text `range` spans in `bytes`' text — both endpoints
/// UTF-16, always on the SAME line (an identifier's own selection range
/// never spans lines). Used to recover a NESTED position's own name
/// straight from the source (docs/design.md §12, review fix r1): unlike a
/// `calls` callee (whose name comes straight from the language server's own
/// `to.name`), a `definition`/hover target has no such field on the wire, so
/// the identifier's own text has to be read out of the exact position the
/// language server pointed at instead.
///
/// `None` if `bytes` isn't valid UTF-8, the line doesn't exist, or the
/// range is empty/inverted — [`serpiff_lang::outline`] already turns the
/// first two into [`serpiff_lang::Outline::ParseError`]/`Unsupported` (no
/// `key`, so [`decl_ref_from_bytes`] never even reaches this), and the
/// third would only happen for a malformed response; [`decl_ref_from_bytes`]
/// leaves `name` as `serpiff_lang::outline`'s own (enclosing-unit) name
/// rather than showing nothing.
fn identifier_text(bytes: &[u8], range: serpiff_lsp::Range) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    let line = line_text(text, range.start.line + 1)?;
    let start = serpiff_lsp::char_index_from_position(range.start, line);
    let end = serpiff_lsp::char_index_from_position(range.end, line);
    if start >= end {
        return None;
    }
    let chars: Vec<char> = line.chars().collect();
    chars.get(start..end).map(|s| s.iter().collect())
}

/// Converts an LSP [`serpiff_lsp::Range`] (0-based lines, UTF-16 columns,
/// half-open `[start, end)`) into a 1-based inclusive `(start_line,
/// end_line)` pair — no column-level precision needed here, just which
/// LINES the range touches (used by [`decl_ref_from_bytes`] to narrow a
/// nested position's `start_line`/`end_line` to its OWN full declaration
/// range).
///
/// Handles the common LSP shape where `end` lands exactly at column 0 of
/// the line AFTER the range's real last line (a multi-line range whose
/// content ends with a trailing newline already consumed by the range,
/// rather than `end` naming a new line with content of its own): naively
/// adding 1 to `end.line` in that case would count one line too many (an
/// unrelated blank line or the next declaration's own first line). Only
/// counts `end.line` itself when there's an `end` line DISTINCT from
/// `start.line` (a single-line range, `end.line == start.line`, is never
/// affected by this — `end.character` there is just some column on the
/// SAME line the range already starts on, never "the next line").
fn line_span(range: serpiff_lsp::Range) -> (u32, u32) {
    let start_line = range.start.line + 1;
    let end_line = if range.end.line > range.start.line && range.end.character == 0 {
        range.end.line
    } else {
        range.end.line + 1
    };
    (start_line, end_line.max(start_line))
}

/// The shared core of [`resolve_one`] (which reads `bytes` itself) and
/// [`resolve_at_line`] (whose caller already had them): finds the
/// declaration covering 1-based `line` via [`serpiff_lang::outline`] and,
/// if `rel_path` is in `scratch.paths`, joins in its diff/Viewed state —
/// memoizing [`crate::session::SessionService::file_diff`] in
/// `scratch.cache` per `rel_path`, and gracefully downgrading to
/// `in_diff: false` (rather than propagating [`Error::FileNotInDiff`]) if
/// `rel_path` turns out to have already dropped out of the diff by the
/// time `file_diff` actually runs — a real, if narrow, race against a
/// concurrent push-follow refresh moving the session's head between
/// `scratch.paths` being computed and this call.
///
/// `pos.character` (0-based `char` index) is compared against the covering
/// declaration's own [`serpiff_lang::Decl::name_span`], for
/// [`DeclRef::is_definition_site`], and is the name position handed to
/// [`serpiff_lang::member_span`]. When the resolved declaration turns out
/// NESTED (`key.is_some() && !is_definition_site`), what happens depends on
/// `pos.narrow.target_range` (Issue #319):
///
/// - `Some`, differing from `narrow.selection` (tsc): `name` (via
///   [`identifier_text`]) and `start_line`/`end_line` (via [`line_span`])
///   are overwritten and [`DeclRef::narrowed`] is set.
/// - `Some`, equal to `selection` (a gopls / sourcekit-lsp `calls` callee):
///   `name` and `narrowed` as above (the Calls row label is the callee's
///   name); the lines are narrowed too if `member_span` finds a narrower
///   range inside the unit.
/// - `None` (a plain `Location` from `definition`/hover): everything is
///   overwritten only when `member_span` finds a narrower range inside the
///   unit AND the name can be cut out of the source; otherwise nothing
///   changes.
///
/// When instead the position IS on a unit's own name (`is_definition_site`)
/// and that name is a type's, `end_line` is extended to the end of the whole
/// type declaration via `serpiff_lang::type_span` (docs/design.md §10, "型の
/// 宣言へのピーク", Issue #952), and the old `end_line` goes to
/// [`DeclRef::head_end_line`]; nothing else changes ([`DeclRef::narrowed`]
/// stays `false`). `pos.extend_type` switches this off (the rows of Usages /
/// Callers are resolved with `false`), and it is tried only for a unit whose
/// kind [`can_be_type`] — not needed for correctness, `type_span` answers
/// only on a type's name, but it saves parsing the file again for a function
/// or a constant.
fn decl_ref_from_bytes(
    service: &SessionService,
    session: SessionId,
    rel_path: String,
    bytes: &[u8],
    pos: ResolvedPosition,
    scratch: &mut DiffScratch,
) -> Result<DeclRef> {
    let ResolvedPosition {
        line,
        character,
        narrow,
        extend_type,
    } = pos;
    let (
        key,
        mut name,
        kind,
        mut start_line,
        mut end_line,
        is_definition_site,
        name_span,
        receiver,
    ) = match serpiff_lang::outline(&rel_path, bytes) {
        serpiff_lang::Outline::Decls(decls) => match decl_containing_line(&decls, line) {
            Some(d) => (
                Some(d.key.clone()),
                Some(d.name.clone()),
                Some(d.kind),
                d.start_line,
                d.end_line,
                is_in_name_span(d.name_span, line, character),
                d.name_span,
                d.receiver.clone(),
            ),
            None => (None, None, None, line, line, false, None, None),
        },
        serpiff_lang::Outline::Unsupported | serpiff_lang::Outline::ParseError => {
            (None, None, None, line, line, false, None, None)
        }
    };

    // Narrowing (docs/design.md §12, review fixes r1/r2/r3, Issue #319) —
    // see `DeclRef::narrowed`'s own doc for the full reasoning, and this
    // function's own doc for the conditions.
    let mut narrowed = false;
    if key.is_some()
        && !is_definition_site
        && let Some(narrow) = narrow
    {
        let own_name = identifier_text(bytes, narrow.selection);
        match narrow.target_range {
            // A fuller range that differs from the selection (tsc's
            // `LocationLink`, a `calls` callee from a server that sends
            // `range != selectionRange`): use it as is.
            Some(target_range) if target_range != narrow.selection => {
                if let Some(own_name) = own_name {
                    name = Some(own_name);
                }
                narrowed = true;
                let (s, e) = line_span(target_range);
                start_line = s;
                end_line = e;
            }
            // `Some` and equal to the selection (a gopls / sourcekit-lsp
            // `calls` callee): the label is the callee's own name
            // regardless, but the lines come from tree-sitter if possible.
            Some(_) => {
                let has_name = own_name.is_some();
                if let Some(own_name) = own_name {
                    name = Some(own_name);
                }
                narrowed = true;
                // Lines only when the name could be cut out, so the header
                // never keeps the enclosing unit's name over a narrowed body.
                if has_name
                    && let Some((s, e)) = nested_member_span(&rel_path, bytes, line, character)
                        .filter(|&span| is_narrower_within(span, start_line, end_line))
                {
                    start_line = s;
                    end_line = e;
                }
            }
            // No range at all (a plain `Location` from `definition` /
            // hover): narrow only if tree-sitter finds a member
            // declaration, and the name can be cut out of the source (else
            // the header would keep the enclosing unit's name over a
            // narrowed body).
            None => {
                if let Some(own_name) = own_name
                    && let Some((s, e)) = nested_member_span(&rel_path, bytes, line, character)
                        .filter(|&span| is_narrower_within(span, start_line, end_line))
                {
                    name = Some(own_name);
                    narrowed = true;
                    start_line = s;
                    end_line = e;
                }
            }
        }
    }

    // A peek that lands on a type's own name shows the whole declaration,
    // not just the head unit (docs/design.md §10, "型の宣言へのピーク", Issue
    // #952). `type_span` answers only for a position on a type's name, so the
    // kind check below is not needed for correctness: it only saves parsing
    // the file again for a function, a constant, ... Exclusive with the narrowing above
    // (`!is_definition_site`); only `end_line` moves (the old value goes to `head_end_line`) — `start_line`, `key`,
    // `name`, `kind`, `narrowed` and the Viewed state stay the head unit's.
    let mut head_end_line = None;
    if extend_type
        && key.is_some()
        && is_definition_site
        && kind.is_some_and(can_be_type)
        && let Some((_, type_end)) = serpiff_lang::type_span(&rel_path, bytes, line, character)
        && type_end > end_line
    {
        head_end_line = Some(end_line);
        end_line = type_end;
    }

    let mut status = None;
    let mut viewed = None;
    let mut changed_since_viewed = None;
    let mut in_diff = false;

    if scratch.contains(service, session, &rel_path)? {
        if !scratch.cache.contains_key(&rel_path) {
            let diff = match scratch.scope {
                RefScope::Head => service.file_diff(session, &rel_path, false),
                RefScope::Commit { commit, base } => {
                    service.commit_file_diff_between(session, commit, base, &rel_path, false)
                }
            };
            match diff {
                Ok(diff) => {
                    scratch.cache.insert(rel_path.clone(), diff);
                }
                // See this function's doc: `diff_paths` is a moment-old
                // snapshot, so this is a real (if narrow) race, not a bug
                // — treated exactly like `rel_path` never having been in
                // `diff_paths` in the first place.
                Err(Error::FileNotInDiff(_)) => {}
                Err(e) => return Err(e),
            }
        }
        if let Some(diff) = scratch.cache.get(&rel_path) {
            in_diff = true;
            if let Some(k) = &key
                && let Some(entries) = &diff.decls
                && let Some(entry) = entries.iter().find(|e| &e.key == k)
            {
                status = Some(entry.status);
                // A commit carries no review state (docs/design.md §28).
                if scratch.scope == RefScope::Head {
                    viewed = Some(entry.viewed);
                    changed_since_viewed = Some(entry.changed_since_viewed);
                }
            }
        }
    }

    Ok(DeclRef {
        path: rel_path,
        key,
        name,
        kind,
        start_line,
        end_line,
        in_repo: true,
        in_diff,
        status,
        viewed,
        changed_since_viewed,
        is_definition_site,
        name_span,
        receiver: if narrowed { None } else { receiver },
        resolved_line: line,
        resolved_char: character,
        narrowed,
        head_end_line,
    })
}

/// The unit kinds that `serpiff_lang::type_span` can answer for: every
/// language's type head (TS / Kotlin / Java / Python / C++ `Class`, `Struct`,
/// `Union`, `Enum` and `Interface`; Swift also `Actor`, `Protocol` and
/// `Extension`; Rust `Trait`, which `type_span` leaves to `None` anyway).
/// `Type` (a typedef / alias), `Func`, `Method`, `Header`, `Section`,
/// `Const`, `Var`, ... never are one.
fn can_be_type(kind: DeclKind) -> bool {
    matches!(
        kind,
        DeclKind::Class
            | DeclKind::Struct
            | DeclKind::Union
            | DeclKind::Enum
            | DeclKind::Interface
            | DeclKind::Trait
            | DeclKind::Actor
            | DeclKind::Protocol
            | DeclKind::Extension
    )
}

/// The member declaration enclosing the name at `(line, character)` (1-based
/// line, `char`-index column) as a 1-based inclusive line range — the
/// tree-sitter fallback of docs/design.md §12 "言語サーバーが全体範囲を返さない
/// ときの補い" (Issue #319), for the language servers that send only an
/// identifier. A thin wrapper over [`serpiff_lang::member_span`].
fn nested_member_span(
    rel_path: &str,
    bytes: &[u8],
    line: u32,
    character: usize,
) -> Option<(u32, u32)> {
    serpiff_lang::member_span(rel_path, bytes, line, character)
}

/// Whether `span` lies inside `start_line..=end_line` and is strictly
/// narrower than it (the covering outline unit's own lines).
fn is_narrower_within(span: (u32, u32), start_line: u32, end_line: u32) -> bool {
    span.0 >= start_line && span.1 <= end_line && span != (start_line, end_line)
}

/// Whether `(line, character)` — both already in this crate's own
/// conventions (1-based line, 0-based `char` index) — falls inside
/// `name_span`. `None` (the header unit, or an empty grouped
/// `type ()`/`const ()`/`var ()` with no spec at all) is never a
/// definition site: there is no name to be "on".
fn is_in_name_span(name_span: Option<serpiff_lang::NameSpan>, line: u32, character: usize) -> bool {
    match name_span {
        Some(span) => {
            span.line == line && span.start_char <= character && character < span.end_char
        }
        None => false,
    }
}

/// Finds the declaration in `decls` (an ordered, gap-free partition of the
/// file, per [`serpiff_lang`]'s contract) covering 1-based `line`. A copy
/// of [`crate::decls::find_decl`] (private to that module, and not worth
/// exposing just for this) — kept in sync by the same contract both rely
/// on.
fn decl_containing_line(decls: &[serpiff_lang::Decl], line: u32) -> Option<&serpiff_lang::Decl> {
    decls
        .iter()
        .find(|d| d.start_line <= line && line <= d.end_line)
}

/// The syntactic half of [`resolve_worktree_path`]'s check, split out so
/// [`crate::lsp::resolve_request_position`] can run it — cheaply, no I/O —
/// *before* deciding whether `path` belongs to any language in serpiff's
/// LSP language table ([`Error::UnsupportedLspPath`], docs/design.md §8): a
/// path-traversal attempt must still report [`Error::InvalidPath`]
/// regardless of its extension, not a language-specific error that would
/// depend on how the attempt happened to be spelled (`../../etc/passwd` vs.
/// `../../etc/passwd.go`).
///
/// Empty, absolute, or containing a `.`/`..`/root component is rejected
/// outright ([`Error::InvalidPath`], a 400 — this is the caller's own
/// mistake, so it's fine to say so). Every remaining component must be
/// [`Component::Normal`] — plain segments join straight onto `worktree`
/// with no `..` to walk back out with.
pub fn validate_relative_path(path: &str) -> Result<()> {
    if path.is_empty() {
        return Err(Error::InvalidPath("path must not be empty".to_string()));
    }
    let rel = Path::new(path);
    if rel.is_absolute() {
        return Err(Error::InvalidPath(format!("path must be relative: {path}")));
    }
    for component in rel.components() {
        match component {
            Component::Normal(_) => {}
            _ => return Err(Error::InvalidPath(format!("invalid path: {path}"))),
        }
    }
    Ok(())
}

/// Resolves a caller-supplied, `/`-separated path against `worktree`,
/// rejecting anything that could read outside it.
///
/// Two layers, because either one alone is not enough:
///
/// 1. [`validate_relative_path`]'s syntactic check ([`Error::InvalidPath`],
///    a 400 — this is the caller's own mistake, so it's fine to say so).
/// 2. That alone is *not* a containment guarantee: `worktree` holds
///    whatever the branch under review committed — content from whoever
///    opened the PR, not the reviewer's own files — and nothing stops a
///    commit from adding a **symlink** whose target escapes the worktree
///    (e.g. `notes.txt -> /home/reviewer/.ssh/id_rsa`). A plain
///    `Component::Normal`-only path check on `path` says nothing about
///    that: the OS resolves the symlink when the caller (`std::fs::read`)
///    actually opens it, after this function has already returned "looks
///    fine". So the joined candidate is canonicalized (`std::fs::canonicalize`,
///    which resolves every symlink in it), `worktree` is canonicalized the
///    same way (it may itself sit under a symlink, e.g. macOS's `/tmp`),
///    and the former must start with the latter. A candidate that doesn't
///    exist yet (`canonicalize` fails — unlike this function's old,
///    filesystem-free version, it now requires the file to exist) or whose
///    real location falls outside `worktree` is reported as
///    [`Error::PathNotFound`], not [`Error::InvalidPath`]: from the
///    caller's perspective a symlink escape should look exactly like "no
///    such file", never disclose that a symlink pointing elsewhere exists.
///    A symlink that stays *inside* `worktree` (one committed file
///    pointing at another) is legitimate and passes both checks.
///
/// Shared by [`resolve`]/[`resolve_many`] (for a [`serpiff_lsp::Location`]'s
/// already-relative `path` — mostly a formality, since it was derived from
/// `worktree` itself by `serpiff-lsp`, but a PR's committed symlinks are
/// exactly the same worktree gopls reads from too, and defense in depth is
/// cheap here) and, more importantly, by every server route that takes a
/// `path` straight from an HTTP request (the `source` peek route, and the
/// `path` query parameter of the `lsp/{hover,definition,calls}` routes —
/// see [`crate::lsp::read_worktree_text`]) — those are exactly the
/// caller-controlled inputs this exists to guard, and the ones a real PR
/// can plant a malicious symlink for.
pub(crate) fn resolve_worktree_path(worktree: &Path, path: &str) -> Result<PathBuf> {
    validate_relative_path(path)?;
    let candidate = worktree.join(Path::new(path));

    let canonical_root =
        std::fs::canonicalize(worktree).map_err(|_| Error::PathNotFound(candidate.clone()))?;
    let canonical_candidate =
        std::fs::canonicalize(&candidate).map_err(|_| Error::PathNotFound(candidate.clone()))?;
    if !canonical_candidate.starts_with(&canonical_root) {
        return Err(Error::PathNotFound(candidate));
    }
    Ok(canonical_candidate)
}

/// Why [`SourceFile::text`]/[`SourceFile::decls`] is unavailable for a
/// `source` peek.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceUnavailable {
    /// The file's extension is not a supported language — `text` is still
    /// present (any file can be peeked as plain text), only `decls` is
    /// absent.
    Unsupported,
    /// The file's extension is supported but it didn't parse cleanly.
    /// `text` is still present.
    ParseError,
    /// The file's content is not valid UTF-8 (binary, or text in another
    /// encoding) — `text` is empty and `decls` absent; there is no
    /// sensible way to show it as source.
    Binary,
    /// The file exceeds the session's configured
    /// [`crate::config::Config::max_diff_bytes`] — `text` is empty and
    /// `decls` absent, same as [`SourceUnavailable::Binary`]. Checked
    /// before the file is even decoded as UTF-8 or parsed, so a file that
    /// is both oversized and, say, non-UTF-8 reports `too_large`, matching
    /// `session.rs`'s private `too_large` helper's "size cap wins"
    /// precedent (see its own doc comment for why), applied here for the
    /// first time outside `session.rs`.
    TooLarge,
}

/// The body of the `source` peek API: a worktree file's full text plus its
/// declaration outline, for a file [`crate::session::SessionService::file_diff`]
/// wouldn't otherwise show (out-of-diff peek target).
///
/// `text`/`decls` reflect the worktree's *current* bytes on disk, not a
/// stored blob at the session's recorded `head_sha` — for an
/// `external`/stale worktree (see `WorktreeStatus`) those can differ for
/// as long as the reviewer leaves it that way, same caveat as [`DeclRef`]'s.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SourceFile {
    /// The requested path, worktree-relative, exactly as given (already
    /// validated by the time this is constructed).
    pub path: String,
    /// The file's full text. Empty when `unavailable` is
    /// [`SourceUnavailable::Binary`] or [`SourceUnavailable::TooLarge`].
    pub text: String,
    /// The file's declaration outline ([`serpiff_lang::outline`]), when it
    /// has one.
    pub decls: Option<Vec<serpiff_lang::Decl>>,
    /// Why `decls` (or, for the two content-level reasons, `text` too) is
    /// unavailable.
    pub unavailable: Option<SourceUnavailable>,
}

/// Reads `path` from `worktree` for the `source` peek API: validates it
/// (see [`resolve_worktree_path`]; a validation failure is [`Error::InvalidPath`],
/// mapped to 400 by the server), reads its bytes, and — unless it's over
/// `max_bytes` or not valid UTF-8 — runs [`serpiff_lang::outline`] on it.
///
/// Fails with [`Error::PathNotFound`] if `path` doesn't exist under
/// `worktree` (distinguished from other I/O errors so the server can map it
/// to 404 rather than 500).
pub fn read_source(worktree: &Path, path: &str, max_bytes: u64) -> Result<SourceFile> {
    read_source_with(worktree, path, max_bytes, true)
}

/// [`read_source`] without the outline: the same path check, 404, size cap
/// and UTF-8 check, and the text, but `decls` is always `None` and
/// `unavailable` is only [`SourceUnavailable::TooLarge`] /
/// [`SourceUnavailable::Binary`] (what `token-kind` needs, so it does not
/// parse the file twice).
pub fn read_source_text(worktree: &Path, path: &str, max_bytes: u64) -> Result<SourceFile> {
    read_source_with(worktree, path, max_bytes, false)
}

fn read_source_with(
    worktree: &Path,
    path: &str,
    max_bytes: u64,
    outline: bool,
) -> Result<SourceFile> {
    let abs_path = resolve_worktree_path(worktree, path)?;
    let bytes = match std::fs::read(&abs_path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(Error::PathNotFound(abs_path));
        }
        Err(e) => return Err(Error::Io(e)),
    };
    Ok(source_from_bytes(path, bytes, max_bytes, outline))
}

/// [`read_source`] for a file read from git at `rev` instead of a worktree:
/// what a worktree checked out at `rev` would hold (docs/design.md §42, a
/// session that has no worktree yet). Same path check and 404 as
/// [`read_source`].
pub fn read_source_at(
    repo: &crate::git::Repo,
    rev: &crate::git::Sha,
    path: &str,
    max_bytes: u64,
) -> Result<SourceFile> {
    read_source_at_with(repo, rev, path, max_bytes, true)
}

/// [`read_source_at`] without the outline, like [`read_source_text`].
pub fn read_source_text_at(
    repo: &crate::git::Repo,
    rev: &crate::git::Sha,
    path: &str,
    max_bytes: u64,
) -> Result<SourceFile> {
    read_source_at_with(repo, rev, path, max_bytes, false)
}

fn read_source_at_with(
    repo: &crate::git::Repo,
    rev: &crate::git::Sha,
    path: &str,
    max_bytes: u64,
    outline: bool,
) -> Result<SourceFile> {
    validate_relative_path(path)?;
    match repo.read_blob(rev, path)? {
        Some(bytes) => Ok(source_from_bytes(path, bytes, max_bytes, outline)),
        None => Err(Error::PathNotFound(std::path::PathBuf::from(path))),
    }
}

fn source_from_bytes(path: &str, bytes: Vec<u8>, max_bytes: u64, outline: bool) -> SourceFile {
    if bytes.len() as u64 > max_bytes {
        return SourceFile {
            path: path.to_string(),
            text: String::new(),
            decls: None,
            unavailable: Some(SourceUnavailable::TooLarge),
        };
    }

    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => {
            return SourceFile {
                path: path.to_string(),
                text: String::new(),
                decls: None,
                unavailable: Some(SourceUnavailable::Binary),
            };
        }
    };

    if !outline {
        return SourceFile {
            path: path.to_string(),
            text,
            decls: None,
            unavailable: None,
        };
    }

    let (decls, unavailable) = match serpiff_lang::outline(path, text.as_bytes()) {
        serpiff_lang::Outline::Decls(decls) => (Some(decls), None),
        serpiff_lang::Outline::Unsupported => (None, Some(SourceUnavailable::Unsupported)),
        serpiff_lang::Outline::ParseError => (None, Some(SourceUnavailable::ParseError)),
    };

    SourceFile {
        path: path.to_string(),
        text,
        decls,
        unavailable,
    }
}

/// Splits `text` into its 1-based lines the same way [`serpiff_lang`] and
/// [`crate::diff`] do (see [`split_lines`]'s doc comment), stripped of
/// their trailing line terminator — used by [`crate::lsp::lsp_position`]/
/// [`crate::lsp::char_range`] to get a bare line's text for
/// [`serpiff_lsp::position_from_char`]/[`serpiff_lsp::char_index_from_position`],
/// which (like the rest of the LSP spec) work on a line's content
/// excluding its terminator.
///
/// `pub(crate)`: shared with [`crate::lsp`], not part of this module's own
/// public API.
pub(crate) fn line_text(text: &str, line_1based: u32) -> Option<&str> {
    let lines = split_lines(text);
    let idx = line_1based.checked_sub(1)? as usize;
    lines.get(idx).map(|line| {
        let line = line.strip_suffix('\n').unwrap_or(line);
        line.strip_suffix('\r').unwrap_or(line)
    })
}

/// The number of 1-based lines [`line_text`] can address in `text` — used
/// by [`crate::lsp::lsp_position`] to report [`Error::InvalidPosition`] for
/// a `line` beyond the file's end.
pub(crate) fn line_count(text: &str) -> u32 {
    split_lines(text).len() as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    use tempfile::TempDir;

    use crate::config::Config;
    use crate::session::{CreateSession, SessionKind, SessionService};
    use crate::store::{RepoId, SessionRecord, Store};
    use crate::test_util::{commit_all, init_repo, run, write_file};

    const GO_BASE: &str =
        "package foo\n\nfunc Foo() {\n\treturn 1\n}\n\nfunc Bar() {\n\treturn 2\n}\n";
    const GO_HEAD_FOO_CHANGED: &str =
        "package foo\n\nfunc Foo() {\n\treturn 100\n}\n\nfunc Bar() {\n\treturn 2\n}\n";

    /// Creates a file symlink at `link` pointing at `target`, for the
    /// symlink-escape tests below — `std::os::unix::fs::symlink` on Unix,
    /// `std::os::windows::fs::symlink_file` on Windows. Returns `false`
    /// instead of panicking when Windows refuses to create it for lack of
    /// privilege (creating a file symlink there needs either admin rights
    /// or Developer Mode — `io::ErrorKind::PermissionDenied`, or raw OS
    /// error 1314 "a required privilege is not held by the client"), so
    /// callers can skip the test in that environment rather than fail it;
    /// any other error still panics, on both platforms.
    fn try_symlink_file(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        let result = std::os::unix::fs::symlink(target, link);
        #[cfg(windows)]
        let result = std::os::windows::fs::symlink_file(target, link);

        match result {
            Ok(()) => true,
            Err(e) => {
                #[cfg(windows)]
                {
                    let lacks_privilege = e.kind() == std::io::ErrorKind::PermissionDenied
                        || e.raw_os_error() == Some(1314);
                    if lacks_privilege {
                        println!(
                            "skipping: could not create a symlink ({e}) — enable \
                             Windows Developer Mode (or run as admin) to run this test"
                        );
                        return false;
                    }
                }
                panic!("symlink: {e}");
            }
        }
    }

    fn a_config(tmp: &TempDir) -> Config {
        Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: tmp.path().join("worktrees"),
            github_token: crate::config::TokenSource::Gh,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: tmp.path().join("lfs-cache"),
            cargo_target_root: tmp.path().join("cargo-target"),
            kotlin_lsp_root: tmp.path().join("kotlin-lsp"),
            swiftpm_scratch_root: tmp.path().join("swiftpm-scratch"),
            jdtls_data_root: tmp.path().join("jdtls"),
            roslyn_artifacts_root: tmp.path().join("csharp"),
            clangd_data_root: tmp.path().join("cpp"),
            xcode_data_root: tmp.path().join("xcode"),
            lsp_orphans_root: tmp.path().join("lsp-orphans"),
            setup_logs_root: tmp.path().join("setup-logs"),
            storybook_root: tmp.path().join("storybook"),
            bot_avatars_root: tmp.path().join("bot-avatars"),
            lsp: crate::config::LspConfigToml::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
            suggestions: Default::default(),
        }
    }

    fn service(tmp: &TempDir) -> SessionService {
        let store = Store::open_in_memory().expect("open store");
        SessionService::new(store, a_config(tmp))
    }

    /// A repo with a `main`/`feature` pair: `a.go` (header + `func Foo`/
    /// `func Bar`) has its `Foo` body changed on `feature`; `unchanged.go`
    /// exists on both branches, byte-for-byte identical (in the diff's
    /// changed-file list only via being touched — actually left entirely
    /// untouched, so it's *not* part of the diff at all, exercising the
    /// out-of-diff case); `b.txt` is a non-Go control.
    fn repo_with_go_file(tmp: &TempDir) -> (SessionService, RepoId, TempDir) {
        let repo_dir = init_repo().0;
        write_file(repo_dir.path(), "a.go", GO_BASE);
        write_file(repo_dir.path(), "unchanged.go", GO_BASE);
        write_file(repo_dir.path(), "b.txt", "hello\n");
        commit_all(repo_dir.path(), "base");

        run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
        write_file(repo_dir.path(), "a.go", GO_HEAD_FOO_CHANGED);
        commit_all(repo_dir.path(), "feature work");
        run(repo_dir.path(), &["checkout", "-q", "main"]);
        run(
            repo_dir.path(),
            &["remote", "add", "origin", "git@github.com:o/r.git"],
        );

        let svc = service(tmp);
        let repo = svc.register_repo(repo_dir.path(), None).expect("register");
        (svc, repo.id, repo_dir)
    }

    fn create_feature_session(svc: &SessionService, repo_id: RepoId) -> SessionRecord {
        svc.create_session_assigned(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create session")
    }

    /// Prefixes `path` with a drive letter on Windows, where a bare
    /// `/usr/...`-style path isn't absolute (no drive, no `\\?\`) the way
    /// it is on Unix — used by tests that need a path outside any
    /// worktree/repo, which `location.path.is_absolute()` must agree is
    /// absolute for `resolve_one`'s "outside the worktree" branch to be
    /// exercised at all. A no-op on Unix.
    #[cfg(windows)]
    fn abs(path: &str) -> String {
        format!("C:{path}")
    }
    #[cfg(not(windows))]
    fn abs(path: &str) -> String {
        path.to_string()
    }

    fn location(path: &str, line0: u32, character: u32) -> serpiff_lsp::Location {
        let pos = serpiff_lsp::Position {
            line: line0,
            character,
        };
        serpiff_lsp::Location {
            path: PathBuf::from(path),
            range: serpiff_lsp::Range {
                start: pos,
                end: pos,
            },
            target_range: None,
        }
    }

    fn lsp_range(l0: u32, c0: u32, l1: u32, c1: u32) -> serpiff_lsp::Range {
        serpiff_lsp::Range {
            start: serpiff_lsp::Position {
                line: l0,
                character: c0,
            },
            end: serpiff_lsp::Position {
                line: l1,
                character: c1,
            },
        }
    }

    // -- line_span (Issue #40 stage 3, 2026-09-27 design change; moved here
    // from crates/server/src/routes/lsp.rs — review fix r1) ---------------

    #[test]
    fn line_span_single_line_range() {
        // `Version 7.0.2`-style single-line `.d.ts` declaration:
        // `function useState<S>(...): [...];` all on one line.
        assert_eq!(line_span(lsp_range(41, 4, 41, 60)), (42, 42));
    }

    #[test]
    fn line_span_multi_line_range_ending_mid_line() {
        // `end` lands on a line that itself has real content up to
        // `end.character` (e.g. a closing `}` mid-line) — that line counts.
        assert_eq!(line_span(lsp_range(10, 0, 15, 1)), (11, 16));
    }

    #[test]
    fn line_span_multi_line_range_ending_at_column_zero_does_not_count_the_next_line() {
        // `end` at column 0 of line 16 (0-based) means the range's real
        // content stops at the end of line 15 (0-based) — the naive
        // `end.line + 1` would wrongly include line 17 (1-based), one past
        // the declaration's own last real line.
        assert_eq!(line_span(lsp_range(10, 0, 15, 0)), (11, 15));
    }

    #[test]
    fn line_span_single_line_range_at_column_zero_is_not_mistaken_for_the_multi_line_case() {
        // `end.line == start.line` — even though `end.character == 0`,
        // this is NOT "the next line with no content of its own": it's an
        // (unusual but valid) empty or same-line range, and must still
        // resolve to a single line, not zero lines.
        assert_eq!(line_span(lsp_range(5, 3, 5, 0)), (6, 6));
    }

    /// Review fix n5: this is an END-BEFORE-START range (`end.character <
    /// start.character` on the same line), not an "empty" one (`start ==
    /// end` would be empty; this is inverted) — `line_span` still resolves
    /// it to one sane line rather than producing `end_line < start_line`.
    #[test]
    fn line_span_end_before_start_on_the_same_line_still_resolves_to_one_line() {
        assert_eq!(line_span(lsp_range(0, 0, 0, 0)), (1, 1));
    }

    #[test]
    fn resolves_a_declaration_inside_the_diff() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        // Line 3 (0-based) of GO_HEAD_FOO_CHANGED is `func Foo() {`.
        let loc = location("a.go", 2, 5);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert_eq!(decl_ref.path, "a.go");
        assert_eq!(decl_ref.key.as_deref(), Some("func:Foo"));
        assert_eq!(decl_ref.name.as_deref(), Some("Foo"));
        assert_eq!(decl_ref.kind, Some(DeclKind::Func));
        assert!(decl_ref.in_repo);
        assert!(decl_ref.in_diff);
        assert_eq!(decl_ref.status, Some(DeclStatus::Modified));
        assert_eq!(decl_ref.viewed, Some(false));
        assert_eq!(decl_ref.changed_since_viewed, Some(false));
        // Char index 5 on `func Foo() {` is exactly `Foo`'s own name.
        assert!(decl_ref.is_definition_site);
        // `Foo` is a `func`, which always has a name of its own to point
        // at (unlike the header/an empty grouped declaration).
        assert!(decl_ref.name_span.is_some());
    }

    /// A repo whose `feature` has two commits: the first changes `Foo` in
    /// `a.go`, the second changes `Bar` in `b.go`. Returns the shas of the
    /// first and the second commit.
    fn repo_with_two_feature_commits(
        tmp: &TempDir,
    ) -> (SessionService, SessionRecord, String, String, TempDir) {
        let repo_dir = init_repo().0;
        write_file(repo_dir.path(), "a.go", GO_BASE);
        write_file(repo_dir.path(), "b.go", GO_BASE);
        commit_all(repo_dir.path(), "base");
        run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
        write_file(repo_dir.path(), "a.go", GO_HEAD_FOO_CHANGED);
        commit_all(repo_dir.path(), "change a");
        write_file(
            repo_dir.path(),
            "b.go",
            "package foo\n\nfunc Foo() {\n\treturn 1\n}\n\nfunc Bar() {\n\treturn 200\n}\n",
        );
        commit_all(repo_dir.path(), "change b");
        run(repo_dir.path(), &["checkout", "-q", "main"]);
        run(
            repo_dir.path(),
            &["remote", "add", "origin", "git@github.com:o/r.git"],
        );
        let svc = service(tmp);
        let repo = svc.register_repo(repo_dir.path(), None).expect("register");
        let session = create_feature_session(&svc, repo.id);
        let list = svc.commit_list(session.id).expect("commits");
        let second = list.commits[0].sha.clone();
        let first = list.commits[1].sha.clone();
        (svc, session, first, second, repo_dir)
    }

    /// docs/design.md §28 "LSP": for a commit, `in_diff` / `status` come
    /// from that commit's own diff and there is no Viewed state.
    #[test]
    fn a_commit_scope_joins_the_commits_diff_and_leaves_viewed_empty() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, session, first, _second, _repo_dir) = repo_with_two_feature_commits(&tmp);
        let first = svc.check_commit(session.id, &first).expect("check");

        // `Foo` in a.go: changed by the first commit.
        let in_first = resolve(
            &svc,
            session.id,
            RefScope::Commit {
                commit: &first.commit,
                base: &first.base,
            },
            &session.worktree_path,
            &location("a.go", 2, 5),
        )
        .expect("resolve");
        assert!(in_first.in_diff);
        assert_eq!(in_first.key.as_deref(), Some("func:Foo"));
        assert_eq!(in_first.status, Some(DeclStatus::Modified));
        assert_eq!(in_first.viewed, None);
        assert_eq!(in_first.changed_since_viewed, None);

        // The same declaration through the head scope still has the state.
        let head = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &location("a.go", 2, 5),
        )
        .expect("resolve");
        assert_eq!(head.viewed, Some(false));

        // b.go is in the session's diff (the second commit changed it) but
        // not in the first commit's: outside that commit's diff.
        let in_head_only = resolve(
            &svc,
            session.id,
            RefScope::Commit {
                commit: &first.commit,
                base: &first.base,
            },
            &session.worktree_path,
            &location("b.go", 6, 5),
        )
        .expect("resolve");
        assert!(!in_head_only.in_diff);
        assert_eq!(in_head_only.status, None);
        assert_eq!(in_head_only.viewed, None);
        let head_b = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &location("b.go", 6, 5),
        )
        .expect("resolve");
        assert!(head_b.in_diff, "the session's diff has b.go");
    }

    #[test]
    fn a_commit_scope_works_for_resolve_many_and_resolve_at_line() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, session, first, second, _repo_dir) = repo_with_two_feature_commits(&tmp);
        let (first, second) = (
            svc.check_commit(session.id, &first).expect("check"),
            svc.check_commit(session.id, &second).expect("check"),
        );

        let many = resolve_many(
            &svc,
            session.id,
            RefScope::Commit {
                commit: &second.commit,
                base: &second.base,
            },
            &session.worktree_path,
            &[location("a.go", 2, 5), location("b.go", 6, 5)],
        )
        .expect("resolve_many");
        assert!(!many[0].in_diff, "a.go is not in the second commit");
        assert!(many[1].in_diff);
        assert_eq!(many[1].status, Some(DeclStatus::Modified));

        let at_line = resolve_at_line(
            &svc,
            session.id,
            RefScope::Commit {
                commit: &first.commit,
                base: &first.base,
            },
            "a.go",
            GO_HEAD_FOO_CHANGED.as_bytes(),
            3,
            5,
        )
        .expect("resolve_at_line");
        assert!(at_line.in_diff);
        assert_eq!(at_line.viewed, None);
    }

    #[test]
    fn resolve_at_line_carries_a_go_method_receiver_and_omits_it_otherwise() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
        let session = create_feature_session(&svc, repo_id);
        let src = "package foo\n\nfunc (s *Stack[T]) Push(v T) {}\n\nfunc Plain() {}\n";
        let at = |line| {
            resolve_at_line(
                &svc,
                session.id,
                RefScope::Head,
                "a.go",
                src.as_bytes(),
                line,
                0,
            )
            .expect("resolve_at_line")
        };
        let method = at(3);
        assert_eq!(method.key.as_deref(), Some("method:Stack.Push"));
        assert_eq!(method.receiver.as_deref(), Some("*Stack[T]"));
        assert_eq!(
            serde_json::to_value(&method).unwrap()["receiver"],
            "*Stack[T]"
        );
        let plain = at(5);
        assert_eq!(plain.key.as_deref(), Some("func:Plain"));
        assert_eq!(plain.receiver, None);
        assert!(
            serde_json::to_value(&plain)
                .unwrap()
                .get("receiver")
                .is_none()
        );
    }

    /// The header unit HAS a `key` (`"header"`) but no name of its own to
    /// point at — `name_span` must be `None` even though `key` is `Some`,
    /// the exact case that makes "`name_span` is `Some` iff `key` is
    /// `Some`" the wrong way to describe the field (see its own doc
    /// comment).
    #[test]
    fn resolves_the_header_unit_which_has_a_key_but_no_name_span() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        // Line 1 (0-based line 0) of GO_HEAD_FOO_CHANGED is `package foo`.
        let loc = location("a.go", 0, 0);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert_eq!(decl_ref.key.as_deref(), Some("header"));
        assert_eq!(decl_ref.kind, Some(DeclKind::Header));
        assert_eq!(decl_ref.name_span, None);
    }

    const MD_BASE: &str = "Notes.\n\n## Alpha\n\nbody\n\n## Beta\n\nmore\n";
    const MD_HEAD_ALPHA_CHANGED: &str = "Notes.\n\n## Alpha\n\nbody, changed\n\n## Beta\n\nmore\n";

    /// `.md` twin of [`repo_with_go_file`]: `a.md` (a lead-in `Notes.`
    /// header, then `## Alpha`/`## Beta` sections) has `## Alpha`'s body
    /// changed on `feature` — enough to show `resolve`/`resolve_at_line`
    /// go through the same generic `serpiff_lang::outline` path for
    /// Markdown as for Go, with no per-language branching in this module
    /// to duplicate coverage for.
    fn repo_with_md_file(tmp: &TempDir) -> (SessionService, RepoId, TempDir) {
        let repo_dir = init_repo().0;
        write_file(repo_dir.path(), "a.md", MD_BASE);
        commit_all(repo_dir.path(), "base");

        run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
        write_file(repo_dir.path(), "a.md", MD_HEAD_ALPHA_CHANGED);
        commit_all(repo_dir.path(), "feature work");
        run(repo_dir.path(), &["checkout", "-q", "main"]);
        run(
            repo_dir.path(),
            &["remote", "add", "origin", "git@github.com:o/r.git"],
        );

        let svc = service(tmp);
        let repo = svc.register_repo(repo_dir.path(), None).expect("register");
        (svc, repo.id, repo_dir)
    }

    #[test]
    fn resolves_a_markdown_section_inside_the_diff() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_md_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        // Line 5 (0-based line 4) of MD_HEAD_ALPHA_CHANGED is
        // `body, changed`, inside `## Alpha`'s own section (lines 3-6).
        let loc = location("a.md", 4, 0);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert_eq!(decl_ref.path, "a.md");
        assert_eq!(decl_ref.key.as_deref(), Some("h2:alpha"));
        assert_eq!(decl_ref.name.as_deref(), Some("Alpha"));
        assert_eq!(decl_ref.kind, Some(DeclKind::Section));
        assert!(decl_ref.in_diff);
        assert_eq!(decl_ref.status, Some(DeclStatus::Modified));
    }

    /// `.md` twin of `resolves_the_header_unit_which_has_a_key_but_no_name_span`.
    #[test]
    fn resolves_the_markdown_header_which_has_a_key_but_no_name_span() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_md_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        // Line 1 (0-based line 0) of MD_HEAD_ALPHA_CHANGED is `Notes.`,
        // the header (everything before `## Alpha`).
        let loc = location("a.md", 0, 0);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert_eq!(decl_ref.key.as_deref(), Some("header"));
        assert_eq!(decl_ref.kind, Some(DeclKind::Header));
        assert_eq!(decl_ref.name_span, None);
    }

    const TS_NAMESPACE_SRC: &str =
        "export namespace React {\n  export function useRef(x: number): void {}\n}\n";

    /// `.ts` twin of [`repo_with_go_file`]/[`repo_with_md_file`]: a single
    /// `.d.ts`-style file with a `namespace React` wrapping one member
    /// (`useRef`) — `serpiff_lang::typescript` doesn't split a namespace's
    /// members into their own declaration units (docs/design.md §4), so
    /// every position inside it resolves to the same `namespace:React` unit.
    fn repo_with_ts_namespace_file(tmp: &TempDir) -> (SessionService, RepoId, TempDir) {
        let repo_dir = init_repo().0;
        write_file(repo_dir.path(), "index.d.ts", TS_NAMESPACE_SRC);
        commit_all(repo_dir.path(), "base");
        run(
            repo_dir.path(),
            &["remote", "add", "origin", "git@github.com:o/r.git"],
        );

        let svc = service(tmp);
        let repo = svc.register_repo(repo_dir.path(), None).expect("register");
        (svc, repo.id, repo_dir)
    }

    /// Issue #40 stage 3 (docs/design.md §12, "入れ子になった呼び出し先"):
    /// the `calls` route resolves each callee from its OWN name
    /// (`CallTarget::selection`), not its full declaration range — this is
    /// what lets it tell "a callee with its own declaration unit" apart
    /// from "a callee nested inside a bigger one `serpiff_lang` doesn't
    /// split any further" (a `.d.ts` namespace's members, here). Both cases
    /// resolve to the SAME `key`/`name` (there's no finer unit to report),
    /// but only the former is `is_definition_site`, and `resolved_line`/
    /// `resolved_char` always carry the position actually asked about —
    /// `useRef`'s own name, not `React`'s — regardless of which case this
    /// is. `CallsTree.tsx` reads exactly these three fields to label the
    /// node and to query its own outgoing calls from the right position.
    #[test]
    fn resolve_distinguishes_a_callee_nested_inside_a_namespace_from_the_namespace_itself() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_ts_namespace_file(&tmp);
        let session = svc
            .create_session_assigned(CreateSession {
                repo_id,
                kind: SessionKind::LocalBranch {
                    name: "main".to_string(),
                },
                title: None,
                base_ref: Some("main".to_string()),
                external_worktree: None,
            })
            .expect("create session");

        let line1 = "export namespace React {";
        let namespace_name_char = line1.find("React").expect("fixture has React") as u32;
        let line2 = "  export function useRef(x: number): void {}";
        let use_ref_name_char = line2.find("useRef").expect("fixture has useRef") as u32;

        // The namespace's own name: `is_definition_site` true, and the
        // resolved position is just the request position echoed back.
        let on_namespace = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &location("index.d.ts", 0, namespace_name_char),
        )
        .expect("resolve");
        assert_eq!(on_namespace.key.as_deref(), Some("namespace:React"));
        assert!(on_namespace.is_definition_site);
        assert_eq!(on_namespace.resolved_line, 1);
        assert_eq!(on_namespace.resolved_char, namespace_name_char as usize);

        // `useRef`'s own name: resolves to the SAME covering unit (no finer
        // one exists) but is NOT its definition site, and the resolved
        // position is `useRef`'s own — not `React`'s.
        let on_use_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &location("index.d.ts", 1, use_ref_name_char),
        )
        .expect("resolve");
        assert_eq!(on_use_ref.key.as_deref(), Some("namespace:React"));
        assert_eq!(on_use_ref.name.as_deref(), Some("React"));
        assert!(!on_use_ref.is_definition_site);
        assert_eq!(on_use_ref.resolved_line, 2);
        assert_eq!(on_use_ref.resolved_char, use_ref_name_char as usize);
        // No `target_range` was supplied (the bare `location()` helper
        // never sets one) — review fix r1/r2: `narrowed` stays `false`, and
        // `name`/`start_line`/`end_line` stay the ENCLOSING unit's own.
        // This fixture is a `.d.ts` file, which `serpiff_lang::member_span`
        // doesn't cover, so nothing narrows it (a Go struct field would,
        // since Issue #319).
        assert!(!on_use_ref.narrowed);
        assert_eq!(on_use_ref.start_line, 1);
        assert_eq!(on_use_ref.end_line, 3);
    }

    /// Review fixes r1/r2/r3 (docs/design.md §12, 2026-09-27): the four
    /// combinations `decl_ref_from_bytes`'s narrowing gate distinguishes,
    /// exercised through `resolve` against the same `namespace React { ...
    /// useRef ... }` fixture as the test above. `n4`.
    mod narrowing {
        use super::*;

        fn use_ref_selection() -> serpiff_lsp::Range {
            let line2 = "  export function useRef(x: number): void {}";
            let start = line2.find("useRef").expect("fixture has useRef") as u32;
            lsp_range(1, start, 1, start + "useRef".len() as u32)
        }

        fn react_name_selection() -> serpiff_lsp::Range {
            let line1 = "export namespace React {";
            let start = line1.find("React").expect("fixture has React") as u32;
            lsp_range(0, start, 0, start + "React".len() as u32)
        }

        fn located(
            range: serpiff_lsp::Range,
            target_range: Option<serpiff_lsp::Range>,
        ) -> serpiff_lsp::Location {
            serpiff_lsp::Location {
                path: std::path::PathBuf::from("index.d.ts"),
                range,
                target_range,
            }
        }

        /// nested + a genuinely fuller range (tsc's usual shape for a real
        /// function/type declaration) → narrowed, `start_line`/`end_line`
        /// AND `name` all become the callee's own.
        #[test]
        fn nested_with_a_full_range_narrows_range_and_name() {
            let tmp = TempDir::new().expect("tempdir");
            let (svc, repo_id, _repo_dir) = repo_with_ts_namespace_file(&tmp);
            let session = svc
                .create_session_assigned(CreateSession {
                    repo_id,
                    kind: SessionKind::LocalBranch {
                        name: "main".to_string(),
                    },
                    title: None,
                    base_ref: Some("main".to_string()),
                    external_worktree: None,
                })
                .expect("create session");

            // The whole `  export function useRef(x: number): void {}` line
            // — genuinely fuller than the bare `useRef` selection.
            let target_range = lsp_range(1, 0, 1, 46);
            let loc = located(use_ref_selection(), Some(target_range));
            let decl_ref = resolve(
                &svc,
                session.id,
                RefScope::Head,
                &session.worktree_path,
                &loc,
            )
            .expect("resolve");

            assert!(decl_ref.narrowed);
            assert_eq!(decl_ref.name.as_deref(), Some("useRef"));
            assert_eq!(decl_ref.start_line, 2);
            assert_eq!(decl_ref.end_line, 2);
        }

        /// nested + a range that turns out identical to the selection (a
        /// `calls` callee with `to.range == to.selectionRange`) → narrowed
        /// and named, but in a `.d.ts` file `serpiff_lang::member_span`
        /// finds nothing, so `start_line`/`end_line` stay the ENCLOSING
        /// unit's. (The Go version, where the lines are narrowed too, is in
        /// `go_member_narrowing`.)
        #[test]
        fn nested_with_an_identifier_only_range_narrows_name_but_not_range() {
            let tmp = TempDir::new().expect("tempdir");
            let (svc, repo_id, _repo_dir) = repo_with_ts_namespace_file(&tmp);
            let session = svc
                .create_session_assigned(CreateSession {
                    repo_id,
                    kind: SessionKind::LocalBranch {
                        name: "main".to_string(),
                    },
                    title: None,
                    base_ref: Some("main".to_string()),
                    external_worktree: None,
                })
                .expect("create session");

            let selection = use_ref_selection();
            let loc = located(selection, Some(selection)); // target_range == selection.
            let decl_ref = resolve(
                &svc,
                session.id,
                RefScope::Head,
                &session.worktree_path,
                &loc,
            )
            .expect("resolve");

            assert!(decl_ref.narrowed);
            assert_eq!(decl_ref.name.as_deref(), Some("useRef"));
            // Still the ENCLOSING `namespace React`'s own span (1..3), not
            // narrowed at all — see this test's own doc.
            assert_eq!(decl_ref.start_line, 1);
            assert_eq!(decl_ref.end_line, 3);
        }

        /// nested + no `target_range` at all (a plain `Location`, e.g.
        /// `useRef` reached some other way than `calls`, in a language
        /// `member_span` doesn't cover) → untouched: `narrowed` stays
        /// `false`, `name`/`start_line`/`end_line` stay the ENCLOSING
        /// unit's. Same case the test right above this `mod` already
        /// covers through `resolve_distinguishes_...`'s own `on_use_ref`;
        /// restated here for the narrowing test group's own completeness.
        #[test]
        fn nested_with_no_target_range_is_left_untouched() {
            let tmp = TempDir::new().expect("tempdir");
            let (svc, repo_id, _repo_dir) = repo_with_ts_namespace_file(&tmp);
            let session = svc
                .create_session_assigned(CreateSession {
                    repo_id,
                    kind: SessionKind::LocalBranch {
                        name: "main".to_string(),
                    },
                    title: None,
                    base_ref: Some("main".to_string()),
                    external_worktree: None,
                })
                .expect("create session");

            let loc = located(use_ref_selection(), None);
            let decl_ref = resolve(
                &svc,
                session.id,
                RefScope::Head,
                &session.worktree_path,
                &loc,
            )
            .expect("resolve");

            assert!(!decl_ref.narrowed);
            assert_eq!(decl_ref.name.as_deref(), Some("React"));
            assert_eq!(decl_ref.start_line, 1);
            assert_eq!(decl_ref.end_line, 3);
        }

        /// ORDINARY (is_definition_site: true) position, even WITH a
        /// `target_range` supplied — narrowing never applies to a
        /// declaration's own name (there's nothing to narrow it away from;
        /// `is_definition_site` gates the whole mechanism off first).
        #[test]
        fn ordinary_position_is_never_narrowed_even_with_a_target_range() {
            let tmp = TempDir::new().expect("tempdir");
            let (svc, repo_id, _repo_dir) = repo_with_ts_namespace_file(&tmp);
            let session = svc
                .create_session_assigned(CreateSession {
                    repo_id,
                    kind: SessionKind::LocalBranch {
                        name: "main".to_string(),
                    },
                    title: None,
                    base_ref: Some("main".to_string()),
                    external_worktree: None,
                })
                .expect("create session");

            let selection = react_name_selection();
            let loc = located(selection, Some(lsp_range(0, 0, 2, 1))); // the whole namespace, hypothetically.
            let decl_ref = resolve(
                &svc,
                session.id,
                RefScope::Head,
                &session.worktree_path,
                &loc,
            )
            .expect("resolve");

            assert!(decl_ref.is_definition_site);
            assert!(!decl_ref.narrowed);
            assert_eq!(decl_ref.name.as_deref(), Some("React"));
            assert_eq!(decl_ref.start_line, 1);
            assert_eq!(decl_ref.end_line, 3);
        }

        /// No covering declaration at all (`key: None`) — narrowing never
        /// applies (the `key.is_some()` half of the gate fails first),
        /// regardless of `target_range`.
        #[test]
        fn no_key_is_never_narrowed() {
            let tmp = TempDir::new().expect("tempdir");
            let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
            let session = create_feature_session(&svc, repo_id);

            // `b.txt` isn't a supported language at all — `key` is always
            // `None` there (see `resolves_a_non_go_file`).
            let loc = located(lsp_range(0, 0, 0, 1), Some(lsp_range(0, 0, 0, 3)));
            let loc = serpiff_lsp::Location {
                path: std::path::PathBuf::from("b.txt"),
                ..loc
            };
            let decl_ref = resolve(
                &svc,
                session.id,
                RefScope::Head,
                &session.worktree_path,
                &loc,
            )
            .expect("resolve");

            assert_eq!(decl_ref.key, None);
            assert!(!decl_ref.narrowed);
        }
    }

    /// (Despite the name, this also holds the Java / Kotlin / C# cases of
    /// the same fallback.) Issue #319: Go has no `target_range` from gopls' `definition`
    /// (plain `Location`) and `range == selectionRange` for `calls`, so the
    /// narrowing comes from `serpiff_lang::member_span`. `n5`.
    mod go_member_narrowing {
        use super::*;

        // line 1 package, 3-6 `type S`, 8-10 `type I`, 12-15 func.
        const GO_SRC: &str = "package foo\n\ntype S struct {\n\tA int\n\tB string\n}\n\ntype I interface {\n\tM()\n}\n\nfunc F() {\n\tx := 1\n\t_ = x\n}\n";

        fn resolve_go(
            line0: u32,
            needle: &str,
            empty_selection: bool,
            target_range: impl Fn(serpiff_lsp::Range) -> Option<serpiff_lsp::Range>,
        ) -> DeclRef {
            resolve_in("s.go", GO_SRC, line0, needle, empty_selection, target_range)
        }

        /// Resolves the first `needle` on 0-based line `line0` of `src`
        /// (written as `path`) as a location; columns are UTF-16, as on
        /// the wire.
        pub(super) fn resolve_in(
            path: &str,
            src: &str,
            line0: u32,
            needle: &str,
            empty_selection: bool,
            target_range: impl Fn(serpiff_lsp::Range) -> Option<serpiff_lsp::Range>,
        ) -> DeclRef {
            resolve_in_with(
                path,
                src,
                line0,
                needle,
                empty_selection,
                target_range,
                true,
            )
        }

        /// [`resolve_in`] with `extend_type` chosen (`false`: a Usages /
        /// Callers row).
        pub(super) fn resolve_in_with(
            path: &str,
            src: &str,
            line0: u32,
            needle: &str,
            empty_selection: bool,
            target_range: impl Fn(serpiff_lsp::Range) -> Option<serpiff_lsp::Range>,
            extend_type: bool,
        ) -> DeclRef {
            let tmp = TempDir::new().expect("tempdir");
            let repo_dir = init_repo().0;
            write_file(repo_dir.path(), path, src);
            commit_all(repo_dir.path(), "base");
            run(
                repo_dir.path(),
                &["remote", "add", "origin", "git@github.com:o/r.git"],
            );
            let svc = service(&tmp);
            let repo = svc.register_repo(repo_dir.path(), None).expect("register");
            let session = svc
                .create_session_assigned(CreateSession {
                    repo_id: repo.id,
                    kind: SessionKind::LocalBranch {
                        name: "main".to_string(),
                    },
                    title: None,
                    base_ref: Some("main".to_string()),
                    external_worktree: None,
                })
                .expect("create session");
            let text = src.lines().nth(line0 as usize).expect("line");
            let byte = text.find(needle).expect("needle");
            let start = text[..byte].encode_utf16().count() as u32;
            let width = if empty_selection {
                0
            } else {
                needle.encode_utf16().count() as u32
            };
            let selection = lsp_range(line0, start, line0, start + width);
            let loc = serpiff_lsp::Location {
                path: std::path::PathBuf::from(path),
                range: selection,
                target_range: target_range(selection),
            };
            let mut resolved = Resolver::new(&svc, session.id, RefScope::Head)
                .resolve_many_with(&session.worktree_path, &[loc], &[extend_type])
                .expect("resolve");
            resolved.remove(0)
        }

        #[test]
        fn is_narrower_within_boundaries() {
            // Equal: not narrower.
            assert!(!is_narrower_within((5, 9), 5, 9));
            // One side shared: narrower.
            assert!(is_narrower_within((5, 8), 5, 9));
            assert!(is_narrower_within((6, 9), 5, 9));
            // Strictly inside.
            assert!(is_narrower_within((6, 8), 5, 9));
            // Sticks out on either side.
            assert!(!is_narrower_within((4, 8), 5, 9));
            assert!(!is_narrower_within((6, 10), 5, 9));
            assert!(!is_narrower_within((4, 10), 5, 9));
        }

        /// A one-line struct: the member span equals the unit, nothing
        /// changes.
        #[test]
        fn one_line_struct_is_left_alone() {
            let d = resolve_in(
                "s.go",
                "package foo\n\ntype S struct { A int }\n",
                2,
                "A",
                false,
                |_| None,
            );
            assert!(!d.narrowed);
            assert_eq!(d.name.as_deref(), Some("S"));
            assert_eq!((d.start_line, d.end_line), (3, 3));
        }

        /// A non-BMP character before the name: the UTF-16 column from the
        /// wire must map to the right `char` index for `member_span`.
        #[test]
        fn non_bmp_char_before_the_name_is_converted() {
            let src = "package foo\n\ntype S struct {\n\tA string // \u{1D4B3}\n\t/* \u{1D4B3} */ C int\n}\n";
            let d = resolve_in("s.go", src, 4, "C", false, |_| None);
            // `C` in `\t/* 𝒳 */ C`: char index 9 (UTF-16 would be 10).
            assert_eq!(d.resolved_char, 9);
            assert!(d.narrowed);
            assert_eq!(d.name.as_deref(), Some("C"));
            assert_eq!((d.start_line, d.end_line), (5, 5));
        }

        /// A Kotlin local `val` inside a function narrows to its line.
        #[test]
        fn kotlin_local_val_is_narrowed() {
            let src = "package p\n\nfun f() {\n    val x = 1\n    println(x)\n}\n";
            let d = resolve_in("A.kt", src, 3, "x", false, |_| None);
            assert!(d.narrowed);
            assert_eq!(d.name.as_deref(), Some("x"));
            assert_eq!((d.start_line, d.end_line), (4, 4));
        }

        /// Issue #1313: Roslyn answers `definition` with a bare name
        /// `Location`; an interface member narrows to its own line, a class
        /// field too, and a parameter stays on the enclosing unit.
        #[test]
        fn csharp_interface_member_without_target_range_is_narrowed() {
            let src = "interface IShape\n{\n    /// Area.\n    double Area();\n    string Name { get; }\n}\n\nclass C : IShape\n{\n    int count;\n    public double Area(int p) => 1;\n}\n";
            let m = resolve_in("S.cs", src, 3, "Area", false, |_| None);
            assert!(m.narrowed);
            assert_eq!(m.name.as_deref(), Some("Area"));
            assert_eq!(m.key.as_deref(), Some("interface:IShape"));
            assert_eq!((m.start_line, m.end_line), (3, 4));
            let p = resolve_in("S.cs", src, 4, "Name", false, |_| None);
            assert!(p.narrowed);
            assert_eq!((p.start_line, p.end_line), (5, 5));
            let c = resolve_in("S.cs", src, 9, "count", false, |_| None);
            assert!(c.narrowed);
            assert_eq!((c.start_line, c.end_line), (10, 10));
            let param = resolve_in("S.cs", src, 10, "p)", false, |_| None);
            assert!(!param.narrowed);
            // A class method is its own unit: its name is a definition site,
            // not narrowed, and the key stays the method's.
            let cm = resolve_in("S.cs", src, 10, "Area", false, |_| None);
            assert!(!cm.narrowed);
            assert!(cm.is_definition_site);
            assert_eq!(cm.key.as_deref(), Some("method:C.Area"));
            // An interface inside a block namespace narrows the same way.
            let ns = "namespace N\n{\n    interface I\n    {\n        void G();\n    }\n}\n";
            let g = resolve_in("N.cs", ns, 4, "G", false, |_| None);
            assert!(g.narrowed);
            assert_eq!((g.start_line, g.end_line), (5, 5));
        }

        /// A struct field via a plain `Location`: narrowed to the field;
        /// `key`/`kind` stay the enclosing `type S`.
        #[test]
        fn struct_field_without_target_range_is_narrowed() {
            let plain = resolve_go(4, "B", false, |_| None);
            assert!(plain.narrowed);
            assert_eq!(plain.name.as_deref(), Some("B"));
            assert_eq!((plain.start_line, plain.end_line), (5, 5));
            let outer = resolve_go(2, "S", false, |_| None);
            assert!(outer.is_definition_site);
            assert_eq!(plain.key, outer.key);
            assert_eq!(plain.kind, outer.kind);
        }

        /// A local inside a function is not a member: nothing changes.
        #[test]
        fn function_local_without_target_range_is_left_alone() {
            let d = resolve_go(12, "x", false, |_| None);
            assert!(!d.narrowed);
            assert_eq!(d.name.as_deref(), Some("F"));
            assert_eq!((d.start_line, d.end_line), (12, 15));
        }

        /// A position inside a Go method's body resolved as narrowed (a
        /// callee whose `target_range` equals its selection): `name` is the
        /// callee's, so `receiver` (the method's own) is dropped and the
        /// JSON has no `receiver` key. The same method without narrowing
        /// keeps it.
        #[test]
        fn narrowed_inside_a_go_method_body_drops_the_receiver() {
            let src = "package foo\n\nfunc (s *Stack[T]) Push() {\n\tx := 1\n\t_ = x\n}\n";
            let plain = resolve_in("s.go", src, 3, "x", false, |_| None);
            assert!(!plain.narrowed);
            assert_eq!(plain.key.as_deref(), Some("method:Stack.Push"));
            assert_eq!(plain.receiver.as_deref(), Some("*Stack[T]"));

            let d = resolve_in("s.go", src, 3, "x", false, Some);
            assert!(d.narrowed);
            assert_eq!(d.name.as_deref(), Some("x"));
            assert_eq!(d.receiver, None);
            assert!(serde_json::to_value(&d).unwrap().get("receiver").is_none());
        }

        /// A `calls` callee with `target_range == selection` (gopls
        /// interface method): name and lines both narrowed.
        #[test]
        fn calls_interface_method_with_equal_range_narrows_lines() {
            let d = resolve_go(8, "M", false, Some);
            assert!(d.narrowed);
            assert_eq!(d.name.as_deref(), Some("M"));
            assert_eq!((d.start_line, d.end_line), (9, 9));
        }

        /// A callee whose zero-width selection yields no name keeps the
        /// enclosing unit's lines (name can't be cut out, so no narrowing
        /// of the body).
        #[test]
        fn calls_callee_with_empty_selection_keeps_lines() {
            let d = resolve_go(8, "M", true, Some);
            assert!(d.narrowed);
            assert_eq!((d.start_line, d.end_line), (8, 11));
        }

        /// A `target_range` differing from the selection (tsc shape) is
        /// used as is, not replaced by tree-sitter's answer.
        #[test]
        fn differing_target_range_is_used_as_is() {
            let d = resolve_go(4, "B", false, |_| Some(lsp_range(3, 0, 4, 11)));
            assert!(d.narrowed);
            assert_eq!(d.name.as_deref(), Some("B"));
            assert_eq!((d.start_line, d.end_line), (4, 5));
        }
    }

    /// Issue #952: a definition that lands on a type's name shows the whole
    /// declaration (head + member units), only `end_line` moving.
    mod type_peek {
        use super::go_member_narrowing::{resolve_in, resolve_in_with};
        use super::*;

        const TS_SRC: &str = "// pad\n/** A counter. */\nexport class Counter {\n  count = 0;\n\n  constructor(n: number) {\n    this.count = n;\n  }\n\n  inc(): void {\n    this.count++;\n  }\n}\n\nclass Empty {\n  inc() {}\n}\n";

        fn ts(line0: u32, needle: &str) -> DeclRef {
            resolve_in("c.ts", TS_SRC, line0, needle, false, |_| None)
        }

        #[test]
        fn ts_class_name_extends_to_the_closing_brace() {
            let d = ts(2, "Counter");
            assert!(d.is_definition_site);
            assert_eq!(d.key.as_deref(), Some("class:Counter"));
            assert_eq!(d.name.as_deref(), Some("Counter"));
            assert_eq!(d.kind, Some(DeclKind::Class));
            assert!(!d.narrowed);
            // The head unit alone is lines 2-5 (doc comment .. field); the
            // class ends at line 13.
            assert_eq!(d.end_line, 13);
            let head_end = {
                let outline = serpiff_lang::outline("c.ts", TS_SRC.as_bytes());
                let serpiff_lang::Outline::Decls(decls) = outline else {
                    panic!("outline")
                };
                decls
                    .iter()
                    .find(|x| x.key == "class:Counter")
                    .unwrap()
                    .clone()
            };
            assert_eq!(d.head_end_line, Some(head_end.end_line));
            assert_eq!(d.start_line, head_end.start_line);
            assert!(head_end.end_line < 13);
        }

        /// tsc's shape: a `target_range` over the whole class, different from
        /// the name's selection. The position is on the unit's own name, so
        /// it is not narrowed, and the class is extended as usual.
        #[test]
        fn tsc_shape_with_a_whole_class_target_range_is_extended_and_not_narrowed() {
            let d = resolve_in("c.ts", TS_SRC, 2, "Counter", false, |_| {
                Some(lsp_range(1, 0, 12, 1))
            });
            assert!(d.is_definition_site);
            assert!(!d.narrowed);
            assert_eq!(d.name.as_deref(), Some("Counter"));
            assert_eq!(d.end_line, 13);
            assert!(d.head_end_line.is_some_and(|e| e < 13));
        }

        /// A Usages / Callers row made by the split shows its own unit: not
        /// extended, `head_end_line` stays `None`.
        #[test]
        fn a_split_row_is_not_extended() {
            let d = resolve_in_with("c.ts", TS_SRC, 2, "Counter", false, |_| None, false);
            assert!(d.is_definition_site);
            assert_eq!(d.key.as_deref(), Some("class:Counter"));
            assert!(d.end_line < 13);
            assert_eq!(d.head_end_line, None);
        }

        #[test]
        fn only_kinds_that_can_be_a_type_are_asked() {
            use DeclKind::*;
            for k in [
                Class, Struct, Union, Enum, Interface, Trait, Actor, Protocol, Extension,
            ] {
                assert!(can_be_type(k), "{k:?}");
            }
            for k in [
                Func, Method, Header, Section, Const, Var, Type, Stmt, Namespace,
            ] {
                assert!(!can_be_type(k), "{k:?}");
            }
        }

        #[test]
        fn ts_class_without_fields_is_whole() {
            let d = ts(14, "Empty");
            assert_eq!(d.key.as_deref(), Some("class:Empty"));
            assert_eq!((d.start_line, d.end_line), (15, 17));
            assert_eq!(d.head_end_line, Some(15));
            assert!(!d.narrowed);
        }

        #[test]
        fn ts_method_name_and_field_do_not_extend() {
            // A method head is its own unit and not a type.
            let m = ts(9, "inc");
            assert!(m.is_definition_site);
            assert_eq!(m.key.as_deref(), Some("method:Counter.inc"));
            // The last method's unit runs on to the class's `}` and the
            // blank line after it: the outline's own range, unchanged.
            assert_eq!((m.start_line, m.end_line), (10, 14));
            assert_eq!(m.head_end_line, None);
            // A field: not a definition site of the head, no extension.
            let f = ts(3, "count");
            assert!(!f.is_definition_site);
            assert!(f.end_line < 13);
        }

        #[test]
        fn java_class_name_extends_to_the_closing_brace() {
            let src = "package p;\n\npublic class Counter {\n    int count;\n\n    void inc() {\n        count++;\n    }\n\n    void dec() {}\n}\n";
            let d = resolve_in("Counter.java", src, 2, "Counter", false, |_| None);
            assert!(d.is_definition_site);
            assert_eq!(d.name.as_deref(), Some("Counter"));
            assert_eq!(d.end_line, 11);
            assert_eq!(d.head_end_line, Some(5));
            assert!(!d.narrowed);
            // A method name resolves to its own unit.
            let m = resolve_in("Counter.java", src, 5, "inc", false, |_| None);
            assert!(m.end_line < 11);
        }

        #[test]
        fn go_and_rust_structs_are_unchanged() {
            let go = "package foo\n\ntype S struct {\n\tA int\n\tB string\n}\n";
            let d = resolve_in("s.go", go, 2, "S", false, |_| None);
            assert_eq!((d.start_line, d.end_line), (3, 6));
            assert_eq!(d.head_end_line, None);
            let rs = "struct S {\n    a: i32,\n    b: i32,\n}\n";
            let d = resolve_in("s.rs", rs, 0, "S", false, |_| None);
            assert_eq!((d.start_line, d.end_line), (1, 4));
        }
    }

    /// `resolve_at_line` (the entry point the hover route actually uses)
    /// distinguishing a declaration's own name from a same-named
    /// occurrence elsewhere on the *same line* — the one-liner
    /// `func Foo() int { return Foo() }` has both, and only the first
    /// (the declaration) may report `is_definition_site: true`.
    #[test]
    fn resolve_at_line_marks_the_declarations_own_name_but_not_a_recursive_call() {
        const REC_SRC: &str = "package foo\n\nfunc Foo() int { return Foo() }\n";
        let tmp = TempDir::new().expect("tempdir");
        let repo_dir = init_repo().0;
        write_file(repo_dir.path(), "rec.go", REC_SRC);
        commit_all(repo_dir.path(), "base");
        run(
            repo_dir.path(),
            &["remote", "add", "origin", "git@github.com:o/r.git"],
        );

        let svc = service(&tmp);
        let repo = svc.register_repo(repo_dir.path(), None).expect("register");
        let session = svc
            .create_session_assigned(CreateSession {
                repo_id: repo.id,
                kind: SessionKind::LocalBranch {
                    name: "main".to_string(),
                },
                title: None,
                base_ref: Some("main".to_string()),
                external_worktree: None,
            })
            .expect("create session");

        let bytes = std::fs::read(session.worktree_path.join("rec.go")).expect("read rec.go");
        let line_text = "func Foo() int { return Foo() }";
        let decl_char = line_text.find("Foo").unwrap();
        let call_char = line_text.rfind("Foo").unwrap();
        assert_ne!(decl_char, call_char, "fixture must have two occurrences");

        let on_name = resolve_at_line(
            &svc,
            session.id,
            RefScope::Head,
            "rec.go",
            &bytes,
            3,
            decl_char,
        )
        .expect("resolve_at_line");
        assert!(on_name.is_definition_site, "the declaration's own name");

        let on_call = resolve_at_line(
            &svc,
            session.id,
            RefScope::Head,
            "rec.go",
            &bytes,
            3,
            call_char,
        )
        .expect("resolve_at_line");
        assert!(
            !on_call.is_definition_site,
            "a recursive call is not the definition site"
        );
    }

    #[test]
    fn resolves_a_line_inside_the_diff_but_outside_any_declaration() {
        // There is no such line in Go source in practice (`outline`
        // partitions the whole file, including blank lines, into the
        // nearest declaration), so this instead exercises the "no line
        // there at all" edge via a line index gopls would never actually
        // send in practice — the point is that `key` comes back `None`
        // without panicking, and `in_diff` still gets computed correctly
        // from the file's diff membership alone.
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        let loc = location("a.go", 999, 0);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert!(decl_ref.in_repo);
        assert!(decl_ref.in_diff);
        assert_eq!(decl_ref.key, None);
        assert_eq!(decl_ref.name, None);
        assert_eq!(decl_ref.kind, None);
        assert_eq!(decl_ref.start_line, 1000);
        assert_eq!(decl_ref.end_line, 1000);
        // No declaration to report review state for, even though the file
        // itself is in the diff.
        assert_eq!(decl_ref.status, None);
        assert_eq!(decl_ref.viewed, None);
    }

    #[test]
    fn resolves_a_declaration_outside_the_diff() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        let loc = location("unchanged.go", 2, 5);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert_eq!(decl_ref.path, "unchanged.go");
        assert_eq!(decl_ref.key.as_deref(), Some("func:Foo"));
        assert!(decl_ref.in_repo);
        assert!(!decl_ref.in_diff);
        assert_eq!(decl_ref.status, None);
        assert_eq!(decl_ref.viewed, None);
        assert_eq!(decl_ref.changed_since_viewed, None);
    }

    #[test]
    fn resolves_a_non_go_file() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        let loc = location("b.txt", 0, 0);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert_eq!(decl_ref.path, "b.txt");
        assert_eq!(decl_ref.key, None);
        assert_eq!(decl_ref.name, None);
        assert_eq!(decl_ref.kind, None);
        assert_eq!(decl_ref.start_line, 1);
        assert_eq!(decl_ref.end_line, 1);
        assert!(decl_ref.in_repo);
        // b.txt isn't part of this diff at all (untouched by `feature`).
        assert!(!decl_ref.in_diff);
        // `key` is `None` here, so `name_span` must be too.
        assert_eq!(decl_ref.name_span, None);
    }

    #[test]
    fn resolves_a_location_outside_the_repository() {
        let tmp = TempDir::new().expect("tempdir");
        let (svc, repo_id, _repo_dir) = repo_with_go_file(&tmp);
        let session = create_feature_session(&svc, repo_id);

        let outside_path = abs("/usr/lib/go/src/fmt/print.go");
        let loc = location(&outside_path, 10, 2);
        let decl_ref = resolve(
            &svc,
            session.id,
            RefScope::Head,
            &session.worktree_path,
            &loc,
        )
        .expect("resolve");

        assert_eq!(decl_ref.path, outside_path);
        assert!(!decl_ref.in_repo);
        assert!(!decl_ref.in_diff);
        assert_eq!(decl_ref.key, None);
        assert_eq!(decl_ref.start_line, 11);
        assert_eq!(decl_ref.end_line, 11);
        assert_eq!(decl_ref.name_span, None);
    }

    #[test]
    fn resolve_worktree_path_rejects_absolute_and_dotdot_and_empty() {
        let root = Path::new("/repo/worktree");
        assert!(resolve_worktree_path(root, "").is_err());
        assert!(resolve_worktree_path(root, "/etc/passwd").is_err());
        assert!(resolve_worktree_path(root, "../secret").is_err());
        assert!(resolve_worktree_path(root, "a/../../secret").is_err());
        assert!(resolve_worktree_path(root, "./a.go").is_err());
    }

    #[test]
    fn resolve_worktree_path_accepts_a_plain_relative_path() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(worktree.join("pkg")).expect("mkdir");
        std::fs::write(worktree.join("pkg/a.go"), "package pkg\n").expect("write");

        let resolved = resolve_worktree_path(&worktree, "pkg/a.go").expect("resolve");
        assert_eq!(
            resolved,
            worktree
                .join("pkg/a.go")
                .canonicalize()
                .expect("canonicalize")
        );
    }

    #[test]
    fn resolve_worktree_path_requires_the_path_to_exist() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(&worktree).expect("mkdir");

        match resolve_worktree_path(&worktree, "nope.go") {
            Err(Error::PathNotFound(_)) => {}
            other => panic!("expected PathNotFound, got {other:?}"),
        }
    }

    #[test]
    fn resolve_worktree_path_rejects_a_symlink_that_escapes_the_worktree() {
        let tmp = TempDir::new().expect("tempdir");
        let outside = tmp.path().join("secret.txt");
        std::fs::write(&outside, "super secret").expect("write outside file");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(&worktree).expect("mkdir");
        // A committed file in the branch under review, planted as a
        // symlink pointing outside the worktree entirely — the exact
        // shape of a malicious PR this check exists to defeat.
        if !try_symlink_file(&outside, &worktree.join("notes.txt")) {
            return;
        }

        match resolve_worktree_path(&worktree, "notes.txt") {
            Err(Error::PathNotFound(_)) => {}
            other => panic!("expected PathNotFound, got {other:?}"),
        }
    }

    #[test]
    fn resolve_worktree_path_allows_a_symlink_that_stays_inside_the_worktree() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(&worktree).expect("mkdir");
        std::fs::write(worktree.join("real.txt"), "hi").expect("write");
        // A symlink to another file in the *same* worktree is legitimate
        // (nothing escapes) and must still resolve.
        if !try_symlink_file(&worktree.join("real.txt"), &worktree.join("link.txt")) {
            return;
        }

        let resolved = resolve_worktree_path(&worktree, "link.txt").expect("resolve");
        assert_eq!(std::fs::read_to_string(resolved).expect("read"), "hi");
    }

    #[test]
    fn read_source_returns_text_and_decls_for_a_go_file() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        write_file(&worktree, "a.go", GO_BASE);

        let source = read_source(&worktree, "a.go", 5 * 1024 * 1024).expect("read_source");
        assert_eq!(source.text, GO_BASE);
        let decls = source.decls.expect("decls");
        assert!(decls.iter().any(|d| d.key == "func:Foo"));
        assert_eq!(source.unavailable, None);
    }

    #[test]
    fn read_source_reports_unsupported_for_a_non_go_file() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        write_file(&worktree, "b.txt", "hello\n");

        let source = read_source(&worktree, "b.txt", 5 * 1024 * 1024).expect("read_source");
        assert_eq!(source.text, "hello\n");
        assert_eq!(source.decls, None);
        assert_eq!(source.unavailable, Some(SourceUnavailable::Unsupported));
    }

    #[test]
    fn read_source_reports_too_large_above_the_byte_cap() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        write_file(&worktree, "big.txt", &"x".repeat(200));

        let source = read_source(&worktree, "big.txt", 100).expect("read_source");
        assert_eq!(source.text, "");
        assert_eq!(source.decls, None);
        assert_eq!(source.unavailable, Some(SourceUnavailable::TooLarge));
    }

    #[test]
    fn read_source_reports_binary_for_non_utf8_content() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(&worktree).expect("mkdir");
        std::fs::write(worktree.join("bin.dat"), [0xff, 0xfe, 0x00, 0x01]).expect("write");

        let source = read_source(&worktree, "bin.dat", 5 * 1024 * 1024).expect("read_source");
        assert_eq!(source.text, "");
        assert_eq!(source.unavailable, Some(SourceUnavailable::Binary));
    }

    #[test]
    fn read_source_rejects_a_path_escaping_the_worktree() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(&worktree).expect("mkdir");

        match read_source(&worktree, "../outside.txt", 5 * 1024 * 1024) {
            Err(Error::InvalidPath(_)) => {}
            other => panic!("expected InvalidPath, got {other:?}"),
        }
    }

    #[test]
    fn read_source_rejects_a_symlink_escaping_the_worktree() {
        // The reported end-to-end repro: a PR commits `notes.txt` as a
        // symlink to a file outside the worktree; `source` must not read
        // through it.
        let tmp = TempDir::new().expect("tempdir");
        let outside = tmp.path().join("id_rsa");
        std::fs::write(&outside, "-----BEGIN PRIVATE KEY-----").expect("write");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(&worktree).expect("mkdir");
        if !try_symlink_file(&outside, &worktree.join("notes.txt")) {
            return;
        }

        match read_source(&worktree, "notes.txt", 5 * 1024 * 1024) {
            Err(Error::PathNotFound(_)) => {}
            other => panic!("expected PathNotFound, got {other:?}"),
        }
    }

    #[test]
    fn read_source_reports_not_found_for_a_missing_file() {
        let tmp = TempDir::new().expect("tempdir");
        let worktree = tmp.path().join("wt");
        std::fs::create_dir_all(&worktree).expect("mkdir");

        match read_source(&worktree, "nope.go", 5 * 1024 * 1024) {
            Err(Error::PathNotFound(_)) => {}
            other => panic!("expected PathNotFound, got {other:?}"),
        }
    }

    #[test]
    fn line_text_strips_trailing_terminator_and_is_one_based() {
        let text = "first\nsecond\nthird";
        assert_eq!(line_text(text, 1), Some("first"));
        assert_eq!(line_text(text, 2), Some("second"));
        assert_eq!(line_text(text, 3), Some("third"));
        assert_eq!(line_text(text, 4), None);
        assert_eq!(line_text(text, 0), None);
    }

    #[test]
    fn line_count_matches_split_lines() {
        assert_eq!(line_count(""), 0);
        assert_eq!(line_count("a"), 1);
        assert_eq!(line_count("a\nb"), 2);
        assert_eq!(line_count("a\nb\n"), 2);
    }
}
