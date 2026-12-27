//! Public data types: positions/ranges/locations kept independent of
//! `lsp_types` (so a caller of this crate doesn't need that crate too),
//! plus the server's configuration and observable lifecycle state.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

/// The future [`FallbackDirResolver`] returns.
pub type FallbackDirFuture = Pin<Box<dyn Future<Output = Option<PathBuf>> + Send>>;

/// A callback [`crate::server::spawn_and_initialize`] invokes, fresh, on
/// EVERY spawn attempt (not once, at [`LspConfig`]-construction time — see
/// [`LspConfig::fallback_dir_resolver`]'s own doc for why that distinction
/// matters, Issue #130 stage 2 review "s5") to get the directory
/// [`crate::resolve::resolve_command_with_fallback_dir`] should also try.
/// `Arc<dyn Fn...>` (not a plain closure type parameter) because
/// [`LspConfig`] has to be able to name and clone this as an ordinary
/// field, the same way it already does for `command`/`args`.
pub type FallbackDirResolver = Arc<dyn Fn() -> FallbackDirFuture + Send + Sync>;

/// [`LspConfig::on_initialized`]'s own closure type — see that field's doc.
pub type InitializedHook = Arc<dyn Fn() + Send + Sync>;

/// A position in a text document. `line` is 0-based; `character` is a
/// UTF-16 code unit offset into that line — the LSP default encoding, which
/// is what every position in this crate's public API uses. Rust code
/// generally counts in `char`s instead; [`crate::position_from_char`] and
/// [`crate::char_index_from_position`] are the two conversion directions,
/// and the only place in this crate where UTF-16 is dealt with directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Position {
    /// 0-based line number.
    pub line: u32,
    /// 0-based UTF-16 code unit offset into the line.
    pub character: u32,
}

/// A `[start, end)` span of [`Position`]s within one file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Range {
    pub start: Position,
    pub end: Position,
}

/// A location in a source file.
///
/// `path` is relative to [`LspConfig::root`] when the location falls under
/// it (the common case: a file in the worktree being reviewed). A location
/// outside `root` — GOROOT, a dependency in the module cache, ... — keeps an
/// absolute `path` instead, so a caller can tell "elsewhere in this repo"
/// and "not in this repo at all" apart without doing its own prefix check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Location {
    pub path: PathBuf,
    /// The identifier's own range — for a `textDocument/definition` result,
    /// this is the range a plain [`lsp_types::Location`] response carries,
    /// or a `LocationLink`'s own `target_selection_range` (see
    /// [`crate::convert::normalize_definition`]).
    pub range: Range,
    /// A fuller range for the SAME location, when the response distinguished
    /// one — `Some` only for a `LocationLink`'s own `target_range` (a tsc
    /// `definition` response; gopls has never been observed to send
    /// `LocationLink` responses at all, always a plain `Location`/`Location[]`,
    /// 2026-09-27), `None` otherwise. `core::refs` reads this to narrow a
    /// NESTED declaration reference's own displayed range/name to this
    /// location's own, rather than the enclosing declaration unit's — see
    /// `serpiff_core::refs::DeclRef::narrowed`'s own doc for the full
    /// reasoning (this crate itself has no notion of "narrowing"; it just
    /// carries the extra range through when the wire response has one).
    /// When it is `None`, `core::refs` falls back to tree-sitter's
    /// `serpiff_lang::member_span` (Issue #319).
    pub target_range: Option<Range>,
}

/// The result of `textDocument/hover`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hover {
    /// Markdown. gopls's `contents` (a `MarkedString`, a `MarkedString[]`,
    /// or a `MarkupContent`, per the LSP spec) is flattened to this one
    /// string.
    pub contents: String,
    /// The range of the identifier the hover applies to, when gopls sends
    /// one.
    pub range: Option<Range>,
}

/// One call from `callHierarchy/outgoingCalls` (a declaration that the
/// queried position's declaration calls) or `callHierarchy/incomingCalls`
/// (a declaration that calls it — [`crate::LspServer::incoming_calls`]; the
/// fields below then describe the CALLER, and `from_ranges` are positions in
/// the caller's own file — docs/design.md §12).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CallTarget {
    /// The callee's name.
    pub name: String,
    /// The callee's full declaration range.
    pub location: Location,
    /// The narrower range covering just the callee's name, within the same
    /// file as `location`.
    pub selection: Range,
    /// Where THIS call is actually made, in the CALLER's own file (see
    /// docs/design.md §12, "実際の呼び出し行") — gopls'
    /// `CallHierarchyOutgoingCall.fromRanges`, which it always returns
    /// at least one of for a real outgoing call (never empty in
    /// practice). Source order, i.e. `[0]` is the first
    /// call site in the caller if the same callee is invoked more than
    /// once.
    pub from_ranges: Vec<Range>,
    /// The callee's own `SymbolKind`, from `CallHierarchyItem.kind` — carried
    /// through only so a caller can tell a real call apart from
    /// rust-analyzer's enum-variant/tuple-struct-constructor callees (Issue
    /// #164 stage 3, docs/design.md §8 "Rust" → "Calls（§12）への影響"; see
    /// [`SymbolKind::is_constructor_like`]). gopls/tsc always report
    /// [`SymbolKind::Other`] here in practice (never observed to report a
    /// callee as an enum member or a struct), so this field changes nothing
    /// for them.
    pub kind: SymbolKind,
}

