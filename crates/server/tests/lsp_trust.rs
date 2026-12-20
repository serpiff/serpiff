//! Integration tests for Rust's session-trust gating (Issue #164,
//! docs/design.md §8 "信頼") — `POST /api/sessions/:id/lsp/trust`, the
//! `untrusted` wire state, and auto-trust.
//!
//! Sessions are inserted directly into the store (`Store::insert_session`)
//! rather than through `POST /api/sessions` — for a `pull_request` kind
//! that route needs a real GitHub call to fetch the PR's own details,
//! which these tests have no business making. Same pattern as
//! `tests/github_sync.rs`'s own fixtures. Each session's WORKTREE is a
//! plain temp directory (not a git repo) with one `.rs` file:
//! `resolve_request_position` reads it before the trust check ever runs,
//! so `hover`/`definition`/`calls` need a real file to get that far. The
//! REPO, separately, is a real throwaway git repo (review fix m2, Issue
//! #245: `POST .../trust`'s own background kickoff now checks whether the
//! session's diff actually touches a `.rs` file before starting Rust —
//! `serpiff_core::git::Repo::diff_name_status` needs a real repo to ask
//! that of, which the old fake `/repo` path never was).
//!
//! `[lsp.servers.rust].command` is pointed at a binary that can never
//! spawn for every test but the ones about `untrusted` itself — a session
//! that passes the trust gate still needs `LspManager::get`'s own spawn
//! attempt to fail fast and deterministically, rather than actually
//! trying to run a real rust-analyzer (which may or may not even be
//! installed on the machine running this suite).
//!
//! `GET lsp/status`'s `pr_author` (Issue #164 stage 2, docs/design.md §8
//! "web: 信頼のチップとポップオーバー") is only covered here for its ABSENT
//! cases (an auto-trusted session that never asked GitHub at all, and one
//! whose check failed/timed out — both reachable hermetically, the same
//! way every other test here avoids a real GitHub call). Its PRESENT case
//! (a successful `pull_request_review_state` call, `TrustCacheEntry::Known`)
//! would need that same call to actually succeed, which this suite has no
//! mocked GraphQL endpoint to fake — `crates/server/src/routes/lsp.rs`'s
//! own `cached_trust_author` unit tests cover that extraction directly
//! against a hand-built cache instead, same convention `cached_trust`'s
//! own tests already use for the `trusted` bool.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, LspServerConfig, TokenSource};
use serpiff_core::lsp::{LspLanguage, LspManager};
use serpiff_core::session::SessionService;
use serpiff_core::store::{NewRepo, NewSession, SessionId, SessionKind, Store, WorktreeMode};
use serpiff_core::test_util::{commit_all, init_repo, write_file};

/// A worktree with one `.rs` file (`src/main.rs`) — enough for
/// `resolve_request_position` to resolve a position in it without ever
/// needing a real language server; every test here is about being gated
/// BEFORE one would be reached.
fn worktree_with_rust_file() -> TempDir {
    let dir = TempDir::new().expect("tempdir");
    std::fs::create_dir_all(dir.path().join("src")).expect("mkdir src");
    std::fs::write(dir.path().join("src/main.rs"), "fn main() {}\n").expect("write main.rs");
    // Issue #246: Swift requires trust too.
    std::fs::write(dir.path().join("main.swift"), "func run() {}\n").expect("write main.swift");
    dir
}

/// `[lsp.servers.rust].command` pointed at a binary that can never spawn —
/// see this module's own doc for why every test but the `untrusted` ones
/// wants this.
const NEVER_SPAWNS: &str = "serpiff-lsp-trust-test-nonexistent-binary";

/// Writes a `[lsp.servers.rust].command` script (in `dir`) that touches a
/// marker file the instant it's actually executed, then exits 1 — Issue
/// #164 review "n2": proves a spawn attempt happened (or didn't) DIRECTLY,
/// rather than inferring it from `LspManager::state` staying at its
/// default `Off`, which a REAL failed spawn attempt also reports for its
/// first `MAX_CONSECUTIVE_START_FAILURES - 1` (2) attempts in a row (only
/// the LAST of 3 moves to `Failed`). Returns `(marker_path, script_path)`.
#[cfg(unix)]
fn write_marker_script(dir: &TempDir) -> (PathBuf, PathBuf) {
    write_named_marker_script(dir, "rust-analyzer")
}

/// [`write_marker_script`] under its own `name`, so one test can tell two
/// languages' spawn attempts apart (Issue #246).
#[cfg(unix)]
fn write_named_marker_script(dir: &TempDir, name: &str) -> (PathBuf, PathBuf) {
    let marker_path = dir.path().join(format!("{name}.marker"));
    let script_path = dir.path().join(format!("marker-{name}.sh"));
    std::fs::write(
        &script_path,
        format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker_path.display()),
    )
    .expect("write marker script");
    use std::os::unix::fs::PermissionsExt;
    let mut perms = std::fs::metadata(&script_path)
        .expect("stat marker script")
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).expect("chmod marker script");
    (marker_path, script_path)
}

