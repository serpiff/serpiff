//! Serpiff server crate: HTTP API, SSE and static frontend hosting.
//!
//! Everything that touches git/SQLite lives in `serpiff-core` and is
//! synchronous; this crate's routes call into it via [`blocking`]
//! (`tokio::task::spawn_blocking`), and otherwise only knows about HTTP/SSE
//! and the wire (de)serialization of core's types.

mod auth;
pub mod bot_github;
pub mod bot_github_events;
pub mod bot_scheduler;
pub mod bot_tidy;
pub mod bot_workers;
/// The current time in Unix seconds (0 if the clock is before the epoch).
pub(crate) fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

mod app_prefs;
mod app_windows;
pub(crate) mod call_marks;
pub mod cargo_path;
mod chat_resume;
pub mod claude_chat;
pub mod clone_job;
mod consent_gate;
mod error;
mod external_open;
mod folder_open;
pub mod github_sync;
pub mod host_link;
pub mod keep_awake;
mod language;
mod local_storage;
pub mod lsp_updates;
mod open_requests;
pub mod poller;
pub(crate) mod proc_tree;
mod promotion;
pub mod pty_host;
mod questions;
pub mod recent_reviews;
pub mod remote;
pub mod review_request_poller;
mod routes;
pub mod run_slots;
mod same_origin;
mod serp_api;
pub mod setup_script;
mod slot_assignment;
mod state;
mod static_files;
pub mod storybook;
mod storybook_listener;
pub mod suggestions;
pub mod tailscale;
pub mod terminal;
pub mod terminal_layout;
pub mod voice;
pub mod web_push;
mod zoom;

pub use app_prefs::AppPrefsControl;
pub use app_windows::AppWindowsControl;
pub use chat_resume::ChatResumeControl;
pub use error::ApiError;
pub use language::LanguageControl;
pub use local_storage::LocalStorageControl;
pub use state::{
    AppState, CliError, CliErrors, CliErrorsHook, Event, GithubApiOverride, LastOpen,
    OPEN_RESULTS_MAX, OpenMode, OpenRequests, OpenResult, OpenSessionHook, OpenState, WhatsNewHook,
};
pub use zoom::ZoomControl;

use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::Router;
use serpiff_core::config::Config;
use serpiff_core::lsp::{LspManager, LspManagerConfig};
use serpiff_core::server_file::ServerKind;
use serpiff_core::session::{RefreshOutcome, SessionService};
use serpiff_core::store::{SessionId, Store};
use tokio::sync::{Notify, broadcast};
use tokio_util::sync::CancellationToken;
use tower_http::trace::TraceLayer;

/// Maps `serpiff-core`'s on-disk `[lsp]` config shape
/// ([`serpiff_core::config::LspConfigToml`], with its `servers.go`/
/// `servers.typescript` nesting) to the flat shape [`LspManager::new`]
/// takes ([`LspManagerConfig`]) — both now share the same
/// `serpiff_core::config::LspServerConfig` type for `go`/`typescript`
/// (n3 review fix: they used to be two separate-but-identical types), so
/// this is just unwrapping the `servers` nesting, not a field-by-field
/// translation.
fn lsp_manager_config(app: &Config) -> LspManagerConfig {
    let config = &app.lsp;
    LspManagerConfig {
        enabled: config.enabled,
        go: config.servers.go.clone(),
        typescript: config.servers.typescript.clone(),
        rust: config.servers.rust.clone(),
        kotlin: config.servers.kotlin.clone(),
        swift: config.servers.swift.clone(),
        java: config.servers.java.clone(),
        csharp: config.servers.csharp.clone(),
        python: config.servers.python.clone(),
        cpp: config.servers.cpp.clone(),
        perl: config.servers.perl.clone(),
        cargo_target_root: app.cargo_target_root.clone(),
        kotlin_system_path_root: app.kotlin_lsp_root.clone(),
        swiftpm_scratch_root: app.swiftpm_scratch_root.clone(),
        jdtls_data_root: app.jdtls_data_root.clone(),
        roslyn_artifacts_root: app.roslyn_artifacts_root.clone(),
        clangd_data_root: app.clangd_data_root.clone(),
        xcode_data_root: app.xcode_data_root.clone(),
        lsp_orphans_root: app.lsp_orphans_root.clone(),
    }
}

/// Capacity of the [`Event`] broadcast channel. Generous relative to how
/// rarely a `head_updated` fires (a manual refresh, or later the poller);
/// a slow SSE subscriber that falls this far behind ends its own stream
/// (see `routes::sessions::events`) rather than blocking a sender.
const EVENT_CHANNEL_CAPACITY: usize = 64;

/// Builds the full router — `/api/*` plus the static-file/SPA fallback —
/// over an already-constructed [`AppState`].
///
/// `method_not_allowed_fallback` gives a path that exists but was hit with
/// the wrong method (e.g. `PUT /api/repos`) the same `{"error": "..."}`
/// shape as every other error response, instead of axum's default empty
/// 405 body. `TraceLayer` logs each request/response at the `info`/`debug`
/// level it defaults to, which is otherwise the only visibility into
/// traffic this server gets.
///
/// `auth::require_token` is layered onto `routes::router()` (the `/api/*`
/// routes) BEFORE `.fallback(...)` is added: `Router::layer` only wraps
/// routes already registered at the time it's called, so static
/// files/`index.html` (served by the fallback, added after) are never
/// token-checked — see `auth`'s own doc. `method_not_allowed_fallback` is
/// registered before the auth layer too (not after, as a first pass at this
/// had it): it configures a per-route fallback on the routes already in the
/// table at that point, so calling it AFTER the auth layer would mean an
/// unauthenticated wrong-method request (e.g. `POST /api/sessions/1/files`,
/// a GET-only route) fell through the layer entirely and got this API's
/// plain 405 instead of `auth::require_token`'s 401 — a real hole, not just
/// an inconsistency, since it revealed the route to exist to an
/// unauthenticated caller.
///
/// `consent_gate::require_consent` is layered BEFORE (inside) `require_token`, so
/// a request without the startup token still gets its 401 first, and also
/// before `.fallback(...)` so static files are never refused (docs/design.md
/// §22 「使用許諾契約書とプライバシーポリシーへの同意」 「止め方」). Like the token
/// check it wraps the 405 paths, since `method_not_allowed_fallback` comes first.
///
/// `serp_api::require_matching_api` is layered between the two (outside
/// `require_consent`, inside `require_token`): a request without the token still
/// gets its 401, and a `serp` of another API version is told so (409
/// `serp_api_mismatch`) before the consent gate would answer 403. It wraps the
/// 405 paths too, and the 404 (reached through the `/api/{*rest}` catch-all).
/// `POST /api/cli-errors` is not checked (docs/design.md §30
/// "`serp` とサーバーの版の食い違い").
///
/// `same_origin::require_same_origin` is layered after (outside)
/// `require_token`, so a cross-site request gets its 403 before any token
/// check, and wraps the 404 / 405 paths too; it is also before `.fallback`,
/// so static files are not checked (docs/design.md §3 "ブラウザの別サイトから
/// の要求").
///
/// `TraceLayer::new_for_http()` uses a custom `make_span_with` (path only,
/// no query string) so a caller's `?token=...` on `GET
/// /api/sessions/:id/events` never reaches stderr/`app.log` — see
/// docs/design.md §17.
pub fn router(state: AppState) -> Router {
    routes::router()
        .method_not_allowed_fallback(error::method_not_allowed)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            consent_gate::require_consent,
        ))
        .layer(axum::middleware::from_fn(serp_api::require_matching_api))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::require_token,
        ))
        .layer(axum::middleware::from_fn(same_origin::require_same_origin))
        .fallback(static_files::fallback)
        .with_state(state)
        .layer(
            TraceLayer::new_for_http().make_span_with(|request: &axum::http::Request<_>| {
                tracing::info_span!(
                    "request",
                    method = %request.method(),
                    path = %request.uri().path(),
                )
            }),
        )
}

/// [`app_with`] with no startup token — the CLI's own `serve` before
/// `--token`, and every existing test in this crate. Kept as a separate,
/// stable entry point (rather than changing `app`'s own signature) so
/// those callers don't have to change.
pub fn app(
    service: Arc<SessionService>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    app_with(service, None)
}

/// Builds an [`AppState`] around `service` (with a fresh [`Event`]
/// broadcast channel, shutdown [`CancellationToken`], an [`LspManager`]
/// built from `service.config().lsp`, and a fresh GitHub-sync [`Notify`])
/// and its router, returning all five: tests build a router to call
/// directly; [`poller::spawn_poller`]/[`github_sync::spawn_github_syncer`]
/// need the same event sender this crate's own routes publish on and the
/// same token to `select!` their loops against; [`serve_with`] needs the
/// same `lsp` to reuse for the poller's own [`AppState`] and to
/// [`LspManager::stop_all`] at shutdown — it must be the *same* manager the
/// router's routes use, not a second one with its own, disjoint set of
/// running gopls processes. Likewise the same `Notify` must be shared with
/// the syncer's own `AppState`, or a route's `AppState::request_github_sync`
/// would wake a `Notify` nobody is listening on.
///
/// `auth_token` becomes [`AppState::auth_token`] (docs/design.md §17
/// "起動トークン") — `None` for `app`/the CLI's default; `crates/app`
/// (and `serve --token`) pass `Some`.
pub fn app_with(
    service: Arc<SessionService>,
    auth_token: Option<String>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    app_with_open_session(service, auth_token, None)
}

/// Like [`app_with`], but also sets [`AppState::open_session`] — the app's
/// window hook behind `/api/open-requests` / `/api/open` (docs/design.md §7,
/// §30).
pub fn app_with_open_session(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    open_session: Option<OpenSessionHook>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    app_with_hooks(service, auth_token, open_session, None)
}

/// Like [`app_with_open_session`], but also sets [`AppState::cli_errors`] —
/// the app's hook for `POST /api/cli-errors` (docs/design.md §32).
pub fn app_with_hooks(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    open_session: Option<OpenSessionHook>,
    cli_errors: Option<CliErrorsHook>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        auth_token,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        open_session,
        cli_errors,
        None,
        false,
        None,
    )
}

/// Like [`app_with_hooks`] with no other hook, but sets [`AppState::whats_new`] —
/// the app's hook for `GET /api/whats-new` (docs/design.md §17). Not part of
/// this crate's real public API, same as [`app_with_github_api`].
#[doc(hidden)]
pub fn app_with_whats_new(service: Arc<SessionService>, whats_new: Option<WhatsNewHook>) -> Router {
    let (mut state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    );
    state.whats_new = whats_new;
    router(state)
}

/// Like [`app_with_claude_chat`], but also sets [`AppState::chat_resume`] — the control behind
/// `GET` / `POST /api/chat-resumes` (docs/design.md §67). The caller binds the control. Not part
/// of this crate's real public API, same as [`app_with_claude_chat`].
#[doc(hidden)]
pub fn app_with_chat_resume(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    claude_chat: Arc<claude_chat::ClaudeChatHub>,
    chat_resume: Arc<ChatResumeControl>,
) -> Router {
    let (mut state, ..) = build_state(
        service,
        auth_token,
        None,
        None,
        Default::default(),
        Default::default(),
        claude_chat,
        None,
        None,
        None,
        false,
        None,
    );
    state.chat_resume = Some(chat_resume);
    router(state)
}

/// Like [`app_with`], but with the consent gate on, as in [`serve_with`]: `/api/*`
/// except `/api/consent`, `/api/onboarding` and `/api/language` answers 403 `consent_required`
/// until the current versions are agreed to (docs/design.md §22 「使用許諾契約書とプライバシー
/// ポリシーへの同意」 「止め方」). Every other entry here builds the gate off, so
/// the many tests that call `/api/*` on a DB with no consent need not agree
/// first. Not part of this crate's real public API, same as
/// [`app_with_lfs_base_url`].
#[doc(hidden)]
pub fn app_with_consent_gate(
    service: Arc<SessionService>,
    auth_token: Option<String>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        auth_token,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        true,
        None,
    )
}

/// Like [`app_with`], but also sets [`AppState::lfs_batch_base_url`]/
/// [`AppState::lfs_github_token_override`] — see those fields' own docs.
/// `app_with`/`app` (and so `serve_with`/`crates/app`) always pass `None`
/// for both; only `tests/blob.rs` uses this directly, to point a
/// `pull_request` session's GitHub LFS batch API call at a local mock
/// server (and give it a known token to assert on) instead of the real
/// network. Not part of this crate's real public API — hidden from
/// generated docs (review N2); this crate has no `test-util`-style feature
/// to gate it behind instead (unlike `serpiff-core`'s own), and one isn't
/// worth adding for this alone.
#[doc(hidden)]
pub fn app_with_lfs_base_url(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    lfs_batch_base_url: Option<String>,
    lfs_github_token_override: Option<String>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        auth_token,
        lfs_batch_base_url,
        lfs_github_token_override,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    )
}

/// Like [`app_with_hooks`], but with the GitHub REST calls of an open request
/// (the PR lookup of a session and of a branch) going to `github_api` =
/// `(base_url, token)` — a mock. Not part of this crate's real public API,
/// same as [`app_with_github_api`].
#[doc(hidden)]
pub fn app_with_hooks_and_github_api(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    open_session: Option<OpenSessionHook>,
    cli_errors: Option<CliErrorsHook>,
    github_api: (String, String),
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    app_with_hooks_github_api_and_merge_wait(
        service,
        auth_token,
        open_session,
        cli_errors,
        github_api,
        Default::default(),
    )
}

/// Like [`app_with_hooks_and_github_api`], but `POST merge` waits for GitHub's
/// asynchronous merge as `merge_wait` says instead of one second apart for up
/// to thirty. Not part of this crate's real public API, same as
/// [`app_with_github_api`].
#[doc(hidden)]
pub fn app_with_hooks_github_api_and_merge_wait(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    open_session: Option<OpenSessionHook>,
    cli_errors: Option<CliErrorsHook>,
    github_api: (String, String),
    merge_wait: serpiff_core::github::MergeWait,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        auth_token,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        open_session,
        cli_errors,
        Some(GithubApiOverride {
            graphql_url: format!("{}/graphql", github_api.0),
            base_url: github_api.0,
            token: github_api.1,
            merge_wait,
        }),
        false,
        None,
    )
}

