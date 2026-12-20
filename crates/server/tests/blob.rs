//! Integration tests for `GET /api/sessions/{id}/blob/{side}/{*path}`
//! (docs/design.md §2 "画像"/§3, Issue #108) — driven end-to-end through
//! `tower::ServiceExt::oneshot`, same style as `tests/api.rs`, but this
//! route answers raw bytes (not JSON), so its own small `send_blob` helper
//! reads the status/headers/body instead of parsing JSON.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, TokenSource};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{NewRepo, Store};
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

/// A repo with `origin` pointing at a fake GitHub URL, `main` at one commit
/// with `logo.png` (base content) and `other.txt`, and a `feature` branch
/// that changes `logo.png` (to distinct head content, of a different
/// length) but leaves `other.txt` untouched.
fn setup_repo_with_image() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "logo.png", "base-png-bytes");
    write_file(dir.path(), "other.txt", "not an image\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "logo.png", "head-png-bytes-longer");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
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

async fn setup_session(max_image_bytes: u64) -> (Ctx, i64) {
    let ctx = build_ctx(setup_repo_with_image(), max_image_bytes);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");
    (ctx, session_id)
}

#[tokio::test]
async fn png_is_served_with_the_correct_headers() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    let (status, headers, body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"head-png-bytes-longer");
    assert_eq!(
        headers.get(header::CONTENT_TYPE).expect("content-type"),
        "image/png"
    );
    assert_eq!(
        headers.get("x-content-type-options").expect("nosniff"),
        "nosniff"
    );
    let csp = headers
        .get("content-security-policy")
        .expect("csp")
        .to_str()
        .expect("utf8");
    assert!(csp.contains("sandbox"));
    assert!(csp.contains("default-src 'none'"));
    assert_eq!(
        headers.get(header::CACHE_CONTROL).expect("cache-control"),
        "no-cache"
    );
    assert!(headers.get(header::ETAG).is_some());
}

#[tokio::test]
async fn base_and_head_return_different_bytes() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    let (base_status, _headers, base_body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/base/logo.png"),
        None,
    )
    .await;
    assert_eq!(base_status, StatusCode::OK);
    assert_eq!(base_body, b"base-png-bytes");

    let (head_status, _headers, head_body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(head_status, StatusCode::OK);
    assert_eq!(head_body, b"head-png-bytes-longer");

    assert_ne!(base_body, head_body);
}

#[tokio::test]
async fn matching_if_none_match_gets_a_bodyless_304() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;
    let uri = format!("/api/sessions/{session_id}/blob/head/logo.png");

    let (status, headers, _body) = get_blob(&ctx.router, &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    let etag = headers
        .get(header::ETAG)
        .expect("etag")
        .to_str()
        .expect("utf8")
        .to_string();

    let (status2, headers2, body2) = get_blob(&ctx.router, &uri, Some(&etag)).await;
    assert_eq!(status2, StatusCode::NOT_MODIFIED);
    assert!(body2.is_empty());
    assert_eq!(
        headers2.get(header::ETAG).expect("etag on 304"),
        etag.as_str()
    );
}

#[tokio::test]
async fn a_stale_if_none_match_still_gets_the_full_body() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    let (status, _headers, body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        Some("\"not-the-real-etag\""),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"head-png-bytes-longer");
}

