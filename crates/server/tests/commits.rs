//! Integration tests for the Commits API (docs/design.md §28, §3): the commit
//! list and each commit's files / diff / rendered / blob, driven end-to-end
//! through `tower::ServiceExt::oneshot`.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

/// Everything a test needs kept alive: the router, and the repo's temp dir
/// (dropping it would pull the git repo out from under an in-flight
/// request).
struct Ctx {
    router: Router,
    repo_dir: TempDir,
    _worktrees_dir: TempDir,
}

/// Builds a router over a fresh in-memory store and a throwaway repo, with
/// the given `max_image_bytes` cap (`max_diff_lines`/`max_diff_bytes` at
/// their ordinary defaults — this route never runs the text caps at all for
/// a raster image, so a test exercising `max_image_bytes` doesn't need a
/// tiny `max_diff_bytes` alongside it).
fn build_ctx(repo_dir: TempDir, max_image_bytes: u64) -> Ctx {
    build_ctx_with_token(repo_dir, max_image_bytes, None)
}

/// Same as [`build_ctx`], but also lets a test set the startup token
/// (docs/design.md §17 「起動トークン」, Issue #108 review n11) `app_with`
/// gates every `/api/*` route behind.
fn build_ctx_with_token(repo_dir: TempDir, max_image_bytes: u64, auth_token: Option<&str>) -> Ctx {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes,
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
        lsp: LspConfigToml::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app_with(service, auth_token.map(str::to_string));
    Ctx {
        router,
        repo_dir,
        _worktrees_dir: worktrees_dir,
    }
}

async fn register_repo(router: &Router, path: &std::path::Path) -> Value {
    register_repo_with_token(router, path, None).await
}

/// Same as [`register_repo`], but attaches `x-serpiff-token` (same header
/// `tests/auth.rs` uses) when `token` is `Some` — for a test that needs to
/// set the session up on a router that requires a startup token.
async fn register_repo_with_token(
    router: &Router,
    path: &std::path::Path,
    token: Option<&str>,
) -> Value {
    let mut builder = Request::builder()
        .method("POST")
        .uri("/api/repos")
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        builder = builder.header("x-serpiff-token", token);
    }
    let request = builder
        .body(Body::from(
            serde_json::to_vec(&json!({ "path": path.to_str().expect("utf8 path") }))
                .expect("serialize"),
        ))
        .expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    serde_json::from_slice(&bytes).expect("parse json")
}

async fn create_local_branch_session(router: &Router, repo_id: i64, branch: &str) -> Value {
    create_local_branch_session_with_token(router, repo_id, branch, None).await
}

/// Same as [`create_local_branch_session`], but attaches `x-serpiff-token`
/// when `token` is `Some` — see [`register_repo_with_token`].
async fn create_local_branch_session_with_token(
    router: &Router,
    repo_id: i64,
    branch: &str,
    token: Option<&str>,
) -> Value {
    let mut builder = Request::builder()
        .method("POST")
        .uri("/api/sessions")
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        builder = builder.header("x-serpiff-token", token);
    }
    let request = builder
        .body(Body::from(
            serde_json::to_vec(&json!({
                "repo_id": repo_id,
                "kind": { "type": "local_branch", "name": branch },
                "base_ref": "main",
            }))
            .expect("serialize"),
        ))
        .expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    serde_json::from_slice(&bytes).expect("parse json")
}

/// Sends a `GET` to `uri`, optionally with an `If-None-Match` header, and
/// returns the status, response headers, and raw body bytes.
async fn get_blob(
    router: &Router,
    uri: &str,
    if_none_match: Option<&str>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method("GET").uri(uri);
    if let Some(etag) = if_none_match {
        builder = builder.header(header::IF_NONE_MATCH, etag);
    }
    let request = builder.body(Body::empty()).expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    (status, headers, bytes.to_vec())
}