/// Like [`app_with_hooks_and_github_api`], but the state also reads the links
/// of `opens` (what `ServeOptions::external_opens` feeds `serve_with`,
/// docs/design.md §37) from the start. Not part of this crate's real public
/// API, same as [`app_with_github_api`].
#[doc(hidden)]
pub fn app_with_external_opens(
    service: Arc<SessionService>,
    open_session: OpenSessionHook,
    cli_errors: CliErrorsHook,
    github_api: (String, String),
    opens: tokio::sync::mpsc::UnboundedReceiver<String>,
) -> Router {
    let (state, _tx, shutdown, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        Some(open_session),
        Some(cli_errors),
        Some(GithubApiOverride {
            graphql_url: format!("{}/graphql", github_api.0),
            base_url: github_api.0,
            token: github_api.1,
            merge_wait: Default::default(),
        }),
        false,
        None,
    );
    external_open::spawn_consumer(state.clone(), opens, shutdown);
    router(state)
}

/// Like [`app`], but a setup script (docs/design.md §39) is killed after
/// `timeout` instead of ten minutes. Not part of this crate's real public API,
/// same as [`app_with_github_api`].
#[doc(hidden)]
pub fn app_with_setup_timeout(
    service: Arc<SessionService>,
    timeout: std::time::Duration,
) -> (Router, Arc<setup_script::SetupHub>) {
    let (state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    );
    state.setup.set_timeout(timeout);
    let hub = Arc::clone(&state.setup);
    (router(state), hub)
}

/// Like [`app`], but with `voice` as the voice input's hub (tests give it a temporary folder,
/// a local server for the files and a fake model). Not part of this crate's real public API.
#[doc(hidden)]
pub fn app_with_voice(service: Arc<SessionService>, voice: Arc<voice::VoiceHub>) -> Router {
    let (mut state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    );
    state.voice = voice;
    router(state)
}

/// Like [`app`], but with `keep_awake` as the Mac-awake state (docs/design.md §86; tests give it
/// a stand-in command instead of `caffeinate`). Not part of this crate's real public API.
#[doc(hidden)]
pub fn app_with_keep_awake(
    service: Arc<SessionService>,
    keep_awake: Arc<keep_awake::KeepAwake>,
) -> Router {
    let (mut state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    );
    state.keep_awake = keep_awake;
    router(state)
}

/// Like [`app_with_remote`], but with `tailscale` as the way the `tailscale` CLI is found
/// (docs/design.md §91; tests give it a fake CLI, never the real one). Not part of this crate's
/// real public API.
#[doc(hidden)]
pub fn app_with_tailscale(
    service: Arc<SessionService>,
    tailscale: Arc<tailscale::TailscaleCli>,
) -> (Router, Router, AppState) {
    let (mut state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    );
    state.tailscale = tailscale;
    (router(state.clone()), remote::router(state.clone()), state)
}

/// Like [`app`], but also returns the outward listener's router ([`remote::router`], docs/design.md
/// §91) and the state both share, so tests can call either with `oneshot` or start the real
/// listener with `state.remote.apply(&state)`. Not part of this crate's real public API.
#[doc(hidden)]
pub fn app_with_remote(service: Arc<SessionService>) -> (Router, Router, AppState) {
    let (state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    );
    (router(state.clone()), remote::router(state.clone()), state)
}

/// [`app_with_remote`] with `claude_chat` as the Claude chat's hub, for the chat's WebSocket on
/// the outward listener (docs/design.md §98). Not part of this crate's real public API.
#[doc(hidden)]
pub fn app_with_claude_chat_and_remote(
    service: Arc<SessionService>,
    claude_chat: Arc<claude_chat::ClaudeChatHub>,
) -> (Router, Router, AppState) {
    let (state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        claude_chat,
        None,
        None,
        None,
        false,
        None,
    );
    (router(state.clone()), remote::router(state.clone()), state)
}

/// [`app_with_remote`] with GitHub's REST and GraphQL endpoints replaced by a local mock
/// (`(base_url, token)`, as in [`app_with_github_api`]), for the outward `POST /api/sessions` and the
/// PR preview (docs/design.md §93). Not part of this crate's real public API.
#[doc(hidden)]
pub fn app_with_remote_and_github_api(
    service: Arc<SessionService>,
    github_api: (String, String),
) -> (Router, Router, AppState) {
    let (state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        Some(GithubApiOverride {
            graphql_url: format!("{}/graphql", github_api.0),
            base_url: github_api.0,
            token: github_api.1,
            merge_wait: Default::default(),
        }),
        false,
        None,
    );
    (router(state.clone()), remote::router(state.clone()), state)
}

/// Like [`app`], but also returns the [`clone_job::CloneHub`], so tests can
/// point git's URLs at a local repository
/// ([`clone_job::CloneHub::set_git_config`]).
#[doc(hidden)]
pub fn app_with_clone_hub(service: Arc<SessionService>) -> (Router, Arc<clone_job::CloneHub>) {
    let (state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    );
    let hub = Arc::clone(&state.clones);
    (router(state), hub)
}

/// Like [`app`], but when `github_api` is `Some((base_url,
/// token))`, the PR lookup of `POST /api/sessions` going to that mock with
/// that token (see [`AppState::github_api_override`]). Not part of this
/// crate's real public API, same as [`app_with_lfs_base_url`].
#[doc(hidden)]
pub fn app_with_github_api(
    service: Arc<SessionService>,
    github_api: Option<(String, String)>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        github_api.map(|(base_url, token)| GithubApiOverride {
            graphql_url: format!("{base_url}/graphql"),
            base_url,
            token,
            merge_wait: Default::default(),
        }),
        false,
        None,
    )
}

/// [`app_with_github_api`]'s router together with the state behind it, for
/// `tests/review_requests.rs`, which runs the review-request patrol
/// ([`review_request_poller::spawn`]) on the state the routes use. Not part of
/// this crate's real public API, same as [`app_with_lfs_base_url`].
#[doc(hidden)]
pub fn app_with_github_api_and_state(
    service: Arc<SessionService>,
    github_api: (String, String),
) -> (Router, AppState) {
    let (state, ..) = build_state(
        service,
        None,
        None,
        None,
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        None,
        Some(GithubApiOverride {
            graphql_url: format!("{}/graphql", github_api.0),
            base_url: github_api.0,
            token: github_api.1,
            merge_wait: Default::default(),
        }),
        false,
        None,
    );
    (router(state.clone()), state)
}

/// Like [`app`], but every GitHub call Suggestions makes (the PR's
/// title/body, the head check, posting an accepted comment — docs/design.md
/// §24) goes to `graphql_url` with `token`, so `tests/suggestions.rs` can
/// drive Accept against a local mock instead of GitHub. Not part of this
/// crate's real public API, same as [`app_with_lfs_base_url`].
#[doc(hidden)]
pub fn app_with_suggestions_github(
    service: Arc<SessionService>,
    graphql_url: String,
    token: String,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        None,
        None,
        None,
        suggestions::SuggestionsHub::with_github_override(suggestions::GithubOverride {
            graphql_url,
            token,
        }),
        Default::default(),
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    )
}

/// Like [`app_with`], but with `terminal` as the shells' hub (tests run
/// `/bin/sh` instead of the user's shell, and keep the hub to inspect it).
/// Not part of this crate's real public API, same as [`app_with_lfs_base_url`].
#[doc(hidden)]
pub fn app_with_terminal(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    terminal: Arc<terminal::TerminalHub>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        auth_token,
        None,
        None,
        Default::default(),
        terminal,
        Default::default(),
        None,
        None,
        None,
        false,
        None,
    )
}

/// Like [`app_with`], but with `claude_chat` as the Claude chat's hub (tests
/// give it a temporary home and keep it to inspect it). Not part of this
/// crate's real public API, same as [`app_with_terminal`].
#[doc(hidden)]
pub fn app_with_claude_chat(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    claude_chat: Arc<claude_chat::ClaudeChatHub>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    build_app(
        service,
        auth_token,
        None,
        None,
        Default::default(),
        Default::default(),
        claude_chat,
        None,
        None,
        None,
        false,
        None,
    )
}

// One flat list of independent knobs, all set at the few call sites above.
#[allow(clippy::too_many_arguments)]
fn build_app(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    lfs_batch_base_url: Option<String>,
    lfs_github_token_override: Option<String>,
    suggestions_hub: suggestions::SuggestionsHub,
    terminal: Arc<terminal::TerminalHub>,
    claude_chat: Arc<claude_chat::ClaudeChatHub>,
    open_session: Option<OpenSessionHook>,
    cli_errors: Option<CliErrorsHook>,
    github_api_override: Option<GithubApiOverride>,
    require_consent: bool,
    shutdown: Option<CancellationToken>,
) -> (
    Router,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    let (state, tx, shutdown, lsp, github_sync_notify, storybook) = build_state(
        service,
        auth_token,
        lfs_batch_base_url,
        lfs_github_token_override,
        suggestions_hub,
        terminal,
        claude_chat,
        open_session,
        cli_errors,
        github_api_override,
        require_consent,
        shutdown,
    );
    (
        router(state),
        tx,
        shutdown,
        lsp,
        github_sync_notify,
        storybook,
    )
}

/// [`build_app`] up to the router: the state itself, for the callers that
/// also need it outside a request (`serve_with` feeds it the opens that
/// arrive from outside, docs/design.md §37).
#[allow(clippy::too_many_arguments)]
fn build_state(
    service: Arc<SessionService>,
    auth_token: Option<String>,
    lfs_batch_base_url: Option<String>,
    lfs_github_token_override: Option<String>,
    suggestions_hub: suggestions::SuggestionsHub,
    terminal: Arc<terminal::TerminalHub>,
    claude_chat: Arc<claude_chat::ClaudeChatHub>,
    open_session: Option<OpenSessionHook>,
    cli_errors: Option<CliErrorsHook>,
    github_api_override: Option<GithubApiOverride>,
    require_consent: bool,
    shutdown: Option<CancellationToken>,
) -> (
    AppState,
    broadcast::Sender<Event>,
    CancellationToken,
    Arc<LspManager>,
    Arc<Notify>,
    Arc<storybook::StorybookRegistry>,
) {
    // Kept for the entries that skip `serve_with` (tests' `app()`): a text without a
    // readable `第N版` line panics here. `serve_with` checks it first, as an error.
    let _ = serpiff_core::consent::current_versions();
    let (tx, _rx) = broadcast::channel(EVENT_CHANNEL_CAPACITY);
    let shutdown = shutdown.unwrap_or_default();
    let lsp = Arc::new(LspManager::new(lsp_manager_config(service.config())));
    let github_sync_notify = Arc::new(Notify::new());
    // docs/design.md §21 "待ち行列": one build queue (and its background
    // worker task, spawned by `StorybookRegistry::new` itself) per running
    // server — built here, not in `serve_with`, so it exists (and can
    // enqueue/report builds) for every caller of this function, including
    // this crate's own tests that build a router directly without ever
    // calling `serve_with`. Only the actual second TCP listener that SERVES
    // a ready build's output is `serve_with`'s own responsibility (see that
    // function's doc) — it records its bound address back onto this same
    // registry via `set_listen_addr`.
    let storybook = storybook::StorybookRegistry::new(Arc::clone(&service));
    let max_commit_worktrees = service.config().max_commit_worktrees;
    let state_service = Arc::clone(&service);
    let consent = require_consent.then(|| {
        // Fails closed: an unreadable record means the gate stays shut until the
        // user agrees (which rewrites it).
        let accepted = serpiff_core::consent::status(
            state_service.store(),
            serpiff_core::consent::current_versions(),
        )
        .map(|status| !status.required)
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "failed to read the consent record; requiring consent");
            false
        });
        Arc::new(std::sync::atomic::AtomicBool::new(accepted))
    });
    // The time each language server last answered `initialize`, for the language server
    // update check (docs/design.md §8 「入っている言語サーバーの更新」). Set before the first
    // server is built.
    {
        let service = Arc::clone(&state_service);
        lsp.set_on_started(Arc::new(move |language| {
            let service = Arc::clone(&service);
            tokio::task::spawn_blocking(move || {
                if let Err(e) = service
                    .store()
                    .record_lsp_started(language.id(), now_unix())
                {
                    tracing::warn!(error = %e, "failed to record a language server start");
                }
            });
        }));
    }
    // The setup script follows a worktree made again by a refresh through the
    // service's hook (docs/design.md §39): installed here, once per service.
    let setup: Arc<setup_script::SetupHub> = Default::default();
    let call_marks: Arc<call_marks::CallMarkCache> = Default::default();
    setup_script::install_recreation_hook(&service, &setup, &tx, &lsp, &call_marks);
    // The pool of managed worktrees asks the terminal, the script and the
    // language servers before it takes a slot from a session (§42).
    slot_assignment::PoolHook::install(
        &service,
        &terminal,
        &claude_chat,
        &setup,
        &lsp,
        &call_marks,
        &tx,
    );
    // The chats' conversations and names are kept in the store (§59).
    claude_chat.bind(&service);
    let state = AppState {
        service,
        lsp: Arc::clone(&lsp),
        events: tx.clone(),
        shutdown: shutdown.clone(),
        github_sync: Arc::clone(&github_sync_notify),
        auth_token: auth_token.map(Arc::from),
        open_session: open_session.map(|hook| Arc::new(OpenRequests::new(hook))),
        cli_errors: cli_errors.map(|hook| Arc::new(CliErrors::new(hook))),
        whats_new: None,
        chat_resume: None,
        lfs_batch_base_url: lfs_batch_base_url.map(Arc::from),
        lfs_github_token_override: lfs_github_token_override.map(Arc::from),
        lsp_trust_cache: Default::default(),
        call_marks,
        polled_at: Default::default(),
        recent_reviews: Default::default(),
        review_requests: Default::default(),
        removing_sessions: Default::default(),
        storybook: Arc::clone(&storybook),
        suggestions: Arc::new(suggestions_hub),
        questions: Default::default(),
        terminal,
        claude_chat,
        commit_worktrees: Arc::new(serpiff_core::commit_worktree::CommitWorktrees::new(
            max_commit_worktrees,
        )),
        setup: Arc::clone(&setup),
        clones: Default::default(),
        github_api_override: github_api_override.map(Arc::new),
        consent,
        lsp_updates: Default::default(),
        voice: Default::default(),
        keep_awake: Default::default(),
        remote: Default::default(),
        tailscale: Default::default(),
    };
    (state, tx, shutdown, lsp, github_sync_notify, storybook)
}