#[tokio::test]
async fn dot_dot_path_is_not_found() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/../logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn non_image_extension_is_not_found() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/other.txt"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn missing_blob_is_not_found() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/does-not-exist.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn unknown_side_is_not_found() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/sideways/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn over_the_cap_is_payload_too_large() {
    // Both "base-png-bytes" (14 bytes) and "head-png-bytes-longer"
    // (21 bytes) are well over a 10-byte cap.
    let (ctx, session_id) = setup_session(10).await;

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    // The base side (14 bytes) is also over this particular cap.
    let (base_status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/base/logo.png"),
        None,
    )
    .await;
    assert_eq!(base_status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn blob_is_reachable_for_a_file_outside_the_changed_file_list() {
    // Issue #109's Markdown `<img>` use case: this route isn't limited to
    // paths in the diff at all. `other.txt` isn't an image, so build a repo
    // with an untouched image file instead to exercise this end-to-end.
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "unchanged.png", "same-bytes");
    write_file(dir.path(), "a.txt", "base\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "base changed\n");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    let ctx = build_ctx(dir, 10 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, _headers, body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/unchanged.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"same-bytes");
}

/// Issue #108 review m1: a path containing a control character percent-
/// encoded in the URL (`%0A`/`%0D`/`%00`) must still be rejected — without
/// the m1 fix, `git cat-file --batch`'s line-based protocol would misparse
/// a path like `other.txt%0A.png` as a request for `other.txt` (not an
/// image, and not the requested `logo.png`) under a `.png`-suffixed name,
/// serving its bytes back as if they belonged to a legitimate image
/// request.
#[tokio::test]
async fn a_path_with_an_encoded_control_character_is_not_found() {
    let (ctx, session_id) = setup_session(10 * 1024 * 1024).await;

    for encoded in ["%0A", "%0D", "%00"] {
        let (status, _headers, _body) = get_blob(
            &ctx.router,
            &format!("/api/sessions/{session_id}/blob/head/other.txt{encoded}.png"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "encoded={encoded}");
    }
}

/// Issue #108 review n11: the blob route goes through the same `/api/*`
/// startup-token gate as every other route (docs/design.md §17 「起動
/// トークン」) — nothing about serving raw bytes instead of JSON exempts it.
#[tokio::test]
async fn blob_route_requires_the_startup_token_when_one_is_configured() {
    let ctx = build_ctx_with_token(setup_repo_with_image(), 10 * 1024 * 1024, Some("s3cr3t"));
    let repo = register_repo_with_token(&ctx.router, ctx.repo_dir.path(), Some("s3cr3t")).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session =
        create_local_branch_session_with_token(&ctx.router, repo_id, "feature", Some("s3cr3t"))
            .await;
    let session_id = session["id"].as_i64().expect("session id");
    let uri = format!("/api/sessions/{session_id}/blob/head/logo.png");

    let request = Request::builder()
        .method("GET")
        .uri(&uri)
        .body(Body::empty())
        .expect("build request");
    let response = ctx
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("call router");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let (status, _headers, body) =
        get_blob(&ctx.router, &format!("{uri}?token=s3cr3t"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"head-png-bytes-longer");
}

/// A repo with `origin` pointing at a fake GitHub URL, `main` at one commit
/// with `icon.svg`, and a `feature` branch that changes its content — for
/// the SVG-specific response header assertions below (an SVG is the one
/// image extension that is also `image_mime`-recognized text, docs/design.md
/// §2 「画像」).
fn setup_repo_with_svg() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "icon.svg", "<svg><circle r=\"1\"/></svg>\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "icon.svg", "<svg><circle r=\"2\"/></svg>\n");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// Issue #108 review n11: the `Content-Type`/CSP headers for an SVG blob
/// specifically — [`png_is_served_with_the_correct_headers`] only covers a
/// raster image, and an SVG is the one case [`BLOB_CSP`]'s doc comment
/// calls out by name (a maliciously crafted SVG opened directly by URL).
#[tokio::test]
async fn svg_is_served_with_the_correct_content_type_and_csp() {
    let ctx = build_ctx(setup_repo_with_svg(), 10 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, headers, body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/icon.svg"),
        None,
    )
    .await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"<svg><circle r=\"2\"/></svg>\n");
    assert_eq!(
        headers.get(header::CONTENT_TYPE).expect("content-type"),
        "image/svg+xml"
    );
    let csp = headers
        .get("content-security-policy")
        .expect("csp")
        .to_str()
        .expect("utf8");
    assert!(csp.contains("sandbox"));
    assert!(csp.contains("default-src 'none'"));
    assert!(csp.contains("style-src 'unsafe-inline'"));
}

// -- Git LFS (docs/design.md §2 "画像" LFS section) --------------------------

fn hex_sha256(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn lfs_pointer_text(oid: &str, size: u64) -> String {
    format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {size}\n")
}

/// A repo with `origin` pointing at a fake GitHub URL, `main` at one commit
/// with `logo.png` as an ordinary (non-LFS) image, and a `feature` branch
/// whose `logo.png` is instead a Git LFS pointer for `oid`/`size` — the base
/// side stays a real image, matching the common case of a file becoming
/// LFS-tracked partway through a PR.
fn setup_repo_with_lfs_pointer(oid: &str, size: u64) -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "logo.png", "base-png-bytes");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "logo.png", &lfs_pointer_text(oid, size));
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// End to end through the real router: an LFS pointer resolved from the
/// local `.git/lfs/objects/` store (docs/design.md §2 "画像" LFS section,
/// resolution order step 1) is served with the REAL object's bytes, not the
/// pointer text — and with the same headers/`Content-Type` as any other
/// image (the route never distinguishes an LFS-resolved blob from an
/// ordinary one on the wire).
#[tokio::test]
async fn lfs_pointer_is_resolved_from_the_local_git_lfs_store() {
    let real_bytes = b"the real png bytes from the local lfs store";
    let oid = hex_sha256(real_bytes);
    let repo_dir = setup_repo_with_lfs_pointer(&oid, real_bytes.len() as u64);

    // Seed the local LFS store BEFORE registering — `git rev-parse
    // --git-common-dir` just needs `.git` to exist, which `init_repo`
    // already gave it.
    let common_dir = repo_dir.path().join(".git");
    let sharded = common_dir
        .join("lfs")
        .join("objects")
        .join(&oid[0..2])
        .join(&oid[2..4]);
    std::fs::create_dir_all(&sharded).expect("mkdir lfs store");
    std::fs::write(sharded.join(&oid), real_bytes).expect("write local lfs object");

    let ctx = build_ctx(repo_dir, 10 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, headers, body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, real_bytes);
    assert_eq!(
        headers.get(header::CONTENT_TYPE).expect("content-type"),
        "image/png"
    );
}

