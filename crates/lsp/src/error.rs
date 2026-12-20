//! Error type for `serpiff_lsp`.

/// Errors from talking to a language server.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// gopls isn't usable right now: the binary wasn't found, `initialize`
    /// failed or timed out, or a previous attempt already gave up (see
    /// [`crate::LspServer`]'s docs on the consecutive-failure counter). The
    /// `String` is a human-readable reason, meant for a `status` API.
    #[error("language server unavailable: {0}")]
    Unavailable(String),

    /// The language server is ready as a whole, but not yet for the file
    /// asked about: Roslyn without a solution or project (c-c) is still
    /// loading it as a file-based program, and an answer now (unresolved
    /// BCL types, Calls cut short) would be cached by the web. The request
    /// was NOT sent. `crates/server` answers it with 503 `starting`
    /// (docs/design.md §8 "C#" → "準備中", Issue #567).
    #[error("language server is still loading this file")]
    FileLoading,

    /// A request didn't get a response within
    /// [`crate::LspConfig::request_timeout`]. The server process is left
    /// running — a slow answer isn't treated as a crash.
    #[error("language server request timed out")]
    Timeout,

    /// A malformed frame, or a response whose shape didn't match what the
    /// method promises. This crate has no dedicated "bad JSON" variant: a
    /// `serde_json` failure while decoding a response is folded in here
    /// too, since either way it means gopls (or something between us and
    /// it) didn't hold up its end of the PROTOCOL — as opposed to
    /// [`Error::Rejected`], where the protocol was followed correctly and
    /// gopls simply said no to this particular request. A genuine
    /// JSON-RPC error RESPONSE used to fold in here too (any answer gopls
    /// gave that wasn't a plain result counted as
    /// "didn't hold up its end") — moved out to `Rejected` instead, since
    /// the server crate maps this variant to a 503 ("gopls is unusable
    /// right now"), which was wrong for e.g. `prepareCallHierarchy` on a
    /// `type` declaration (`"X is not a function"`) — a perfectly healthy
    /// gopls correctly refusing a request that doesn't apply here.
    #[error("language server protocol error: {0}")]
    Protocol(String),

    /// gopls answered a request with a JSON-RPC error response (as opposed
    /// to a malformed one — see [`Error::Protocol`]'s own doc for the
    /// distinction) — a semantic "no", not a sign anything is actually
    /// wrong with the connection: the request position isn't on an
    /// identifier, the declaration isn't a function, etc. The `String` is
    /// the JSON-RPC error object's own `message`, or its whole JSON
    /// serialized if it has none. `crates/server`'s `map_lsp_error` answers
    /// this with 422, not 503 — see that function's own doc.
    #[error("language server rejected the request: {0}")]
    Rejected(String),

    /// The file isn't one the language server was opened for: today a file of
    /// a SwiftPM package other than the adopted one (docs/design.md §8
    /// "Swift" → `request_path_filter`, §8 "出ない理由を見せる", Issue #281).
    /// The request was NOT sent. `reason` is the adopted package's path
    /// relative to the worktree (`.` for its root). `crates/server` answers
    /// it with 422 `not_served`.
    #[error("not served by the language server: {reason}")]
    NotServed { reason: String },

    /// An I/O error spawning or talking to the server subprocess.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Convenience alias used throughout this crate.
pub type Result<T> = std::result::Result<T, Error>;