/// A fresh, empty [`storybook::StorybookRegistry`] over `service` — for
/// `tests/poller.rs`/`tests/github_sync.rs`'s own hand-built [`AppState`]
/// literals (docs/design.md §21, Issue #161), which need SOME value for
/// [`AppState::storybook`] even though neither test ever serves a
/// `storybook/*` request. `storybook` itself is a private module (its
/// queue/registry internals are this crate's own business, not part of the
/// public API — `routes::storybook`/`serve_with` are the only real
/// callers), so an external test crate has no other way to construct one.
/// Not part of this crate's real public API — hidden from generated docs,
/// same convention as [`app_with_lfs_base_url`]'s own test-only escape
/// hatches.
#[doc(hidden)]
pub fn test_storybook_registry(service: Arc<SessionService>) -> Arc<storybook::StorybookRegistry> {
    storybook::StorybookRegistry::new(service)
}

/// The callback behind [`ServeOptions::language`]: receives the `ui_language`
/// setting and the language it resolves to.
pub type LanguageHook = Arc<dyn Fn(serpiff_i18n::UiLanguage, serpiff_i18n::Lang) + Send + Sync>;

/// Follows the display language: calls `hook` (the app's) with the setting and
/// the language now in use, then again whenever a `settings_updated` event
/// leaves that pair different from the last one passed (docs/design.md §44
/// "メニュー": a move from `auto` to the OS's own language changes only the
/// setting, which the menu's check marks follow), and tells `file` (the
/// `server.json` writer, §44 "`serp` の文言") whenever the language itself
/// changes. The first call is made before this returns, so the app's menu is
/// rewritten before its window is built. The watcher ends with `shutdown`.
async fn spawn_language_watcher(
    service: &Arc<SessionService>,
    events: &broadcast::Sender<Event>,
    hook: Option<LanguageHook>,
    file: Option<Arc<ServerFileState>>,
    shutdown: CancellationToken,
) {
    // Subscribed before the first read so a change in between is not missed.
    let mut rx = events.subscribe();
    let read = |service: &Arc<SessionService>| {
        let service = Arc::clone(service);
        async move {
            blocking_core(&service, |s| s.settings())
                .await
                .map(|s| (s.ui_language, s.language))
        }
    };
    let apply =
        move |pair: (serpiff_i18n::UiLanguage, serpiff_i18n::Lang),
              last: Option<(serpiff_i18n::UiLanguage, serpiff_i18n::Lang)>| {
            if last.map(|l| l.1) != Some(pair.1)
                && let Some(file) = &file
            {
                file.set_language(pair.1);
            }
            if last != Some(pair)
                && let Some(hook) = &hook
            {
                hook(pair.0, pair.1);
            }
        };
    let mut last = match read(service).await {
        Ok(pair) => {
            apply(pair, None);
            Some(pair)
        }
        Err(e) => {
            tracing::warn!(error = %e, "failed to read the display language at startup");
            None
        }
    };
    let service = Arc::clone(service);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                () = shutdown.cancelled() => break,
                event = rx.recv() => match event {
                    Ok(Event::SettingsUpdated) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Ok(_) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            }
            match read(&service).await {
                Ok(pair) if last != Some(pair) => {
                    apply(pair, last);
                    last = Some(pair);
                }
                Ok(_) => {}
                Err(e) => tracing::warn!(error = %e, "failed to read the display language"),
            }
        }
    });
}

/// The terminal hub: for the app on macOS, one whose shells live in a host
/// process of their own (docs/design.md §99), else one that runs them inside
/// this process. A host process that cannot be set up (the socket path is too
/// long) is logged and the shells run inside this process.
fn terminal_hub(kind: ServerKind, pty_host_dir: Option<&Path>) -> terminal::TerminalHub {
    #[cfg(target_os = "macos")]
    if kind == ServerKind::App
        && let Some(dir) = pty_host_dir
    {
        match pty_host::external::External::for_app(dir) {
            Ok(external) => return terminal::TerminalHub::with_external(external),
            Err(e) => tracing::warn!(
                error = %format!("{e:#}"),
                "no pty host process; the terminal runs inside the server"
            ),
        }
    }
    let _ = (kind, pty_host_dir);
    terminal::TerminalHub::default()
}

/// What a host process taken over may keep (docs/design.md §99 "引き継いだ後の
/// 照合"): the shells of a session that is in the database, is not refused, and
/// whose worktree is where they were started. The others are stopped.
#[doc(hidden)]
pub fn set_terminal_reconciler(terminal: &terminal::TerminalHub, service: &Arc<SessionService>) {
    use serpiff_core::session::WorktreeStatus;
    let service = Arc::clone(service);
    terminal.set_reconciler(move |session, cwds| {
        let service = Arc::clone(&service);
        async move {
            match blocking_core(&service, move |s| s.worktree_location(session)).await {
                // Whatever the status (a missing directory may be a failed check that is
                // over in a moment), what counts is where the assignment is now: the
                // location has the stored path (empty when there is none, so shells
                // started in an old worktree do not match it).
                Ok((
                    WorktreeStatus::Ok
                    | WorktreeStatus::Stale
                    | WorktreeStatus::Missing
                    | WorktreeStatus::Preparing
                    | WorktreeStatus::Unassigned,
                    path,
                )) => cwds.iter().all(|cwd| *cwd == path),
                Err(serpiff_core::Error::NotFound(..)) => false,
                // Could not tell: keep what the user has.
                Err(e) => {
                    tracing::warn!(error = %e, session_id = session.0, "could not check a session's terminal");
                    true
                }
            }
        }
    });
}

/// Ends the terminals when the server ends: stops them, or, when `keep` is set (the app is
/// exiting for an update's restart, docs/design.md §99) and they are in a host process, only
/// lets go of it so that the shells stay.
async fn end_terminals(terminal: &terminal::TerminalHub, keep: bool) {
    if !(keep && terminal.detach_host()) {
        terminal.stop_all().await;
    }
}

/// The deadline of the end of a server that is stopped from the app, counted from the shutdown
/// signal: the app waits 5 s (`EXIT_TIMEOUT`). The chats' processes get `STOP_GRACE` (3 s) from
/// the signal; the terminals' host is then told to end, which gets what is left of this, at least
/// [`END_HOST_MIN`].
const END_DEADLINE: std::time::Duration = std::time::Duration::from_millis(4500);
const END_HOST_MIN: std::time::Duration = std::time::Duration::from_millis(500);

/// Ends what a host process (or the hub of this process) holds, in the order docs/design.md §101
/// 「いつ残し、いつ止めるか」 asks for: the chats' processes first (kept in the host for an update's
/// restart, `keep`, except the ones that cannot be taken over; else stopped with their grace),
/// then the terminals. The host process is told to end only after the chats' processes are
/// reaped: its `Shutdown` kills what is left of them at once. `signalled` is when the shutdown
/// began, `None` when it is now.
#[doc(hidden)]
pub async fn end_processes(
    claude_chat: &claude_chat::ClaudeChatHub,
    terminal: &terminal::TerminalHub,
    keep: bool,
    bounded: bool,
    signalled: Option<std::time::Instant>,
) {
    end_chats_by(claude_chat, keep, bounded, signalled).await;
    end_terminals_by(terminal, keep, bounded, signalled).await;
}

/// [`ClaudeChatHub::end`](claude_chat::ClaudeChatHub::end) within [`END_DEADLINE`] less the least
/// the host's end gets: the chats take at most `STOP_GRACE` plus the kill and the host's drain
/// (up to 2 s) of a process that has to be killed, which can pass the app's 5 s. What is not
/// stopped by then is left to the host's `Shutdown`, which kills it (an update's restart: the
/// connection is let go of, so that the processes stay). Only for the app (`bounded`): it has the
/// 5 s wait; `serpiffd serve` has a host of its own process, which a `StopAll` does not end the
/// processes of, so its chats are stopped to the end.
async fn end_chats_by(
    claude_chat: &claude_chat::ClaudeChatHub,
    keep: bool,
    bounded: bool,
    signalled: Option<std::time::Instant>,
) {
    if !bounded {
        claude_chat.end(keep).await;
        return;
    }
    let left = signalled
        .map_or(END_DEADLINE, |at| END_DEADLINE.saturating_sub(at.elapsed()))
        .saturating_sub(END_HOST_MIN);
    if tokio::time::timeout(left, claude_chat.end(keep))
        .await
        .is_err()
    {
        tracing::warn!("the chats' processes were not all stopped within the deadline");
        if keep {
            claude_chat.detach_host();
        }
    }
}

/// [`end_terminals`] within what is left of [`END_DEADLINE`].
async fn end_terminals_by(
    terminal: &terminal::TerminalHub,
    keep: bool,
    bounded: bool,
    signalled: Option<std::time::Instant>,
) {
    if !bounded {
        end_terminals(terminal, keep).await;
        return;
    }
    let left = signalled
        .map(|at| END_DEADLINE.saturating_sub(at.elapsed()))
        .unwrap_or(END_DEADLINE)
        .max(END_HOST_MIN);
    if tokio::time::timeout(left, end_terminals(terminal, keep))
        .await
        .is_err()
    {
        tracing::warn!("the pty host did not end within the deadline");
    }
}

/// Options for [`serve_with`].
pub struct ServeOptions {
    /// TCP port to listen on `127.0.0.1`. `0` lets the OS assign one — what
    /// `crates/app`'s embedded server always passes (docs/design.md §17
    /// "ポート": `config.port` is ignored there), so `on_listening` is the
    /// only way to learn the actual port.
    pub port: u16,
    /// Whether to open the UI in the default browser once listening. The
    /// app always passes `false` (it opens its own window instead).
    pub open: bool,
    /// When `Some`, every `/api/*` request must carry this token — see
    /// [`AppState::auth_token`]/`auth::require_token`. `None` is today's
    /// CLI behavior (no check).
    pub auth_token: Option<String>,
    /// Which process this is, recorded in `server.json` (docs/design.md
    /// §30).
    pub kind: ServerKind,
    /// Where to write `server.json` right after listening (and remove it on
    /// shutdown, if it still names this process). `None` writes nothing —
    /// tests. A failed write is logged and startup continues: only the
    /// `serp` CLI loses the ability to find this server.
    pub server_file: Option<PathBuf>,
    /// The app's "an open request changed state" callback (docs/design.md §7
    /// "セッションを開く間の表示", §30), behind `POST /api/open-requests`, `GET
    /// /api/open-requests/{id}` and `GET /api/open`. `None` (`serpiff
    /// serve`): all three answer 404.
    pub open_session: Option<OpenSessionHook>,
    /// The app's "show the queued `serp` failures" callback, behind `POST`
    /// / `GET /api/cli-errors`. `None` (`serpiffd serve`): both answer 404.
    pub cli_errors: Option<CliErrorsHook>,
    /// The app's "take the version to show the changelog of" callback, behind
    /// `GET /api/whats-new` (docs/design.md §17 「更新の後の変更点の表示」).
    /// `None` (`serpiffd serve`): the route answers 404.
    pub whats_new: Option<WhatsNewHook>,
    /// The app's "the display language changed" callback (docs/design.md §44):
    /// called once with the `ui_language` setting and the language in use
    /// right after the server's state is built (before the startup cleanups
    /// and `on_listening`), then each time a settings change makes that pair
    /// differ from the last one passed. `None` (`serpiffd serve`): never
    /// called.
    pub language: Option<LanguageHook>,
    /// The app's way to write `ui_language` without HTTP, so the menu can
    /// choose the language before the consent is given (docs/design.md §44
    /// "メニュー"). The server binds its service and SSE sender to it at
    /// startup. `None` (`serpiffd serve`, tests):
    /// nothing is bound.
    pub language_control: Option<Arc<LanguageControl>>,
    /// The app's way to read and write `ui_zoom` without HTTP (docs/design.md §57 「保存」): the
    /// saved zoom is applied to the window at startup and the View menu saves a new one. The
    /// server binds its service to it at startup, before `on_listening`. `None` (`serpiffd
    /// serve`, tests): nothing is bound.
    pub zoom_control: Option<Arc<ZoomControl>>,
    /// The app's way to read and write `app_local_storage` without HTTP (docs/design.md §64
    /// 「保存」): the window is created with the saved `localStorage` and the page's changes are
    /// saved through it. The server binds its service to it at startup, before `on_listening`.
    /// `None` (`serpiffd serve`, tests): nothing is bound.
    pub local_storage_control: Option<Arc<LocalStorageControl>>,
    /// The app's way to read and write `app_prefs` without HTTP (docs/design.md §102): the
    /// display preferences are embedded in each window when it is created and saved through it.
    /// The server binds its service to it at startup, before `on_listening`. `None` (`serpiffd
    /// serve`, tests): nothing is bound.
    pub app_prefs_control: Option<Arc<AppPrefsControl>>,
    /// The app's way to read and write `app_windows` without HTTP (docs/design.md §89 「覚えて
    /// おく枠と mode」): the saved set of windows is read at startup and written when a window
    /// opens or closes. The server binds its service to it at startup, before `on_listening`.
    /// `None` (`serpiffd serve`, tests): nothing is bound.
    pub app_windows_control: Option<Arc<AppWindowsControl>>,
    /// The app's way to mark the chats an update interrupts and to count them (docs/design.md
    /// §67). The server binds its service and chat hub to it at startup, before `on_listening`,
    /// and, once it is listening, resumes the chats marked by the previous run in the
    /// background. `None` (`serpiffd serve`, tests): nothing is bound and nothing is resumed.
    pub chat_resume_control: Option<Arc<ChatResumeControl>>,
    /// Set by the app before it cancels the server for an update's restart
    /// (docs/design.md §99 "いつ残し、いつ止めるか"): the server then only lets go of the pty
    /// host process at the end, which keeps the shells (and, §101, the chats' processes that a next
    /// server can take over) for the next server, instead of stopping them. Read at the shutdown
    /// signal. Without a host process of its own it stops them as always. `None` (`serpiffd
    /// serve`, tests): the shells are always stopped.
    pub keep_terminals: Option<Arc<std::sync::atomic::AtomicBool>>,
    /// A shutdown token the caller owns (docs/design.md §21 「CLI の終了」,
    /// Issue #600). `None` (the app, tests): the server makes its own and
    /// [`shutdown_signal`] listens to ctrl-c itself. `Some`: this IS the
    /// server's shutdown token (the one `on_listening` receives) and the
    /// caller counts ctrl-c itself, so the server does not listen to it.
    /// Cancelled before the server listens, `serve_with` returns `Ok(())`
    /// at the next step boundary — before `on_listening` runs and before
    /// `server.json` is written (a cancel that lands while binding just
    /// drops the bound listeners).
    pub shutdown: Option<CancellationToken>,
    /// URLs the app received from outside (`serpiff://open?url=...`,
    /// docs/design.md §37), as the raw strings. The channel holds those that
    /// arrive before the server listens; `serve_with` starts reading it right
    /// after `on_listening`. `None` (`serpiffd serve`, tests): no such entry.
    pub external_opens: Option<tokio::sync::mpsc::UnboundedReceiver<String>>,
    /// The state directory the pty host's socket and log live in
    /// (docs/design.md §99). With `Some`, the app on macOS ([`ServerKind::App`])
    /// keeps the terminal's shells in a process of its own that outlives this
    /// one; `None` (the CLI, tests, other systems) runs them inside this process.
    pub pty_host_dir: Option<PathBuf>,
}

