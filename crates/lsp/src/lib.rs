//! A minimal async client for a language server speaking LSP over stdio
//! (docs/design.md §8): today `gopls` for Go and TypeScript 7's native
//! `tsc --lsp --stdio` for TypeScript/TSX. This crate itself is
//! language-agnostic — [`LspConfig::command`]/[`LspConfig::args`] pick which
//! one a given [`LspServer`] talks to; `serpiff-core`'s `LspManager` is
//! what owns the language table (docs/design.md §8's per-language
//! `config.toml` settings) and decides which language a given file belongs
//! to.
//!
//! [`LspServer`] owns one language-server session: it starts the process
//! lazily on first use, keeps it running across many requests, and
//! restarts it when told to (a worktree being checked out to a new commit,
//! per push-follow). By default it never sends `textDocument/didOpen` — the
//! server is pointed at [`LspConfig::root`] and reads files straight off
//! disk, which is enough since serpiff itself never edits them (measured
//! true of gopls, `tsc --lsp --stdio` and rust-analyzer). kotlin-lsp and
//! sourcekit-lsp are the exceptions (kotlin-lsp answers `null` for an
//! unopened file once a build system is involved, sourcekit-lsp answers
//! nothing at all), so [`LspConfig::open_documents_language_id`] opts a
//! language into sending it (docs/design.md §8 "Kotlin" / "Swift"). The one
//! other exception is the TypeScript warm-up
//! ([`LspConfig::warm_typescript_projects`]): each file it picks is
//! `didOpen`ed (and never closed) before its `documentSymbol`, because
//! without it tsc reads the file's own tsconfig only asynchronously when
//! another project already contains the file, and closing would make tsc
//! drop a project with no open file. tsc stops watching an open file, so a
//! request after the file changed on disk first sends a full-text
//! `textDocument/didChange` (docs/design.md §12).
//!
//! This crate knows nothing about `serpiff-core` or HTTP (same rule as
//! `serpiff-lang`); `serpiff-core` is expected to own an [`LspServer`] per
//! (session, language) and translate its [`Location`]s into whatever richer
//! type the server API exposes.
//!
//! Three things are deliberately layered apart internally, each documented
//! at its own module:
//! - `transport` is the JSON-RPC/LSP framing, generic over any
//!   `AsyncRead`/`AsyncWrite` pair (not just a child process's pipes), so it
//!   can be unit tested without a real language server.
//! - `convert` is the pure `lsp_types` <-> this crate's own types
//!   normalization (hover's several `contents` shapes, definition's three
//!   response shapes), also unit tested without one.
//! - `resolve` turns a configured `command` into the executable to actually
//!   spawn — a no-op almost everywhere, except Windows' TypeScript npm-shim
//!   case (see that module's own doc).
//!
//! `server` ties all of these to an actual language-server process;
//! `position` is the one place UTF-16 (LSP's position encoding) meets
//! Rust's `char`-counted strings.

mod convert;
mod error;
pub mod orphans;
mod position;
mod priority;
pub mod process;
pub mod process_tree;
mod resolve;
mod server;
mod tool;
mod transport;
mod types;
mod warm;
mod widen;

pub use error::{Error, Result};

/// `path` canonicalized, and on Windows without the `\\?\` prefix
/// `canonicalize` adds (the form paths from language servers and compilation
/// databases use). `path` itself when it can't be canonicalized.
pub fn canonical_path(path: &std::path::Path) -> std::path::PathBuf {
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    #[cfg(windows)]
    let canonical = convert::strip_verbatim_prefix(&canonical);
    canonical
}
pub use position::{char_index_from_position, position_from_char};
pub use priority::{BACKGROUND_LIMIT, BackgroundSlot, ForegroundGuard};
pub use resolve::{
    command_is_on_path, find_command, resolve_command, resolve_command_with_fallback_dir,
};
pub use server::{LspServer, MAX_CONSECUTIVE_START_FAILURES, spawned_path};
pub use tool::{ToolCommand, resolve_plain_tool_command, resolve_tool_command};
pub use types::{
    CallTarget, DEFAULT_READY_ESCAPE_HATCH, ExitClassifier, ExitInfo, FallbackDirFuture,
    FallbackDirResolver, Hover, Launch, LaunchResolver, Location, LspConfig, LspState, LspWarning,
    LspWarningKind, Position, PrelaunchCheck, Preparation, ProjectOpen, ProjectOpenPlan,
    ProjectOpenResolver, Range, ReadinessRequest, ReadinessSignal, RequestPathFilter, SymbolKind,
    WorkspaceFoldersResolver,
};