/// Polls for `path` to exist, up to `timeout` — Issue #164 review "a1":
/// `POST .../lsp/trust`'s own background startup kickoff is fire-and-forget
/// (`tokio::spawn`, never awaited by the route handler itself), so a
/// marker file it produces can land some short time after the route's own
/// 204 response already returned. Returns once `path` exists, or once
/// `timeout` has elapsed either way (the caller asserts on `path.exists()`
/// itself afterward) — never panics on a timeout by itself.
#[cfg(unix)]
async fn wait_for_marker(path: &std::path::Path, timeout: Duration) {
    let start = std::time::Instant::now();
    while !path.exists() && start.elapsed() < timeout {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// `[lsp.servers.rust]` and `[lsp.servers.swift]` get the given commands;
/// every other trust-requiring language is pointed at [`NEVER_SPAWNS`] (see
/// the comment inside) so no test here can start a real language server.
fn config_with_commands(
    token: TokenSource,
    rust_command: &str,
    swift_command: &str,
    worktree_root: PathBuf,
) -> Config {
    let mut lsp = LspConfigToml::default();
    lsp.servers.rust = LspServerConfig {
        command: rust_command.to_string(),
        args: Vec::new(),
        enabled: true,
        max_servers: 1,
    };
    // Issue #246: Swift also requires trust — never let these tests start a
    // real sourcekit-lsp.
    lsp.servers.swift = LspServerConfig {
        command: swift_command.to_string(),
        args: Vec::new(),
        enabled: true,
        max_servers: 1,
    };
    // Issue #263: with an unreadable diff, trusting starts EVERY enabled
    // trust-requiring language, so the rest of them (everything
    // `LspLanguage::requires_trust` is true for: kotlin, java, csharp, cpp)
    // must not reach a real kotlin-lsp / jdtls / roslyn / clangd either. If
    // this assertion fails, a language was added to (or removed from)
    // `requires_trust`: update the list below and add it to the loop after it.
    assert_eq!(
        LspLanguage::ALL
            .into_iter()
            .filter(|l| l.requires_trust())
            .collect::<Vec<_>>(),
        [
            LspLanguage::Rust,
            LspLanguage::Kotlin,
            LspLanguage::Swift,
            LspLanguage::Java,
            LspLanguage::CSharp,
            LspLanguage::Cpp,
        ],
    );
    for server in [
        &mut lsp.servers.kotlin,
        &mut lsp.servers.java,
        &mut lsp.servers.csharp,
        &mut lsp.servers.cpp,
    ] {
        server.command = NEVER_SPAWNS.to_string();
    }
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root,
        github_token: token,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: PathBuf::from("unused-lfs-cache"),
        cargo_target_root: PathBuf::from("unused-cargo-target"),
        kotlin_lsp_root: PathBuf::from("unused-kotlin-lsp"),
        swiftpm_scratch_root: PathBuf::from("unused-swiftpm-scratch"),
        jdtls_data_root: PathBuf::from("unused-jdtls"),
        roslyn_artifacts_root: PathBuf::from("unused-csharp"),
        clangd_data_root: PathBuf::from("unused-cpp"),
        xcode_data_root: PathBuf::from("unused-xcode"),
        lsp_orphans_root: PathBuf::from("unused-lsp-orphans"),
        setup_logs_root: PathBuf::from("unused-setup-logs"),
        storybook_root: PathBuf::from("unused-storybook"),
        bot_avatars_root: PathBuf::from("unused-bot-avatars"),
        lsp,
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

/// Everything a test needs kept alive.
struct Ctx {
    router: Router,
    /// The server's shutdown token, to simulate Ctrl+C.
    // Only the tests that run on Unix read it.
    #[cfg_attr(not(unix), allow(dead_code))]
    shutdown: tokio_util::sync::CancellationToken,
    /// For tests that restart a session's servers directly.
    // Only the tests that run on Unix read it.
    #[cfg_attr(not(unix), allow(dead_code))]
    lsp: Arc<LspManager>,
    _worktree_dir: TempDir,
    _repo_dir: TempDir,
    /// The configured `worktree_root` (absolute, so a path assertion under
    /// it means something).
    worktree_root: TempDir,
}

/// Inserts one repo and one session of `kind`/`worktree_mode` directly
/// into a fresh in-memory store, then builds the real router around it.
/// `[lsp.servers.rust].command` is [`NEVER_SPAWNS`] — see
/// [`build_ctx_with_rust_command`] for tests that need to observe
/// whether it actually ran.
fn build_ctx(
    kind: SessionKind,
    worktree_mode: WorktreeMode,
    token: TokenSource,
) -> (Ctx, SessionId) {
    build_ctx_with_rust_command(kind, worktree_mode, token, NEVER_SPAWNS)
}

/// Like [`build_ctx`], but with `[lsp.servers.rust].command` set to
/// `rust_command` — Issue #164 review "n2": lets a test point it at a
/// script that proves for itself whether it ran (a marker file), rather
/// than inferring "nothing was spawned" from `LspManager::state`'s
/// default `Off`, which a REAL failed spawn attempt also reports for its
/// first `MAX_CONSECUTIVE_START_FAILURES - 1` attempts (only the LAST one
/// in a row moves to `Failed`) — so that inference only happens to work
/// out for exactly 3 failing requests, and says nothing for 1 or 2.
///
/// The underlying REPO (review fix m2) is a real throwaway git repo whose
/// diff (`merge_base_sha`..`head_sha`) adds `src/main.rs` — every test built
/// from this helper is about a session `spawn_trust_requiring_languages`
/// SHOULD consider starting Rust for. [`build_ctx_with_no_rust_in_diff`] is
/// the negative counterpart.
fn build_ctx_with_rust_command(
    kind: SessionKind,
    worktree_mode: WorktreeMode,
    token: TokenSource,
    rust_command: &str,
) -> (Ctx, SessionId) {
    build_ctx_full(
        kind,
        worktree_mode,
        token,
        rust_command,
        NEVER_SPAWNS,
        "src/main.rs",
    )
}

/// Like [`build_ctx_with_rust_command`], but also with
/// `[lsp.servers.swift].command` set to `swift_command`, and a repo whose
/// diff adds `added` instead of `src/main.rs` (Issue #246: `POST lsp/trust`
/// only starts the trust-requiring languages the session's diff has files
/// for).
fn build_ctx_full(
    kind: SessionKind,
    worktree_mode: WorktreeMode,
    token: TokenSource,
    rust_command: &str,
    swift_command: &str,
    added: &str,
) -> (Ctx, SessionId) {
    build_ctx_inner(
        kind,
        worktree_mode,
        token,
        rust_command,
        swift_command,
        added,
        false,
    )
}

/// Like [`build_ctx_full`] with a `src/main.rs` diff, but the session's
/// `merge_base_sha` does not exist (Issue #263).
#[cfg(unix)]
fn build_ctx_with_unreadable_diff(
    kind: SessionKind,
    worktree_mode: WorktreeMode,
    token: TokenSource,
    rust_command: &str,
    swift_command: &str,
) -> (Ctx, SessionId) {
    build_ctx_inner(
        kind,
        worktree_mode,
        token,
        rust_command,
        swift_command,
        "src/main.rs",
        true,
    )
}

/// [`build_ctx_full`]'s body. With `unreadable_diff`, the session's
/// `merge_base_sha` is a sha that does not exist in the repo, so
/// `Repo::diff_name_status` fails (Issue #263).
fn build_ctx_inner(
    kind: SessionKind,
    worktree_mode: WorktreeMode,
    token: TokenSource,
    rust_command: &str,
    swift_command: &str,
    added: &str,
    unreadable_diff: bool,
) -> (Ctx, SessionId) {
    let worktree_dir = worktree_with_rust_file();
    let (repo_dir, git_repo) = init_repo();
    write_file(repo_dir.path(), "README.md", "hello\n");
    commit_all(repo_dir.path(), "base");
    let mut merge_base_sha = git_repo.rev_parse("HEAD").expect("base sha");
    if unreadable_diff {
        merge_base_sha = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
            .parse()
            .expect("sha");
    }
    write_file(repo_dir.path(), added, "// added\n");
    commit_all(repo_dir.path(), "add a file");
    let head_sha = git_repo.rev_parse("HEAD").expect("head sha");

    let store = Store::open_in_memory().expect("open in-memory store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: repo_dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");
    let session_id = store
        .insert_session(&NewSession {
            repo_id,
            kind,
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha,
            merge_base_sha,
            worktree_path: worktree_dir.path().to_path_buf(),
            worktree_mode,
        })
        .expect("insert session");
    let worktree_root = TempDir::new().expect("worktree root");
    let service = Arc::new(SessionService::new(
        store,
        config_with_commands(
            token,
            rust_command,
            swift_command,
            worktree_root.path().to_path_buf(),
        ),
    ));
    let (router, _events, shutdown, lsp, _github_sync, _storybook) = serpiff_server::app(service);
    (
        Ctx {
            router,
            shutdown,
            lsp,
            _worktree_dir: worktree_dir,
            _repo_dir: repo_dir,
            worktree_root,
        },
        session_id,
    )
}

/// Like [`build_ctx_with_rust_command`], but the underlying repo's diff
/// (`merge_base_sha`..`head_sha`) touches only `README.md` — never a `.rs`
/// file — for [`trust_does_not_start_a_language_whose_extension_is_not_in_the_diff`]
/// (review fix m2).
#[cfg(unix)]
fn build_ctx_with_no_rust_in_diff(
    kind: SessionKind,
    worktree_mode: WorktreeMode,
    token: TokenSource,
    rust_command: &str,
) -> (Ctx, SessionId) {
    // No `.rs` file needed in the worktree either — this session's Rust
    // should never even be asked to start, so nothing here should ever
    // reach `resolve_request_position`.
    let worktree_dir = TempDir::new().expect("tempdir");
    let (repo_dir, git_repo) = init_repo();
    write_file(repo_dir.path(), "README.md", "hello\n");
    commit_all(repo_dir.path(), "base");
    let merge_base_sha = git_repo.rev_parse("HEAD").expect("base sha");
    write_file(repo_dir.path(), "README.md", "hello, changed\n");
    commit_all(repo_dir.path(), "head");
    let head_sha = git_repo.rev_parse("HEAD").expect("head sha");

    let store = Store::open_in_memory().expect("open in-memory store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: repo_dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");
    let session_id = store
        .insert_session(&NewSession {
            repo_id,
            kind,
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha,
            merge_base_sha,
            worktree_path: worktree_dir.path().to_path_buf(),
            worktree_mode,
        })
        .expect("insert session");
    let worktree_root = TempDir::new().expect("worktree root");
    let service = Arc::new(SessionService::new(
        store,
        config_with_commands(
            token,
            rust_command,
            NEVER_SPAWNS,
            worktree_root.path().to_path_buf(),
        ),
    ));
    let (router, _events, shutdown, lsp, _github_sync, _storybook) = serpiff_server::app(service);
    (
        Ctx {
            router,
            shutdown,
            lsp,
            _worktree_dir: worktree_dir,
            _repo_dir: repo_dir,
            worktree_root,
        },
        session_id,
    )
}

async fn send(router: &Router, method: &str, uri: &str) -> (StatusCode, serde_json::Value) {
    send_with_headers(router, method, uri, &[]).await
}

async fn send_with_headers(
    router: &Router,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
) -> (StatusCode, serde_json::Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let request = builder.body(Body::empty()).expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let value = if bytes.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            panic!(
                "response body was not JSON: {e} (body: {:?})",
                String::from_utf8_lossy(&bytes)
            )
        })
    };
    (status, value)
}

