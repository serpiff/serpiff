//! Integration tests for `POST` / `GET /api/cli-errors` (docs/design.md §32
//! "`--open` の失敗をアプリに出す"): the queue, the app's hook, the 404s and
//! the startup-token check.

use std::sync::atomic::{AtomicUsize, Ordering};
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

struct Fixture {
    router: Router,
    hook_calls: Arc<AtomicUsize>,
    _dir: TempDir,
}

fn fixture(with_hook: bool, token: Option<&str>) -> Fixture {
    let dir = TempDir::new().expect("tempdir");
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config(&dir),
    ));
    let hook_calls = Arc::new(AtomicUsize::new(0));
    let hook: Option<CliErrorsHook> = with_hook.then(|| {
        let calls = Arc::clone(&hook_calls);
        Arc::new(move || {
            calls.fetch_add(1, Ordering::SeqCst);
        }) as CliErrorsHook
    });
    let (router, ..) =
        serpiff_server::app_with_hooks(service, token.map(str::to_string), None, hook);
    Fixture {
        router,
        hook_calls,
        _dir: dir,
    }
}

async fn request(
    router: &Router,
    method: &str,
    body: Option<&str>,
    token: Option<&str>,
) -> (StatusCode, String) {
    let mut builder = Request::builder()
        .method(method)
        .uri("/api/cli-errors")
        .header("content-type", "application/json");
    if let Some(token) = token {
        builder = builder.header("x-serpiff-token", token);
    }
    let response = router
        .clone()
        .oneshot(
            builder
                .body(Body::from(body.unwrap_or("").to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

async fn post(router: &Router, target: &str, message: &str) -> StatusCode {
    let body = serde_json::json!({ "target": target, "message": message }).to_string();
    request(router, "POST", Some(&body), None).await.0
}

async fn take(router: &Router) -> serde_json::Value {
    let (status, body) = request(router, "GET", None, None).await;
    assert_eq!(status, StatusCode::OK);
    serde_json::from_str(&body).unwrap()
}

#[tokio::test]
async fn without_a_hook_serve_answers_404_for_both() {
    let f = fixture(false, None);
    assert_eq!(post(&f.router, "t", "m").await, StatusCode::NOT_FOUND);
    assert_eq!(
        request(&f.router, "GET", None, None).await.0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn post_queues_calls_the_hook_and_get_takes_and_empties() {
    let f = fixture(true, None);
    assert_eq!(post(&f.router, "a", "first").await, StatusCode::NO_CONTENT);
    assert_eq!(post(&f.router, "b", "second").await, StatusCode::NO_CONTENT);
    assert_eq!(f.hook_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        take(&f.router).await,
        serde_json::json!({ "errors": [
            { "target": "a", "message": "first" },
            { "target": "b", "message": "second" },
        ]})
    );
    assert_eq!(take(&f.router).await, serde_json::json!({ "errors": [] }));
}

#[tokio::test]
async fn the_queue_keeps_the_newest_five() {
    let f = fixture(true, None);
    for i in 0..6 {
        assert_eq!(
            post(&f.router, &format!("t{i}"), "m").await,
            StatusCode::NO_CONTENT
        );
    }
    let taken = take(&f.router).await;
    let targets: Vec<&str> = taken["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["target"].as_str().unwrap())
        .collect();
    assert_eq!(targets, ["t1", "t2", "t3", "t4", "t5"]);
}

#[tokio::test]
async fn an_over_long_field_or_a_bad_body_is_400_and_queues_nothing() {
    let f = fixture(true, None);
    let long = "x".repeat(8 * 1024 + 1);
    assert_eq!(post(&f.router, "t", &long).await, StatusCode::BAD_REQUEST);
    assert_eq!(post(&f.router, &long, "m").await, StatusCode::BAD_REQUEST);
    assert_eq!(
        request(&f.router, "POST", Some(r#"{"target": "t"}"#), None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(f.hook_calls.load(Ordering::SeqCst), 0);
    assert_eq!(take(&f.router).await, serde_json::json!({ "errors": [] }));
}

#[tokio::test]
async fn both_routes_need_the_startup_token() {
    let f = fixture(true, Some("secret"));
    let body = r#"{"target": "t", "message": "m"}"#;
    assert_eq!(
        request(&f.router, "POST", Some(body), None).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(&f.router, "GET", None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(f.hook_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        request(&f.router, "POST", Some(body), Some("secret"))
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(f.hook_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        request(&f.router, "GET", None, Some("secret")).await.0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn exactly_the_field_limit_is_accepted() {
    let f = fixture(true, None);
    let exact = "x".repeat(8 * 1024);
    assert_eq!(
        post(&f.router, &exact, &exact).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(f.hook_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_hook_that_does_nothing_still_leaves_the_failure_queued() {
    let dir = TempDir::new().expect("tempdir");
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config(&dir),
    ));
    let hook: CliErrorsHook = Arc::new(|| {});
    let (router, ..) = serpiff_server::app_with_hooks(service, None, None, Some(hook));
    assert_eq!(post(&router, "t", "m").await, StatusCode::NO_CONTENT);
    assert_eq!(
        take(&router).await,
        serde_json::json!({ "errors": [{ "target": "t", "message": "m" }] })
    );
}

/// The failure is already in the queue, and no lock is held, when the hook
/// runs: the hook itself takes the queue (a GET on its own thread and
/// runtime), waits for the answer (at most 5 s) and reports what it got to the
/// test. A hook called before the push sees an empty list; one called under
/// the queue's lock never gets its GET answered and times out. Either way the
/// test fails rather than hangs.
#[tokio::test]
async fn the_failure_is_queued_before_the_hook_runs() {
    let dir = TempDir::new().expect("tempdir");
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config(&dir),
    ));
    // The router owns the hook, so the hook must not own the router for good:
    // the cell is emptied at the end to break the cycle.
    let router_cell: Arc<Mutex<Option<Router>>> = Arc::new(Mutex::new(None));
    let (tx, rx) = std::sync::mpsc::channel::<Result<serde_json::Value, String>>();
    let tx = Mutex::new(tx);
    let hook: CliErrorsHook = {
        let router_cell = Arc::downgrade(&router_cell);
        Arc::new(move || {
            let Some(cell) = router_cell.upgrade() else {
                return;
            };
            let Some(router) = cell.lock().unwrap().clone() else {
                return;
            };
            let (inner_tx, inner_rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                let _ = inner_tx.send(rt.block_on(take(&router)));
            });
            let result = inner_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .map_err(|e| format!("the hook's GET did not answer: {e}"));
            let _ = tx.lock().unwrap().send(result);
        })
    };
    let (router, ..) = serpiff_server::app_with_hooks(service, None, None, Some(hook));
    *router_cell.lock().unwrap() = Some(router.clone());
    assert_eq!(post(&router, "t", "m").await, StatusCode::NO_CONTENT);
    router_cell.lock().unwrap().take();
    let seen = rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("the hook ran")
        .expect("the hook's GET answered");
    assert_eq!(
        seen,
        serde_json::json!({ "errors": [{ "target": "t", "message": "m" }] })
    );
}
