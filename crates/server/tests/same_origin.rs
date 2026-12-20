//! Integration tests for the `/api/*` same-origin check (docs/design.md §3
//! "ブラウザの別サイトからの要求", `crates/server/src/same_origin.rs`) —
//! driven through `tower::ServiceExt::oneshot`, like `tests/auth.rs`. A
//! request "passes" when it is not a 403: the route's own answer (404 for an
//! unknown session, 200 for the list) is what comes back.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;

/// A router over a fresh in-memory store with no sessions.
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

async fn status(router: &Router, method: &str, uri: &str, headers: &[(&str, &str)]) -> StatusCode {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    router
        .clone()
        .oneshot(builder.body(Body::empty()).expect("build request"))
        .await
        .expect("call router")
        .status()
}

/// A side-effect-free POST (unknown session id -> 404).
const POST: &str = "/api/sessions/999999/refresh";

/// Asserts a 403 whose `error` body contains `reason` — i.e. this layer's
/// own refusal (and which check it was), not some other 403.
async fn assert_forbidden(
    router: &Router,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    reason: &str,
) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let response = router
        .clone()
        .oneshot(builder.body(Body::empty()).expect("build request"))
        .await
        .expect("call router");
    let context = format!("{method} {uri} {headers:?}");
    assert_eq!(response.status(), StatusCode::FORBIDDEN, "{context}");
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body).expect(&context);
    let error = json["error"].as_str().expect(&context);
    assert!(error.contains(reason), "{context}: {error}");
}

const D1: &str = "Host is not a loopback";
const D2: &str = "cross-site requests";
const D3: &str = "Origin does not match";

async fn assert_passes(router: &Router, method: &str, uri: &str, headers: &[(&str, &str)]) {
    assert_ne!(
        status(router, method, uri, headers).await,
        StatusCode::FORBIDDEN,
        "{method} {uri} {headers:?}"
    );
}

#[tokio::test]
async fn d1_host_must_be_loopback() {
    let router = build_router(None);
    for host in ["evil.example:1234", "127.0.0.1.evil.example"] {
        assert_forbidden(&router, "GET", "/api/sessions", &[("host", host)], D1).await;
    }
    for host in ["127.0.0.1:3939", "localhost:5173", "[::1]:3939"] {
        assert_passes(&router, "GET", "/api/sessions", &[("host", host)]).await;
    }
}

#[tokio::test]
async fn d2_cross_site_and_same_site_are_forbidden_for_any_method() {
    let router = build_router(None);
    for site in ["cross-site", "same-site", "Cross-Site"] {
        let headers = [("sec-fetch-site", site)];
        assert_forbidden(&router, "GET", "/api/sessions", &headers, D2).await;
        assert_forbidden(&router, "POST", POST, &headers, D2).await;
    }
    for site in ["same-origin", "none"] {
        assert_passes(&router, "GET", "/api/sessions", &[("sec-fetch-site", site)]).await;
        assert_passes(&router, "POST", POST, &[("sec-fetch-site", site)]).await;
    }
}

#[tokio::test]
async fn d3_origin_must_match_host_for_mutating_methods() {
    let router = build_router(None);
    let host = ("host", "127.0.0.1:8080");
    for origin in [
        "http://localhost:9999",
        "null",
        "https://127.0.0.1:8080",
        "http://127.0.0.1:8080/",
        "http://127.0.0.1:9999",
        "http://127.0.0.1",
    ] {
        assert_forbidden(&router, "POST", POST, &[host, ("origin", origin)], D3).await;
    }
    for method in ["POST", "PUT", "PATCH", "DELETE"] {
        assert_forbidden(
            &router,
            method,
            POST,
            &[host, ("origin", "http://localhost:9999")],
            D3,
        )
        .await;
    }
    // No Host to match against.
    assert_forbidden(
        &router,
        "POST",
        POST,
        &[("origin", "http://127.0.0.1:8080")],
        D3,
    )
    .await;
    assert_passes(
        &router,
        "POST",
        POST,
        &[host, ("origin", "http://127.0.0.1:8080")],
    )
    .await;
    // GET / HEAD / OPTIONS are not checked by d3.
    for method in ["GET", "HEAD", "OPTIONS"] {
        assert_passes(
            &router,
            method,
            "/api/sessions",
            &[host, ("origin", "http://localhost:9999")],
        )
        .await;
    }
}