/// main: c0. feature: c1 (+b.txt, +logo.png, +doc.md), `side` branch c2
/// (a.txt), merge of `side`, then main advances (c4) and is merged in.
/// Returns the shas: (c1, merge_side, merge_main, c4).
fn setup_repo() -> (TempDir, [String; 4]) {
    let (dir, _repo) = init_repo();
    let d = dir.path();
    let head = || {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(d)
            .args(["rev-parse", "HEAD"])
            .output()
            .expect("rev-parse");
        String::from_utf8(out.stdout)
            .expect("utf8")
            .trim()
            .to_string()
    };
    write_file(d, "a.txt", "one\n");
    commit_all(d, "c0");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(d, "b.txt", "b\n");
    write_file(d, "logo.png", "png-bytes");
    write_file(d, "doc.md", "# T\n\ntext\n");
    commit_all(d, "c1");
    let c1 = head();
    run(d, &["checkout", "-q", "-b", "side"]);
    write_file(d, "a.txt", "one\ntwo\n");
    commit_all(d, "c2");
    run(d, &["checkout", "-q", "feature"]);
    write_file(d, "c.txt", "c\n");
    commit_all(d, "c3");
    run(d, &["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
    let merge_side = head();
    run(d, &["checkout", "-q", "main"]);
    write_file(d, "base-only.txt", "x\n");
    commit_all(d, "c4");
    let c4 = head();
    run(d, &["checkout", "-q", "feature"]);
    run(d, &["merge", "-q", "--no-ff", "-m", "merge main", "main"]);
    let merge_main = head();
    run(d, &["checkout", "-q", "main"]);
    (dir, [c1, merge_side, merge_main, c4])
}

async fn setup() -> (Ctx, i64, [String; 4]) {
    let (dir, shas) = setup_repo();
    let ctx = build_ctx(dir, 10 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let id = session["id"].as_i64().expect("session id");
    (ctx, id, shas)
}

async fn get_json(router: &Router, uri: &str) -> (StatusCode, Value) {
    let (status, _h, bytes) = get_blob(router, uri, None).await;
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

#[tokio::test]
async fn the_list_has_the_range_in_topo_order_with_out_of_range_parents() {
    let (ctx, id, [c1, merge_side, merge_main, c4]) = setup().await;
    let (status, body) = get_json(&ctx.router, &format!("/api/sessions/{id}/commits")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["merge_base"], c4);
    let commits = body["commits"].as_array().expect("commits");
    let shas: Vec<&str> = commits.iter().map(|c| c["sha"].as_str().unwrap()).collect();
    assert_eq!(shas.len(), 5);
    assert_eq!(shas[0], merge_main);
    assert!(!shas.contains(&c4.as_str()));
    assert!(shas.contains(&c1.as_str()));
    let parents: Vec<&str> = commits[0]["parents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p.as_str().unwrap())
        .collect();
    assert_eq!(parents, vec![merge_side.as_str(), c4.as_str()]);
    for key in ["subject", "author_name", "author_email", "authored_at"] {
        assert!(commits[0][key].is_string(), "{key}");
    }
    assert_eq!(commits[0]["subject"], "merge main");
}

#[tokio::test]
async fn files_of_a_merge_commit_are_against_the_first_parent_and_stateless() {
    let (ctx, id, [c1, merge_side, merge_main, _c4]) = setup().await;
    let (status, body) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{merge_side}/files"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let paths: Vec<&str> = body
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, vec!["a.txt"]);
    let (_, body) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{merge_main}/files"),
    )
    .await;
    assert_eq!(body[0]["path"], "base-only.txt");

    // Viewed in the session, still not viewed in the commit.
    let request = Request::builder()
        .method("PUT")
        .uri(format!("/api/sessions/{id}/state/b.txt"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "viewed": true }).to_string()))
        .expect("request");
    let response = ctx.router.clone().oneshot(request).await.expect("call");
    assert_eq!(response.status(), StatusCode::OK);
    let (_, session_files) = get_json(&ctx.router, &format!("/api/sessions/{id}/files")).await;
    let b = session_files
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "b.txt")
        .expect("b.txt");
    assert_eq!(b["viewed"], true);
    let (_, files) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/files"),
    )
    .await;
    let b = files
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "b.txt")
        .expect("b.txt");
    assert_eq!(b["viewed"], false);
    assert_eq!(b["collapsed"], false);
    assert_eq!(b["changed_since_viewed"], false);
    assert_eq!(b["auto_viewed"], false);
}