/// The callee's kind, as reported in `CallHierarchyItem.kind`
/// (`lsp_types::SymbolKind` over the wire) — not an exhaustive mirror of
/// LSP's `SymbolKind` (this crate's public API stays independent of
/// `lsp_types`, per this module's own doc): only the kinds
/// [`SymbolKind::is_constructor_like`]/[`SymbolKind::is_value_like`] care
/// about get their own variant, everything else (including the ordinary
/// `Function`/`Method` case) collapses into [`SymbolKind::Other`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SymbolKind {
    /// An enum variant (wire `SymbolKind::ENUM_MEMBER`) — rust-analyzer
    /// reports this as `to.kind` for an enum-variant construction, e.g.
    /// `Error::InvalidPath(..)`.
    EnumMember,
    /// A struct (wire `SymbolKind::STRUCT`) — rust-analyzer reports this as
    /// `to.kind` for a tuple-struct constructor call.
    Struct,
    /// A property (wire `SymbolKind::PROPERTY`, 7) — kotlin-lsp's
    /// `outgoingCalls` mixes property references into `to` (Issue #245,
    /// docs/design.md §8 "Kotlin" → "Calls（§12、全言語の変更）").
    Property,
    /// A field (wire `SymbolKind::FIELD`, 8) — same rationale as
    /// [`SymbolKind::Property`].
    Field,
    /// A variable (wire `SymbolKind::VARIABLE`, 13) — same rationale as
    /// [`SymbolKind::Property`].
    Variable,
    /// A constant (wire `SymbolKind::CONSTANT`, 14) — kotlin-lsp reports
    /// this for a `const val`/companion-object constant reference (Issue
    /// #245; observed against kotlinpoet's `FunSpec.Companion.GETTER`).
    Constant,
    /// A file (wire `SymbolKind::FILE`, 1) — an incoming call whose caller
    /// is a whole file, not a declaration (docs/design.md §12 "呼び出し元
    /// （incoming、Issue #55）").
    File,
    /// A module (wire `SymbolKind::MODULE`, 2) — tsc reports a caller that
    /// is the file itself (a top-level call, a call inside an anonymous
    /// `it(() => …)` callback) as this; same handling as
    /// [`SymbolKind::File`].
    Module,
    /// Any other kind, including `Function`/`Method` (the ordinary case for
    /// an actual call).
    Other,
}

impl SymbolKind {
    /// True for a caller reported as a whole file rather than a declaration
    /// ([`SymbolKind::File`] / [`SymbolKind::Module`]): the `lsp/callers`
    /// route resolves the enclosing declaration unit of each call site
    /// instead of the item's own name (docs/design.md §12 "呼び出し元
    /// （incoming、Issue #55）").
    pub fn is_file_like(self) -> bool {
        matches!(self, SymbolKind::File | SymbolKind::Module)
    }

    /// True for a callee kind that `callHierarchy/outgoingCalls` reports for
    /// something that isn't really a call: an enum-variant construction or a
    /// tuple-struct constructor call (docs/design.md §8 "Rust" → "Calls
    /// （§12）への影響"). This runs BEFORE `core::refs::resolve_many`, so if
    /// rust-analyzer ever reported `std`'s own `Ok`/`Err` here (both enum
    /// variants) they WOULD reach this check and get dropped as
    /// `EnumMember`, same as any other — in practice an out-of-repository
    /// callee like that is instead kept off the Calls tree entirely by
    /// `lib/callsTree.ts`'s `shownCalls` (`in_repo`), a separate mechanism
    /// downstream of this one, not by this function ignoring it. Named
    /// after WHAT it recognizes, not WHERE it's used: `serpiff-server`'s
    /// `calls` route is the only caller today, but the rule itself is
    /// language-agnostic (gopls/tsc have never been observed to report
    /// either kind here).
    pub fn is_constructor_like(self) -> bool {
        matches!(self, SymbolKind::EnumMember | SymbolKind::Struct)
    }

    /// True for a callee kind that's a property/field/variable/constant
    /// reference rather than an actual call (docs/design.md §8 "Kotlin" →
    /// "Calls（§12、全言語の変更）", Issue #245): kotlin-lsp's
    /// `callHierarchy/outgoingCalls` mixes these into `to` (a property
    /// getter/setter reference, a captured local, a companion-object
    /// constant, ...) alongside real calls. Same shape as
    /// [`SymbolKind::is_constructor_like`] — a language-agnostic rule keyed
    /// only on `kind` — kept as a separate method (not folded into
    /// `is_constructor_like`) since the two rules were introduced for
    /// different languages, for different reasons, in different Issues.
    pub fn is_value_like(self) -> bool {
        matches!(
            self,
            SymbolKind::Property | SymbolKind::Field | SymbolKind::Variable | SymbolKind::Constant
        )
    }
}