/// [`serve_with`] with `on_listening` a no-op, no startup token, no
/// `server.json` and no window hook — a stable, narrower signature for
/// callers (and tests) that need none of them.
pub async fn serve(
    config: Config,
    store_path: PathBuf,
    port: u16,
    open: bool,
) -> anyhow::Result<()> {
    serve_with(
        config,
        store_path,
        ServeOptions {
            port,
            open,
            auth_token: None,
            kind: ServerKind::Serve,
            server_file: None,
            open_session: None,
            cli_errors: None,
            whats_new: None,
            language: None,
            language_control: None,
            zoom_control: None,
            local_storage_control: None,
            app_prefs_control: None,
            app_windows_control: None,
            chat_resume_control: None,
            keep_terminals: None,
            shutdown: None,
            external_opens: None,
            pty_host_dir: None,
        },
        |_addr, _storybook_addr, _shutdown| {},
    )
    .await
}

/// The `settings` keys earlier versions left behind and nothing reads any more;
/// `serve_with` deletes them at startup (docs/design.md §22 「無償化」).
const STALE_SETTINGS: [&str; 3] = [
    serpiff_core::store::SETTING_EXEMPT_CHECK,
    serpiff_core::store::SETTING_LICENSE,
    serpiff_core::store::SETTING_FREE_PLAN_SESSIONS,
];