/// A `local_branch` session (no GitHub owner/repo/token to fall back to)
/// whose LFS pointer resolves nowhere: 404, with the distinguishable
/// `code: "lfs_object_unavailable"` alongside the usual `error` message —
/// the web uses this to show the pointer's own text diff instead of a
/// generic "not found" (docs/design.md §2 "画像" LFS section).
#[tokio::test]
async fn lfs_pointer_unavailable_is_not_found_with_a_distinguishable_code() {
    let oid = "a".repeat(64);
    let repo_dir = setup_repo_with_lfs_pointer(&oid, 123);

    let ctx = build_ctx(repo_dir, 10 * 1024 * 1024);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let request = Request::builder()
        .method("GET")
        .uri(format!("/api/sessions/{session_id}/blob/head/logo.png"))
        .body(Body::empty())
        .expect("build request");
    let response = ctx
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("call router");
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let body: Value = serde_json::from_slice(&bytes).expect("parse json");
    assert_eq!(body["code"], json!("lfs_object_unavailable"));
}

/// The pointer's own `size` field is checked against `max_image_bytes`
/// before any local store/cache lookup — a plain-blob-size cap check alone
/// (the route's ordinary `over_the_cap_is_payload_too_large` test) would
/// pass here, since the pointer TEXT itself is tiny; it's the real object's
/// size that must trip the cap.
#[tokio::test]
async fn oversized_lfs_pointer_is_payload_too_large() {
    let oid = "b".repeat(64);
    let repo_dir = setup_repo_with_lfs_pointer(&oid, 999_999);

    let ctx = build_ctx(repo_dir, 100);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().expect("repo id");
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().expect("session id");

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

// -- LFS resolved via GitHub, `pull_request` session (review "Tests") ------
//
// `AppState::lfs_batch_base_url` (set through `app_with_lfs_base_url`) lets
// these tests point the GitHub LFS batch API at a local mock server instead
// of the real network — the download href the mock batch response returns
// can itself point at a second local mock server, so the whole round trip
// (`crates/server/src/routes/sessions.rs`'s `resolve_lfs_blob_via_github`)
// runs end to end without ever touching github.com.

/// A minimal one-shot HTTP mock server, like `build_ctx`'s sibling test
/// files use elsewhere in this workspace (`crates/core/src/github.rs`'s own
/// `spawn_one_shot_http_server`, private to that module — duplicated here
/// rather than shared, since this crate has no shared test-mock crate to
/// pull it from) — but this one ALSO records the request's `Authorization`
/// header (or its absence) into the returned cell, for asserting exactly
/// which of the two LFS network calls (the batch POST, the presigned GET)
/// carries it and which must not.
async fn spawn_mock_server(
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
) -> (String, Arc<std::sync::Mutex<Option<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock server");
    let addr = listener.local_addr().expect("local_addr");
    let captured_auth: Arc<std::sync::Mutex<Option<String>>> =
        Arc::new(std::sync::Mutex::new(None));
    let captured_auth_task = Arc::clone(&captured_auth);
    tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            let n = match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let auth = headers.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.trim()
                .eq_ignore_ascii_case("authorization")
                .then(|| value.trim().to_string())
        });
        *captured_auth_task.lock().expect("lock captured_auth") = auth;
        let content_length: usize = headers
            .lines()
            .find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.trim()
                    .eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse().ok())?
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_length {
            let n = match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
        }
        let response = format!(
            "HTTP/1.1 {status} status\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.write_all(&body).await;
        let _ = stream.shutdown().await;
    });
    (format!("http://{addr}"), captured_auth)
}