/// How to reach and run a language server, and how long to wait for it.
///
/// `#[derive(Clone)]` only — [`LspConfig::fallback_dir_resolver`]'s
/// `Arc<dyn Fn...>` has no `Debug` impl of its own (a trait object over a
/// bare `Fn`, not one that requires it), so this type has a hand-written
/// [`std::fmt::Debug`] below instead of a derived one.
#[derive(Clone)]
pub struct LspConfig {
    /// The executable to run — looked up on `PATH` unless it contains a
    /// path separator (`/`, or `\` too on Windows), in which case it's used
    /// as an explicit path, unresolved. Default: `"gopls"`.
    ///
    /// A bare name is resolved via [`crate::resolve::resolve_command`]
    /// before spawning, not handed to the OS as-is — see that function's
    /// own doc. On every platform but Windows this is a no-op (Unix `PATH`
    /// lookup already does the right thing, including for a Unix npm shim,
    /// which `execve`s the real binary directly); on Windows, whether a
    /// `PATH` hit that turns out to be an npm shim (`<name>.cmd`) gets
    /// resolved to a native executable at all is controlled separately by
    /// [`LspConfig::resolve_npm_shim`] — see that field's own doc for why.
    pub command: String,
    /// Extra arguments passed to `command` on every spawn — e.g.
    /// TypeScript 7's `tsc` needs `["--lsp", "--stdio"]`; gopls needs none.
    /// Default: empty.
    pub args: Vec<String>,
    /// Whether [`crate::resolve::resolve_command`] should try to resolve an
    /// npm shim found on `PATH` (Windows only; a no-op everywhere else).
    /// Default: `false`.
    ///
    /// Deliberately a caller-supplied flag, not something
    /// [`crate::resolve::resolve_command`] guesses from `command` itself
    /// (review fix r7, 2026-09-26): the npm-shim resolution it enables
    /// looks specifically for the `typescript` npm package's own
    /// `@typescript/typescript-<platform>-<arch>` layout, so it must only
    /// ever run for the `typescript` language's own config — a `gopls.cmd`
    /// (however unlikely) is not that package, and a failure message
    /// talking about "TypeScript 7 or newer" for a Go command would be
    /// actively misleading. `serpiff-core`'s `LspManager` sets this `true`
    /// only when building the `typescript` language's `LspConfig`.
    pub resolve_npm_shim: bool,
    /// Resolves the one more directory
    /// [`crate::resolve::resolve_command_with_fallback_dir`] should also try
    /// for a bare [`LspConfig::command`], once the ordinary `PATH` search
    /// alone doesn't find it (Issue #115/#130 stage 2): the directory
    /// serpiff's own "Install…" flow just installed (or previously
    /// installed) this language's server into, which may not be on this
    /// PROCESS's own `PATH` even once the binary exists on disk —
    /// `serpiff-core`'s `LspManager::get` sets this to a closure over its
    /// own `lsp::install::InstallDirCache` (`go env`/`npm prefix -g`,
    /// cached) whenever the plain `command` doesn't already resolve.
    ///
    /// A RESOLVER — invoked fresh by [`crate::server::spawn_and_initialize`]
    /// on every actual spawn attempt — rather than an already-resolved
    /// `Option<PathBuf>` computed once when this `LspConfig` was built
    /// (Issue #130 stage 2 review, "s5"): resolving it eagerly, inside
    /// `LspManager::get`, would mean awaiting a `go env`/`npm prefix -g`
    /// subprocess call BETWEEN that method's LRU-eviction step and its own
    /// insert, letting a burst of concurrent `get` calls (each blocked on
    /// that same await) all decide "not at capacity yet" before any of
    /// them actually inserts, transiently exceeding that language's own
    /// `max_servers` cap (`core::config::LspServerConfig::max_servers`) —
    /// and it would freeze this language's fallback directory at whatever
    /// it was the FIRST time this (session, language) pair was ever
    /// spawned, so installing the server only AFTER that first attempt
    /// (but before a later respawn) would never be picked up. Deferring
    /// resolution to the spawn itself — which already happens lazily, off
    /// `get`'s own call path — fixes both: `get` never awaits this at all,
    /// and every fresh spawn attempt (including one after `POST
    /// /api/lsp/{lang}/install`'s own `reset_failed`) re-resolves against
    /// whatever's true right now.
    ///
    /// `None` (the default here) is a plain no-op: no extra directory is
    /// ever searched, same as before this field existed. Ignored entirely
    /// for an explicit-path `command` (see
    /// [`crate::resolve::resolve_command_with_fallback_dir`]'s own doc).
    pub fallback_dir_resolver: Option<FallbackDirResolver>,
    /// Called (synchronously, so it must be quick) each time a spawned process has answered
    /// `initialize` and been installed as the current session. `serpiff-core`'s `LspManager`
    /// uses it to record when each language last started (docs/design.md §8 「入っている
    /// 言語サーバーの更新」). Default: `None`.
    pub on_initialized: Option<InitializedHook>,
    /// The worktree the language server should treat as its workspace
    /// root: `initialize`'s `rootUri`, and the subprocess's working
    /// directory.
    pub root: PathBuf,
    /// How long to wait for `initialize` to complete before giving up and
    /// moving to [`LspState::Failed`]. Default: 30s.
    pub initialize_timeout: Duration,
    /// How long to wait for any one request's response before returning
    /// [`crate::Error::Timeout`]. Default: 10s.
    pub request_timeout: Duration,
    /// How long after a successful spawn the entry may stay
    /// [`LspState::Starting`] with no readiness notification at all before
    /// it is treated as [`LspState::Ready`] anyway (the "escape hatch" of
    /// [`LspConfig::readiness_signal`]). Default:
    /// [`DEFAULT_READY_ESCAPE_HATCH`] (10s). Roslyn ignores it and keeps its
    /// own, longer wait.
    ///
    /// Not exposed in `config.toml`: it exists for the real-server tests.
    /// On a loaded dev machine clangd's index `begin` can arrive after 10
    /// seconds, so the hatch fires first and a test that wants to prove
    /// Ready came from the index's `end` cannot tell the two apart by elapsed
    /// time; such a test makes this long (docs/design.md §8, Issue #576).
    pub ready_escape_hatch: Duration,
    /// Sent as `initialize`'s own `initializationOptions`, if set —
    /// language-server-specific settings that have no LSP capability of
    /// their own (docs/design.md §8 "起動の設定"; `serpiff-core`'s
    /// `LspManager::get` sets this for Rust's `checkOnSave`/`cachePriming`/
    /// `hover.memoryLayout`, none for Go/TypeScript). Default: `None`
    /// (the key is omitted from `initialize`'s params entirely, not sent as
    /// `null`).
    pub initialization_options: Option<serde_json::Value>,
    /// Which "準備中" readiness-signal protocol this language server speaks,
    /// if any (docs/design.md §8 "準備中", generalized for Issue #245 —
    /// originally Rust-only as a plain `server_status_notifications: bool`).
    /// `None` (the default) for gopls/tsc: neither ever sends a readiness
    /// notification, so a spawned session goes straight to
    /// [`LspState::Ready`]. `Some(ReadinessSignal::RustServerStatus)` also
    /// controls whether `initialize` advertises
    /// `capabilities.experimental.serverStatusNotification: true` (rust-analyzer
    /// only sends `experimental/serverStatus` once the client asks for it
    /// this way); `Some(ReadinessSignal::IntellijWorkspaceImport)` needs no
    /// extra capability (kotlin-lsp sends `intellij/workspaceImportState`
    /// unconditionally). Either way, [`crate::LspServer`]'s generic
    /// `Starting`/`Ready`/10-second-escape-hatch machinery
    /// (module doc, "準備中") applies the same regardless of which signal is
    /// configured — only the parsing of the notification itself differs.
    pub readiness_signal: Option<ReadinessSignal>,
    /// Extra environment variables set on the spawned process, in addition
    /// to whatever it already inherits from this process's own environment
    /// — e.g. Rust's shared `CARGO_TARGET_DIR` (docs/design.md §8). Combined
    /// with [`LspConfig::remove_env`] a variable is removed and set again to a
    /// cleaned value (Perl's `PERL5LIB` / `PERLLIB`). Default: empty (inherits
    /// the parent environment unchanged).
    pub extra_env: Vec<(String, String)>,
    /// Environment variables removed from the spawned process's inherited
    /// environment (applied before [`LspConfig::extra_env`]) — Python's
    /// `VIRTUAL_ENV` and `CONDA_PREFIX`, so the venv of the shell serpiff was started from does
    /// not leak into the reviewed project (docs/design.md §8 "Python"); Perl's
    /// `PERL5OPT` and `PERL_USE_UNSAFE_INC` (removed for good), and `PERL5LIB` /
    /// `PERLLIB` (removed, then set again through [`LspConfig::extra_env`] with
    /// their relative elements dropped; docs/design.md §8 "Perl"). Default: empty.
    pub remove_env: Vec<String>,
    /// The `languageId` to send `textDocument/didOpen` with before the
    /// first hover/definition/prepareCallHierarchy call touches a given
    /// file in this process, or `None` (the default) to never send
    /// `didOpen` at all (docs/design.md §8 "起動の設定", Issue #245):
    /// gopls/tsc/rust-analyzer read the worktree straight off disk and are
    /// never told to open anything; kotlin-lsp needs `didOpen` (measured:
    /// `null` forever without it once a build system introduces per-module
    /// source roots) with `languageId: "kotlin"`, and so does sourcekit-lsp
    /// (Issue #246, docs/design.md §8 "Swift" → "起動の設定": it answers
    /// nothing — `-32001 No language service` — for a document it hasn't
    /// been told is open) with `languageId: "swift"`. Kept as the languageId
    /// string itself, not a plain `bool`, so each language passes its own
    /// id. The opened-file
    /// set is per [`crate::LspServer`] SESSION (i.e. per process) — see that
    /// type's own doc — reset to empty on every (re)spawn; `didClose` is
    /// never sent (serpiff never edits a file, and a head update restarts
    /// the whole process anyway).
    pub open_documents_language_id: Option<String>,
    /// Resolves the absolute directories to advertise as `initialize`'s own
    /// `workspaceFolders`, or `None` to omit that field entirely (docs/design.md
    /// §8 "起動の設定"). Kotlin (Issue #245): kotlin-lsp only imports a
    /// Gradle/Maven project whose build files it's told about this way —
    /// `serpiff-core`'s `LspManager::apply_launch_settings` sets this to a
    /// closure that scans the worktree (direct children, then one level
    /// deeper, per docs/design.md §8's search rule). Swift (Issue #246):
    /// sourcekit-lsp finds no SwiftPM package whose `Package.swift` sits
    /// below `rootUri` unless that directory is listed here, so the closure
    /// returns the root plus the package directory it finds.
    /// [`LspConfig::root`]'s own `rootUri` is unaffected either way. `None`
    /// (the default) for every other language. An EMPTY list also omits the
    /// field (Swift's answer when the root itself is the package, or no
    /// package is found — the same `initialize` as without a resolver).
    /// Run on a blocking thread ([`tokio::task::spawn_blocking`]): it walks
    /// the worktree.
    ///
    /// A RESOLVER — invoked fresh by [`crate::server::spawn_and_initialize`]
    /// on every actual spawn attempt, not a `Vec<PathBuf>` computed once
    /// when this `LspConfig` was built (review fix b2, 2026-09-29): a
    /// `LspConfig` is built once, the first time a (session, language) pair
    /// is ever used ([`serpiff_core::lsp::LspManager::get`]), but the
    /// process it describes is spawned again on every restart (a
    /// push-follow head update) — freezing the scan at whatever the
    /// worktree looked like the FIRST time would miss a build file that
    /// only appears (or moves) in a LATER commit. Deliberately synchronous
    /// (unlike [`FallbackDirResolver`]'s own future-returning shape) —
    /// the scan itself is a handful of `stat`/`read_dir` calls, not
    /// something worth a subprocess or an `.await`.
    pub workspace_folders_resolver: Option<WorkspaceFoldersResolver>,
    /// A request sent right after `initialized`, whose RESPONSE (rather
    /// than an `experimental/serverStatus` notification) is what moves a
    /// fresh spawn from [`LspState::Starting`] to [`LspState::Ready`]
    /// (docs/design.md §8 "Swift": sourcekit-lsp's `workspace/synchronize
    /// {"index": true}` blocks until its initial indexing is done). An
    /// error response (an older server that doesn't know the method) also
    /// counts as ready; a closed connection doesn't (the ordinary
    /// process-death handling takes over). Deliberately NOT bounded by
    /// [`LspConfig::request_timeout`] — indexing a big package can take
    /// minutes. Default: `None` (ready as soon as `initialize` succeeds,
    /// unless [`LspConfig::readiness_signal`] says otherwise).
    pub readiness_request: Option<ReadinessRequest>,
    /// Whether to widen a zero-width `definition` / `implementation` range
    /// and zero-width `callHierarchy` `range`/`selectionRange` to the
    /// identifier (a backtick-quoted one included) that starts at that
    /// position, by reading the target file under [`LspConfig::root`]
    /// (docs/design.md §8 "Swift" → "応答の掃除", §10 "実装へのピークとジャンプ"):
    /// sourcekit-lsp points at a name's first character with an empty range
    /// for all of them, and Roslyn (C#) does for `implementation`. A
    /// position that doesn't start an identifier (a C# verbatim identifier
    /// `@class` stays zero-width), a file outside `root`, or a file that
    /// can't be read is left as-is. Default: `false`.
    pub widen_empty_ranges: bool,
    /// Whether [`crate::LspServer::outgoing_calls`] keeps only the call sites
    /// inside the prepared `CallHierarchyItem`'s own `range` (start
    /// included, end excluded, columns too) and drops a callee left with
    /// none (docs/design.md §8 "C#" → "Calls（§12）"): Roslyn answers a
    /// local function's outgoing calls with those of the whole enclosing
    /// method, while the item's `range` is the function itself. Default:
    /// `false`.
    pub limit_outgoing_to_item_range: bool,
    /// Whether [`crate::LspServer::ensure_warmed`] loads every TypeScript
    /// project of the worktree before the first `incoming_calls`
    /// (docs/design.md §12 "TypeScript のプロジェクトを温める"): tsc 7 only
    /// answers `incomingCalls` from projects it has already loaded. The
    /// warm-up runs `tsc -p <config> --showConfig` to pick one file per
    /// config (configs reached through `references` count too), then sends
    /// `didOpen` + `textDocument/documentSymbol` for each file so tsc reads
    /// them all (§12). Default: `false`.
    pub warm_typescript_projects: bool,
    /// Whether stopping the server must also take down whatever it started
    /// (Issue #246 review "a2", re-review "a2'"): sourcekit-lsp starts
    /// `swift-build`/`swift-frontend` while it indexes, and those outlive a
    /// killed sourcekit-lsp and keep writing into its scratch directory
    /// otherwise. The shutdown then closes the server's stdin (on EOF
    /// sourcekit-lsp exits and its children go with it — measured), waits
    /// briefly, and finally kills the process and its process group / Job
    /// Object ([`crate::process_tree`]) as a safety net — the group kill
    /// alone does NOT reach sourcekit-lsp's children, which run in groups
    /// of their own. Also makes a shutdown while
    /// [`LspConfig::readiness_request`] is still unanswered skip the
    /// graceful `shutdown`/`exit` (sourcekit-lsp doesn't answer `shutdown`
    /// until indexing is done). Default: `false`.
    pub kill_process_tree: bool,
    /// On stop, also kills the processes the language server started —
    /// found by walking its descendants (by ppid) just before the stop —
    /// without touching its process group (docs/design.md §8 "Rust" →
    /// "止めるときの子プロセス", Issue #277): rust-analyzer's `cargo check`
    /// (build scripts) is left running otherwise, and a group kill
    /// ([`LspConfig::kill_process_tree`]) could also take down a shared
    /// daemon such as sccache. macOS and Linux only; does nothing elsewhere.
    /// Default: `false`.
    pub kill_descendants: bool,
    /// With [`LspConfig::kill_descendants`]: the ledger the language server
    /// and its descendants are noted in, so a next start can kill what this
    /// serpiff failed to (docs/design.md §8 "Rust" → "止めきれなかった子孫を
    /// 次の起動で片付ける", Issue #622). One ledger is shared by every
    /// language server of a serpiff process. Default: `None`.
    pub orphan_ledger: Option<std::sync::Arc<crate::orphans::OrphanLedger>>,
    /// Decides, per request, whether `hover`/`definition`/`outgoing_calls`
    /// for a path (as the caller passed it — relative to
    /// [`LspConfig::root`], or absolute) is sent at all (docs/design.md §8
    /// "Swift" → "起動の設定", Issue #246): `Some(reason)` answers
    /// [`crate::Error::NotServed`] (Issue #281) without a `didOpen` or any
    /// request; `None` sends it. Checked only once the
    /// server is ready, on a blocking thread. Swift uses it to keep files of
    /// a SwiftPM package other than the one it was started for away from
    /// sourcekit-lsp — opening one makes it load that package into the same
    /// `--scratch-path`, which then answers `null` or points into the wrong
    /// package. Default: `None` (every path is sent).
    pub request_path_filter: Option<RequestPathFilter>,
    /// Picks what to hand the server to load right after `initialized`
    /// (docs/design.md §8 "C#" → "起動の設定", Issue #335): Roslyn's
    /// `--autoLoadProjects` stops without loading anything in about half of
    /// the runs (measured), so the client sends `solution/open` /
    /// `project/open` itself, as VS Code does. Run on a blocking thread,
    /// fresh on every spawn (like [`LspConfig::workspace_folders_resolver`]:
    /// the worktree can change between restarts). A resolver whose plan has no `open`
    /// (or an empty [`ProjectOpen::Projects`]) sends nothing, and a
    /// [`ReadinessSignal::RoslynProjectInitialization`] server is then ready
    /// at once (there is nothing to load). The plan's `warning` belongs to
    /// this start ([`LspServer::warning`] reports it until the next one
    /// begins). Default: `None` (no resolver, nothing is sent).
    pub project_open_resolver: Option<ProjectOpenResolver>,
    /// Runs on a blocking thread right before every spawn attempt (docs/design.md
    /// §8 "C++" → "起動の設定", Issue #334): clangd is useless without a
    /// `compile_commands.json`, so serpiff finds one and copies it to the
    /// directory `--compile-commands-dir` names. An `Err(reason)` means the
    /// server must not be started at all: the entry goes straight to
    /// [`LspState::Failed`] with `reason` (not after
    /// `MAX_CONSECUTIVE_START_FAILURES` attempts) and stays there until a
    /// restart / retry, which runs the check again. Default: `None`.
    ///
    /// `Ok(Some(file))` names a file to `didOpen` right after `initialized`
    /// (needs [`LspConfig::open_documents_language_id`]): clangd starts its
    /// background index only once the first file is open (measured: nothing,
    /// not even `window/workDoneProgress/create`, comes before that), and a
    /// request cannot be the one to open it because requests wait for the
    /// readiness the index decides.
    pub prelaunch_check: Option<PrelaunchCheck>,
    /// Decides, when the server process exits before it answered
    /// `initialize` (the `exited before responding to initialize` failure),
    /// whether that exit has a known, permanent cause (docs/design.md §8
    /// "Kotlin" → "期限切れの知らせ", Issue #1639): it gets the resolved
    /// command and the end of the server's stderr ([`ExitInfo`]). `Some(reason)`
    /// makes the entry go straight to [`LspState::Failed`] with `reason`,
    /// without waiting for `MAX_CONSECUTIVE_START_FAILURES` attempts (starting
    /// again would end the same way); `None` leaves the ordinary failure
    /// handling. Because stderr is read by a task of its own, a classifier
    /// makes the failure wait up to `EXIT_CHECK_WAIT` for stderr's EOF; a
    /// language without one does not wait. The lsp crate knows no language
    /// (§8), so what to look for is the caller's. Default: `None`.
    pub exit_classifier: Option<ExitClassifier>,
    /// Decides, right before every spawn attempt, what to add to
    /// [`LspConfig::args`] for it and whether a long preparation has to run
    /// first (docs/design.md §8 "Swift" → "Xcode のプロジェクト", Issue
    /// #276): Swift picks its mode (SwiftPM or Xcode) afresh on every start.
    /// Run on a blocking thread, like [`LspConfig::prelaunch_check`], but
    /// unlike it a [`Launch::AfterPreparation`] does NOT hold the start lock:
    /// the preparation runs on a task of its own, the entry stays
    /// [`LspState::Starting`], and every `hover` / `definition` / calls
    /// request (the first one included) answers
    /// [`crate::Error::Unavailable`] at once instead of waiting for it. Only
    /// a server built with [`crate::LspServer::new_shared`] can run one.
    /// Default: `None`.
    pub launch_resolver: Option<LaunchResolver>,
    /// Whether [`crate::LspServer::outgoing_calls`] asks for the outgoing
    /// calls of the DEFINITION when the item `prepareCallHierarchy` found is
    /// only a declaration (docs/design.md §8 "C++" → "Calls（§12）"): clangd
    /// answers a declaration's outgoing calls with callees that have no call
    /// site (`fromRanges` empty). Default: `false`.
    pub outgoing_via_definition: bool,
}

