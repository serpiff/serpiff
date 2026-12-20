//! `X-Serpiff-Api` check (docs/design.md §30 "`serp` とサーバーの版の食い違い",
//! `crates/server/src/serp_api.rs`): its answers and where it sits among the
//! token check and the consent gate.

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::Value;
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::server_file::SERP_API;
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_server::CliErrorsHook;

fn config(dir: &TempDir) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: dir.path().to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: dir.path().join("lfs-cache"),
        cargo_target_root: dir.path().join("cargo-target"),
        kotlin_lsp_root: dir.path().join("kotlin-lsp"),
        swiftpm_scratch_root: dir.path().join("swiftpm-scratch"),
        jdtls_data_root: dir.path().join("jdtls"),
        roslyn_artifacts_root: dir.path().join("csharp"),
        clangd_data_root: dir.path().join("cpp"),
        xcode_data_root: dir.path().join("xcode"),
        lsp_orphans_root: dir.path().join("lsp-orphans"),
        setup_logs_root: dir.path().join("setup-logs"),
        storybook_root: dir.path().join("storybook"),
        bot_avatars_root: dir.path().join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

enum Mode {
    Plain,
    Token,
    ConsentGate,
    CliErrors,
}

fn router(dir: &TempDir, mode: Mode) -> Router {
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config(dir),
    ));
    match mode {
        Mode::Plain => serpiff_server::app(service).0,
        Mode::Token => serpiff_server::app_with(service, Some("tok".to_string())).0,
        Mode::ConsentGate => serpiff_server::app_with_consent_gate(service, None).0,
        Mode::CliErrors => {
            let hook: CliErrorsHook = Arc::new(|| {});
            serpiff_server::app_with_hooks(service, None, None, Some(hook)).0
        }
    }
}

async fn call(
    router: &Router,
    method: &str,
    uri: &str,
    api: Option<&str>,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json");
    if let Some(api) = api {
        builder = builder.header(serpiff_core::server_file::SERP_API_HEADER, api);
    }
    if let Some(token) = token {
        builder = builder.header("x-serpiff-token", token);
    }
    let response = router
        .clone()
        .oneshot(builder.body(Body::from("{}")).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn other() -> String {
    (SERP_API + 1).to_string()
}

#[tokio::test]
async fn a_different_version_is_a_409_with_the_code() {
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::Plain);
    let (status, body) = call(&r, "GET", "/api/repos", Some(&other()), None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "serp_api_mismatch");
    let error = body["error"].as_str().unwrap();
    assert!(
        error.starts_with(&format!(
            "serp (API {}) does not match this serpiff (API {SERP_API}).",
            SERP_API + 1
        )),
        "{error}"
    );
}

#[tokio::test]
async fn the_same_version_and_no_header_pass() {
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::Plain);
    let (status, _) = call(&r, "GET", "/api/repos", Some(&SERP_API.to_string()), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(&r, "GET", "/api/repos", None, None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn an_unreadable_value_is_a_409_and_is_not_echoed() {
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::Plain);
    let long = "x".repeat(5000);
    for value in [
        "abc",
        "",
        "-1",
        "1.0",
        " 1",
        "99999999999999999999",
        long.as_str(),
    ] {
        let (status, body) = call(&r, "GET", "/api/repos", Some(value), None).await;
        assert_eq!(status, StatusCode::CONFLICT, "{value:?}");
        assert_eq!(body["code"], "serp_api_mismatch");
        let error = body["error"].as_str().unwrap();
        assert!(
            error.starts_with("serp (API unknown) does not match"),
            "{error}"
        );
        assert!(error.len() < 1000);
    }
}

#[tokio::test]
async fn the_token_check_comes_first() {
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::Token);
    let (status, _) = call(&r, "GET", "/api/repos", Some(&other()), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, body) = call(&r, "GET", "/api/repos", Some(&other()), Some("tok")).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "serp_api_mismatch");
}

#[tokio::test]
async fn the_mismatch_is_told_before_the_consent_gate() {
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::ConsentGate);
    let (status, body) = call(&r, "GET", "/api/repos", Some(&other()), None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "serp_api_mismatch");
    let (status, body) = call(&r, "GET", "/api/repos", Some(&SERP_API.to_string()), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "consent_required");
}

#[tokio::test]
async fn the_405_path_is_wrapped() {
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::Plain);
    let (status, _) = call(&r, "PUT", "/api/repos", None, None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    let (status, body) = call(&r, "PUT", "/api/repos", Some(&other()), None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "serp_api_mismatch");
}

#[tokio::test]
async fn post_cli_errors_is_not_checked_but_get_is() {
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::CliErrors);
    let body = r#"{"target":"t","message":"m"}"#;
    let post = Request::builder()
        .method("POST")
        .uri("/api/cli-errors")
        .header("content-type", "application/json")
        .header(serpiff_core::server_file::SERP_API_HEADER, other())
        .body(Body::from(body))
        .unwrap();
    let response = r.clone().oneshot(post).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let (status, body) = call(&r, "GET", "/api/cli-errors", Some(&other()), None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "serp_api_mismatch");
}

#[tokio::test]
async fn the_404_of_an_unknown_path_is_wrapped() {
    // Reached through the `/api/{*rest}` catch-all, which the layer wraps.
    let dir = TempDir::new().unwrap();
    let r = router(&dir, Mode::Plain);
    let (status, _) = call(&r, "GET", "/api/no-such-path", None, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = call(&r, "GET", "/api/no-such-path", Some(&other()), None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "serp_api_mismatch");
}