/// Everything a `pull_request`-session-with-LFS test needs kept alive: the
/// router, the local clone (`repo_dir`), the bare "upstream" remote the PR
/// ref lives on, and the managed worktree root.
struct PrCtx {
    router: Router,
    _repo_dir: TempDir,
    _bare_dir: TempDir,
    _worktrees_dir: TempDir,
}

/// A `pull_request` session (number 1) whose head commit adds `logo.png` as
/// an LFS pointer for `oid`/`size` — built the same "bare remote with a
/// `refs/pull/1/head` ref" way `tests/review.rs`'s own
/// `build_pull_request_ctx` does (`POST /api/repos` requires a real
/// `github.com` origin URL, which a locally-fetchable bare remote can't be,
/// so the repo row is inserted directly and the session created directly
/// through `SessionService`, same as that helper). `lfs_batch_base_url`
/// becomes `AppState::lfs_batch_base_url`, so `resolve_lfs_blob_via_github`'s
/// batch call hits a mock server instead of `github.com`; `token` becomes
/// `AppState::lfs_github_token_override` (review N1), so the SAME route
/// sends a known token value to that mock server — WITHOUT mutating the
/// process's real `GITHUB_TOKEN`/running `gh auth token` (`github_token:
/// TokenSource::Env` below is never actually consulted once the override
/// is set; it's set anyway so nothing here depends on `gh` being
/// installed/authenticated even hypothetically).
async fn build_pull_request_ctx_with_lfs_pointer(
    oid: &str,
    size: u64,
    lfs_batch_base_url: &str,
    token: &str,
) -> (PrCtx, i64) {
    let pointer = lfs_pointer_text(oid, size);

    let (upstream, _repo) = init_repo();
    write_file(upstream.path(), "base.txt", "base\n");
    commit_all(upstream.path(), "base commit");
    run(upstream.path(), &["checkout", "-q", "-b", "pr-branch"]);
    write_file(upstream.path(), "logo.png", &pointer);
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
        github_token: TokenSource::Env,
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
        lsp: LspConfigToml::default(),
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
        serpiff_server::app_with_lfs_base_url(
            service,
            None,
            Some(lfs_batch_base_url.to_string()),
            Some(token.to_string()),
        );

    (
        PrCtx {
            router,
            _repo_dir: local,
            _bare_dir: bare_dir,
            _worktrees_dir: worktrees_dir,
        },
        session.id.0,
    )
}

/// Builds a batch-API JSON response resolving one object to `download_href`.
fn batch_response_body(oid: &str, size: u64, download_href: &str) -> Vec<u8> {
    json!({
        "objects": [{
            "oid": oid,
            "size": size,
            "actions": { "download": { "href": download_href } }
        }]
    })
    .to_string()
    .into_bytes()
}

#[tokio::test]
async fn lfs_resolved_via_github_batch_and_download_writes_the_cache() {
    let real_bytes = b"the real object, fetched from github";
    let oid = hex_sha256(real_bytes);

    let (download_base, _download_auth) =
        spawn_mock_server(200, "image/png", real_bytes.to_vec()).await;
    let (batch_base, batch_auth) = spawn_mock_server(
        200,
        "application/vnd.git-lfs+json",
        batch_response_body(&oid, real_bytes.len() as u64, &download_base),
    )
    .await;

    let (ctx, session_id) = build_pull_request_ctx_with_lfs_pointer(
        &oid,
        real_bytes.len() as u64,
        &batch_base,
        "gh-token-success",
    )
    .await;

    let (status, headers, body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, real_bytes);
    assert_eq!(
        headers.get(header::CONTENT_TYPE).expect("content-type"),
        "image/png"
    );

    // The batch request carried Basic auth with the token.
    let auth = batch_auth.lock().expect("lock").clone();
    assert!(
        auth.as_deref().is_some_and(|a| a.starts_with("Basic ")),
        "expected a Basic auth header on the batch request, got {auth:?}"
    );

    // The download was actually written to the cache, not just served once
    // from the in-flight response.
    let cache_dir = ctx._worktrees_dir.path().join("lfs-cache");
    let cached = std::fs::read(cache_dir.join(&oid)).expect("cache file exists");
    assert_eq!(cached, real_bytes);

    // Review N4: a SECOND request for the same blob must be served from
    // that cache without going back to GitHub at all — `batch_base`/
    // `download_base` are one-shot mock servers (`spawn_mock_server`'s own
    // doc: each accepts exactly one connection, then its listener drops),
    // so if `image_blob` didn't check the cache first and tried the batch
    // API again, the connection attempt would fail outright (nothing is
    // listening any more) and this second request would come back as an
    // error status, not 200 with the same bytes.
    let (status2, _headers2, body2) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(
        status2,
        StatusCode::OK,
        "must be served from the cache, not a second GitHub round trip"
    );
    assert_eq!(body2, real_bytes);
}