/// What [`LspConfig::launch_resolver`] decided for one spawn attempt.
pub enum Launch {
    /// Spawn now, with these arguments added after [`LspConfig::args`].
    Now(Vec<String>),
    /// Do not start at all: the entry goes straight to
    /// [`LspState::Failed`] with this reason (a start that is known to fail
    /// at once, e.g. a missing tool, must not wait for a build to find out).
    Fail(String),
    /// Run the preparation first; its `Ok` value is the arguments to add
    /// after [`LspConfig::args`], its `Err` the reason the entry goes
    /// straight to [`LspState::Failed`] (no spawn, no retry until a restart /
    /// Retry). The future is dropped, not polled to the end, when the server
    /// is stopped or restarted meanwhile: whatever it started must be killed
    /// by its own `Drop`.
    AfterPreparation(Preparation),
}

/// [`Launch::AfterPreparation`]'s future.
pub type Preparation = std::pin::Pin<
    Box<dyn std::future::Future<Output = std::result::Result<Vec<String>, String>> + Send>,
>;

/// [`LspConfig::launch_resolver`]'s own closure type — see that field's doc.
pub type LaunchResolver = Arc<dyn Fn() -> Launch + Send + Sync>;

/// [`LspConfig::prelaunch_check`]'s own closure type — see that field's doc.
pub type PrelaunchCheck =
    Arc<dyn Fn() -> std::result::Result<Option<PathBuf>, String> + Send + Sync>;

