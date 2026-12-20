//! `/api/keep-awake` (docs/design.md §86). No test starts the real `caffeinate`: the command is
//! `/bin/sleep 1000` or a path that does not exist.
//!
//! Unix only: the commands are `/bin/sleep`, and the helpers signal processes with `libc`.
#![cfg(unix)]

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_server::keep_awake::{KeepAwake, KeepAwakeCommand};

fn service() -> Arc<SessionService> {
    let w = std::env::temp_dir();
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: w.clone(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: w.join("lfs-cache"),
        cargo_target_root: w.join("cargo-target"),
        kotlin_lsp_root: w.join("kotlin-lsp"),
        swiftpm_scratch_root: w.join("swiftpm-scratch"),
        jdtls_data_root: w.join("jdtls"),
        roslyn_artifacts_root: w.join("csharp"),
        clangd_data_root: w.join("cpp"),
        xcode_data_root: w.join("xcode"),
        lsp_orphans_root: w.join("lsp-orphans"),
        setup_logs_root: w.join("setup-logs"),
        storybook_root: w.join("storybook"),
        bot_avatars_root: w.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        config,
    ))
}

fn sleeper() -> Arc<KeepAwake> {
    Arc::new(KeepAwake::new(KeepAwakeCommand {
        program: PathBuf::from("/bin/sleep"),
        args: vec![OsString::from("1000")],
    }))
}

fn router(ka: &Arc<KeepAwake>) -> Router {
    serpiff_server::app_with_keep_awake(service(), Arc::clone(ka))
}

async fn call(router: &Router, method: &str, body: Option<Value>) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri("/api/keep-awake");
    let body = match body {
        Some(v) => {
            b = b.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let response = router.clone().oneshot(b.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn alive(pid: u32) -> bool {
    // Signal 0 only checks existence. A zombie still counts, so callers reap first (the
    // server's `wait`) before asking.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

#[tokio::test]
async fn it_starts_off() {
    let ka = sleeper();
    let r = router(&ka);
    assert_eq!(
        call(&r, "GET", None).await,
        (StatusCode::OK, json!({"on": false}))
    );
    assert!(ka.child_id().is_none());
}

#[tokio::test]
async fn put_on_starts_the_child_and_the_same_value_changes_nothing() {
    let ka = sleeper();
    let r = router(&ka);
    let (status, body) = call(&r, "PUT", Some(json!({"on": true}))).await;
    assert_eq!((status, body), (StatusCode::OK, json!({"on": true})));
    let pid = ka.child_id().unwrap();
    assert!(alive(pid));
    assert_eq!(call(&r, "GET", None).await.1, json!({"on": true}));

    let (_, body) = call(&r, "PUT", Some(json!({"on": true}))).await;
    assert_eq!(body, json!({"on": true}));
    assert_eq!(ka.child_id(), Some(pid));
}

#[tokio::test]
async fn put_off_ends_the_child() {
    let ka = sleeper();
    let r = router(&ka);
    call(&r, "PUT", Some(json!({"on": true}))).await;
    let pid = ka.child_id().unwrap();
    let (status, body) = call(&r, "PUT", Some(json!({"on": false}))).await;
    assert_eq!((status, body), (StatusCode::OK, json!({"on": false})));
    assert!(ka.child_id().is_none());
    assert!(!alive(pid));
    // Off again: nothing to do.
    assert_eq!(
        call(&r, "PUT", Some(json!({"on": false}))).await.1,
        json!({"on": false})
    );
}

#[tokio::test]
async fn a_child_killed_from_outside_reads_as_off() {
    let ka = sleeper();
    let r = router(&ka);
    call(&r, "PUT", Some(json!({"on": true}))).await;
    let pid = ka.child_id().unwrap();
    unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    let end = Instant::now() + Duration::from_secs(5);
    while call(&r, "GET", None).await.1 != json!({"on": false}) {
        assert!(Instant::now() < end, "GET never answered off");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // And it can be turned on again with a new child.
    assert_eq!(
        call(&r, "PUT", Some(json!({"on": true}))).await.1,
        json!({"on": true})
    );
    assert_ne!(ka.child_id(), Some(pid));
}

#[tokio::test]
async fn failing_to_start_is_a_500_and_stays_off() {
    let ka = Arc::new(KeepAwake::new(KeepAwakeCommand {
        program: PathBuf::from("/nonexistent/caffeinate"),
        args: vec![],
    }));
    let r = router(&ka);
    let (status, body) = call(&r, "PUT", Some(json!({"on": true}))).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(body["error"].as_str().is_some_and(|e| !e.is_empty()));
    assert_eq!(call(&r, "GET", None).await.1, json!({"on": false}));
}

#[tokio::test]
async fn a_bad_body_is_a_client_error() {
    let ka = sleeper();
    let r = router(&ka);
    let (status, body) = call(&r, "PUT", Some(json!({"on": "yes"}))).await;
    assert!(status.is_client_error());
    assert!(body["error"].is_string());
}

#[test]
fn dropping_and_stopping_end_the_child() {
    let ka = KeepAwake::new(KeepAwakeCommand {
        program: PathBuf::from("/bin/sleep"),
        args: vec![OsString::from("1000")],
    });
    ka.set(true).unwrap();
    let pid = ka.child_id().unwrap();
    assert!(alive(pid));
    drop(ka);
    assert!(!alive(pid));

    let ka = KeepAwake::new(KeepAwakeCommand {
        program: PathBuf::from("/bin/sleep"),
        args: vec![OsString::from("1000")],
    });
    ka.set(true).unwrap();
    let pid = ka.child_id().unwrap();
    ka.stop();
    assert!(!ka.is_on());
    assert!(!alive(pid));
}

#[test]
fn the_real_command_is_caffeinate_watching_our_pid() {
    let c = KeepAwakeCommand::caffeinate();
    assert_eq!(c.program, PathBuf::from("/usr/bin/caffeinate"));
    let expected: Vec<OsString> = vec![
        "-i".into(),
        "-w".into(),
        std::process::id().to_string().into(),
    ];
    assert_eq!(c.args, expected);
}