/// Opens (or creates) the store at `store_path`, builds the session
/// service, and serves the API + static UI on `127.0.0.1:<options.port>`
/// until the shutdown token is cancelled — ctrl-c cancels it only when
/// `options.shutdown` is `None` (see [`shutdown_signal`]); with `Some`, the
/// caller cancels it (see [`ServeOptions::shutdown`]); `on_listening` hands
/// out the same token. Draining in-flight requests (and closing any open SSE
/// streams — see [`AppState::shutdown`]) happens first. Cancelled before
/// listening, it returns `Ok(())` at the next step boundary — before
/// `on_listening` runs and before `server.json` is written (a cancel that
/// lands while binding just drops the bound listeners).
///
/// `on_listening` is called with the main API/UI listener's actual bound
/// address (relevant when `options.port` is `0`), the storybook build
/// output listener's own bound address (docs/design.md §21 "別オリジン" —
/// always OS-assigned, `crates/app` needs it to allow that origin's
/// `iframe.html` in the window's `on_navigation`, §17/§21 "web"), and the
/// shutdown token, right after both listeners bind, before [`axum::serve`]
/// starts accepting connections — `crates/app` uses it to create its window
/// only once the server is actually reachable (docs/design.md §17), and to
/// stash the token somewhere it can cancel later to end the server from
/// outside this function.
pub async fn serve_with(
    config: Config,
    store_path: PathBuf,
    options: ServeOptions,
    on_listening: impl FnOnce(SocketAddr, SocketAddr, CancellationToken) + Send + 'static,
) -> anyhow::Result<()> {
    // Before anything heavy (the DB, the listener): a text with no readable version line
    // is reported as an error here, so the app's cleanup (error dialog, exit) runs
    // instead of a panic inside `build_app` killing the task (docs/design.md §22 「使用許諾
    // 契約書とプライバシーポリシーへの同意」).
    if let Err(doc) = serpiff_core::consent::try_current_versions() {
        anyhow::bail!("{doc} has no readable `第N版` line (the agreement version)");
    }
    let ServeOptions {
        port,
        open,
        auth_token,
        kind,
        server_file,
        open_session,
        cli_errors,
        whats_new,
        language,
        language_control,
        zoom_control,
        local_storage_control,
        app_prefs_control,
        app_windows_control,
        chat_resume_control,
        keep_terminals,
        shutdown: external_shutdown,
        external_opens,
        pty_host_dir,
    } = options;
    // An empty string would technically "work" as a token (every check
    // compares it for equality same as any other value), but it's
    // certainly not what a caller meant — `Some(String::new())` reads as
    // "require a token" while silently requiring nothing at all, since an
    // absent header/query param and an empty one are indistinguishable to
    // `auth::require_token`. Caught here, before anything else, rather than
    // surfacing as "auth mysteriously doesn't protect anything."
    if let Some(token) = &auth_token {
        anyhow::ensure!(
            !token.is_empty(),
            "ServeOptions.auth_token must not be empty (use None for no check)"
        );
    }
    // docs/design.md §21 「CLI の終了」 (Issue #600): ctrl-c during startup is
    // counted by the caller and lands on this token; it is checked only
    // BETWEEN steps (never interrupting one), before anything is listening.
    let shutdown_token = external_shutdown.clone().unwrap_or_default();
    // When the cancel arrived: what the end of the server has left of the app's wait is counted
    // from it, not from when a step boundary notices it (a step can take seconds).
    let cancelled_at = Arc::new(std::sync::OnceLock::<std::time::Instant>::new());
    tokio::spawn({
        let token = shutdown_token.clone();
        let cancelled_at = Arc::clone(&cancelled_at);
        async move {
            token.cancelled().await;
            let _ = cancelled_at.set(std::time::Instant::now());
        }
    });
    macro_rules! return_if_cancelled {
        () => {
            if shutdown_token.is_cancelled() {
                tracing::info!("shutdown requested during startup; exiting");
                return Ok(());
            }
        };
    }
    return_if_cancelled!();
    // `Store::open` runs migrations and touches the filesystem/SQLite
    // synchronously; a fresh database is instant, but there's no reason to
    // block the async runtime for it when `spawn_blocking` is a one-liner.
    let store = tokio::task::spawn_blocking(move || Store::open(&store_path)).await??;
    let service = Arc::new(SessionService::new(store, config));
    // Earlier versions left some values in `settings` that nothing reads any more
    // (the exemption check's result, the license key, the Free plan's monthly count);
    // remove them (docs/design.md §22 「無償化」). A failure changes nothing else.
    for key in STALE_SETTINGS {
        let result = blocking_core(&service, move |s| s.store().delete_setting(key)).await;
        if let Err(e) = result {
            tracing::warn!(error = %e, key, "could not delete a stale value from settings");
        }
    }
    // Read before `service` is (cheaply, via `Arc::clone`) handed to
    // `app_with` below — `config` itself was already moved into
    // `SessionService::new`.
    let poller_config = poller::PollerConfig::from_config(service.config());
    let syncer_config = github_sync::SyncerConfig::from_config(service.config());
    // Kept here (not just inside the router's state) so shutdown can stop
    // the shells, like `lsp`.
    let terminal = Arc::new(terminal_hub(kind, pty_host_dir.as_deref()));
    // The Claude chats' processes live in the same host as the shells (docs/design.md §101).
    let claude_chat = Arc::new(claude_chat::ClaudeChatHub::default().with_link(terminal.link()));
    // Before the first request to the terminal: connect to the host process
    // (starting it if need be), which drops what it holds for sessions that
    // changed meanwhile (docs/design.md §99 "引き継いだ後の照合"); the same
    // check runs whenever the connection is made again. The chats' processes it
    // holds are listed here and taken over (or stopped) once the agreement is known,
    // before `resume_marked` below.
    set_terminal_reconciler(&terminal, &service);
    terminal.start().await;
    // Read when the server ends (the app sets it before it cancels the server).
    let keep_flag = {
        let keep_terminals = keep_terminals.clone();
        move || {
            keep_terminals
                .as_deref()
                .is_some_and(|f| f.load(std::sync::atomic::Ordering::SeqCst))
        }
    };
    // From here on a return during startup ends the chats and the terminals like the end of the server does
    // (a host process left running would keep its shells for up to its idle time).
    macro_rules! return_if_cancelled {
        () => {
            if shutdown_token.is_cancelled() {
                tracing::info!("shutdown requested during startup; exiting");
                end_processes(
                    &claude_chat,
                    &terminal,
                    keep_flag(),
                    keep_terminals.is_some(),
                    // Not set yet if the watcher has not run: the cancel is this recent.
                    Some(
                        cancelled_at
                            .get()
                            .copied()
                            .unwrap_or_else(std::time::Instant::now),
                    ),
                )
                .await;
                return Ok(());
            }
        };
    }
    macro_rules! try_or_end_terminals {
        ($e:expr) => {
            match $e {
                Ok(v) => v,
                Err(e) => {
                    end_processes(
                        &claude_chat,
                        &terminal,
                        false,
                        keep_terminals.is_some(),
                        Some(std::time::Instant::now()),
                    )
                    .await;
                    return Err(e.into());
                }
            }
        };
    }
    let (mut app_state, events, shutdown, lsp, github_sync_notify, storybook) = build_state(
        Arc::clone(&service),
        auth_token.clone(),
        None,
        None,
        Default::default(),
        Arc::clone(&terminal),
        Arc::clone(&claude_chat),
        open_session,
        cli_errors,
        None,
        true,
        Some(shutdown_token.clone()),
    );
    // Put in afterwards so `build_state` needs no new parameter; must come before
    // `router(app_state.clone())` below, which copies the state.
    app_state.whats_new = whats_new;
    app_state.chat_resume = chat_resume_control.clone();
    // Read before `app_state` is handed on; `None`: no gate (docs/design.md §22).
    let consent_given = app_state
        .consent
        .as_deref()
        .is_none_or(|accepted| accepted.load(std::sync::atomic::Ordering::SeqCst));
    // docs/design.md §101: the processes a host process kept for the chats are taken over (or, with
    // no consent, stopped) before anything that can make a chat runs: the listeners (the outward
    // one has the chat's WebSocket), the external opens, the bots' tasks, a resume. A chat that
    // is made first would be made from the whole transcript and the process could not be given
    // to it. The marks of the chats taken over are not resumed by `resume_marked` below.
    // (The migration of the managed worktrees to slots, §42, runs after this: the location of a
    // session is read as it is. A host that holds chats' processes (protocol 2) is not one that
    // an older serpiff, which still had worktrees to migrate, started, so the two do not meet
    // and the migration is not dealt with here.) It takes at most `TAKE_OVER_LIMIT`, and stops
    // at once when the server is asked to end.
    let taken = claude_chat
        .take_over_until(consent_given, &shutdown_token)
        .await;
    return_if_cancelled!();
    // Once, here (not in `VoiceHub`'s constructor, which the poller's and the syncer's own states run too): the half-written
    // model files of an earlier run (docs/design.md §82).
    app_state.voice.remove_stale_parts();
    // Kept here so shutdown ends `caffeinate` (docs/design.md §86); the router's state shares it.
    let keep_awake = Arc::clone(&app_state.keep_awake);
    if let Some(control) = language_control {
        control.bind(Arc::clone(&service), events.clone());
    }
    if let Some(control) = zoom_control {
        control.bind(Arc::clone(&service));
    }
    if let Some(control) = local_storage_control {
        control.bind(Arc::clone(&service));
    }
    if let Some(control) = app_prefs_control {
        control.bind(Arc::clone(&service));
    }
    if let Some(control) = app_windows_control {
        control.bind(Arc::clone(&service));
    }
    if let Some(control) = &chat_resume_control {
        control.bind(Arc::clone(&service), Arc::clone(&claude_chat));
    }
    // Right after the state exists, before the git work below (worktree migration and cleanups),
    // so the app's menu is not left in English for those seconds (docs/design.md §44 「メニュー」).
    // Also for `serpiffd serve` (no hook): `server.json` carries the language for `serp`
    // (docs/design.md §44 「`serp` の文言」).
    let server_file_state = server_file.map(|path| Arc::new(ServerFileState::new(path)));
    if language.is_some() || server_file_state.is_some() {
        spawn_language_watcher(
            &service,
            &events,
            language,
            server_file_state.clone(),
            shutdown.clone(),
        )
        .await;
    }
    let polled_at = Arc::clone(&app_state.polled_at);
    let recent_reviews = Arc::clone(&app_state.recent_reviews);
    // The poller announces a moved head: it clears the router's call marks.
    let call_marks = Arc::clone(&app_state.call_marks);
    // The patrol of the review requests runs on the router's own state
    // (docs/design.md §45): the same terminal hub, pool hook and caches the
    // routes use, since it creates sessions and hands them slots.
    let review_patrol_state = app_state.clone();
    let setup = Arc::clone(&app_state.setup);
    let clones = Arc::clone(&app_state.clones);
    let router = router(app_state.clone());

    // docs/design.md §21 "片付け"'s "起動時" — in this order (review "m7"):
    // 1. Wipe the whole temporary-worktree root outright, first (safe only
    //    here, before anything could have enqueued a build yet — see
    //    `wipe_tmp_root`'s own doc for why it must never run once builds
    //    could be in flight).
    // 2. THEN drop now-orphaned `git worktree` registrations that pointed
    //    into it (`cleanup_storybook_worktrees` — must run AFTER the wipe,
    //    per that method's own doc: it only drops the git-level
    //    registration, not any directory still physically present).
    // 3. Drop cached Storybook build directories no currently-live session
    //    references any more (order relative to 1/2 doesn't matter for
    //    this one — a different part of the tree — but it's last here
    //    since nothing could be "in flight" yet either way at startup, so
    //    `cleanup_storybook_builds`'s own `in_flight` protection is simply
    //    empty).
    {
        let storybook_root = service.config().storybook_root.clone();
        let _ = tokio::task::spawn_blocking(move || {
            serpiff_core::storybook::wipe_tmp_root(&storybook_root);
            // Review "b5": a build's own staging directory
            // (`out.partial-*`, docs/design.md §21) is normally removed by
            // `run_build` itself either way — the only way one survives is
            // this whole process dying mid-build, so this is startup-only
            // cleanup too.
            serpiff_core::storybook::wipe_stale_staging_dirs(&storybook_root);
        })
        .await;
    }
    return_if_cancelled!();
    // docs/design.md §8 "止めるときの子プロセス" (Issue #622): kill what a
    // serpiff that was cut short left running (its ledger files). Before
    // anything below can start a language server, and only the files of
    // owners that are gone, so a serpiff running at the same time is not
    // touched.
    {
        let lsp = Arc::clone(&lsp);
        let _ = tokio::task::spawn_blocking(move || lsp.sweep_orphans()).await;
    }
    return_if_cancelled!();
    // Per-session LSP scratch directories (`LspManager::remove_orphan_scratch`)
    // whose session was deleted while this server wasn't there to remove them.
    match blocking_core(&service, |s| s.list_sessions()).await {
        Ok(sessions) => {
            let live: HashSet<_> = sessions.iter().map(|session| session.id).collect();
            let lsp = Arc::clone(&lsp);
            let _ = tokio::task::spawn_blocking(move || lsp.remove_orphan_scratch(&live)).await;
        }
        Err(e) => {
            tracing::warn!(error = %e, "failed to list sessions to clean up per-session LSP scratch directories");
        }
    }
    return_if_cancelled!();
    // docs/design.md §28 "LSP": the commit worktrees an earlier run left. The
    // in-memory bookkeeping starts empty, so they are all cache nothing tracks.
    if let Err(e) = blocking_core(&service, |s| s.remove_commit_worktree_leftovers()).await {
        tracing::warn!(error = %e, "failed to clean up commit worktrees at startup");
    }
    return_if_cancelled!();
    // docs/design.md §42 "既存のワークツリーの移行": the managed worktrees of
    // the one-per-session days move into the pool's slots, before any request
    // (nothing runs in them yet, so moving them is safe). Per-repository
    // failures are logged inside; a failure as a whole does not stop startup.
    if let Err(e) = blocking_core(&service, |s| s.migrate_managed_worktrees_to_slots()).await {
        tracing::error!(error = %e, "failed to migrate the managed worktrees to the pool at startup");
    }
    return_if_cancelled!();
    if let Err(e) = blocking_core(&service, |s| s.cleanup_storybook_worktrees()).await {
        tracing::warn!(
            error = %e,
            "failed to clean up orphaned storybook worktree registrations at startup"
        );
    }
    return_if_cancelled!();
    if let Err(e) = blocking_core(&service, |s| s.cleanup_storybook_builds(&HashSet::new())).await {
        tracing::warn!(
            error = %e,
            "failed to clean up cached storybook build directories at startup"
        );
    }
    // docs/design.md §8 "Rust" → "共有先の掃除" (Issue #174): the shared
    // `CARGO_TARGET_DIR`s of deleted repos can be hundreds of MB each, so this
    // runs on its own blocking task and is not awaited — it must not delay
    // the listener coming up.
    {
        let service = Arc::clone(&service);
        drop(tokio::task::spawn_blocking(move || {
            if let Err(e) = service.cleanup_orphaned_cargo_targets() {
                tracing::warn!(error = %e, "failed to clean up orphaned cargo target directories at startup");
            }
        }));
    }
    return_if_cancelled!();

    // docs/design.md §24 "保存": no `claude` process survives a restart, so a
    // run still recorded as `running` was cut off — close it as `failed`.
    match blocking_core(&service, |s| s.store().fail_interrupted_suggestion_runs()).await {
        Ok(0) => {}
        Ok(n) => tracing::info!(runs = n, "marked interrupted suggestions runs as failed"),
        Err(e) => {
            tracing::warn!(error = %e, "failed to close interrupted suggestions runs at startup");
        }
    }
    // docs/design.md §41 "呼び方": the same for Question's turns.
    match blocking_core(&service, |s| s.store().fail_interrupted_question_turns()).await {
        Ok(0) => {}
        Ok(n) => tracing::info!(turns = n, "marked interrupted question turns as failed"),
        Err(e) => {
            tracing::warn!(error = %e, "failed to close interrupted question turns at startup");
        }
    }
    return_if_cancelled!();

    // docs/design.md §39 "状態とログ": no setup script survives a restart, so a
    // run still recorded as `running` was cut off — close it as `failed`
    // (`interrupted`).
    match blocking_core(&service, |s| s.store().fail_interrupted_setup_runs()).await {
        Ok(ids) if ids.is_empty() => {}
        Ok(ids) => tracing::info!(runs = ids.len(), "marked interrupted setup runs as failed"),
        Err(e) => {
            tracing::warn!(error = %e, "failed to close interrupted setup runs at startup");
        }
    }
    return_if_cancelled!();

    // Marks every existing `pull_request` session `Pending` (an un-imported
    // one stays `Import` — see `SessionService::request_github_sync`)
    // before spawning anything: a restart must not lose an un-sent GitHub
    // Viewed sync left over from before the server went down. See
    // docs/design.md §16 "GitHub 連携".
    if let Err(e) = blocking_core(&service, |s| {
        for session in s.list_sessions()? {
            s.request_github_sync(session.id)?;
        }
        Ok(())
    })
    .await
    {
        tracing::warn!(
            error = %e,
            "failed to mark existing sessions for GitHub Viewed sync at startup"
        );
    }
    // The marking above writes straight to the store (unlike
    // `AppState::request_github_sync`, which also notifies) since the
    // syncer hasn't been spawned yet at this point — wake it explicitly
    // here instead of relying on its ticker's first tick, which may be up
    // to `poll_interval_secs` away.
    github_sync_notify.notify_one();
    return_if_cancelled!();

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = try_or_end_terminals!(tokio::net::TcpListener::bind(addr).await);
    // The bound port when `port == 0` was `0` itself, not what the OS
    // actually assigned — `local_addr` is the only way to learn it, and
    // both the log line and `on_listening` (which `crates/app` uses to
    // build the URL its window loads) must use this, not `addr`.
    let actual_addr = try_or_end_terminals!(listener.local_addr());

    // docs/design.md §21 "別オリジン": a second, API-less listener that
    // serves a ready Storybook build's static output on its own origin —
    // see `storybook_listener`'s own doc for why this can't just be another
    // route on the main router/port. No startup token, no auth layer at
    // all. `set_listen_addr` records the bound port (always OS-assigned,
    // `0`) so `routes::storybook` can build a ready build's `url`. Bound
    // BEFORE `on_listening` fires (moved up from right after the main
    // listener's own bind, #161 stage 2) so `on_listening` can report this
    // address too, in the same call — `crates/app` needs it to allow this
    // origin in the window's `on_navigation` (docs/design.md §17 "外部リンク",
    // §21 "web" — see that section's own note on why only `iframe.html` is
    // allowed there, not the whole origin).
    let storybook_listener_socket = try_or_end_terminals!(
        tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await
    );
    let storybook_addr = try_or_end_terminals!(storybook_listener_socket.local_addr());
    storybook.set_listen_addr(storybook_addr);
    // A cancel that landed while binding: return before `server.json` is
    // written and the browser opened (the listeners just drop).
    return_if_cancelled!();

    let server_file_guard = server_file_state.map(|state| {
        ServerFileGuard::write(
            state,
            serpiff_core::server_file::ServerFile {
                pid: std::process::id(),
                kind,
                port: actual_addr.port(),
                token: auth_token.clone(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                api: Some(serpiff_core::server_file::SERP_API),
                // Replaced by the language in use when written.
                language: serpiff_i18n::Lang::default(),
            },
        )
    });

    let lsp_update_state = (kind == ServerKind::App).then(|| app_state.clone());
    // docs/design.md §91: the outward listener, when the settings turn it on. A failed bind is
    // logged and shown in the settings dialog; the main listener goes on.
    app_state.remote.apply(&app_state).await;
    on_listening(actual_addr, storybook_addr, shutdown.clone());
    // Only now: what arrived while starting up is processed once the server
    // can take it (docs/design.md §37).
    if let Some(opens) = external_opens {
        external_open::spawn_consumer(app_state, opens, shutdown.clone());
    }
    let url = format!("http://{actual_addr}");
    tracing::info!(%url, "serpiff listening");
    tracing::info!(%storybook_addr, "storybook build output listener");
    // docs/design.md §67: the chats an update interrupted go on. The marks are taken here and
    // each chat resumes in its own task, so startup does not wait for them.
    let resume_handles = if let Some(control) = chat_resume_control {
        control.resume_marked(consent_given).await
    } else {
        // Nothing resumes here: the workers the last run left have stopped for good
        // (docs/design.md §80), but for those whose process goes on.
        let keep = taken.iter().map(|(chat, _)| *chat).collect();
        bot_workers::interrupt_left_behind(&service, &claude_chat, keep).await;
        Vec::new()
    };

    if open {
        // Detached: launches the browser and returns immediately, rather
        // than waiting on the launched process, so opening it can't delay
        // (or, if the browser stays running attached to our stdio/wait,
        // block) `axum::serve` below from starting to accept connections.
        if let Err(e) = open::that_detached(&url) {
            tracing::warn!(error = %e, "failed to open browser");
        }
    }

    let storybook_router = storybook_listener::router(Arc::clone(&storybook));
    let storybook_shutdown = shutdown.clone();
    let storybook_listener_handle = tokio::spawn(async move {
        if let Err(e) = axum::serve(storybook_listener_socket, storybook_router)
            .with_graceful_shutdown(storybook_shutdown.cancelled_owned())
            .await
        {
            tracing::error!(error = %e, "storybook build output listener failed");
        }
    });
    // docs/design.md §21, review "m5": flip the build queue's own shared
    // cancel flag the INSTANT `shutdown` cancels — independent of
    // `axum::serve`'s own graceful HTTP drain below, which only starts once
    // ctrl-c/an external cancel already happened and can itself take a
    // while. Without this, a build in progress (its own process GROUP,
    // never reached by ctrl-c — `serpiff_lsp::process_tree::isolate_process_tree_std`)
    // would otherwise keep running for up to its own 10-minute timeout,
    // holding this whole function (and so the process exit) open.
    tokio::spawn({
        let storybook = Arc::clone(&storybook);
        let shutdown = shutdown.clone();
        async move {
            shutdown.cancelled().await;
            storybook.signal_shutdown();
        }
    });

    // docs/design.md §8 "止めるときの子プロセス" (Issue #622): the INSTANT
    // `shutdown` cancels (Ctrl+C, the app's exit), note every language
    // server and its descendants in the ledger, and again every second until
    // `stop_all` is done (`stopped`): a `cargo` that rust-analyzer starts
    // later, or a server whose `initialize` finishes after shutdown began,
    // is then in it too. Whatever cuts the rest of the shutdown short (an
    // exit deadline, a second Ctrl+C) still leaves the next start something
    // to sweep. One round reads the process list once and writes a small
    // file (by rename, so being cut off is harmless). Its handle is in the
    // final join below so the runtime's exit does not drop it half-done.
    // Running alongside `stop_all` is safe (the ledger's methods share a
    // lock, and a server already forgotten is skipped).
    let stopped = CancellationToken::new();
    let snapshot_handle = tokio::spawn({
        let lsp = Arc::clone(&lsp);
        let shutdown = shutdown.clone();
        let stopped = stopped.clone();
        async move {
            repeat_while_stopping(shutdown, stopped, ORPHAN_SNAPSHOT_INTERVAL, move || {
                lsp.snapshot_orphans()
            })
            .await;
        }
    });

    // `poll_interval_secs = 0` disables push-follow polling entirely: no
    // task is spawned, and there is nothing for a later `.await` to wait
    // on. Otherwise, the poller gets its own `AppState` (the same `service`,
    // `events` sender and `shutdown` token the router uses) so its
    // `Event::HeadUpdated` broadcasts and cancellation behave exactly like
    // the router's own.
    let poller_handle = match poller_config {
        Some(poller_config) => {
            tracing::info!(
                interval_secs = poller_config.interval.as_secs(),
                "push-follow poller enabled"
            );
            let poller_state = AppState {
                service: Arc::clone(&service),
                lsp: Arc::clone(&lsp),
                events: events.clone(),
                shutdown: shutdown.clone(),
                github_sync: Arc::clone(&github_sync_notify),
                // Never serves an HTTP request itself — `auth::require_token`
                // only ever reads this off the router's own `AppState`
                // (built by `app_with` above), not a task's private copy.
                auth_token: None,
                open_session: None,
                cli_errors: None,
                whats_new: None,
                chat_resume: None,
                // Never serves the blob route either.
                lfs_batch_base_url: None,
                lfs_github_token_override: None,
                lsp_trust_cache: Default::default(),
                call_marks: Arc::clone(&call_marks),
                polled_at: Arc::clone(&polled_at),
                // The router's own, so every task sees the same reviews (the
                // review-request patrol runs on the router's state, not this).
                recent_reviews: Arc::clone(&recent_reviews),
                review_requests: Default::default(),
                removing_sessions: Default::default(),
                storybook: Arc::clone(&storybook),
                suggestions: Default::default(),
                questions: Default::default(),
                terminal: Default::default(),
                claude_chat: Default::default(),
                commit_worktrees: Default::default(),
                setup: Arc::clone(&setup),
                clones: Default::default(),
                github_api_override: None,
                consent: None,
                lsp_updates: Default::default(),
                voice: Default::default(),
                keep_awake: Arc::clone(&keep_awake),
                remote: Default::default(),
                tailscale: Default::default(),
            };
            Some(poller::spawn_poller(poller_state, poller_config))
        }
        None => {
            tracing::info!("push-follow poller disabled (poll_interval_secs = 0)");
            None
        }
    };

    // docs/design.md §77: wakes the bots on their schedules (a look every minute; runs the ones
    // cut by the last stop as failed first). Always spawned; with no schedule it does nothing.
    let bot_scheduler_handle = bot_scheduler::spawn(&review_patrol_state);
    // docs/design.md §80: gives the bots the reports of the workers they asked for (the ones the
    // last run of serpiff left, at once, and then whenever a worker stops).
    // docs/design.md §81: gives the bots the events of GitHub that were queued for them (the ones
    // the last run of serpiff left, at once, and then whenever a look finds some). Like the
    // workers' reports, its first look waits for the startup resumes.
    let (resume_handles, github_resumes) = split_resumes(resume_handles);
    let bot_workers_handle = bot_workers::spawn(&review_patrol_state, resume_handles);
    let bot_github_handle = bot_github_events::spawn(&review_patrol_state, github_resumes);

    // docs/design.md §45 「巡回」: searches the review requests every two
    // minutes (the first a few seconds after startup) and creates the sessions
    // that are due. Always spawned; with no registered repository it calls
    // nothing.
    let review_patrol_handle = review_request_poller::spawn(
        review_patrol_state,
        review_request_poller::INITIAL_DELAY,
        review_request_poller::POLL_INTERVAL,
    );

    // Always spawned — `spawn_github_syncer` itself returns immediately
    // (after a log line) when `syncer_config.enabled` is `false`, the same
    // "self-terminating task" shape as a disabled poller, just decided
    // inside the task rather than by whether to spawn it at all (unlike the
    // poller, this task also needs to exist to receive `Notify` wakes even
    // when — as it happens — sync is currently off, so a later config
    // reload story wouldn't need to change this call site).
    let github_sync_state = AppState {
        service,
        lsp: Arc::clone(&lsp),
        events,
        shutdown: shutdown.clone(),
        github_sync: github_sync_notify,
        // Same reasoning as `poller_state` above.
        auth_token: None,
        open_session: None,
        cli_errors: None,
        whats_new: None,
        chat_resume: None,
        lfs_batch_base_url: None,
        lfs_github_token_override: None,
        lsp_trust_cache: Default::default(),
        call_marks: Default::default(),
        polled_at: Default::default(),
        recent_reviews: Default::default(),
        review_requests: Default::default(),
        removing_sessions: Default::default(),
        storybook: Arc::clone(&storybook),
        suggestions: Default::default(),
        questions: Default::default(),
        terminal: Default::default(),
        claude_chat: Default::default(),
        commit_worktrees: Default::default(),
        setup: Default::default(),
        clones: Default::default(),
        github_api_override: None,
        consent: None,
        lsp_updates: Default::default(),
        voice: Default::default(),
        keep_awake: Arc::clone(&keep_awake),
        remote: Default::default(),
        tailscale: Default::default(),
    };
    let github_sync_handle = github_sync::spawn_github_syncer(github_sync_state, syncer_config);
    // docs/design.md §8 「入っている言語サーバーの更新」: the automatic check runs in the app
    // only; `serpiffd serve` has the Setup button alone.
    let lsp_update_handle =
        lsp_update_state.map(|state| lsp_updates::spawn_checker(state, shutdown.clone()));

    // `server.json` goes the moment shutdown is signalled (docs/design.md
    // §30: with the cancel), not after graceful shutdown has drained
    // in-flight requests — a long one would otherwise keep a file pointing
    // at a server that is already stopping. An early error return before
    // this point drops the guard (RAII) just the same.
    // The chats' processes are stopped the moment shutdown is signalled, alongside the HTTP
    // drain (not after it): `claude -p` does not end on stdin EOF while a background task runs,
    // so the stop's grace period ends in a kill, and that must fall inside the app's
    // `EXIT_TIMEOUT` however long the drain takes (docs/design.md §47 「止める」, §67). The only
    // `stop_all` of the hub; the final join below awaits it, so `serve_with` returns after the
    // processes are reaped. It also refuses the connections that arrive after the signal.
    let claude_chat_stop = tokio::spawn({
        let claude_chat = Arc::clone(&claude_chat);
        let shutdown = shutdown.clone();
        // Read here, at the signal: the app sets the flag before it cancels the server.
        let keep = keep_flag.clone();
        let bounded = keep_terminals.is_some();
        async move {
            shutdown.cancelled().await;
            let signalled = std::time::Instant::now();
            let keep = keep();
            end_chats_by(&claude_chat, keep, bounded, Some(signalled)).await;
            (keep, signalled)
        }
    });
    let served = axum::serve(listener, router)
        .with_graceful_shutdown({
            let shutdown = shutdown.clone();
            let keep_awake = Arc::clone(&keep_awake);
            async move {
                shutdown_signal(shutdown, external_shutdown.is_none()).await;
                drop(server_file_guard);
                // At the signal, before the HTTP drain (docs/design.md §86); the join below
                // stops it again in case a PUT turned it on during the drain.
                keep_awake.stop();
            }
        })
        .await;
    if let Err(e) = served {
        keep_awake.stop();
        // Still stop the chats (those the startup resume started included) before failing.
        shutdown.cancel();
        let (keep, signalled) = claude_chat_stop
            .await
            .unwrap_or((false, std::time::Instant::now()));
        end_terminals_by(&terminal, keep, keep_terminals.is_some(), Some(signalled)).await;
        return Err(e.into());
    }

    // From here on, everything that can take a while runs side by side, so
    // that none of it eats the time another needs (the CLI's exit deadline,
    // docs/design.md §21 "CLI の終了" / Issue #601, and the app's
    // `EXIT_TIMEOUT` each cut `serve_with` off as a whole):
    //
    // - The poller's/syncer's/checkers' loops leave as soon as `shutdown` is
    //   cancelled, dropping the tick's future. A core call already inside
    //   `spawn_blocking` (e.g. `git fetch`) is detached and keeps running,
    //   but nobody waits for it (the CLI abandons it with the runtime's
    //   1s `shutdown_timeout`), so those handle waits are short. They are in
    //   this join so that a slow one — the storybook listener's drain, say —
    //   never delays `lsp.stop_all()`, which a cut-off would otherwise skip,
    //   leaving e.g. rust-analyzer's `cargo` children running (they are
    //   stopped only by `stop_all`'s `kill_descendants`, not by a drop; the
    //   ledger kept since `shutdown` was cancelled lets the next start's
    //   sweep kill them, Issue #622).
    //   A `restart` dropped with the tick keeps shutting its server down on
    //   its own task, and `stop_all` waits for that too (Issue #623).
    //
    //   Running `stop_all` alongside them is safe: a server is registered
    //   (`LspManager::get*`) only from the routes — finished once
    //   `axum::serve` returned — and from the background task trust spawns
    //   (`spawn_trust_requiring_languages`), which leaves on `shutdown`
    //   (cancelled before `stop_all` drains). The poller's only LSP call is
    //   `publish_refresh`'s `lsp.restart`, which touches servers that are
    //   already tracked and never registers one.
    // - The storybook listener's graceful shutdown is driven by the same
    //   token (docs/design.md §21 "listener は serve_with の shutdown で一緒
    //   に止める").
    // - Review "a1": `signal_shutdown` only flips a flag — waiting on the
    //   storybook worker gives a build already past the worker loop's own
    //   discard-if-cancelled check (inside `spawn_blocking`, running
    //   `run_build`) a real chance to exit before this function returns.
    //   Its budget is kept safely INSIDE `EXIT_TIMEOUT`
    //   (`crates/app/src/main.rs`). It is best-effort, not a guarantee: past
    //   `cancelled` being noticed (a 50ms poll, killing the process tree,
    //   draining stdout/stderr with up to `OUTPUT_DRAIN_TIMEOUT` — 5s —
    //   each), a running job also has `WorktreeCleanupGuard` removing the
    //   ENTIRE checked-out worktree (`node_modules` and all), which can take
    //   far longer. If the wait times out that cleanup keeps running in the
    //   background — the CLI drops its runtime with a 1s `shutdown_timeout`
    //   (Issue #217; the next startup's cleanup, `wipe_tmp_root` and friends,
    //   sweeps what it abandoned), and the app is left to `EXIT_TIMEOUT`.
    // - The terminal's shells (docs/design.md §27 "寿命") go down with the
    //   server, except that an update's restart (`keep_terminals`) only lets go of the pty
    //   host process, which keeps them for the next server (docs/design.md §99).
    const WAIT_FOR_STORYBOOK_WORKER_TIMEOUT: std::time::Duration =
        std::time::Duration::from_secs(4);
    // `shutdown_signal` has cancelled it by now on today's paths; cancelling
    // again is a no-op, and keeps the snapshot loop above from waiting
    // forever should a path ever get here without a cancel.
    shutdown.cancel();
    tokio::join!(
        async {
            if let Some(handle) = poller_handle {
                let _ = handle.await;
            }
        },
        async {
            let _ = review_patrol_handle.await;
        },
        async {
            let _ = bot_scheduler_handle.await;
        },
        async {
            let _ = bot_workers_handle.await;
        },
        async {
            let _ = bot_github_handle.await;
        },
        async {
            let _ = github_sync_handle.await;
        },
        async {
            if let Some(handle) = lsp_update_handle {
                let _ = handle.await;
            }
        },
        async {
            let _ = storybook_listener_handle.await;
        },
        async {
            let _ = snapshot_handle.await;
        },
        async {
            lsp.stop_all().await;
            stopped.cancel();
        },
        async {
            // After the chats' processes are done with: the host's `Shutdown` kills at once.
            let (keep, signalled) = claude_chat_stop
                .await
                .unwrap_or((false, std::time::Instant::now()));
            end_terminals_by(&terminal, keep, keep_terminals.is_some(), Some(signalled)).await;
        },
        // `caffeinate` (docs/design.md §86); `-w` would end it within a second anyway.
        async { keep_awake.stop() },
        // The setup scripts' process trees (docs/design.md §39).
        setup.stop_all(),
        // The clones in progress and their half-made folders (docs/design.md §78).
        clones.stop_all(),
        storybook.wait_until_idle(WAIT_FOR_STORYBOOK_WORKER_TIMEOUT)
    );
    Ok(())
}

/// How often the ledger is rewritten while language servers are being
/// stopped ([`repeat_while_stopping`], docs/design.md §8, Issue #622).
const ORPHAN_SNAPSHOT_INTERVAL: std::time::Duration = std::time::Duration::from_secs(1);

/// Waits for `started` to be cancelled, then runs `round` (on a blocking
/// thread) at once and again every `interval` until `stopped` is cancelled.
/// A round already running when `stopped` fires is finished, none starts
/// after it.
async fn repeat_while_stopping(
    started: CancellationToken,
    stopped: CancellationToken,
    interval: std::time::Duration,
    round: impl Fn() + Send + Sync + 'static,
) {
    let round = Arc::new(round);
    started.cancelled().await;
    loop {
        let round = Arc::clone(&round);
        let _ = tokio::task::spawn_blocking(move || round()).await;
        tokio::select! {
            // `stopped` first, so a stop landing with the tick ends the loop.
            biased;
            _ = stopped.cancelled() => break,
            _ = tokio::time::sleep(interval) => {}
        }
    }
}

/// What writes `server.json`: the file's path, the display language in use and, once
/// [`ServerFileGuard::write`] has run, the file as written. Shared by the guard and the
/// language watcher (docs/design.md §44 "`serp` の文言").
struct ServerFileState {
    path: PathBuf,
    inner: Mutex<ServerFileInner>,
}

struct ServerFileInner {
    /// The language in use. The watcher starts before `server.json` is first written, so the
    /// first write reads it from here; when the language could not be read it stays the OS's
    /// language (the same as `ui_language: auto`, the default).
    lang: serpiff_i18n::Lang,
    /// The file as last written; `None` before the first write and after the guard removed
    /// it (a later language change must not create it again).
    file: Option<serpiff_core::server_file::ServerFile>,
}

impl ServerFileState {
    fn new(path: PathBuf) -> Self {
        ServerFileState {
            path,
            inner: Mutex::new(ServerFileInner {
                lang: serpiff_i18n::Lang::from_os(),
                file: None,
            }),
        }
    }

    /// Records the language in use and, when `server.json` is there, rewrites it.
    fn set_language(&self, lang: serpiff_i18n::Lang) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.lang = lang;
        // Only while `server.json` still names this process: of two instances the one started
        // last wins (docs/design.md §30), and a file that is gone stays gone.
        let ours = matches!(
            serpiff_core::server_file::read(&self.path),
            Ok(Some(f)) if f.pid == std::process::id()
        );
        if ours && let Some(file) = inner.file.as_mut() {
            file.language = lang;
            self.write(file);
        }
    }

    fn write(&self, file: &serpiff_core::server_file::ServerFile) {
        if let Err(e) = serpiff_core::server_file::write(&self.path, file) {
            tracing::warn!(
                error = %e,
                path = %self.path.display(),
                "failed to write server.json; the serp CLI will not find this server"
            );
        }
    }
}

