//! Integration tests for `GET /api/whats-new` (docs/design.md §17 「更新の後の変更点の
//! 表示」): the version once, then 204; 404 without the app's hook.

use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_server::WhatsNewHook;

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

fn router(whats_new: Option<WhatsNewHook>) -> (Router, TempDir) {
    let dir = TempDir::new().expect("tempdir");
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config(&dir),
    ));
    (serpiff_server::app_with_whats_new(service, whats_new), dir)
}

/// A hook that gives `version` once, like the app's.
fn once(version: Option<&str>) -> WhatsNewHook {
    let slot = Mutex::new(version.map(str::to_string));
    Arc::new(move || slot.lock().unwrap().take())
}

async fn get(router: &Router) -> (StatusCode, String) {
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/whats-new")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

#[tokio::test]
async fn a_version_is_returned_once_then_204() {
    let (router, _dir) = router(Some(once(Some("0.2.7"))));
    let (status, body) = get(&router).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({ "version": "0.2.7" })
    );
    assert_eq!(get(&router).await.0, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn no_version_is_204() {
    let (router, _dir) = router(Some(once(None)));
    assert_eq!(get(&router).await.0, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn without_a_hook_serve_answers_404() {
    let (router, _dir) = router(None);
    assert_eq!(get(&router).await.0, StatusCode::NOT_FOUND);
}

/// `GET /api/about` (docs/design.md §13, Issue #1476): the serpiff version and the macOS version.
#[tokio::test]
async fn about_gives_the_versions_only() {
    let (router, _dir) = router(None);
    let response = router
        .oneshot(
            Request::builder()
                .uri("/api/about")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
    let os = v["os_version"].as_str().expect("macOS reports its version");
    assert!(!os.is_empty() && os == os.trim());
    assert_eq!(v.as_object().unwrap().len(), 2);
}