fn a_pull_request(number: u64) -> SessionKind {
    SessionKind::PullRequest { number }
}

fn a_local_branch() -> SessionKind {
    SessionKind::LocalBranch {
        name: "feature".to_string(),
    }
}

// -- POST /api/sessions/:id/lsp/trust ---------------------------------------

#[tokio::test]
async fn trust_403s_without_the_custom_header() {
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Gh);
    let (status, _body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn trust_403s_with_the_wrong_header_value() {
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Gh);
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "0")],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn trust_204s_with_the_header_and_persists() {
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Gh);
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // The session is now trusted — `lsp/status` no longer reports
    // `untrusted` for Rust (it moves on to the actual — failing — spawn
    // attempt instead, since `[lsp.servers.rust].command` never spawns).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(body["languages"]["rust"]["state"], "untrusted", "{body:?}");
}

#[tokio::test]
async fn trust_404s_for_an_unknown_session() {
    let (ctx, _id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Gh);
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        "/api/sessions/999999/lsp/trust",
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// Issue #164 review "a1": trusting a session must kick off that session's
/// Rust startup in the BACKGROUND (not wait for it, and not require some
/// unrelated hover/Calls request to happen to touch it first) — proven the
/// same way [`hover_definition_and_calls_503_untrusted_and_spawn_nothing`]
/// proves the opposite: a marker script left behind by an actual spawn
/// attempt, not merely `LspManager::state` moving off `Off`.
#[cfg(unix)]
#[tokio::test]
async fn trust_kicks_off_a_background_startup_attempt() {
    let marker_dir = TempDir::new().expect("tempdir");
    let (marker_path, script_path) = write_marker_script(&marker_dir);

    let (ctx, id) = build_ctx_with_rust_command(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        &script_path.to_string_lossy(),
    );
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    wait_for_marker(&marker_path, Duration::from_secs(5)).await;
    assert!(
        marker_path.exists(),
        "trust must kick off a background startup attempt for the newly-trusted session's Rust"
    );
}

/// Issue #601 (docs/design.md §21): once shutdown is signalled, trust's
/// background startup must not register or start a server — it could land
/// after `LspManager::stop_all` has drained, and nothing would stop it.
#[cfg(unix)]
#[tokio::test]
async fn trust_does_not_start_a_language_once_shutdown_is_signalled() {
    let marker_dir = TempDir::new().expect("tempdir");
    let (marker_path, script_path) = write_marker_script(&marker_dir);

    let (ctx, id) = build_ctx_with_rust_command(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        &script_path.to_string_lossy(),
    );
    ctx.shutdown.cancel();
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    wait_for_marker(&marker_path, Duration::from_millis(500)).await;
    assert!(
        !marker_path.exists(),
        "must not have started rust-analyzer after shutdown was signalled"
    );
}

/// Review fix m2 (2026-09-29): trusting a session whose diff never touches
/// a `.rs` file must NOT start Rust for it — a Rust-only `max_servers: 1`
/// slot spun up for no reason would LRU-evict some OTHER session's already-
/// warm rust-analyzer. Same marker-script proof as
/// [`trust_kicks_off_a_background_startup_attempt`], but this time
/// asserting the marker was NEVER created.
#[cfg(unix)]
#[tokio::test]
async fn trust_does_not_start_a_language_whose_extension_is_not_in_the_diff() {
    let marker_dir = TempDir::new().expect("tempdir");
    let (marker_path, script_path) = write_marker_script(&marker_dir);

    let (ctx, id) = build_ctx_with_no_rust_in_diff(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        &script_path.to_string_lossy(),
    );
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // Give a (hypothetically, wrongly) spawned background task a moment to
    // leave its marker before asserting a negative — same convention as
    // `status_for_an_untrusted_session_never_spawns_anything`.
    wait_for_marker(&marker_path, Duration::from_millis(300)).await;
    assert!(
        !marker_path.exists(),
        "must not have started rust-analyzer for a session whose diff has no .rs files"
    );
}

/// Issue #246 (review "b7", the stage 2 decision "c1"): with two
/// trust-requiring languages, trusting a session starts only the ones its
/// diff has files for — a Rust-only PR never starts sourcekit-lsp, and a
/// Swift-only PR never starts rust-analyzer.
#[cfg(unix)]
#[tokio::test]
async fn trust_starts_only_the_trust_requiring_languages_in_the_diff() {
    for (added, starts, stays) in [
        ("src/lib.rs", "rust-analyzer", "sourcekit-lsp"),
        ("Sources/App/main.swift", "sourcekit-lsp", "rust-analyzer"),
    ] {
        let marker_dir = TempDir::new().expect("tempdir");
        let (rust_marker, rust_script) = write_named_marker_script(&marker_dir, "rust-analyzer");
        let (swift_marker, swift_script) = write_named_marker_script(&marker_dir, "sourcekit-lsp");
        let (ctx, id) = build_ctx_full(
            a_pull_request(1),
            WorktreeMode::Managed,
            TokenSource::Gh,
            &rust_script.to_string_lossy(),
            &swift_script.to_string_lossy(),
            added,
        );
        let (status, _body) = send_with_headers(
            &ctx.router,
            "POST",
            &format!("/api/sessions/{}/lsp/trust", id.0),
            &[("x-serpiff-trust", "1")],
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);

        let marker = |name: &str| {
            if name == "rust-analyzer" {
                &rust_marker
            } else {
                &swift_marker
            }
        };
        wait_for_marker(marker(starts), Duration::from_secs(5)).await;
        assert!(marker(starts).exists(), "{added}: {starts} must start");
        // Give a (wrongly) started second language a moment too.
        wait_for_marker(marker(stays), Duration::from_millis(300)).await;
        assert!(!marker(stays).exists(), "{added}: {stays} must not start");
    }
}

/// Issue #263: when the diff can't be read (here the session's
/// `merge_base_sha` does not exist), trust starts the trust-requiring
/// languages anyway — it can't be checked, and not starting would leave the
/// language `off` and the web's `Starting …` stuck. The existing tests
/// [`trust_does_not_start_a_language_whose_extension_is_not_in_the_diff`] and
/// [`trust_starts_only_the_trust_requiring_languages_in_the_diff`] cover the
/// readable-diff case (start only for languages the diff has files for).
/// The diff is only `src/main.rs`, so the Swift start is the accepted cost
/// (a language the diff doesn't touch may start while the diff is
/// unreadable), and this asserts it.
#[cfg(unix)]
#[tokio::test]
async fn trust_starts_trust_requiring_languages_when_the_diff_cannot_be_read() {
    let marker_dir = TempDir::new().expect("tempdir");
    let (rust_marker, rust_script) = write_named_marker_script(&marker_dir, "rust-analyzer");
    let (swift_marker, swift_script) = write_named_marker_script(&marker_dir, "sourcekit-lsp");
    let (ctx, id) = build_ctx_with_unreadable_diff(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        &rust_script.to_string_lossy(),
        &swift_script.to_string_lossy(),
    );
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    wait_for_marker(&rust_marker, Duration::from_secs(5)).await;
    assert!(rust_marker.exists(), "rust-analyzer must be attempted");
    wait_for_marker(&swift_marker, Duration::from_secs(5)).await;
    assert!(swift_marker.exists(), "sourcekit-lsp must be attempted");
}

/// Trusts a managed session whose diff adds only `added` and waits for the
/// `cpp` entry to be `Failed` with the missing-compilation-database reason;
/// returns that entry.
async fn trusted_cpp_entry_fails_for(added: &str) -> serde_json::Value {
    let (ctx, id) = build_ctx_full(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        NEVER_SPAWNS,
        NEVER_SPAWNS,
        added,
    );
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let mut cpp = serde_json::Value::Null;
    for _ in 0..100 {
        let (status, body) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{}/lsp/status", id.0),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        cpp = body["languages"]["cpp"].clone();
        if cpp["state"] == "failed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(cpp["state"], "failed", "{added}: {cpp}");
    assert_eq!(
        cpp["reason"], "compile_commands.json not found",
        "{added}: {cpp}"
    );
    cpp
}

fn has_extension(entry: &serde_json::Value, extension: &str) -> bool {
    entry["extensions"]
        .as_array()
        .is_some_and(|e| e.iter().any(|x| x == extension))
}

/// Issue #334: trusting a managed session whose diff has a C++ file starts
/// C++ at once, and with no `compile_commands.json` in the worktree or the
/// original repository the entry is `Failed` with the reason the web matches
/// to show how to make one -- `clangd` itself is never run.
#[tokio::test]
async fn trust_then_status_reports_cpp_failed_without_a_compilation_database() {
    let cpp = trusted_cpp_entry_fails_for("src/a.cpp").await;
    assert!(has_extension(&cpp, "cpp"), "{cpp}");
}

/// Issue #336: a diff with only a `.c` file is a C++ (clangd) diff too --
/// `.c` shares the `cpp` entry -- so trusting the session starts it, and the
/// entry carries `c` among its extensions.
#[tokio::test]
async fn trust_starts_cpp_for_a_diff_with_only_a_c_file() {
    let cpp = trusted_cpp_entry_fails_for("src/main.c").await;
    assert!(has_extension(&cpp, "c"), "{cpp}");
}

/// Issue #246 (review "b7"): an untrusted session's Swift is gated exactly
/// like its Rust — 503 `untrusted`, and sourcekit-lsp is never run.
#[cfg(unix)]
#[tokio::test]
async fn swift_hover_definition_and_calls_503_untrusted_and_spawn_nothing() {
    if skip_if_github_token_is_set() {
        return;
    }
    let marker_dir = TempDir::new().expect("tempdir");
    let (marker_path, script_path) = write_named_marker_script(&marker_dir, "sourcekit-lsp");
    let (ctx, id) = build_ctx_full(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Env,
        NEVER_SPAWNS,
        &script_path.to_string_lossy(),
        "main.swift",
    );
    for route in ["hover", "definition", "calls", "callers", "usages"] {
        let uri = format!(
            "/api/sessions/{}/lsp/{route}?path=main.swift&line=1&character=5",
            id.0
        );
        let (status, body) = send(&ctx.router, "GET", &uri).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{route}: {body:?}");
        assert_eq!(body["state"], "untrusted", "{route}: {body:?}");
    }
    wait_for_marker(&marker_path, Duration::from_millis(200)).await;
    assert!(
        !marker_path.exists(),
        "sourcekit-lsp must never have been executed for an untrusted session"
    );
}

/// docs/design.md §28 "LSP": an untrusted session's `commit=` request for a
/// trust-requiring language is gated like any other, BEFORE a commit worktree
/// is made for it.
#[tokio::test]
async fn hover_with_a_commit_503_untrusted_and_makes_no_commit_worktree() {
    if skip_if_github_token_is_set() {
        return;
    }
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Env);
    let (status, list) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/commits", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list:?}");
    let sha = list["commits"][0]["sha"].as_str().expect("sha").to_string();

    for route in ["hover", "definition", "calls", "callers", "usages"] {
        let uri = format!(
            "/api/sessions/{}/lsp/{route}?path=src/main.rs&line=1&character=3&commit={sha}",
            id.0
        );
        let (status, body) = send(&ctx.router, "GET", &uri).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{route}: {body:?}");
        assert_eq!(body["state"], "untrusted", "{route}: {body:?}");
        assert!(body.get("preparing").is_none(), "{route}: {body:?}");
    }
    let made = ctx
        .worktree_root
        .path()
        .join("r")
        .join(format!("{}-commit", id.0));
    assert!(
        !made.exists(),
        "no commit worktree for an untrusted session"
    );
}