/// Removes `server.json` on drop, but only if it still names this process
/// (docs/design.md §30: of two instances, the one started last wins).
struct ServerFileGuard(Arc<ServerFileState>);

impl ServerFileGuard {
    /// Writes `file` (with the language in use). A failure is logged and the guard still
    /// returned (removal then finds nothing of ours and does nothing).
    fn write(state: Arc<ServerFileState>, mut file: serpiff_core::server_file::ServerFile) -> Self {
        {
            let mut inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
            file.language = inner.lang;
            state.write(&file);
            inner.file = Some(file);
        }
        ServerFileGuard(state)
    }
}

impl Drop for ServerFileGuard {
    fn drop(&mut self) {
        let mut inner = self.0.inner.lock().unwrap_or_else(|e| e.into_inner());
        // After this, a language change does not write the file again.
        inner.file = None;
        if let Err(e) = serpiff_core::server_file::remove_if_owned(&self.0.path, std::process::id())
        {
            tracing::warn!(error = %e, "failed to remove server.json");
        }
    }
}

/// Resolves once ctrl-c is received OR `shutdown` is cancelled from
/// outside this function (`crates/app`'s exit path — see [`serve_with`]'s
/// `on_listening` — cancels the very token it was handed, closing the
/// window ends the server the same way ctrl-c would for the CLI), for
/// [`axum::serve`]'s graceful shutdown — and, on the way, cancels
/// `shutdown` (a no-op if already cancelled — [`CancellationToken::cancel`]
/// is idempotent) so every open SSE stream (which is otherwise an unbounded
/// response body) ends and its connection closes, letting graceful
/// shutdown actually complete instead of waiting forever on one that never
/// finishes by itself.
///
/// `listen_ctrl_c` is `true` only when the server owns its token; it is
/// `false` when the caller supplied the token ([`ServeOptions::shutdown`])
/// and counts ctrl-c itself (docs/design.md §21 「CLI の終了」, Issue #600):
/// listening here too would double-count.
async fn shutdown_signal(shutdown: CancellationToken, listen_ctrl_c: bool) {
    let ctrl_c = async {
        if listen_ctrl_c {
            // Only failure mode of `ctrl_c` is the signal handler itself
            // failing to install; nothing meaningful to do differently in
            // that case than to keep waiting on the other branch instead.
            let _ = tokio::signal::ctrl_c().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        _ = ctrl_c => {}
        _ = shutdown.cancelled() => {}
    }
    shutdown.cancel();
}

/// Two sets of handles that each finish when every one of `handles` has: the startup resumes
/// (docs/design.md §67) are waited for by two tasks, and a handle can be awaited only once.
fn split_resumes(
    handles: Vec<tokio::task::JoinHandle<bool>>,
) -> (
    Vec<tokio::task::JoinHandle<bool>>,
    Vec<tokio::task::JoinHandle<bool>>,
) {
    let (mut first, mut second) = (Vec::new(), Vec::new());
    for handle in handles {
        let (tx_a, rx_a) = tokio::sync::oneshot::channel::<bool>();
        let (tx_b, rx_b) = tokio::sync::oneshot::channel::<bool>();
        tokio::spawn(async move {
            let done = handle.await.unwrap_or(false);
            let _ = tx_a.send(done);
            let _ = tx_b.send(done);
        });
        first.push(tokio::spawn(async move { rx_a.await.unwrap_or(false) }));
        second.push(tokio::spawn(async move { rx_b.await.unwrap_or(false) }));
    }
    (first, second)
}

/// Runs `f` against the session service on a blocking thread pool thread
/// (every `SessionService` method shells out to `git` and/or hits SQLite,
/// so it must never run directly on an async executor thread), returning
/// `serpiff_core`'s own error type — a panicked task becomes
/// [`serpiff_core::Error::Internal`] rather than an HTTP-flavored error,
/// since [`poller::run_tick`] (which has an `Arc<SessionService>` and no
/// `AppState`/`ApiError` of its own) calls this directly, classifying core
/// errors itself (session-deleted-mid-tick vs. everything else) rather than
/// through axum's status codes. [`blocking`] below is the thin HTTP-route
/// wrapper over this for everyone else.
pub(crate) async fn blocking_core<T, F>(
    service: &Arc<SessionService>,
    f: F,
) -> serpiff_core::Result<T>
where
    T: Send + 'static,
    F: FnOnce(&SessionService) -> serpiff_core::Result<T> + Send + 'static,
{
    let service = Arc::clone(service);
    match tokio::task::spawn_blocking(move || f(&service)).await {
        Ok(result) => result,
        Err(join_err) => Err(serpiff_core::Error::Internal(format!(
            "blocking task panicked: {join_err}"
        ))),
    }
}

/// [`blocking_core`], mapped through [`ApiError`]'s `From` impl — what
/// every HTTP route handler in `routes::*` calls.
pub(crate) async fn blocking<T, F>(service: &Arc<SessionService>, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&SessionService) -> serpiff_core::Result<T> + Send + 'static,
{
    blocking_core(service, f).await.map_err(ApiError::from)
}

/// Stores a session's `poll_error` (docs/design.md §1 "巡回の失敗の通知",
/// Issue #48): `Some(text)` for a failure that stops the session's head from
/// being followed, `None` once its poll finished without one. Writes only
/// when the value changes, and then broadcasts [`Event::SessionUpdated`] (the
/// web's header notice is driven by `SessionInfo.poll_error`).
///
/// Shared by [`poller`] (every tick) and the manual refresh
/// (`routes::sessions::refresh_session`), so both follow the same rule. A
/// failure to write is logged and swallowed: it must not change the result of
/// the poll or refresh that called this. A session deleted in the meantime
/// (`NotFound`) is expected and only `debug!`-logged.
pub(crate) async fn record_poll_error(
    state: &AppState,
    session_id: SessionId,
    error: Option<String>,
) {
    match blocking_core(&state.service, move |s| {
        s.store().set_poll_error(session_id, error.as_deref())
    })
    .await
    {
        Ok(true) => {
            let _ = state.events.send(Event::SessionUpdated { session_id });
        }
        Ok(false) => {}
        Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
            error = %e,
            session_id = session_id.0,
            "poll_error not recorded, session no longer exists"
        ),
        Err(e) => tracing::warn!(
            error = %e,
            session_id = session_id.0,
            "failed to record poll_error"
        ),
    }
}

