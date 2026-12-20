//! Integration tests for `GET`/`POST /api/sessions/{id}/comments`,
//! `PATCH`/`DELETE /api/sessions/{id}/comments/{comment_id}`
//! (docs/design.md §16 "行コメント"), the M4 段階 4 thread routes —
//! `GET /api/sessions/{id}/threads`, `POST .../threads/{thread_id}/replies`,
//! `PUT .../threads/{thread_id}/resolved` (docs/design.md §16 "スレッド") —
//! and the M4 段階 5 Conversation routes — `GET /api/sessions/{id}/conversation`,
//! `POST .../conversation/comments` (docs/design.md §16 "Conversation") —
//! driven the same way `tests/review.rs` drives the review routes — through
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
use serpiff_core::github::BranchPrState;
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{BranchPr, NewRepo, SessionId, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

/// Everything a test needs kept alive.
struct Ctx {
    service: Arc<SessionService>,
    router: Router,
    _repo_dir: TempDir,
    _bare_dir: Option<TempDir>,
    _worktrees_dir: TempDir,
}

/// A repo with a plain local `feature` branch and a fake (never-dialed)
/// GitHub `origin` — for the `local_branch` 404 cases, which don't need a
/// real PR ref, or even a real network-fetchable `origin`, at all. Same
/// shape as `tests/review.rs`'s own `setup_local_repo`.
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
/// Copied from `tests/review.rs`'s own `build_local_branch_ctx`.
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
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));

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
            service,
            router,
            _repo_dir: repo_dir,
            _bare_dir: None,
            _worktrees_dir: worktrees_dir,
        },
        session_id,
    )
}