// -- lsp/status + hover/definition/calls for an untrusted session ----------

/// `TokenSource::Env` with `GITHUB_TOKEN` unset fails `session_lsp_trusted`'s
/// GitHub check at the token step itself — deterministic, no network at
/// all — same pattern as
/// `a_github_failure_reports_untrusted_without_caching_it_permanently`
/// below and `tests/api.rs`'s own
/// `create_pull_request_session_without_base_ref_is_unauthorized_without_a_token`.
/// Issue #164 review "n3": a genuinely *fresh, not-yet-trusted*
/// `pull_request` session (unlike `local_branch`/`external`/an
/// already-trusted one, none of which ever reach the GitHub check at
/// all) MUST use this rather than `TokenSource::Gh` — on a dev machine
/// that's actually logged in via `gh`, `Gh` would make a real GraphQL
/// call to GitHub for a repo ("o/r") that doesn't exist, which is both
/// slow (up to `TRUST_CHECK_TIMEOUT`) and not hermetic. Returns `true` if
/// the caller should skip (does NOT mutate the process environment
/// itself — just reads it — so this never races any other test).
fn skip_if_github_token_is_set() -> bool {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        true
    } else {
        false
    }
}

#[tokio::test]
async fn status_reports_untrusted_for_a_fresh_pull_request_session() {
    if skip_if_github_token_is_set() {
        return;
    }
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Env);
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["languages"]["rust"]["state"], "untrusted", "{body:?}");
    // Issue #246: Swift needs trust too, and the web learns its extension
    // from here.
    assert_eq!(body["languages"]["swift"]["state"], "untrusted", "{body:?}");
    assert_eq!(
        body["languages"]["swift"]["extensions"],
        serde_json::json!(["swift"])
    );
    // Every other language ignores trust entirely.
    assert_ne!(body["languages"]["go"]["state"], "untrusted");
    // Issue #164 stage 2: `TokenSource::Env` with no `GITHUB_TOKEN` set
    // fails the auto-trust check at the token step — a `RecentFailure`,
    // not a `Known` cache entry — so there is no author to serve at all.
    // `docs/design.md` §8: "auto-check failed (negative cache) の author
    // is simply absent".
    assert!(
        body.get("pr_author").is_none(),
        "pr_author must be absent when the auto-trust check itself failed: {body:?}"
    );
}