/// What [`LspConfig::exit_classifier`] is told about a server that exited
/// before answering `initialize`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitInfo {
    /// The path the server was actually spawned from: a bare
    /// `LspConfig::command` is looked up on `PATH` (the spawn does the same),
    /// so this is a real path whenever the command can be found; only a name
    /// that cannot be found stays bare.
    pub command: PathBuf,
    /// The last (up to 20) lines the server wrote to stderr, oldest first,
    /// each cut to 500 bytes at a UTF-8 boundary.
    pub stderr_tail: Vec<String>,
}

/// [`LspConfig::exit_classifier`]'s own closure type — see that field's doc.
pub type ExitClassifier = Arc<dyn Fn(&ExitInfo) -> Option<String> + Send + Sync>;

/// What [`LspConfig::project_open_resolver`] picked to load.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectOpen {
    /// A solution file (`.slnx` / `.sln`): sent as `solution/open`.
    Solution(PathBuf),
    /// Project files (`.csproj`): sent as `project/open`.
    Projects(Vec<PathBuf>),
}

/// [`LspConfig::project_open_resolver`]'s own closure type — see that
/// field's doc.
pub type ProjectOpenResolver = Arc<dyn Fn() -> ProjectOpenPlan + Send + Sync>;

/// What [`LspConfig::project_open_resolver`] answers on every spawn: what to
/// open (`None`, or an empty [`ProjectOpen::Projects`], sends nothing) and
/// the [`LspWarning`] the choice itself implies (docs/design.md §8 "C#" →
/// "Unity のプロジェクト": the Unity editor of the project's version is not
/// installed). The warning belongs to this spawn: [`LspServer::warning`]
/// reports it until the next start begins.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectOpenPlan {
    pub open: Option<ProjectOpen>,
    pub warning: Option<LspWarning>,
}

