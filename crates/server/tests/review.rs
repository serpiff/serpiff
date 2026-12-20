//! Integration tests for `GET`/`POST /api/sessions/{id}/review`
//! (docs/design.md §16 "レビュー送信"), driven the same way `tests/api.rs`
//! drives the rest of the `/api/*` router — through
//! `tower::ServiceExt::oneshot`, no real TCP socket, and no network: every
//! case here is answered (or refused) before a GitHub call would be made.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{NewRepo, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

/// Everything a test needs kept alive.
struct Ctx {
    router: Router,
    _repo_dir: TempDir,
    _bare_dir: Option<TempDir>,
    _worktrees_dir: TempDir,
}

/// A repo with a plain local `feature` branch and a fake (never-dialed)
/// GitHub `origin` — for the `local_branch` 404 cases, which don't need a
/// real PR ref, or even a real network-fetchable `origin`, at all. Same
/// shape as `tests/api.rs`'s own `setup_repo`.
fn setup_local_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "hello\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "hello changed\n");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

/// Builds a router over a fresh in-memory store, registers `setup_local_repo`'s
/// repo through the ordinary `POST /api/repos` route, and creates a
/// `local_branch` session on it through `POST /api/sessions` — both routes
/// work fine here since a `local_branch` session's head resolution never
/// touches `origin` at all (only `git_repo.branch_sha`, purely local).
async fn build_local_branch_ctx(github_token: TokenSource) -> (Ctx, i64) {
    let repo_dir = setup_local_repo();
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) = serpiff_server::app(service);

    let (status, repo) = send(
        &router,
        "POST",
        "/api/repos",
        Some(json!({ "path": repo_dir.path().to_str().expect("utf8 path") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "register_repo: {repo:?}");
    let repo_id = repo["id"].as_i64().expect("repo id");

    let (status, session) = send(
        &router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo_id,
            "kind": { "type": "local_branch", "name": "feature" },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create_session: {session:?}");
    let session_id = session["id"].as_i64().expect("session id");

    (
        Ctx {
            router,
            _repo_dir: repo_dir,
            _bare_dir: None,
            _worktrees_dir: worktrees_dir,
        },
        session_id,
    )
}

/// Builds a router over a fresh in-memory store with ONE `pull_request`
/// session already created directly through [`SessionService`] (not
/// through `POST /api/repos`/`POST /api/sessions`, which both require
/// `origin` to parse as a real GitHub remote URL — unlike the local repo/bare
/// upstream pair this needs so `SessionService::create_session`'s own head
/// resolution can genuinely `git fetch` `refs/pull/1/head`; same reasoning as
/// `crates/server/tests/github_sync.rs`'s own `setup_pr_repo`/direct
/// `store.insert_repo` call). Returns the router and the new session's id.
async fn build_pull_request_ctx(github_token: TokenSource) -> (Ctx, i64) {
    let (upstream, _repo) = init_repo();
    write_file(upstream.path(), "base.txt", "base\n");
    commit_all(upstream.path(), "base commit");
    run(upstream.path(), &["checkout", "-q", "-b", "pr-branch"]);
    write_file(upstream.path(), "pr.txt", "pr content\n");
    commit_all(upstream.path(), "pr commit");
    run(upstream.path(), &["checkout", "-q", "main"]);

    let bare_dir = TempDir::new().expect("bare tempdir");
    let bare_path = bare_dir.path().join("upstream.git");
    run(
        bare_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            upstream.path().to_str().unwrap(),
            bare_path.to_str().unwrap(),
        ],
    );
    run(&bare_path, &["update-ref", "refs/pull/1/head", "pr-branch"]);

    let (local, _repo) = init_repo();
    run(
        local.path(),
        &["remote", "add", "origin", bare_path.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);
    run(local.path(), &["branch", "main", "origin/main"]);

    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: local.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");

    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.path().join("lfs-cache"),
        cargo_target_root: worktrees_dir.path().join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.path().join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.path().join("csharp"),
        clangd_data_root: worktrees_dir.path().join("cpp"),
        xcode_data_root: worktrees_dir.path().join("xcode"),
        lsp_orphans_root: worktrees_dir.path().join("lsp-orphans"),
        setup_logs_root: worktrees_dir.path().join("setup-logs"),
        storybook_root: worktrees_dir.path().join("storybook"),
        bot_avatars_root: worktrees_dir.path().join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create pr session");

    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) = serpiff_server::app(service);

    (
        Ctx {
            router,
            _repo_dir: local,
            _bare_dir: Some(bare_dir),
            _worktrees_dir: worktrees_dir,
        },
        session.id.0,
    )
}

async fn send(
    router: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let request = match body {
        Some(b) => Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(serde_json::to_vec(&b).expect("serialize body")))
            .expect("build request"),
        None => Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::empty())
            .expect("build request"),
    };
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let value = if bytes.is_empty() {
        Value::Null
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

#[tokio::test]
async fn get_review_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/review"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn post_review_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/review"),
        Some(json!({ "event": "approve", "body": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

// The empty-body 400 for `comment` / `request_changes` is no longer
// answerable offline: since M4 stage 3b it depends on whether the pending
// review already carries line comments (`routes::review::body_required`,
// unit-tested there), which only the GitHub read knows.

#[tokio::test]
async fn get_review_without_a_token_is_unauthorized() {
    // Same convention as `tests/api.rs`'s own
    // `create_pull_request_session_without_base_ref_is_unauthorized_without_a_token`:
    // only runs when the ambient environment already has `GITHUB_TOKEN`
    // unset, so `TokenSource::Env` fails at the token step deterministically
    // and without any network call.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/review"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

#[tokio::test]
async fn post_review_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    // A valid `approve` body (empty is fine for approve) — this exercises
    // the token step, not the body-validation one.
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/review"),
        Some(json!({ "event": "approve", "body": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}