#[tokio::test]
async fn non_utf8_headers_are_forbidden() {
    let router = build_router(None);
    let bad = axum::http::HeaderValue::from_bytes(b"\xff\xfe").unwrap();
    for (name, method, reason) in [
        ("host", "GET", "valid UTF-8"),
        ("sec-fetch-site", "GET", "valid UTF-8"),
        ("origin", "POST", "valid UTF-8"),
    ] {
        let mut builder = Request::builder().method(method).uri("/api/sessions");
        if name != "host" {
            builder = builder.header("host", "127.0.0.1:8080");
        }
        let request = builder
            .header(name, bad.clone())
            .body(Body::empty())
            .unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{name}");
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains(reason), "{name}: {text}");
    }
}

#[tokio::test]
async fn requests_without_the_headers_pass() {
    let router = build_router(None);
    assert_passes(&router, "GET", "/api/sessions", &[]).await;
    assert_passes(&router, "POST", POST, &[]).await;
}

#[tokio::test]
async fn vite_proxy_style_request_passes() {
    let router = build_router(None);
    assert_passes(
        &router,
        "POST",
        POST,
        &[
            ("host", "localhost:5173"),
            ("origin", "http://localhost:5173"),
            ("sec-fetch-site", "same-origin"),
        ],
    )
    .await;
}

#[tokio::test]
async fn cross_site_is_forbidden_before_the_token_check() {
    let router = build_router(Some("s3cr3t"));
    let cross = [("sec-fetch-site", "cross-site")];
    assert_forbidden(&router, "GET", "/api/sessions", &cross, D2).await;
    assert_forbidden(
        &router,
        "GET",
        "/api/sessions",
        &[
            ("sec-fetch-site", "cross-site"),
            ("x-serpiff-token", "s3cr3t"),
        ],
        D2,
    )
    .await;
    // Same-origin without a token is still the token check's 401.
    assert_eq!(
        status(
            &router,
            "GET",
            "/api/sessions",
            &[("sec-fetch-site", "same-origin")]
        )
        .await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        status(
            &router,
            "GET",
            "/api/sessions",
            &[
                ("sec-fetch-site", "same-origin"),
                ("x-serpiff-token", "s3cr3t")
            ]
        )
        .await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn terminal_route_is_forbidden_for_cross_site_even_with_the_token() {
    let router = build_router(Some("s3cr3t"));
    assert_forbidden(
        &router,
        "GET",
        "/api/sessions/1/terminal?token=s3cr3t",
        &[
            ("host", "127.0.0.1:3939"),
            ("origin", "http://127.0.0.1:3939"),
            ("sec-fetch-site", "cross-site"),
        ],
        D2,
    )
    .await;
}

#[tokio::test]
async fn unknown_paths_and_wrong_methods_are_forbidden_for_cross_site() {
    let router = build_router(None);
    let cross = [("sec-fetch-site", "cross-site")];
    assert_forbidden(&router, "GET", "/api/no-such-route", &cross, D2).await;
    // `/api/sessions/{id}/files` is GET-only.
    assert_forbidden(&router, "POST", "/api/sessions/1/files", &cross, D2).await;
    // And without the header they keep their own answers.
    assert_eq!(
        status(&router, "GET", "/api/no-such-route", &[]).await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        status(&router, "POST", "/api/sessions/1/files", &[]).await,
        StatusCode::METHOD_NOT_ALLOWED
    );
}

#[tokio::test]
async fn static_files_are_not_checked() {
    let router = build_router(None);
    let cross = [("host", "evil.example"), ("sec-fetch-site", "cross-site")];
    assert_passes(&router, "GET", "/", &cross).await;
    assert_passes(&router, "GET", "/index.html", &cross).await;
}