impl From<Option<ProjectOpen>> for ProjectOpenPlan {
    fn from(open: Option<ProjectOpen>) -> Self {
        ProjectOpenPlan {
            open,
            warning: None,
        }
    }
}

/// [`LspConfig::request_path_filter`]'s own closure type — see that field's
/// doc.
pub type RequestPathFilter = Arc<dyn Fn(&Path) -> Option<String> + Send + Sync>;

/// [`LspConfig::workspace_folders_resolver`]'s own closure type — see that
/// field's doc.
pub type WorkspaceFoldersResolver = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// [`LspConfig::readiness_signal`]'s own protocol selector — see that
/// field's doc.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadinessSignal {
    /// rust-analyzer's `experimental/serverStatus` (Issue #164, docs/design.md
    /// §8 "Rust" → "準備中").
    RustServerStatus,
    /// kotlin-lsp's `intellij/workspaceImportState` (Issue #245, docs/design.md
    /// §8 "Kotlin" → "準備中").
    IntellijWorkspaceImport,
    /// jdtls's `language/status` (`{ type, message }`; Issue #269,
    /// docs/design.md §8 "Java" → "準備中（`language/status`）") plus its
    /// `$/progress` titled `Searching...`: `ServiceReady` alone is not enough,
    /// the entry is `Ready` once no `Searching...` is running (a 2-second wait
    /// after `ServiceReady` sees whether one starts; Issue #317).
    JdtlsLanguageStatus,
    /// Roslyn's `workspace/projectInitializationComplete`, plus the restore
    /// that may follow it (Issue #335, docs/design.md §8 "C#" → "準備中").
    RoslynProjectInitialization,
    /// clangd's `$/progress` for the `backgroundIndexProgress` token (created
    /// with `window/workDoneProgress/create`): the `end` is "the initial
    /// background index is done" (Issue #334, docs/design.md §8 "C++" →
    /// "準備中").
    ClangdBackgroundIndex,
}