/// Records that these sessions' poll (or manual refresh) just finished
/// without a failure — the condition that clears `poll_error` — and tells
/// their subscribers with a single [`Event::Polled`] (docs/design.md §38
/// "同期した時刻"). Memory only; never touches the DB. Does nothing for an
/// empty list.
pub(crate) fn mark_polled(state: &AppState, session_ids: Vec<SessionId>) {
    if session_ids.is_empty() {
        return;
    }
    let now = now_unix();
    {
        let mut map = state.polled_at.lock().unwrap();
        for id in &session_ids {
            map.insert(*id, now);
        }
    }
    let _ = state.events.send(Event::Polled {
        session_ids,
        at: serpiff_core::timestamp::format_rfc3339(now),
    });
}

/// Stores a session's `pr_state` and `pr_draft` (`draft`: whether the PR is a
/// draft; Issues #433 / #1167, docs/design.md §16 "状態の保存") and returns whether the stored value changed. Does not broadcast: callers
/// fold the change into the `SessionUpdated` they send anyway (the poller's
/// `published_ids`, a manual refresh) or send their own. A failure to write
/// is logged and reported as "unchanged", like [`record_poll_error`].
pub(crate) async fn store_pr_state(
    state: &AppState,
    session_id: SessionId,
    pr_state: serpiff_core::github::PrState,
    draft: bool,
) -> bool {
    pr_state_write_result(
        session_id,
        blocking_core(&state.service, move |s| {
            s.store().set_pr_state(session_id, Some(pr_state), draft)
        })
        .await,
    )
}

/// Writes the state of a `local_branch` session's `branch_pr` (the PR
/// `number`, docs/design.md §68); `true` if it changed.
pub(crate) async fn store_branch_pr_state(
    state: &AppState,
    session_id: SessionId,
    number: u64,
    branch_pr_state: serpiff_core::github::BranchPrState,
) -> bool {
    pr_state_write_result(
        session_id,
        blocking_core(&state.service, move |s| {
            s.store()
                .set_branch_pr_state(session_id, number, branch_pr_state)
        })
        .await,
    )
}

/// Writes the head commit of a `local_branch` session's `branch_pr` (the PR
/// `number`); `true` if it changed.
pub(crate) async fn store_branch_pr_head(
    state: &AppState,
    session_id: SessionId,
    number: u64,
    head: String,
) -> bool {
    pr_state_write_result(
        session_id,
        blocking_core(&state.service, move |s| {
            s.store().set_branch_pr_head(session_id, number, &head)
        })
        .await,
    )
}

/// Like [`store_pr_state`], but only if the stored value is still `expected`
/// (what the caller read earlier), so a poll that started before a route
/// wrote a newer state does not overwrite it.
pub(crate) async fn store_pr_state_if(
    state: &AppState,
    session_id: SessionId,
    expected: Option<serpiff_core::github::PrState>,
    expected_draft: Option<bool>,
    pr_state: serpiff_core::github::PrState,
    draft: bool,
) -> bool {
    pr_state_write_result(
        session_id,
        blocking_core(&state.service, move |s| {
            s.store()
                .set_pr_state_if(session_id, expected, expected_draft, pr_state, draft)
        })
        .await,
    )
}

fn pr_state_write_result(session_id: SessionId, result: serpiff_core::Result<bool>) -> bool {
    match result {
        Ok(changed) => changed,
        Err(e @ serpiff_core::Error::NotFound(..)) => {
            tracing::debug!(
                error = %e,
                session_id = session_id.0,
                "pr_state not stored, session no longer exists"
            );
            false
        }
        Err(e) => {
            tracing::warn!(
                error = %e,
                session_id = session_id.0,
                "failed to store pr_state"
            );
            false
        }
    }
}

/// Broadcasts [`Event::HeadUpdated`] on `state.events`, restarts the
/// session's gopls, and wakes the GitHub Viewed syncer (docs/design.md §16
/// "GitHub 連携") if `outcome` is [`RefreshOutcome::Updated`]. For
/// [`RefreshOutcome::Unchanged`], a no-op UNLESS `remote_head_cleared` (or `worktree_changed`, a
/// retried skipped worktree update, docs/design.md §27) is
/// `true` (docs/design.md §16 "行コメント": a manual refresh released a
/// stale `remote_head` hold even though the head itself didn't move), in
/// which case this broadcasts [`Event::SessionUpdated`] instead — the web's
/// "New commits" notice (driven by `SessionInfo.remote_head`) must not wait
/// for the poller's next tick to notice the hold is gone.
///
/// Shared by `routes::sessions::refresh` (the manual
/// `POST /api/sessions/:id/refresh` route) and [`poller`] (milestone 1
/// stage 5's push-follow polling loop), so a moved head — or a released
/// hold — is announced the same way regardless of what triggered the
/// `refresh` call.
pub(crate) async fn publish_refresh(
    state: &AppState,
    session_id: SessionId,
    outcome: &RefreshOutcome,
) {
    match outcome {
        RefreshOutcome::Updated {
            old_head,
            new_head,
            worktree_newly_dirty,
        } => {
            // No open SSE stream for this session (no receivers) is a
            // normal, non-error outcome, and a full channel is nobody's
            // problem to handle here either: a subscriber that falls behind
            // enough to lag ends its own stream (see
            // `routes::sessions::events`) and reconnects, refetching fresh
            // state rather than trying to interpret a gap — hence
            // `let _ =`, not `?`.
            let _ = state.events.send(Event::HeadUpdated {
                session_id,
                old_head: old_head.clone(),
                new_head: new_head.clone(),
            });
            // The worktree just got checked out to a new commit (managed)
            // or is expected to have moved (external) — restart this
            // session's gopls (a no-op if it was never started) so the next
            // LSP request against it talks to a gopls that has actually
            // seen the new files, per docs/design.md §8 "プロセス"
            // ("head の更新"). A no-op for any other session id (nothing
            // tracked yet), and does nothing at all when `lsp` is disabled
            // — see `LspManager::restart`.
            // Head scope only: a commit's worktree is fixed by its sha
            // (docs/design.md §28 "LSP").
            // The call marks were resolved against the old head (§72); dropped
            // before the servers restart, so no work of theirs starts one again.
            state.call_marks.clear(session_id);
            state.lsp.restart(session_id).await;
            // This refresh found the managed worktree dirty and skipped
            // moving it. Something of ours may have been the dirt: an Xcode
            // build writes an untracked `Package.resolved` into the worktree
            // (docs/design.md §8 "Swift"), and the restart above has just
            // stopped it and removed the file. The poller does not retry a
            // skip by itself, so look again once, and start the language
            // servers again on the commit it then places. Only a refresh
            // that newly made the skip does this; anything else stays as the
            // reader's own dirt is shown (§27).
            if *worktree_newly_dirty {
                let moved = blocking_core(&state.service, move |service| {
                    service.retry_dirty_worktree(session_id)
                })
                .await;
                match moved {
                    Ok(retry) if retry.moved => {
                        let _ = state.events.send(Event::SessionUpdated { session_id });
                        state.call_marks.clear(session_id);
                        state.lsp.restart(session_id).await;
                    }
                    Ok(_) => {}
                    // Deleted while the build was being stopped.
                    Err(serpiff_core::Error::NotFound(..)) => {
                        tracing::debug!(
                            session_id = session_id.0,
                            "session gone before its dirty worktree was looked at again"
                        )
                    }
                    Err(e) => tracing::warn!(
                        error = %e,
                        session_id = session_id.0,
                        "looking again at a dirty worktree failed"
                    ),
                }
            }
            // A moved head/merge-base is one of docs/design.md §16's
            // ("GitHub 連携") triggers: the syncer was possibly waiting on
            // exactly this (a stale GitHub Viewed sync held back by a head
            // mismatch — see `github_sync::SessionSyncPlan::WaitForHead`),
            // so wake it. Both the manual refresh route and the poller call
            // this function for an `Updated` outcome, so both are covered
            // from this one place.
            state.request_github_sync(session_id).await;
        }
        RefreshOutcome::Unchanged {
            remote_head_cleared,
            worktree_changed,
        } => {
            // A released hold, or a retried worktree update (docs/design.md
            // §27) that changed what `SessionInfo` reports.
            if *remote_head_cleared || *worktree_changed {
                let _ = state.events.send(Event::SessionUpdated { session_id });
            }
            // The worktree was moved or recreated by a manual refresh: the
            // language servers started on the old one (or failed on the
            // missing one) start again, as after an `Updated` head.
            if *worktree_changed {
                // The marks were found against the old worktree (§72).
                state.call_marks.clear(session_id);
                state.lsp.restart(session_id).await;
            }
        }
    }
}