#[tokio::test]
async fn status_omits_pr_author_for_an_auto_trusted_session_that_never_asked_github() {
    // `local_branch`/external/already-trusted sessions never call
    // `pull_request_review_state` at all (`session_lsp_trusted`'s own
    // doc) — so `lsp_trust_cache` has no entry for them, and `pr_author`
    // must stay absent even though the session as a whole IS trusted.
    let (ctx, id) = build_ctx(a_local_branch(), WorktreeMode::Managed, TokenSource::Gh);
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.get("pr_author").is_none(), "{body:?}");
}

#[cfg(unix)]
#[tokio::test]
async fn hover_definition_and_calls_503_untrusted_and_spawn_nothing() {
    if skip_if_github_token_is_set() {
        return;
    }
    let marker_dir = TempDir::new().expect("tempdir");
    let (marker_path, script_path) = write_marker_script(&marker_dir);

    let (ctx, id) = build_ctx_with_rust_command(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Env,
        &script_path.to_string_lossy(),
    );
    for route in ["hover", "definition", "calls"] {
        let uri = format!(
            "/api/sessions/{}/lsp/{route}?path=src%2Fmain.rs&line=1&character=0",
            id.0
        );
        let (status, body) = send(&ctx.router, "GET", &uri).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{route}: {body:?}");
        assert_eq!(body["state"], "untrusted", "{route}: {body:?}");
    }

    assert!(
        !marker_path.exists(),
        "the rust-analyzer command must never have been executed for an untrusted session"
    );
}