impl ReadinessSignal {
    /// Whether the client advertises `window.workDoneProgress` to a server
    /// with this readiness signal (`None` too), and follows its `$/progress`
    /// for display (docs/design.md §8 "言語サーバーの進捗", Issue #1691). Not
    /// to kotlin-lsp (its progress was never measured) nor to Roslyn (whose
    /// readiness reads the restore's `$/progress`, which advertising could
    /// change).
    pub(crate) fn reports_work_done_progress(signal: Option<Self>) -> bool {
        !matches!(
            signal,
            Some(Self::IntellijWorkspaceImport | Self::RoslynProjectInitialization)
        )
    }
}

/// [`LspConfig::readiness_request`]: one JSON-RPC request (method + params)
/// whose response means "ready".
#[derive(Debug, Clone, PartialEq)]
pub struct ReadinessRequest {
    pub method: String,
    pub params: serde_json::Value,
    /// How long to wait for the answer before logging and treating the
    /// server as ready anyway (Issue #246 review "b1") — a safety net, far
    /// longer than any real indexing run.
    pub timeout: std::time::Duration,
}

/// The default of [`LspConfig::ready_escape_hatch`]: how long a spawned server
/// may send no readiness notification before it is treated as ready anyway.
pub const DEFAULT_READY_ESCAPE_HATCH: Duration = Duration::from_secs(10);

