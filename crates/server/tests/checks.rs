//! Integration tests for `GET /api/sessions/{id}/checks` and
//! `GET /api/sessions/{id}/checks/annotations` (docs/design.md §29), driven
//! like `tests/comments.rs`: `tower::ServiceExt::oneshot`, no network. Every
//! case is answered (or refused) before a GitHub call would be made.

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
async fn get_checks_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/checks"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn get_check_annotations_on_a_local_branch_session_is_not_found() {
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Gh).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/checks/annotations"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["error"], "not a pull request session");
}

#[tokio::test]
async fn get_checks_without_a_token_is_unauthorized() {
    // Only runs when the ambient environment has `GITHUB_TOKEN` unset, so
    // `TokenSource::Env` fails at the token step without any network call.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_pull_request_ctx(TokenSource::Env).await;

    for path in ["checks", "checks/annotations"] {
        let (status, body) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{session_id}/{path}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}: {body:?}");
    }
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
async fn a_branch_session_with_a_pr_gets_past_the_pull_request_check() {
    // The PR's number and head make it a target (docs/design.md §68), so the
    // routes go on to the token step, which fails offline: 401, not 404.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (ctx, session_id) = build_local_branch_ctx(TokenSource::Env).await;
    let routes = [
        ("GET", "checks", None),
        ("GET", "checks/annotations", None),
        ("GET", "checks/runs/1", None),
        ("GET", "checks/jobs/1/log", None),
        (
            "POST",
            "checks/rerun",
            Some(json!({ "kind": "all", "run_id": 1 })),
        ),
    ];
    for (method, path, body) in &routes {
        let (status, _) = send(
            &ctx.router,
            method,
            &format!("/api/sessions/{session_id}/{path}"),
            body.clone(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "{method} {path} without a PR"
        );
    }
    give_branch_pr(&ctx, session_id);
    for (method, path, body) in &routes {
        let (status, body) = send(
            &ctx.router,
            method,
            &format!("/api/sessions/{session_id}/{path}"),
            body.clone(),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "{method} {path}: {body:?}"
        );
    }
}