/// Decides whether a PR session already tracking `stored_base_ref` should
/// follow GitHub's current base (`pr_origin_base_ref`, already formatted —
/// see [`serpiff_core::github::PullRequest::origin_base_ref`]), and if so,
/// what to pass as `refresh_with`'s `new_base_ref`.
///
/// Only followed when `stored_base_ref` itself already has an `origin/`
/// prefix: serpiff's own auto-detected base (session creation with no
/// explicit `base_ref` — see `routes::sessions::create`) and its
/// local-branch default are always `origin/<branch>`, so this is really
/// "was this session's base ever auto-detected/default, as opposed to a
/// user's explicit non-`origin/` override" (a raw sha, `upstream/main`,
/// ...) — the latter is never touched, on the theory that an explicit
/// override that doesn't even look like serpiff's own convention was
/// deliberate and should stick.
///
/// Known limitation: an explicit override that *does* start with `origin/`
/// (e.g. a PR session explicitly created with `base_ref: "origin/release-1.0"`)
/// is not distinguished from an auto-detected one, and so is still replaced
/// if the PR's base on GitHub differs from it. Distinguishing "explicitly
/// set to an origin/ ref" from "auto-detected/defaulted to one" would need
/// its own bit of state on the session record — not worth it for milestone
/// 1's base-ref auto-detection/follow (docs/design.md §3, push 追従).
///
/// Returns `None` both when there's nothing to follow (not eligible) and
/// when eligible but unchanged — either way, nothing to pass to
/// `refresh_with`.
pub(crate) fn follow_base(stored_base_ref: &str, pr_origin_base_ref: &str) -> Option<String> {
    if !stored_base_ref.starts_with("origin/") {
        return None;
    }
    (pr_origin_base_ref != stored_base_ref).then(|| pr_origin_base_ref.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_orphan_rounds_start_at_the_cancel_and_stop_with_the_stop() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let started = CancellationToken::new();
        let stopped = CancellationToken::new();
        let count = Arc::new(AtomicUsize::new(0));
        let task = tokio::spawn(repeat_while_stopping(
            started.clone(),
            stopped.clone(),
            std::time::Duration::from_millis(10),
            {
                let count = Arc::clone(&count);
                move || {
                    count.fetch_add(1, Ordering::SeqCst);
                }
            },
        ));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(count.load(Ordering::SeqCst), 0, "nothing before the cancel");
        started.cancel();
        // Polled, not a fixed sleep: a loaded machine runs fewer rounds.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while count.load(Ordering::SeqCst) < 3 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("rounds repeat");
        stopped.cancel();
        tokio::time::timeout(std::time::Duration::from_secs(2), task)
            .await
            .expect("the loop ends once stopped")
            .unwrap();
        let after = count.load(Ordering::SeqCst);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(
            count.load(Ordering::SeqCst),
            after,
            "no round after the end"
        );
    }

    #[test]
    fn follow_base_follows_an_origin_prefixed_stored_base_ref_that_changed() {
        assert_eq!(
            follow_base("origin/main", "origin/develop"),
            Some("origin/develop".to_string())
        );
    }

    #[test]
    fn follow_base_is_none_when_unchanged() {
        assert_eq!(follow_base("origin/main", "origin/main"), None);
    }

    #[test]
    fn follow_base_never_touches_a_non_origin_prefixed_stored_base_ref() {
        // An explicit override (a raw sha, a different remote, ...) is left
        // alone even though GitHub reports a different base.
        assert_eq!(follow_base("upstream/main", "origin/develop"), None);
        assert_eq!(
            follow_base("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2", "origin/develop"),
            None
        );
    }

    // -- a refresh that newly finds the worktree dirty (docs/design.md §8
    // "Swift": an Xcode build's untracked `Package.resolved`) -----------

    use serpiff_core::session::{CreateSession, SessionKind};
    use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

    /// An `AppState` over a real repo with a managed `feature` session (its
    /// worktree under a temporary directory), plus the repo and the events.
    fn a_managed_app_state() -> (
        AppState,
        SessionId,
        tempfile::TempDir,
        tempfile::TempDir,
        tokio::sync::broadcast::Receiver<Event>,
    ) {
        let (repo_dir, _repo) = init_repo();
        write_file(repo_dir.path(), "a.txt", "hello\n");
        commit_all(repo_dir.path(), "init");
        run(
            repo_dir.path(),
            &["remote", "add", "origin", "git@github.com:o/r.git"],
        );
        run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
        write_file(repo_dir.path(), "a.txt", "hello changed\n");
        commit_all(repo_dir.path(), "feature work");
        run(repo_dir.path(), &["checkout", "-q", "main"]);
        let worktrees = tempfile::TempDir::new().expect("worktrees");
        let root = worktrees.path();
        let config = serpiff_core::config::Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: root.to_path_buf(),
            github_token: serpiff_core::config::TokenSource::Gh,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: root.join("lfs"),
            cargo_target_root: root.join("cargo-target"),
            kotlin_lsp_root: root.join("kotlin-lsp"),
            swiftpm_scratch_root: root.join("swiftpm-scratch"),
            jdtls_data_root: root.join("jdtls"),
            roslyn_artifacts_root: root.join("csharp"),
            clangd_data_root: root.join("cpp"),
            xcode_data_root: root.join("xcode"),
            lsp_orphans_root: root.join("lsp-orphans"),
            setup_logs_root: root.join("setup-logs"),
            storybook_root: root.join("storybook"),
            bot_avatars_root: root.join("bot-avatars"),
            lsp: Default::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
            suggestions: Default::default(),
        };
        let lsp_config = LspManagerConfig {
            enabled: false,
            ..lsp_manager_config(&config)
        };
        let store = serpiff_core::store::Store::open_in_memory().expect("store");
        let service = Arc::new(SessionService::new(store, config));
        let repo = service
            .register_repo(repo_dir.path(), None)
            .expect("register repo");
        let session = service
            .create_session(CreateSession {
                repo_id: repo.id,
                kind: SessionKind::LocalBranch {
                    name: "feature".to_string(),
                },
                title: None,
                base_ref: Some("main".to_string()),
                external_worktree: None,
            })
            .expect("create session");
        service
            .assign_managed_worktree(session.id)
            .expect("assign the worktree");
        let (events, sub) = tokio::sync::broadcast::channel(16);
        let state = AppState {
            storybook: crate::storybook::StorybookRegistry::new(Arc::clone(&service)),
            suggestions: Default::default(),
            questions: Default::default(),
            terminal: Default::default(),
            claude_chat: Default::default(),
            commit_worktrees: Default::default(),
            setup: Default::default(),
            clones: Default::default(),
            service,
            lsp: Arc::new(LspManager::new(lsp_config)),
            events,
            shutdown: CancellationToken::new(),
            github_sync: Arc::new(tokio::sync::Notify::new()),
            auth_token: None,
            open_session: None,
            cli_errors: None,
            whats_new: None,
            chat_resume: None,
            lfs_batch_base_url: None,
            lfs_github_token_override: None,
            lsp_trust_cache: Default::default(),
            call_marks: Default::default(),
            polled_at: Default::default(),
            recent_reviews: Default::default(),
            review_requests: Default::default(),
            removing_sessions: Default::default(),
            github_api_override: None,
            consent: None,
            lsp_updates: Default::default(),
            voice: Default::default(),
            keep_awake: Default::default(),
            remote: Default::default(),
            tailscale: Default::default(),
        };
        (state, session.id, repo_dir, worktrees, sub)
    }

    fn push_to_feature(repo_dir: &std::path::Path, text: &str) {
        run(repo_dir, &["checkout", "-q", "feature"]);
        write_file(repo_dir, "a.txt", text);
        commit_all(repo_dir, "more feature work");
        run(repo_dir, &["checkout", "-q", "main"]);
    }

    fn session_events(rx: &mut tokio::sync::broadcast::Receiver<Event>) -> Vec<&'static str> {
        let mut seen = Vec::new();
        while let Ok(event) = rx.try_recv() {
            seen.push(match event {
                Event::HeadUpdated { .. } => "head",
                Event::SessionUpdated { .. } => "session",
                _ => "other",
            });
        }
        seen
    }

    #[tokio::test]
    async fn marking_many_sessions_polled_sends_one_event() {
        let (state, _id, _repo_dir, _worktrees, mut events) = a_managed_app_state();
        let ids: Vec<SessionId> = (1000..1200).map(SessionId).collect();
        mark_polled(&state, ids.clone());
        assert_eq!(state.polled_at.lock().unwrap().len(), 200);
        assert!(matches!(
            events.try_recv(),
            Ok(Event::Polled { session_ids, .. }) if session_ids == ids
        ));
        assert!(events.try_recv().is_err(), "one event, not one per session");
        mark_polled(&state, Vec::new());
        assert!(events.try_recv().is_err());
    }

    #[tokio::test]
    async fn deleting_a_session_drops_its_polled_at() {
        let (state, id, _repo_dir, _worktrees, mut events) = a_managed_app_state();
        mark_polled(&state, vec![id]);
        assert!(state.polled_at.lock().unwrap().contains_key(&id));
        assert!(matches!(
            events.try_recv(),
            Ok(Event::Polled { session_ids, .. }) if session_ids == [id]
        ));
        crate::routes::sessions::teardown_session(&state, id)
            .await
            .expect("teardown");
        assert!(!state.polled_at.lock().unwrap().contains_key(&id));
    }

    #[tokio::test]
    async fn a_worktree_found_dirty_only_by_a_build_is_placed_once_the_build_is_stopped() {
        let (state, id, repo_dir, _worktrees, mut events) = a_managed_app_state();
        let info = state.service.session_info(id).expect("info");
        let worktree = info.record.worktree_path.clone();

        // What a running Xcode build leaves in the worktree meanwhile.
        write_file(&worktree, "scratch/Package.resolved", "{}\n");
        push_to_feature(repo_dir.path(), "hello changed again\n");
        let outcome = state.service.refresh_with(id, None, None).expect("refresh");
        let RefreshOutcome::Updated {
            new_head,
            worktree_newly_dirty,
            ..
        } = &outcome
        else {
            panic!("expected Updated, got {outcome:?}");
        };
        assert!(worktree_newly_dirty, "a new Dirty skip is reported");
        assert_eq!(
            state
                .service
                .session_info(id)
                .unwrap()
                .worktree_update_skipped,
            Some(serpiff_core::session::WorktreeUpdateSkipped::Dirty)
        );

        // `lsp.restart` stops the build, whose guard removes the file;
        // publish_refresh then looks again and places the worktree.
        std::fs::remove_file(worktree.join("scratch/Package.resolved")).unwrap();
        publish_refresh(&state, id, &outcome).await;
        let after = state.service.session_info(id).unwrap();
        assert_eq!(after.worktree_update_skipped, None);
        let repo = serpiff_core::git::Repo::open(repo_dir.path()).unwrap();
        assert_eq!(&repo.worktree_head(&worktree).unwrap(), new_head);
        assert_eq!(session_events(&mut events), ["head", "session"]);
    }

    #[tokio::test]
    async fn a_worktree_that_is_still_dirty_stays_skipped() {
        let (state, id, repo_dir, _worktrees, mut events) = a_managed_app_state();
        let worktree = state.service.session_info(id).unwrap().record.worktree_path;
        let placed = serpiff_core::git::Repo::open(repo_dir.path())
            .unwrap()
            .worktree_head(&worktree)
            .unwrap();
        write_file(&worktree, "mine.txt", "the reader's own\n");
        push_to_feature(repo_dir.path(), "hello changed again\n");
        let outcome = state.service.refresh_with(id, None, None).expect("refresh");
        publish_refresh(&state, id, &outcome).await;
        let after = state.service.session_info(id).unwrap();
        assert_eq!(
            after.worktree_update_skipped,
            Some(serpiff_core::session::WorktreeUpdateSkipped::Dirty)
        );
        let repo = serpiff_core::git::Repo::open(repo_dir.path()).unwrap();
        assert_eq!(repo.worktree_head(&worktree).unwrap(), placed);
        // Only the head moved; nothing was announced for the worktree.
        assert_eq!(session_events(&mut events), ["head"]);
    }

    #[tokio::test]
    async fn a_skip_that_was_already_there_is_not_looked_at_again() {
        let (state, id, repo_dir, _worktrees, _events) = a_managed_app_state();
        let worktree = state.service.session_info(id).unwrap().record.worktree_path;
        write_file(&worktree, "mine.txt", "the reader's own\n");
        push_to_feature(repo_dir.path(), "hello changed again\n");
        state.service.refresh_with(id, None, None).expect("first");
        // A second push finds the skip already recorded: not a new Dirty.
        push_to_feature(repo_dir.path(), "and again\n");
        let outcome = state.service.refresh_with(id, None, None).expect("second");
        let RefreshOutcome::Updated {
            worktree_newly_dirty,
            ..
        } = outcome
        else {
            panic!("expected Updated");
        };
        assert!(!worktree_newly_dirty);
        // So even with the dirt gone, publishing it does not place the
        // worktree (a manual Refresh does, §27).
        std::fs::remove_file(worktree.join("mine.txt")).unwrap();
        publish_refresh(&state, id, &outcome).await;
        assert_eq!(
            state
                .service
                .session_info(id)
                .unwrap()
                .worktree_update_skipped,
            Some(serpiff_core::session::WorktreeUpdateSkipped::Dirty)
        );
    }
}