/// Issue #164 review "a1": `GET lsp/status` itself must never trigger a
/// spawn attempt either — only `POST .../trust`'s own background kickoff
/// does that (see [`trust_kicks_off_a_background_startup_attempt`] below).
/// Polls `status` a few times, same as the web's own 30s poller would,
/// then gives any (wrongly) spawned background task a moment to leave its
/// marker before asserting it never did.
#[cfg(unix)]
#[tokio::test]
async fn status_for_an_untrusted_session_never_spawns_anything() {
    if skip_if_github_token_is_set() {
        return;
    }
    let marker_dir = TempDir::new().expect("tempdir");
    let (marker_path, script_path) = write_marker_script(&marker_dir);

    let (ctx, id) = build_ctx_with_rust_command(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Env,
        &script_path.to_string_lossy(),
    );
    for _ in 0..3 {
        let (status, body) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{}/lsp/status", id.0),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["languages"]["rust"]["state"], "untrusted", "{body:?}");
    }
    // Give a (hypothetically, wrongly) spawned background task a moment to
    // leave its marker before asserting a negative.
    wait_for_marker(&marker_path, Duration::from_millis(200)).await;
    assert!(
        !marker_path.exists(),
        "an untrusted session must never spawn anything, even after repeated status polls"
    );
}

// -- auto-trust --------------------------------------------------------------

#[tokio::test]
async fn local_branch_sessions_are_auto_trusted() {
    let (ctx, id) = build_ctx(a_local_branch(), WorktreeMode::Managed, TokenSource::Gh);
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(body["languages"]["rust"]["state"], "untrusted", "{body:?}");
}

#[tokio::test]
async fn external_worktree_pull_request_sessions_are_auto_trusted() {
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::External, TokenSource::Gh);
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(body["languages"]["rust"]["state"], "untrusted", "{body:?}");
}

#[tokio::test]
async fn a_session_explicitly_trusted_earlier_stays_trusted() {
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Gh);
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // A SEPARATE request, well after the trust call returned — the
    // persisted `sessions.lsp_trusted` flag (not an in-memory fluke) is
    // what's doing the work.
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(body["languages"]["rust"]["state"], "untrusted", "{body:?}");
}

// -- GitHub unreachable ------------------------------------------------------

#[tokio::test]
async fn a_github_failure_reports_untrusted_without_caching_it_permanently() {
    if skip_if_github_token_is_set() {
        return;
    }
    let (ctx, id) = build_ctx(a_pull_request(1), WorktreeMode::Managed, TokenSource::Env);
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["languages"]["rust"]["state"], "untrusted",
        "a failed/unreachable GitHub check must read as untrusted: {body:?}"
    );

    // Asking again immediately still reports untrusted (the negative
    // cache, or a fresh retry — either is correct within
    // `TRUST_NEGATIVE_CACHE_TTL`; the TTL boundary itself is covered by
    // `routes::lsp`'s own `cached_trust` unit tests, which don't need to
    // wait out a real 60s).
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["languages"]["rust"]["state"], "untrusted", "{body:?}");
}

// -- Issue #602: the post-trust background start retries until settled -------

/// A `[lsp.servers.rust].command` script that appends a line to a counter
/// file each time it is launched (so the number of lines is the number of
/// starts), exits 1 for the first `fail_first` launches, and from then on
/// answers `initialize` like a language server (reply to request id 1, which
/// is the first request the client sends) and stays up. Returns
/// `(counter_path, script_path)`.
#[cfg(unix)]
fn write_counting_script(dir: &TempDir, fail_first: usize) -> (PathBuf, PathBuf) {
    let counter_path = dir.path().join("starts.count");
    let script_path = dir.path().join("counting-rust-analyzer.sh");
    std::fs::write(
        &script_path,
        format!(
            r#"#!/bin/sh
echo x >> '{counter}'
n=$(wc -l < '{counter}')
[ "$n" -le {fail_first} ] && exit 1
len=0
while IFS= read -r line; do
  line=$(printf %s "$line" | tr -d '\r')
  [ -z "$line" ] && break
  case "$line" in Content-Length:*) len=${{line#Content-Length: }};; esac
done
head -c "$len" > /dev/null
body='{{"jsonrpc":"2.0","id":1,"result":{{"capabilities":{{}}}}}}'
printf 'Content-Length: %s\r\n\r\n%s' "${{#body}}" "$body"
# No `exec`: `exec cat > /dev/null` would apply the redirect to the shell's own
# fd 1 (the LSP pipe), closing the write side so the client reads EOF.
cat > /dev/null
"#,
            counter = counter_path.display(),
        ),
    )
    .expect("write counting script");
    use std::os::unix::fs::PermissionsExt;
    let mut perms = std::fs::metadata(&script_path)
        .expect("stat counting script")
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).expect("chmod counting script");
    (counter_path, script_path)
}

/// How many times the script behind `counter_path` has been launched.
#[cfg(unix)]
fn start_count(counter_path: &std::path::Path) -> usize {
    std::fs::read_to_string(counter_path)
        .map(|s| s.lines().count())
        .unwrap_or(0)
}

