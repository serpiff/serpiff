//! Integration tests for the `/api/*` startup-token check (docs/design.md
//! §17 "起動トークン", `crates/server/src/auth.rs`) — driven the same way
//! `tests/api.rs` drives the rest of the router, through
//! `tower::ServiceExt::oneshot`.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;

/// Builds a router over a fresh in-memory store with no sessions —
/// nothing here needs an actual repo, since every case is decided by the
/// token middleware before (or, for the `None` case, without) reaching a
/// route handler.
fn build_router(auth_token: Option<&str>) -> Router {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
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
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, ..) = serpiff_server::app_with(service, auth_token.map(str::to_string));
    router
}

async fn status_for(router: &Router, uri: &str, header_token: Option<&str>) -> StatusCode {
    status_for_method(router, "GET", uri, header_token).await
}

async fn status_for_method(
    router: &Router,
    method: &str,
    uri: &str,
    header_token: Option<&str>,
) -> StatusCode {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(token) = header_token {
        builder = builder.header("x-serpiff-token", token);
    }
    let request = builder.body(Body::empty()).expect("build request");
    router
        .clone()
        .oneshot(request)
        .await
        .expect("call router")
        .status()
}

#[tokio::test]
async fn api_request_with_no_credential_is_unauthorized_when_a_token_is_set() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for(&router, "/api/repos", None).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn unauthorized_response_has_the_uniform_error_body() {
    let router = build_router(Some("s3cr3t"));
    let request = Request::builder()
        .method("GET")
        .uri("/api/repos")
        .body(Body::empty())
        .expect("build request");
    let response = router.oneshot(request).await.expect("call router");
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let body: serde_json::Value = serde_json::from_slice(&bytes).expect("parse json");
    assert_eq!(body, serde_json::json!({ "error": "unauthorized" }));
}

#[tokio::test]
async fn matching_header_is_authorized() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for(&router, "/api/repos", Some("s3cr3t")).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn matching_query_token_is_authorized() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for(&router, "/api/repos?token=s3cr3t", None).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn query_token_is_found_among_other_params() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for(&router, "/api/repos?a=1&token=s3cr3t&b=2", None).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn wrong_header_is_unauthorized() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for(&router, "/api/repos", Some("nope")).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn wrong_query_token_is_unauthorized() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for(&router, "/api/repos?token=nope", None).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn static_index_is_always_200_even_with_no_credential() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(status_for(&router, "/", None).await, StatusCode::OK);
}

#[tokio::test]
async fn api_request_is_200_without_credential_when_no_token_is_configured() {
    let router = build_router(None);
    assert_eq!(
        status_for(&router, "/api/repos", None).await,
        StatusCode::OK
    );
}

/// A method-not-allowed request (`POST` on the GET-only
/// `/api/sessions/{id}/files`) must still 401 without a credential — a
/// first pass at `router` applied `method_not_allowed_fallback` AFTER the
/// auth layer, so this request skipped the layer entirely and got a plain
/// 405, revealing the route's existence to an unauthenticated caller. See
/// `crate::router`'s own doc (in `serpiff_server`) for why the fix is
/// ordering `method_not_allowed_fallback` before `.layer(...)`.
#[tokio::test]
async fn wrong_method_without_credential_is_unauthorized_not_method_not_allowed() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for_method(&router, "POST", "/api/sessions/1/files", None).await,
        StatusCode::UNAUTHORIZED
    );
}

/// The same request, but WITH a valid credential, reaches the route table
/// for real and gets the ordinary 405 (`files` has no `POST` handler) — not
/// 401. Confirms the fix above didn't just swallow every wrong-method
/// request into 401 regardless of credentials.
#[tokio::test]
async fn wrong_method_with_credential_is_method_not_allowed_not_unauthorized() {
    let router = build_router(Some("s3cr3t"));
    assert_eq!(
        status_for_method(&router, "POST", "/api/sessions/1/files", Some("s3cr3t")).await,
        StatusCode::METHOD_NOT_ALLOWED
    );
}

#[tokio::test]
async fn git_toplevel_needs_the_token_like_every_other_api() {
    let router = build_router(Some("s3cr3t"));
    // A relative path is a 400 from the handler, so reaching it (not a 401)
    // proves the token was accepted — and unlike `/`, it is not platform
    // dependent.
    let uri = "/api/git-toplevel?path=relative";
    assert_eq!(
        status_for(&router, uri, None).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        status_for(&router, uri, Some("s3cr3t")).await,
        StatusCode::BAD_REQUEST
    );
}