#[tokio::test]
async fn diff_and_rendered_answer_for_the_commit() {
    let (ctx, id, [c1, ..]) = setup().await;
    let (status, diff) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/diff/b.txt"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(diff["head_sha"], c1);
    assert_eq!(diff["added"], 1);
    let (status, _) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/diff/a.txt"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, rendered) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/rendered/doc.md"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!rendered["rows"].as_array().unwrap().is_empty());
    let (status, _) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/rendered/b.txt"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn diffs_answer_every_file_of_the_commit() {
    let (ctx, id, [c1, ..]) = setup().await;
    let (status, all) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/diffs"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = all["files"].as_array().expect("files");
    let paths: Vec<&str> = files.iter().map(|f| f["path"].as_str().unwrap()).collect();
    let (_, entries) = get_json(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/files"),
    )
    .await;
    let expected: Vec<&str> = entries
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, expected);
    // Each element is what `/diff/{path}` answers.
    let mut saw_rendered = false;
    for f in files {
        let path = f["path"].as_str().unwrap();
        let (_, one) = get_json(
            &ctx.router,
            &format!("/api/sessions/{id}/commits/{c1}/diff/{path}"),
        )
        .await;
        assert_eq!(f["diff"], one, "{path}");
        assert_eq!(f["diff"]["head_sha"], c1);
        // Markdown files carry the same rendered diff `/rendered/{path}` answers; others none.
        if path.ends_with(".md") {
            let (_, rendered) = get_json(
                &ctx.router,
                &format!("/api/sessions/{id}/commits/{c1}/rendered/{path}"),
            )
            .await;
            assert_eq!(f["rendered"], rendered, "{path}");
            saw_rendered = true;
        } else {
            assert!(f["rendered"].is_null(), "{path}");
        }
    }
    assert!(saw_rendered, "the commit changes a Markdown file");
}

#[tokio::test]
async fn shas_outside_the_list_are_404() {
    let (ctx, id, [c1, _, _, c4]) = setup().await;
    let c0 = {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(ctx.repo_dir.path())
            .args(["rev-parse", &format!("{c4}^")])
            .output()
            .expect("rev-parse");
        String::from_utf8(out.stdout)
            .expect("utf8")
            .trim()
            .to_string()
    };
    for sha in [
        c4,
        c0,
        "0".repeat(40),
        c1[..8].to_string(),
        c1.to_uppercase(),
        "garbage".to_string(),
    ] {
        for tail in [
            "files",
            "diff/b.txt",
            "rendered/doc.md",
            "diffs",
            "blob/commit/logo.png",
        ] {
            let (status, _) = get_json(
                &ctx.router,
                &format!("/api/sessions/{id}/commits/{sha}/{tail}"),
            )
            .await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{sha} {tail}");
        }
    }
}

#[tokio::test]
async fn blob_sides() {
    let (ctx, id, [c1, ..]) = setup().await;
    let (status, headers, bytes) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{id}/commits/{c1}/blob/commit/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bytes, b"png-bytes");
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert!(headers.contains_key(header::ETAG));
    // The image does not exist on the parent side.
    for side in ["parent", "base", "head", "nope"] {
        let (status, _, _) = get_blob(
            &ctx.router,
            &format!("/api/sessions/{id}/commits/{c1}/blob/{side}/logo.png"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{side}");
    }
}

#[tokio::test]
async fn commit_routes_require_the_startup_token() {
    let (dir, [c1, ..]) = setup_repo();
    let ctx = build_ctx_with_token(dir, 10 * 1024 * 1024, Some("secret"));
    let repo = register_repo_with_token(&ctx.router, ctx.repo_dir.path(), Some("secret")).await;
    let session = create_local_branch_session_with_token(
        &ctx.router,
        repo["id"].as_i64().unwrap(),
        "feature",
        Some("secret"),
    )
    .await;
    let id = session["id"].as_i64().unwrap();
    for uri in [
        format!("/api/sessions/{id}/commits"),
        format!("/api/sessions/{id}/commits/{c1}/files"),
    ] {
        let (status, _, _) = get_blob(&ctx.router, &uri, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
    }
}