impl LspConfig {
    /// A config for `root` with gopls's default command name (no args,
    /// `resolve_npm_shim: false`) and the plan's default timeouts. Since
    /// every field is public, a caller that wants a different language
    /// server just builds the struct directly (or starts from this and
    /// overrides a field) — e.g. `serpiff-core`'s `LspManager` overrides
    /// `command`/`args`/`resolve_npm_shim` per its own per-language
    /// `config.toml` settings (docs/design.md §8).
    pub fn new(root: PathBuf) -> Self {
        LspConfig {
            command: "gopls".to_string(),
            args: Vec::new(),
            resolve_npm_shim: false,
            fallback_dir_resolver: None,
            on_initialized: None,
            root,
            initialize_timeout: Duration::from_secs(30),
            request_timeout: Duration::from_secs(10),
            ready_escape_hatch: DEFAULT_READY_ESCAPE_HATCH,
            initialization_options: None,
            readiness_signal: None,
            extra_env: Vec::new(),
            remove_env: Vec::new(),
            open_documents_language_id: None,
            workspace_folders_resolver: None,
            readiness_request: None,
            widen_empty_ranges: false,
            limit_outgoing_to_item_range: false,
            warm_typescript_projects: false,
            kill_process_tree: false,
            kill_descendants: false,
            orphan_ledger: None,
            request_path_filter: None,
            project_open_resolver: None,
            prelaunch_check: None,
            exit_classifier: None,
            launch_resolver: None,
            outgoing_via_definition: false,
        }
    }
}

impl std::fmt::Debug for LspConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LspConfig")
            .field("command", &self.command)
            .field("args", &self.args)
            .field("resolve_npm_shim", &self.resolve_npm_shim)
            .field(
                "fallback_dir_resolver",
                &self.fallback_dir_resolver.is_some(),
            )
            .field("on_initialized", &self.on_initialized.is_some())
            .field("root", &self.root)
            .field("initialize_timeout", &self.initialize_timeout)
            .field("request_timeout", &self.request_timeout)
            .field("ready_escape_hatch", &self.ready_escape_hatch)
            .field("initialization_options", &self.initialization_options)
            .field("readiness_signal", &self.readiness_signal)
            .field("extra_env", &self.extra_env)
            .field("remove_env", &self.remove_env)
            .field(
                "open_documents_language_id",
                &self.open_documents_language_id,
            )
            .field(
                "workspace_folders_resolver",
                &self.workspace_folders_resolver.is_some(),
            )
            .field("readiness_request", &self.readiness_request)
            .field("widen_empty_ranges", &self.widen_empty_ranges)
            .field(
                "limit_outgoing_to_item_range",
                &self.limit_outgoing_to_item_range,
            )
            .field("warm_typescript_projects", &self.warm_typescript_projects)
            .field("kill_process_tree", &self.kill_process_tree)
            .field("kill_descendants", &self.kill_descendants)
            .field("orphan_ledger", &self.orphan_ledger)
            .field("request_path_filter", &self.request_path_filter.is_some())
            .field(
                "project_open_resolver",
                &self.project_open_resolver.is_some(),
            )
            .field("prelaunch_check", &self.prelaunch_check.is_some())
            .field("exit_classifier", &self.exit_classifier.is_some())
            .field("launch_resolver", &self.launch_resolver.is_some())
            .field("outgoing_via_definition", &self.outgoing_via_definition)
            .finish()
    }
}

/// What kind of "running, but with something missing" a [`LspWarning`] is.
/// Today jdtls' failed import (Issue #316), Roslyn's projects that failed
/// to load (Issue #281; docs/design.md §8 "出ない理由を見せる") and a Unity
/// project opened without its editor (Issue #715); `kind` exists
/// so other servers' degraded states can share the same field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LspWarningKind {
    /// The build could not be imported fully: jdtls's Maven / Gradle import,
    /// or a C# project Roslyn failed to load.
    ImportFailed,
    /// A C# Unity project was opened without the Unity editor of its version
    /// (Issue #715), so Unity's own types can't be resolved.
    UnityEditorMissing,
}

/// A `Ready` server that is known to answer incompletely — docs/design.md §8
/// "Java" → "取り込みの失敗の知らせ" and §8 "出ない理由を見せる" (C#), the
/// `warning` of `lsp/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LspWarning {
    pub kind: LspWarningKind,
    /// The explanation: jdtls `eventType: 300`'s `message`, or for Roslyn
    /// `Couldn't load <path>: <first line of the reason>` (plus
    /// ` (and N more projects)`).
    pub reason: Option<String>,
    /// jdtls `eventType: 300`'s `highestJavaVersion` (`None` for Roslyn).
    pub java_version: Option<String>,
}

/// One work the language server is running, from its `$/progress` (docs/design.md
/// §8 "言語サーバーの進捗", Issue #1691): the `progress` of `lsp/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LspProgress {
    /// The `begin`'s `title`, as the server wrote it.
    pub title: String,
    /// The `n` and `m` of a `message` starting with `n/m`; both or neither.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percentage: Option<u32>,
}

/// The lifecycle state of one [`crate::LspServer`]'s gopls process, for a
/// `status` API to show in the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LspState {
    /// Not started yet, or stopped/crashed and not yet re-requested. The
    /// next call to `hover`/`definition`/`outgoing_calls` starts it.
    Off,
    /// A start attempt (spawn + `initialize`) is in progress; concurrent
    /// callers wait for it rather than starting a second one.
    Starting,
    /// `initialized` was sent; requests can be issued.
    Ready,
    /// Gave up: gopls isn't on `PATH`, `initialize` failed or timed out, or
    /// enough consecutive start attempts failed in a row. See
    /// [`crate::LspServer::failure`] for why, and [`crate::LspServer::restart`]
    /// to try again.
    Failed,
}