#[tokio::test]
async fn lfs_download_carries_no_authorization_header() {
    let real_bytes = b"object bytes for the auth-header test";
    let oid = hex_sha256(real_bytes);

    let (download_base, download_auth) =
        spawn_mock_server(200, "image/png", real_bytes.to_vec()).await;
    let (batch_base, _batch_auth) = spawn_mock_server(
        200,
        "application/vnd.git-lfs+json",
        batch_response_body(&oid, real_bytes.len() as u64, &download_base),
    )
    .await;

    let (ctx, session_id) = build_pull_request_ctx_with_lfs_pointer(
        &oid,
        real_bytes.len() as u64,
        &batch_base,
        "gh-token-no-auth-on-download",
    )
    .await;

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let auth = download_auth.lock().expect("lock").clone();
    assert_eq!(
        auth, None,
        "the presigned download URL must NOT be sent GitHub's own Authorization header"
    );
}

#[tokio::test]
async fn lfs_sha_mismatch_is_not_found_and_writes_no_cache() {
    let claimed_bytes = "a".repeat(36).into_bytes();
    let oid = hex_sha256(&claimed_bytes);
    // The server actually returns DIFFERENT bytes of the SAME length — a
    // length match alone must not be enough to pass verification.
    let wrong_bytes = "b".repeat(36).into_bytes();

    let (download_base, _download_auth) =
        spawn_mock_server(200, "image/png", wrong_bytes.to_vec()).await;
    let (batch_base, _batch_auth) = spawn_mock_server(
        200,
        "application/vnd.git-lfs+json",
        batch_response_body(&oid, claimed_bytes.len() as u64, &download_base),
    )
    .await;

    let (ctx, session_id) = build_pull_request_ctx_with_lfs_pointer(
        &oid,
        claimed_bytes.len() as u64,
        &batch_base,
        "gh-token-sha-mismatch",
    )
    .await;

    let request = Request::builder()
        .method("GET")
        .uri(format!("/api/sessions/{session_id}/blob/head/logo.png"))
        .body(Body::empty())
        .expect("build request");
    let response = ctx
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("call router");
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let body: Value = serde_json::from_slice(&bytes).expect("parse json");
    assert_eq!(body["code"], json!("lfs_object_unavailable"));

    // Never cached: a corrupted/mismatched download must not poison a
    // later, otherwise-successful resolution.
    let cache_dir = ctx._worktrees_dir.path().join("lfs-cache");
    assert!(
        !cache_dir.join(&oid).exists(),
        "a sha256 mismatch must never be written to the cache"
    );
}

#[tokio::test]
async fn lfs_download_larger_than_the_pointers_size_is_rejected() {
    let claimed_size = 10u64;
    let oversized_body = vec![b'x'; 500];
    let oid = "c".repeat(64); // never actually hashed/compared — rejected before that point

    let (download_base, _download_auth) = spawn_mock_server(200, "image/png", oversized_body).await;
    let (batch_base, _batch_auth) = spawn_mock_server(
        200,
        "application/vnd.git-lfs+json",
        batch_response_body(&oid, claimed_size, &download_base),
    )
    .await;

    let (ctx, session_id) = build_pull_request_ctx_with_lfs_pointer(
        &oid,
        claimed_size,
        &batch_base,
        "gh-token-oversize",
    )
    .await;

    let (status, _headers, _body) = get_blob(
        &ctx.router,
        &format!("/api/sessions/{session_id}/blob/head/logo.png"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);

    let cache_dir = ctx._worktrees_dir.path().join("lfs-cache");
    assert!(
        !cache_dir.join(&oid).exists(),
        "a rejected oversized download must never be written to the cache"
    );
}