/// Polls until `start_count` reaches `at_least`; panics after `timeout`.
#[cfg(unix)]
async fn wait_for_start_count(counter_path: &std::path::Path, at_least: usize, timeout: Duration) {
    let start = std::time::Instant::now();
    while start_count(counter_path) < at_least {
        assert!(
            start.elapsed() < timeout,
            "expected at least {at_least} starts within {timeout:?}, got {}",
            start_count(counter_path)
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// `rust` entry of `lsp/status`.
#[cfg(unix)]
async fn rust_status(ctx: &Ctx, id: SessionId) -> serde_json::Value {
    language_status(ctx, id, "rust").await
}

/// `language` entry of `lsp/status`.
#[cfg(unix)]
async fn language_status(ctx: &Ctx, id: SessionId, language: &str) -> serde_json::Value {
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}/lsp/status", id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    body["languages"][language].clone()
}

#[cfg(unix)]
async fn trust(ctx: &Ctx, id: SessionId) {
    let (status, _body) = send_with_headers(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/lsp/trust", id.0),
        &[("x-serpiff-trust", "1")],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[cfg(unix)]
fn ctx_with_counting_script(fail_first: usize) -> (TempDir, PathBuf, Ctx, SessionId) {
    let script_dir = TempDir::new().expect("tempdir");
    let (counter, script) = write_counting_script(&script_dir, fail_first);
    let (ctx, id) = build_ctx_with_rust_command(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        &script.to_string_lossy(),
    );
    (script_dir, counter, ctx, id)
}

/// A start that always fails is tried
/// `MAX_CONSECUTIVE_START_FAILURES` (3) times after trust, and then the
/// entry is `failed` with a reason (not stuck at `off`).
#[cfg(unix)]
#[tokio::test]
async fn trust_retries_a_failing_background_start_until_failed() {
    let (_dir, counter, ctx, id) = ctx_with_counting_script(999);
    trust(&ctx, id).await;

    let mut rust = serde_json::Value::Null;
    for _ in 0..200 {
        rust = rust_status(&ctx, id).await;
        if rust["state"] == "failed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(rust["state"], "failed", "{rust}");
    assert!(rust["reason"].is_string(), "{rust}");
    assert_eq!(start_count(&counter), 3);
    // No fourth try follows.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(start_count(&counter), 3);
}

/// A start that succeeds the first time is not tried again.
#[cfg(unix)]
#[tokio::test]
async fn trust_starts_a_working_server_only_once() {
    let (_dir, counter, ctx, id) = ctx_with_counting_script(0);
    trust(&ctx, id).await;

    wait_for_start_count(&counter, 1, Duration::from_secs(5)).await;
    // Give a (wrong) retry the time it would need.
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(start_count(&counter), 1);
    let rust = rust_status(&ctx, id).await;
    assert_ne!(rust["state"], "failed", "{rust}");
    assert_ne!(rust["state"], "off", "{rust}");
}

/// Two failures and then a working server: the third try brings it up and
/// the retrying stops there (no fourth start, never `failed`).
#[cfg(unix)]
#[tokio::test]
async fn trust_retries_until_a_start_succeeds() {
    let (_dir, counter, ctx, id) = ctx_with_counting_script(2);
    trust(&ctx, id).await;

    wait_for_start_count(&counter, 3, Duration::from_secs(10)).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(start_count(&counter), 3);
    let rust = rust_status(&ctx, id).await;
    assert_ne!(rust["state"], "failed", "{rust}");
    assert_ne!(rust["state"], "off", "{rust}");
}

/// A restart while the retries are waiting ends them: the restart's reset is
/// not undone by a stale retry.
#[cfg(unix)]
#[tokio::test]
async fn a_restart_stops_the_background_start_retries() {
    let (_dir, counter, ctx, id) = ctx_with_counting_script(999);
    trust(&ctx, id).await;

    wait_for_start_count(&counter, 1, Duration::from_secs(5)).await;
    ctx.lsp.restart(id).await;
    tokio::time::sleep(Duration::from_millis(3000)).await;
    assert_eq!(start_count(&counter), 1);
}

/// Issue #601 meets #602: a shutdown signalled between two tries drops the
/// language's retry task too, so no later try starts a server after
/// `stop_all` has drained them.
#[cfg(unix)]
#[tokio::test]
async fn a_shutdown_stops_the_background_start_retries() {
    let (_dir, counter, ctx, id) = ctx_with_counting_script(999);
    trust(&ctx, id).await;

    wait_for_start_count(&counter, 1, Duration::from_secs(5)).await;
    ctx.shutdown.cancel();
    tokio::time::sleep(Duration::from_millis(3000)).await;
    assert_eq!(start_count(&counter), 1);
}

// -- Issue #632: the post-trust start watches until ready or failed ---------

/// What one launch of a [`write_scripted_script`] script does. A launch past
/// the end of the plan repeats the last entry.
#[cfg(unix)]
#[derive(Clone, Copy)]
enum Launch {
    /// Exits 1 at once (a failed `initialize`).
    Fail,
    /// Answers `initialize`, waits for `initialized`, then exits (a death
    /// after `initialize` and before `ready`).
    Die,
    /// Answers `initialize`, sends `experimental/serverStatus` with
    /// `quiescent: true`, and stays up.
    BecomeReady,
    /// Answers `initialize` and stays up without any readiness signal.
    StayStarting,
}

/// Like [`write_counting_script`], but each launch follows `plan`.
/// Returns `(counter_path, script_path)`.
#[cfg(unix)]
fn write_scripted_script(dir: &TempDir, plan: &[Launch]) -> (PathBuf, PathBuf) {
    let counter_path = dir.path().join("starts.count");
    let script_path = dir.path().join("scripted-language-server.sh");
    let mut branches = String::new();
    for (i, launch) in plan.iter().enumerate() {
        let cond = if i + 1 == plan.len() {
            format!("[ \"$n\" -ge {} ]", i + 1)
        } else {
            format!("[ \"$n\" -eq {} ]", i + 1)
        };
        let body = match launch {
            Launch::Fail => "exit 1",
            Launch::Die => "answer; read_message; exit 0",
            Launch::BecomeReady => {
                "answer; send '{\"jsonrpc\":\"2.0\",\"method\":\"experimental/serverStatus\",\"params\":{\"health\":\"ok\",\"quiescent\":true}}'; cat > /dev/null; exit 0"
            }
            Launch::StayStarting => "answer; cat > /dev/null; exit 0",
        };
        branches.push_str(&format!("{cond} && {{ {body}; }}\n"));
    }
    let script = r#"#!/bin/sh
echo x >> '@COUNTER@'
n=$(wc -l < '@COUNTER@')
read_message() {
  len=0
  while IFS= read -r line; do
    line=$(printf %s "$line" | tr -d '\r')
    [ -z "$line" ] && break
    case "$line" in Content-Length:*) len=${line#Content-Length: };; esac
  done
  head -c "$len" > /dev/null
}
send() {
  printf 'Content-Length: %s\r\n\r\n%s' "${#1}" "$1"
}
answer() {
  read_message
  send '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}'
}
@BRANCHES@"#
        .replace("@COUNTER@", &counter_path.display().to_string())
        .replace("@BRANCHES@", &branches);
    std::fs::write(&script_path, script).expect("write scripted script");
    use std::os::unix::fs::PermissionsExt;
    let mut perms = std::fs::metadata(&script_path)
        .expect("stat scripted script")
        .permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script_path, perms).expect("chmod scripted script");
    (counter_path, script_path)
}

#[cfg(unix)]
fn ctx_with_scripted_script(plan: &[Launch]) -> (TempDir, PathBuf, Ctx, SessionId) {
    let script_dir = TempDir::new().expect("tempdir");
    let (counter, script) = write_scripted_script(&script_dir, plan);
    let (ctx, id) = build_ctx_with_rust_command(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        &script.to_string_lossy(),
    );
    (script_dir, counter, ctx, id)
}

/// Polls `language`'s `lsp/status` entry until its state is `want`; panics
/// after `timeout`.
#[cfg(unix)]
async fn wait_for_state(
    ctx: &Ctx,
    id: SessionId,
    language: &str,
    want: &str,
    timeout: Duration,
) -> serde_json::Value {
    let start = std::time::Instant::now();
    loop {
        let entry = language_status(ctx, id, language).await;
        if entry["state"] == want {
            return entry;
        }
        assert!(
            start.elapsed() < timeout,
            "expected {language} state {want} within {timeout:?}, got {entry}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A server that dies after `initialize` every time is started
/// `MAX_CONSECUTIVE_START_FAILURES` (3) times and then `failed` with a
/// reason, instead of the web showing `Starting …` forever.
#[cfg(unix)]
#[tokio::test]
async fn trust_gives_up_on_a_server_that_keeps_dying_after_initialize() {
    let (_dir, counter, ctx, id) = ctx_with_scripted_script(&[Launch::Die]);
    trust(&ctx, id).await;

    let rust = wait_for_state(&ctx, id, "rust", "failed", Duration::from_secs(15)).await;
    assert!(
        rust["reason"]
            .as_str()
            .is_some_and(|r| r.contains("exited before it was ready (3 times)")),
        "{rust}"
    );
    assert_eq!(start_count(&counter), 3);
    // No fourth try follows.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(start_count(&counter), 3);
    assert_eq!(rust_status(&ctx, id).await["state"], "failed");
}

/// Failed starts and deaths after `initialize` count together: exit, death,
/// exit makes three failures, and the reason names the last one.
#[cfg(unix)]
#[tokio::test]
async fn trust_counts_failed_starts_and_deaths_together() {
    let (_dir, counter, ctx, id) =
        ctx_with_scripted_script(&[Launch::Fail, Launch::Die, Launch::Fail]);
    trust(&ctx, id).await;

    let rust = wait_for_state(&ctx, id, "rust", "failed", Duration::from_secs(15)).await;
    let reason = rust["reason"].as_str().unwrap_or_default();
    assert!(
        reason.starts_with(
            "the language server failed to start or exited before it was ready (3 times); last: "
        ),
        "{rust}"
    );
    assert_eq!(start_count(&counter), 3);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(start_count(&counter), 3);
}

/// One death after `initialize` is one failure: the next start comes up and
/// reaches `ready`, and the watching stops there.
#[cfg(unix)]
#[tokio::test]
async fn trust_starts_again_after_a_death_after_initialize_and_reaches_ready() {
    let (_dir, counter, ctx, id) = ctx_with_scripted_script(&[Launch::Die, Launch::BecomeReady]);
    trust(&ctx, id).await;

    wait_for_state(&ctx, id, "rust", "ready", Duration::from_secs(15)).await;
    assert_eq!(start_count(&counter), 2);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(start_count(&counter), 2);
    assert_eq!(rust_status(&ctx, id).await["state"], "ready");
}

/// A restart while the watch is looking at a `starting` server ends it: no
/// further start, and the language is not made `failed`.
#[cfg(unix)]
#[tokio::test]
async fn a_restart_while_watching_a_starting_server_stops_the_watch() {
    let (_dir, counter, ctx, id) = ctx_with_scripted_script(&[Launch::StayStarting]);
    trust(&ctx, id).await;

    wait_for_state(&ctx, id, "rust", "starting", Duration::from_secs(5)).await;
    ctx.lsp.restart(id).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(start_count(&counter), 1);
    assert_ne!(rust_status(&ctx, id).await["state"], "failed");
}

/// A restart right after the watch saw the server die ends it too.
#[cfg(unix)]
#[tokio::test]
async fn a_restart_after_a_death_stops_the_watch() {
    let (_dir, counter, ctx, id) = ctx_with_scripted_script(&[Launch::Die]);
    trust(&ctx, id).await;

    wait_for_start_count(&counter, 1, Duration::from_secs(5)).await;
    wait_for_state(&ctx, id, "rust", "off", Duration::from_secs(5)).await;
    ctx.lsp.restart(id).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    assert_eq!(start_count(&counter), 1);
    assert_ne!(rust_status(&ctx, id).await["state"], "failed");
}

/// The server started and stays `starting`: the watch starts nothing more
/// (one start) and keeps waiting without making it `failed` or `off`.
#[cfg(unix)]
#[tokio::test]
async fn trust_does_not_start_again_while_the_server_is_starting() {
    let (_dir, counter, ctx, id) = ctx_with_scripted_script(&[Launch::StayStarting]);
    trust(&ctx, id).await;

    wait_for_start_count(&counter, 1, Duration::from_secs(5)).await;
    wait_for_state(&ctx, id, "rust", "starting", Duration::from_secs(5)).await;
    // Several watch intervals, well short of the readiness escape hatch.
    tokio::time::sleep(Duration::from_millis(3500)).await;
    assert_eq!(start_count(&counter), 1);
    assert_eq!(rust_status(&ctx, id).await["state"], "starting");
}

/// Swift (readiness request, also counted by `serpiff-lsp`) dying before the
/// request is answered every time is started exactly 3 times, then `failed`.
/// The reason is whichever counter got there first, so only its presence is
/// checked.
#[cfg(unix)]
#[tokio::test]
async fn trust_gives_up_on_swift_dying_before_its_readiness_request_is_answered() {
    let marker_dir = TempDir::new().expect("tempdir");
    let (_rust_marker, rust_script) = write_named_marker_script(&marker_dir, "rust-analyzer");
    let swift_dir = TempDir::new().expect("tempdir");
    let (counter, swift_script) = write_scripted_script(&swift_dir, &[Launch::Die]);
    let (ctx, id) = build_ctx_full(
        a_pull_request(1),
        WorktreeMode::Managed,
        TokenSource::Gh,
        &rust_script.to_string_lossy(),
        &swift_script.to_string_lossy(),
        "Sources/App/main.swift",
    );
    trust(&ctx, id).await;

    let swift = wait_for_state(&ctx, id, "swift", "failed", Duration::from_secs(15)).await;
    assert!(swift["reason"].is_string(), "{swift}");
    assert_eq!(start_count(&counter), 3);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(start_count(&counter), 3);
    assert_eq!(language_status(&ctx, id, "swift").await["state"], "failed");
}