/// Builds a router over a fresh in-memory store with ONE `pull_request`
/// session already created directly through [`SessionService`] — same
/// reasoning (and shape) as `tests/review.rs`'s own `build_pull_request_ctx`.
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

    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app(Arc::clone(&service));

    (
        Ctx {
            service,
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
async fn get_comments_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/comments"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn post_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/comments"),
        Some(json!({ "path": "a.go", "side": "right", "line": 1, "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn patch_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/comments/PRRC_1"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn delete_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{session_id}/comments/PRRC_1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn post_comment_with_an_empty_body_is_bad_request_before_any_github_call() {
    // `TokenSource::Gh` (a real `gh auth token`) deliberately, not `Env`
    // with `GITHUB_TOKEN` unset: this test's whole point is that the
    // empty-body check runs BEFORE the token/GitHub step, so it must pass
    // (fast, offline) even with a token source whose own step would
    // otherwise shell out for real — if the body check were ever reordered
    // after it, this becomes slow/flaky instead of a clean 400.
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/comments"),
        Some(json!({ "path": "a.go", "side": "right", "line": 1, "body": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
}

#[tokio::test]
async fn patch_comment_with_an_empty_body_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/comments/PRRC_1"),
        Some(json!({ "body": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
}

#[tokio::test]
async fn get_comments_without_a_token_is_unauthorized() {
    // Same convention as `tests/review.rs`'s own
    // `get_review_without_a_token_is_unauthorized`: only runs when the
    // ambient environment already has `GITHUB_TOKEN` unset, so
    // `TokenSource::Env` fails at the token step deterministically and
    // without any network call.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/comments"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

#[tokio::test]
async fn delete_comment_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{session_id}/comments/PRRC_1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

// -- M4 段階 4: review threads (docs/design.md §16 "スレッド") -------------

#[tokio::test]
async fn get_threads_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/threads"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn get_threads_on_a_branch_session_without_a_branch_pr_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Env).await;
    // A branch PR with no known head is no target either.
    ctx.service
        .store()
        .set_branch_pr(
            SessionId(session_id),
            Some(&BranchPr {
                number: 1,
                title: "t".to_string(),
                state: BranchPrState::Open,
                head_sha: None,
            }),
        )
        .expect("set branch pr");
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/threads"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn post_reply_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/threads/PRRT_1/replies"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn put_resolved_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/threads/PRRT_1/resolved"),
        Some(json!({ "resolved": true })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn post_reply_with_an_empty_body_is_bad_request_before_any_github_call() {
    // Same reasoning as `post_comment_with_an_empty_body_is_bad_request_before_any_github_call`:
    // `TokenSource::Gh` deliberately, to prove the body check runs before
    // the token/GitHub step.
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/threads/PRRT_1/replies"),
        Some(json!({ "body": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
}

#[tokio::test]
async fn post_comment_with_start_line_not_before_line_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/comments"),
        Some(json!({
            "path": "a.go", "side": "right", "line": 10, "start_line": 10, "body": "hi"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert_eq!(body["error"], "start_line must be before line");
}

#[tokio::test]
async fn post_comment_with_start_line_after_line_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/comments"),
        Some(json!({
            "path": "a.go", "side": "right", "line": 10, "start_line": 11, "body": "hi"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert_eq!(body["error"], "start_line must be before line");
}

#[tokio::test]
async fn post_file_comment_with_a_position_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    for extra in [
        json!({ "side": "right" }),
        json!({ "line": 3 }),
        json!({ "start_line": 2 }),
    ] {
        let mut req = json!({ "path": "a.go", "subject": "file", "body": "hi" });
        req.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let (status, body) = send(
            &ctx.router,
            "POST",
            &format!("/api/sessions/{session_id}/comments"),
            Some(req),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        assert_eq!(
            body["error"],
            "a file comment takes no side, line or start_line"
        );
    }
}

#[tokio::test]
async fn post_file_comment_with_an_empty_body_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/comments"),
        Some(json!({ "path": "a.go", "subject": "file", "body": "  " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert_eq!(body["error"], "a comment body is required");
}

#[tokio::test]
async fn post_line_comment_without_side_or_line_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    for req in [
        json!({ "path": "a.go", "line": 1, "body": "hi" }),
        json!({ "path": "a.go", "subject": "line", "side": "right", "body": "hi" }),
    ] {
        let (status, body) = send(
            &ctx.router,
            "POST",
            &format!("/api/sessions/{session_id}/comments"),
            Some(req),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
        assert_eq!(
            body["error"],
            "side and line are required for a line comment"
        );
    }
}

#[tokio::test]
async fn get_threads_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/threads"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

#[tokio::test]
async fn post_reply_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/threads/PRRT_1/replies"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

#[tokio::test]
async fn put_resolved_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{session_id}/threads/PRRT_1/resolved"),
        Some(json!({ "resolved": true })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

#[tokio::test]
async fn delete_thread_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;
    let (status, _) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{session_id}/threads/PRRT_x/comments/PRRC_y"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn patch_thread_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;
    let (status, _) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/threads/PRRT_x/comments/PRRC_y"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn patch_thread_comment_with_an_empty_body_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/threads/PRRT_x/comments/PRRC_y"),
        Some(json!({ "body": "  " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
}

#[tokio::test]
async fn patch_thread_comment_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/threads/PRRT_x/comments/PRRC_y"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

// == Conversation (M4 段階 5, #41, docs/design.md §16 "Conversation") ======

#[tokio::test]
async fn get_conversation_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/conversation"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn post_conversation_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/conversation/comments"),
        Some(json!({ "body": "hello" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn post_conversation_comment_with_an_empty_body_is_bad_request_before_any_github_call() {
    // Same reasoning as `post_comment_with_an_empty_body_is_bad_request_before_any_github_call`:
    // `TokenSource::Gh` deliberately, to prove the body check runs before
    // any token/GitHub step.
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/conversation/comments"),
        Some(json!({ "body": "   " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
}

#[tokio::test]
async fn get_conversation_without_a_token_is_unauthorized() {
    // Same convention as `tests/review.rs`'s own
    // `get_review_without_a_token_is_unauthorized`: only runs when the
    // ambient environment already has `GITHUB_TOKEN` unset.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/conversation"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

#[tokio::test]
async fn post_conversation_comment_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/conversation/comments"),
        Some(json!({ "body": "hello" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

// == Conversation edits (#43, docs/design.md §16 "自分の項目の編集") =======

#[tokio::test]
async fn patch_conversation_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/conversation/comments/IC_x"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn patch_conversation_comment_with_an_empty_body_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/conversation/comments/IC_x"),
        Some(json!({ "body": "  " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
}

#[tokio::test]
async fn patch_conversation_comment_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/conversation/comments/IC_x"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

#[tokio::test]
async fn patch_conversation_review_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/conversation/reviews/PRR_x"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
}

#[tokio::test]
async fn patch_conversation_review_with_an_empty_body_is_bad_request_before_any_github_call() {
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Gh).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/conversation/reviews/PRR_x"),
        Some(json!({ "body": "  " })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
}

#[tokio::test]
async fn patch_conversation_review_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/sessions/{session_id}/conversation/reviews/PRR_x"),
        Some(json!({ "body": "hi" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

// == Conversation comment delete (#232, docs/design.md §16) ================
//
// The routes talk to the real GitHub endpoint (no mock GraphQL at route
// level), so what is covered here is the ordering before any GitHub call;
// the mine / kind / unknown-id 404s are `find_own_conversation_item`'s unit
// test and the mutation / 422 mapping are `delete_issue_comment_at`'s.

#[tokio::test]
async fn delete_conversation_comment_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{session_id}/conversation/comments/IC_x"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn delete_conversation_comment_without_a_token_is_unauthorized() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{session_id}/conversation/comments/IC_x"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

/// Gives the `local_branch` session the branch PR #1 (with a known head).
fn give_branch_pr(ctx: &Ctx, session_id: i64) {
    ctx.service
        .store()
        .set_branch_pr(
            SessionId(session_id),
            Some(&BranchPr {
                number: 1,
                title: "t".to_string(),
                state: BranchPrState::Open,
                head_sha: Some("f".repeat(40)),
            }),
        )
        .expect("set branch pr");
}

#[tokio::test]
async fn conversation_routes_follow_the_branch_pr_but_diff_routes_do_not() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Env).await;
    give_branch_pr(&ctx, session_id);
    let base = format!("/api/sessions/{session_id}");
    // Conversation: a target now, so it reaches the token step (401).
    for (method, path, body) in [
        ("GET", "conversation", None),
        (
            "POST",
            "conversation/comments",
            Some(json!({ "body": "hi" })),
        ),
        (
            "PATCH",
            "conversation/comments/IC_1",
            Some(json!({ "body": "hi" })),
        ),
        ("DELETE", "conversation/comments/IC_1", None),
        // Threads are read-only here: the read follows the branch PR too.
        ("GET", "threads", None),
        (
            "PATCH",
            "conversation/reviews/PRR_1",
            Some(json!({ "body": "hi" })),
        ),
    ] {
        let (status, body) = send(&ctx.router, method, &format!("{base}/{path}"), body).await;
        // The edit and delete routes read the Conversation first, which
        // also needs the token.
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "{method} {path}: {body:?}"
        );
    }
    // Diff-bound routes stay `pull_request`-only.
    for (method, path, body) in [
        ("GET", "comments", None),
        (
            "POST",
            "comments",
            Some(json!({ "path": "a.go", "side": "right", "line": 1, "body": "hi" })),
        ),
        ("PATCH", "comments/PRRC_1", Some(json!({ "body": "hi" }))),
        ("DELETE", "comments/PRRC_1", None),
        ("POST", "threads/T_1/replies", Some(json!({ "body": "hi" }))),
        (
            "PUT",
            "threads/T_1/resolved",
            Some(json!({ "resolved": true })),
        ),
        (
            "PATCH",
            "threads/T_1/comments/PRRC_1",
            Some(json!({ "body": "hi" })),
        ),
        ("DELETE", "threads/T_1/comments/PRRC_1", None),
    ] {
        let (status, body) = send(&ctx.router, method, &format!("{base}/{path}"), body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}: {body:?}");
    }
}
