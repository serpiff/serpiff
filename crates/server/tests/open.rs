//! Integration tests for `POST /api/open-requests`, `GET
//! /api/open-requests/{id}` and `GET /api/open` (docs/design.md §7 "セッション
//! を開く間の表示", §30 "`--open`", §32 "`--open` の失敗をアプリに出す"): the
//! server answers on receipt and finds or creates the session itself, the
//! app's hooks, the 404s of `serpiffd serve`, and the startup-token check.
//!
//! GitHub is a local mock (`Mock`): the PR lookups of session creation and of
//! a branch go to it through `app_with_hooks_and_github_api`. A gated route
//! holds its answer until the test releases it, which makes a slow creation.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{NewRepo, RepoId, SessionId, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::{CliErrorsHook, OpenSessionHook};

/// path -> (status, body, gated).
type Routes = Arc<Mutex<HashMap<String, (u16, String, bool)>>>;

/// A GitHub API mock: path (without the query) -> (status, body, gated).
/// Answers 404 for anything else. A gated route waits for a permit of
/// `release` before it answers.
struct Mock {
    url: String,
    routes: Routes,
    release: Arc<tokio::sync::Semaphore>,
}

impl Mock {
    async fn spawn() -> Mock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let routes: Routes = Default::default();
        let release = Arc::new(tokio::sync::Semaphore::new(0));
        let (r, gate) = (Arc::clone(&routes), Arc::clone(&release));
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let (r, gate) = (Arc::clone(&r), Arc::clone(&gate));
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let head = String::from_utf8_lossy(&buf).to_string();
                    let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let path = target.split('?').next().unwrap().to_string();
                    let (status, body, gated) = r.lock().unwrap().get(&path).cloned().unwrap_or((
                        404,
                        r#"{"message":"Not Found"}"#.to_string(),
                        false,
                    ));
                    if gated {
                        gate.acquire().await.unwrap().forget();
                    }
                    let response = format!(
                        "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Mock {
            url,
            routes,
            release,
        }
    }

    fn set(&self, path: &str, status: u16, body: Value, gated: bool) {
        self.routes
            .lock()
            .unwrap()
            .insert(path.to_string(), (status, body.to_string(), gated));
    }

    fn pull(number: u64) -> Value {
        let sha = "a".repeat(40);
        json!({
            "number": number, "title": format!("PR {number}"), "state": "open",
            "head": { "sha": sha, "ref": format!("pr-{number}"),
                      "repo": { "full_name": "o/r", "private": false } },
            "base": { "sha": sha, "ref": "main",
                      "repo": { "full_name": "o/r", "private": false } },
        })
    }

    /// `GET /repos/o/r/pulls/{number}` answers a PR of `o/r`.
    fn set_pull(&self, number: u64, gated: bool) {
        self.set(
            &format!("/repos/o/r/pulls/{number}"),
            200,
            Self::pull(number),
            gated,
        );
    }

    /// `GET /repos/o/r/pulls?head=...` (the PR lookup of a branch) answers
    /// these pull requests.
    fn set_branch_pulls(&self, numbers: &[u64]) {
        let list: Vec<Value> = numbers.iter().map(|n| Self::pull(*n)).collect();
        self.set("/repos/o/r/pulls", 200, Value::Array(list), false);
    }

    fn release(&self, n: usize) {
        self.release.add_permits(n);
    }
}

struct Ctx {
    router: Router,
    /// For subscribing to the events the handlers publish.
    events: tokio::sync::broadcast::Sender<serpiff_server::Event>,
    mock: Mock,
    open_hook: Arc<AtomicUsize>,
    errors_hook: Arc<AtomicUsize>,
    /// The clone registered as `o/r`.
    clone: PathBuf,
    repo_id: RepoId,
    /// The existing `feature` branch session.
    session_id: SessionId,
    service: Arc<SessionService>,
    _dirs: Vec<TempDir>,
}

fn config(dir: &TempDir) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: dir.path().join("worktrees"),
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
        develop_worktree_root: dir.path().join("develop"),
        suggestions: Default::default(),
    }
}

/// A clone of a bare `origin` whose `refs/pull/{1..=5}/head` exist, with
/// branches `feature` (its session exists) and `other`; the repo row is
/// inserted directly (`POST /api/repos` needs a GitHub `origin` URL).
/// `with_hooks` decides whether the app's hooks are set (`serpiffd serve`
/// has none).
async fn ctx(with_hooks: bool, token: Option<&str>) -> Ctx {
    let mock = Mock::spawn().await;
    let (local, _) = init_repo();
    write_file(local.path(), "a.txt", "hello\n");
    commit_all(local.path(), "init");
    let bare_dir = TempDir::new().unwrap();
    let bare = bare_dir.path().join("upstream.git");
    run(
        bare_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            local.path().to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    for n in 1..=5 {
        run(
            &bare,
            &["update-ref", &format!("refs/pull/{n}/head"), "main"],
        );
    }
    run(
        local.path(),
        &["remote", "add", "origin", bare.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);
    run(local.path(), &["branch", "feature"]);
    run(local.path(), &["branch", "other"]);

    let worktrees = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let repo_id = store
        .insert_repo(&NewRepo {
            path: local.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let service = Arc::new(SessionService::new(store, config(&worktrees)));
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .unwrap();

    let open_hook = Arc::new(AtomicUsize::new(0));
    let errors_hook = Arc::new(AtomicUsize::new(0));
    let hook: Option<OpenSessionHook> = with_hooks.then(|| {
        let calls = Arc::clone(&open_hook);
        Arc::new(move || {
            calls.fetch_add(1, Ordering::SeqCst);
        }) as OpenSessionHook
    });
    let on_error: Option<CliErrorsHook> = with_hooks.then(|| {
        let calls = Arc::clone(&errors_hook);
        Arc::new(move || {
            calls.fetch_add(1, Ordering::SeqCst);
        }) as CliErrorsHook
    });
    let (router, events, ..) = serpiff_server::app_with_hooks_and_github_api(
        Arc::clone(&service),
        token.map(str::to_string),
        hook,
        on_error,
        (mock.url.clone(), "tok".to_string()),
    );
    Ctx {
        router,
        events,
        mock,
        open_hook,
        errors_hook,
        clone: local.path().to_path_buf(),
        repo_id,
        session_id: session.id,
        service,
        _dirs: vec![local, bare_dir, worktrees],
    }
}

async fn call(
    router: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    let body = match body {
        Some(v) => {
            builder = builder.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    if let Some(token) = token {
        builder = builder.header("x-serpiff-token", token);
    }
    let response = router
        .clone()
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

/// `POST /api/open-requests`; the id on 202.
async fn post(ctx: &Ctx, body: Value) -> u64 {
    let (status, value) = call(&ctx.router, "POST", "/api/open-requests", Some(body), None).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{value}");
    value["id"].as_u64().expect("id")
}

async fn state_of(ctx: &Ctx, id: u64) -> Value {
    let (status, value) = call(
        &ctx.router,
        "GET",
        &format!("/api/open-requests/{id}"),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value
}

/// Polls until the request has ended.
async fn finished(ctx: &Ctx, id: u64) -> Value {
    for _ in 0..1000 {
        let value = state_of(ctx, id).await;
        if value["state"] != "running" {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("open request {id} did not end");
}

/// The worktree path of session `id` once it has one: opening a managed
/// session starts the assignment (docs/design.md §42), so it is waited for.
async fn assigned_path(ctx: &Ctx, id: i64) -> PathBuf {
    for _ in 0..800 {
        let (_, info) = call(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{id}"),
            None,
            None,
        )
        .await;
        if info["worktree_status"] != "preparing" && info["worktree_status"] != "unassigned" {
            return PathBuf::from(info["worktree_path"].as_str().unwrap());
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the worktree of session {id} was not assigned in time");
}

async fn open_state(ctx: &Ctx) -> Value {
    let (status, value) = call(&ctx.router, "GET", "/api/open", None, None).await;
    assert_eq!(status, StatusCode::OK);
    value
}

async fn take_errors(ctx: &Ctx) -> Value {
    let (status, value) = call(&ctx.router, "GET", "/api/cli-errors", None, None).await;
    assert_eq!(status, StatusCode::OK);
    value["errors"].clone()
}

fn open_calls(ctx: &Ctx) -> usize {
    ctx.open_hook.load(Ordering::SeqCst)
}

fn error_calls(ctx: &Ctx) -> usize {
    ctx.errors_hook.load(Ordering::SeqCst)
}

fn by_id(id: i64) -> Value {
    json!({ "target": id.to_string(), "spec": { "type": "id", "id": id }, "create": false })
}

fn by_branch(name: &str, base: Option<&str>, cwd: &Path, create: bool) -> Value {
    json!({
        "target": name,
        "spec": { "type": "branch", "name": name, "base": base },
        "create": create,
        "cwd": cwd,
    })
}

fn by_pr(raw: &str, repo: Option<&str>, number: u64, cwd: &Path, create: bool) -> Value {
    json!({
        "target": raw,
        "spec": { "type": "pr", "repo": repo, "number": number },
        "create": create,
        "cwd": cwd,
    })
}

fn by_path(toplevel: &Path, common_dir: &Path, branch: &str, kind: &str, create: bool) -> Value {
    json!({
        "target": toplevel,
        "spec": { "type": "path", "toplevel": toplevel, "common_dir": common_dir,
                  "branch": branch, "path_kind": kind },
        "create": create,
    })
}

/// A linked worktree of `ctx`'s clone on a new branch `name`.
fn linked_worktree(ctx: &Ctx, name: &str) -> (TempDir, PathBuf) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join(name);
    run(
        &ctx.clone,
        &["worktree", "add", "-q", path.to_str().unwrap(), "-b", name],
    );
    (dir, path)
}

fn canon(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap()
}

#[tokio::test]
async fn serve_has_no_window_so_everything_is_404() {
    let ctx = ctx(false, None).await;
    let body = by_id(ctx.session_id.0);
    for (method, uri, body) in [
        ("POST", "/api/open-requests", Some(body.clone())),
        ("GET", "/api/open-requests/1", None),
        ("GET", "/api/open", None),
    ] {
        let (status, _) = call(&ctx.router, method, uri, body, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {uri}");
    }
}

#[tokio::test]
async fn the_old_routes_are_gone() {
    let ctx = ctx(true, None).await;
    let (status, _) = call(
        &ctx.router,
        "POST",
        "/api/open",
        Some(json!({ "session_id": ctx.session_id.0 })),
        None,
    )
    .await;
    assert_ne!(status, StatusCode::NO_CONTENT);
    assert!(status.is_client_error(), "{status}");
    let (status, _) = call(
        &ctx.router,
        "POST",
        "/api/opening",
        Some(json!({ "target": "t" })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(open_calls(&ctx), 0);
}

#[tokio::test]
async fn the_startup_token_is_required_for_all_three() {
    let ctx = ctx(true, Some("s3cr3t")).await;
    let body = by_id(ctx.session_id.0);
    for (method, uri, body) in [
        ("POST", "/api/open-requests", Some(body.clone())),
        ("GET", "/api/open-requests/1", None),
        ("GET", "/api/open", None),
    ] {
        let (status, _) = call(&ctx.router, method, uri, body, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
    }
    assert_eq!(open_calls(&ctx), 0);
    let (status, value) = call(
        &ctx.router,
        "POST",
        "/api/open-requests",
        Some(body),
        Some("s3cr3t"),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let id = value["id"].as_u64().unwrap();
    let (status, _) = call(
        &ctx.router,
        "GET",
        &format!("/api/open-requests/{id}"),
        None,
        Some("s3cr3t"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(&ctx.router, "GET", "/api/open", None, Some("s3cr3t")).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn an_existing_session_is_not_created_again_and_is_kept_until_replaced() {
    let ctx = ctx(true, None).await;
    assert_eq!(
        open_state(&ctx).await,
        json!({ "opening": false, "opening_modes": [], "session_id": null, "seq": null, "mode": null, "develop_pr": null })
    );
    let id = post(&ctx, by_branch("feature", None, &ctx.clone, true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["existed"], true);
    assert_eq!(result["session"]["id"], ctx.session_id.0);
    assert_eq!(result["message"], Value::Null);
    assert_eq!(result["notes"], json!([]));
    // The session has the shape of `GET /api/sessions/{id}`.
    let (_, expected) = call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}", ctx.session_id.0),
        None,
        None,
    )
    .await;
    let mut shown = result["session"].clone();
    shown["last_opened_at"] = Value::Null;
    let mut expected = expected;
    expected["last_opened_at"] = Value::Null;
    assert_eq!(shown, expected);
    // No second session was made.
    let (_, sessions) = call(&ctx.router, "GET", "/api/sessions", None, None).await;
    assert_eq!(sessions.as_array().unwrap().len(), 1);
    // Reading does not empty it: the same session comes back with the
    // request's number.
    for _ in 0..2 {
        assert_eq!(
            open_state(&ctx).await,
            json!({ "opening": false, "opening_modes": [], "session_id": ctx.session_id.0, "seq": id, "mode": "review", "develop_pr": null })
        );
    }
    // Accepted, then done: the hook ran for both.
    assert_eq!(open_calls(&ctx), 2);
    assert_eq!(error_calls(&ctx), 0);
}

#[tokio::test]
async fn session_open_by_id_and_branch_finds_without_creating() {
    let ctx = ctx(true, None).await;
    let id = post(&ctx, by_id(ctx.session_id.0)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["session"]["id"], ctx.session_id.0);

    let id = post(&ctx, by_branch("feature", None, &ctx.clone, false)).await;
    assert_eq!(finished(&ctx, id).await["state"], "done");

    // Nothing exists for `other`: `session open` does not create it.
    let id = post(&ctx, by_branch("other", None, &ctx.clone, false)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "failed");
    assert_eq!(
        result["message"],
        "no session for branch other in o/r (a session switched to its pull request is named by the PR number)"
    );
    let id = post(&ctx, by_id(9999)).await;
    assert_eq!(
        finished(&ctx, id).await["message"],
        "no session with id 9999"
    );
    let id = post(&ctx, by_pr("#3", None, 3, &ctx.clone, false)).await;
    assert_eq!(
        finished(&ctx, id).await["message"],
        "no session for PR #3 in o/r"
    );
    let (_, sessions) = call(&ctx.router, "GET", "/api/sessions", None, None).await;
    assert_eq!(sessions.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_branch_is_created_with_its_existing_worktree_and_noted() {
    let ctx = ctx(true, None).await;
    let (_dir, worktree) = linked_worktree(&ctx, "wt-branch");
    let id = post(&ctx, by_branch("wt-branch", Some("main"), &ctx.clone, true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["existed"], false);
    assert_eq!(
        canon(Path::new(
            result["session"]["worktree_path"].as_str().unwrap()
        )),
        canon(&worktree)
    );
    let notes = result["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(
        notes[0]
            .as_str()
            .unwrap()
            .starts_with("Using the existing worktree of wt-branch: "),
        "{notes:?}"
    );
    // The same again finds it; a different base only gets a note.
    let id = post(
        &ctx,
        by_branch("wt-branch", Some("other"), &ctx.clone, true),
    )
    .await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["existed"], true);
    assert_eq!(
        result["notes"],
        json!([
            "note: the existing session compares against `main`, not `other` (the base is not changed)"
        ])
    );
}

#[tokio::test]
async fn managed_makes_a_new_worktree_even_when_one_exists() {
    let ctx = ctx(true, None).await;
    let (_dir, worktree) = linked_worktree(&ctx, "wt-managed");
    let mut body = by_branch("wt-managed", Some("main"), &ctx.clone, true);
    body["worktree"] = json!("managed");
    let id = post(&ctx, body).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["session"]["worktree_mode"], "managed");
    // The open request already started the assignment (§42).
    assert_eq!(
        result["session"]["worktree_status"], "preparing",
        "{result}"
    );
    let assigned = assigned_path(&ctx, result["session"]["id"].as_i64().unwrap()).await;
    assert_ne!(canon(&assigned), canon(&worktree));
    // The existing worktree was not looked for, so nothing to announce.
    assert_eq!(result["notes"], json!([]));
}

/// docs/design.md §39: an open request that makes a managed worktree runs the
/// repository's setup script in it, and one that adopts an existing worktree
/// (an external session) does not.
#[tokio::test]
async fn an_open_request_runs_the_setup_script_in_a_new_managed_worktree_only() {
    let ctx = ctx(true, None).await;
    ctx.service
        .store()
        .set_repo_setup_script(
            ctx.repo_id,
            Some("echo ran > \"$SERPIFF_WORKTREE_PATH/ran.txt\""),
        )
        .unwrap();

    let (_dir, existing) = linked_worktree(&ctx, "wt-existing");
    let id = post(
        &ctx,
        by_branch("wt-existing", Some("main"), &ctx.clone, true),
    )
    .await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["session"]["worktree_mode"], "external", "{result}");
    assert_eq!(result["session"]["setup"], Value::Null);

    let mut body = by_branch("other", Some("main"), &ctx.clone, true);
    body["worktree"] = json!("managed");
    let id = post(&ctx, body).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["session"]["worktree_mode"], "managed");
    let worktree = assigned_path(&ctx, result["session"]["id"].as_i64().unwrap()).await;
    let started = std::time::Instant::now();
    while !worktree.join("ran.txt").exists() {
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the setup script did not run"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!existing.join("ran.txt").exists());
}

#[tokio::test]
async fn an_explicit_worktree_path_is_used_for_a_new_branch_session() {
    let ctx = ctx(true, None).await;
    let (_dir, worktree) = linked_worktree(&ctx, "wt-explicit");
    // The explicit path is the existing worktree to use, as through `POST
    // /api/sessions`' `external_worktree`.
    let mut body = by_branch("wt-explicit", Some("main"), &ctx.clone, true);
    body["worktree"] = json!({ "path": worktree });
    let id = post(&ctx, body).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    // Chosen explicitly, not the "Using the existing worktree" default.
    assert_eq!(result["notes"], json!([]));
    assert_eq!(
        canon(Path::new(
            result["session"]["worktree_path"].as_str().unwrap()
        )),
        canon(&worktree)
    );
}

#[tokio::test]
async fn a_pr_is_created_after_a_slow_github_and_the_client_may_leave() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_pull(3, true);

    // A real HTTP connection, closed as soon as the 202 is read.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = ctx.router.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    let body = by_pr("#3", None, 3, &ctx.clone, true).to_string();
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let request = format!(
        "POST /api/open-requests HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    // The answer comes while GitHub is still holding its reply back.
    let mut response = String::new();
    tokio::time::timeout(
        Duration::from_secs(10),
        stream.read_to_string(&mut response),
    )
    .await
    .expect("202 on receipt, without waiting for the creation")
    .unwrap();
    drop(stream);
    assert!(response.starts_with("HTTP/1.1 202"), "{response}");
    let id: u64 = serde_json::from_str::<Value>(response.split("\r\n\r\n").nth(1).unwrap())
        .unwrap()["id"]
        .as_u64()
        .unwrap();

    // Running: the window is told "opening", the hook ran once.
    assert_eq!(state_of(&ctx, id).await["state"], "running");
    assert_eq!(
        open_state(&ctx).await,
        json!({ "opening": true, "opening_modes": ["review"], "session_id": null, "seq": null, "mode": null, "develop_pr": null })
    );
    assert_eq!(open_calls(&ctx), 1);

    // The client is long gone; the work goes on to the end.
    ctx.mock.release(1);
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["existed"], false);
    assert_eq!(
        result["session"]["kind"],
        json!({ "type": "pull_request", "number": 3 })
    );
    let created = result["session"]["id"].as_i64().unwrap();
    assert_eq!(open_calls(&ctx), 2);
    for _ in 0..2 {
        assert_eq!(
            open_state(&ctx).await,
            json!({ "opening": false, "opening_modes": [], "session_id": created, "seq": id, "mode": "review", "develop_pr": null })
        );
    }
}

#[tokio::test]
async fn opening_stays_true_until_every_running_request_has_ended() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_pull(1, true);
    ctx.mock.set_pull(2, true);
    let a = post(&ctx, by_pr("#1", None, 1, &ctx.clone, true)).await;
    let b = post(&ctx, by_pr("#2", None, 2, &ctx.clone, true)).await;
    assert_ne!(a, b);
    // Two Review requests are one mode.
    assert_eq!(open_state(&ctx).await["opening"], true);
    assert_eq!(open_state(&ctx).await["opening_modes"], json!(["review"]));
    ctx.mock.release(1);
    // One permit lets exactly one of them through.
    let mut ended = 0;
    for _ in 0..500 {
        ended = 0;
        for id in [a, b] {
            if state_of(&ctx, id).await["state"] != "running" {
                ended += 1;
            }
        }
        if ended == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(ended, 1);
    let state = open_state(&ctx).await;
    assert_eq!(state["opening"], true);
    assert!(state["session_id"].is_i64(), "{state}");
    assert!(state["seq"].is_u64(), "{state}");
    ctx.mock.release(1);
    finished(&ctx, a).await;
    finished(&ctx, b).await;
    assert_eq!(open_state(&ctx).await["opening"], false);
}

#[tokio::test]
async fn a_failure_is_queued_for_the_dialog_and_opening_ends() {
    let ctx = ctx(true, None).await;
    // GitHub does not know PR #4.
    let id = post(&ctx, by_pr("#4", None, 4, &ctx.clone, true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "failed", "{result}");
    assert_eq!(result["session"], Value::Null);
    let message = result["message"].as_str().unwrap().to_string();
    assert!(message.starts_with("not found on GitHub"), "{message}");
    assert_eq!(
        open_state(&ctx).await,
        json!({ "opening": false, "opening_modes": [], "session_id": null, "seq": null, "mode": null, "develop_pr": null })
    );
    // Accepted + failed for the window, and the dialog's own event.
    assert_eq!(open_calls(&ctx), 2);
    assert_eq!(error_calls(&ctx), 1);
    assert_eq!(
        take_errors(&ctx).await,
        json!([{ "target": "#4", "message": message }])
    );
    assert_eq!(take_errors(&ctx).await, json!([]));
}

#[tokio::test]
async fn a_pr_naming_an_unregistered_repo_fails_like_serp_did() {
    let ctx = ctx(true, None).await;
    let id = post(&ctx, by_pr("nope#1", Some("nope"), 1, &ctx.clone, true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(
        result["message"],
        "repository `nope` is not registered. Run `serp repo add <path>` in its clone"
    );
    assert_eq!(
        take_errors(&ctx).await,
        json!([{ "target": "nope#1", "message": result["message"] }])
    );
    // And a PR of the named, registered repo works, from a directory outside any repository:
    // the PR is picked by its name.
    let outside = TempDir::new().unwrap();
    ctx.mock.set_pull(1, false);
    let id = post(&ctx, by_pr("o/r#1", Some("o/r"), 1, outside.path(), true)).await;
    assert_eq!(finished(&ctx, id).await["state"], "done");
}

#[tokio::test]
async fn a_branch_outside_any_repo_has_no_repo_to_find() {
    let ctx = ctx(true, None).await;
    let plain = TempDir::new().unwrap();
    let id = post(&ctx, by_branch("feature", None, plain.path(), true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "failed");
    assert!(
        result["message"]
            .as_str()
            .unwrap()
            .contains("is not inside a git repository"),
        "{result}"
    );
    // The working directory of `serp` is optional only where the target names the repo.
    let mut body = by_branch("feature", None, plain.path(), true);
    body.as_object_mut().unwrap().remove("cwd");
    let id = post(&ctx, body).await;
    assert_eq!(finished(&ctx, id).await["state"], "failed");
}

#[tokio::test]
async fn a_path_with_an_open_pr_gets_a_pr_session() {
    let ctx = ctx(true, None).await;
    let (_dir, worktree) = linked_worktree(&ctx, "wt-pr");
    let common = ctx.clone.join(".git");
    ctx.mock.set_branch_pulls(&[3, 5]);
    ctx.mock.set_pull(5, false);
    let id = post(&ctx, by_path(&worktree, &common, "wt-pr", "auto", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["existed"], false);
    // The highest-numbered open PR.
    assert_eq!(
        result["session"]["kind"],
        json!({ "type": "pull_request", "number": 5 })
    );
    let pr_session = result["session"]["id"].as_i64().unwrap();
    // The same path again finds the PR session (by worktree or by PR).
    let id = post(&ctx, by_path(&worktree, &common, "wt-pr", "auto", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["existed"], true);
    assert_eq!(result["session"]["id"], pr_session);
}

#[tokio::test]
async fn a_path_without_a_pr_gets_a_branch_session_in_that_worktree() {
    let ctx = ctx(true, None).await;
    let (_dir, worktree) = linked_worktree(&ctx, "wt-plain");
    let common = ctx.clone.join(".git");
    ctx.mock.set_branch_pulls(&[]);
    let id = post(&ctx, by_path(&worktree, &common, "wt-plain", "auto", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(
        result["session"]["kind"],
        json!({ "type": "local_branch", "name": "wt-plain" })
    );
    assert_eq!(
        canon(Path::new(
            result["session"]["worktree_path"].as_str().unwrap()
        )),
        canon(&worktree)
    );
    assert_eq!(result["notes"], json!([]));

    // `--type pr` with no PR is an error and creates nothing.
    let (_dir2, other) = linked_worktree(&ctx, "wt-nopr");
    let id = post(&ctx, by_path(&other, &common, "wt-nopr", "pr", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["message"], "no open pull request for wt-nopr in o/r");
    // `--type branch` does not even ask GitHub.
    ctx.mock
        .set("/repos/o/r/pulls", 500, json!({ "message": "x" }), false);
    let id = post(&ctx, by_path(&other, &common, "wt-nopr", "branch", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["notes"], json!([]));
}

/// `GET /api/repos/{id}/branch-pull?branch=...`'s response. `branch` must be
/// a name that needs no URL encoding.
async fn branch_pull(ctx: &Ctx, branch: &str) -> Value {
    let (status, value) = call(
        &ctx.router,
        "GET",
        &format!("/api/repos/{}/branch-pull?branch={branch}", ctx.repo_id.0),
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    value
}

#[tokio::test]
async fn branch_pull_answers_the_pr_with_the_session_that_tracks_it() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_branch_pulls(&[3, 5]);
    ctx.mock.set_pull(5, false);

    // No session yet: `session_id` is a present `null`.
    let value = branch_pull(&ctx, "feature").await;
    assert_eq!(
        value,
        json!({ "pull_request": { "number": 5, "title": "PR 5", "session_id": null } })
    );

    // After the PR's session exists, its id is answered.
    let (status, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": ctx.repo_id.0,
            "kind": { "type": "pull_request", "number": 5 },
        })),
        None,
    )
    .await;
    assert!(status.is_success(), "{status} {session}");
    let value = branch_pull(&ctx, "feature").await;
    assert_eq!(
        value,
        json!({ "pull_request": {
            "number": 5, "title": "PR 5", "session_id": session["id"],
        } })
    );
}

#[tokio::test]
async fn creating_a_pr_session_stores_the_prs_head_branch_name() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_pull(5, false);
    let (status, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": ctx.repo_id.0,
            "kind": { "type": "pull_request", "number": 5 },
        })),
        None,
    )
    .await;
    assert!(status.is_success(), "{status} {session}");
    // The response and `GET /api/sessions/{id}` both carry it (the mock's PR 5 is on `pr-5`).
    assert_eq!(session["head_label"], json!("pr-5"));
    let (_, info) = call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}", session["id"]),
        None,
        None,
    )
    .await;
    assert_eq!(info["head_label"], json!("pr-5"));
    // The branch session is untouched.
    let (_, info) = call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}", ctx.session_id.0),
        None,
        None,
    )
    .await;
    assert_eq!(info["head_label"], Value::Null);
}

/// PR 5 as GitHub reports it for a fork (`forker:topic`), at `sha`.
fn fork_pull(sha: &str) -> Value {
    json!({
        "number": 5, "title": "PR 5", "state": "open",
        "head": { "sha": sha, "ref": "topic", "label": "forker:topic",
                  "repo": { "full_name": "forker/r", "private": false } },
        "base": { "sha": sha, "ref": "main",
                  "repo": { "full_name": "o/r", "private": false } },
    })
}

fn rev_parse(dir: &Path, rev: &str) -> String {
    let out = std::process::Command::new("git")
        .args(["rev-parse", rev])
        .current_dir(dir)
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

#[tokio::test]
async fn a_manual_refresh_writes_a_changed_head_label_and_announces_it() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_pull(5, false);
    let (_, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": ctx.repo_id.0,
            "kind": { "type": "pull_request", "number": 5 },
        })),
        None,
    )
    .await;
    let id = session["id"].as_i64().unwrap();
    assert_eq!(session["head_label"], json!("pr-5"));

    // The PR now comes from a fork: the label is `owner:branch`.
    let sha = rev_parse(&ctx.clone, "main");
    ctx.mock
        .set("/repos/o/r/pulls/5", 200, fork_pull(&sha), false);
    let mut rx = ctx.events.subscribe();
    let (status, _) = call(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/refresh"),
        None,
        None,
    )
    .await;
    assert!(status.is_success(), "{status}");
    let (_, info) = call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}"),
        None,
        None,
    )
    .await;
    assert_eq!(info["head_label"], json!("forker:topic"));
    let mut announced = false;
    while let Ok(event) = rx.try_recv() {
        announced |= matches!(event, serpiff_server::Event::SessionUpdated { session_id } if session_id.0 == id);
    }
    assert!(announced, "SessionUpdated was not sent");
}

#[tokio::test]
async fn promoting_a_branch_session_stores_the_prs_head_label() {
    let ctx = ctx(true, None).await;
    let sha = rev_parse(&ctx.clone, "main");
    ctx.mock
        .set("/repos/o/r/pulls/5", 200, fork_pull(&sha), false);
    ctx.service
        .store()
        .set_pr_candidate(ctx.session_id, Some((5, "PR 5")))
        .unwrap();
    let (status, info) = call(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{}/promote", ctx.session_id.0),
        Some(json!({ "number": 5 })),
        None,
    )
    .await;
    assert!(status.is_success(), "{status} {info}");
    assert_eq!(info["kind"]["type"], json!("pull_request"));
    assert_eq!(info["head_label"], json!("forker:topic"));
}

#[tokio::test]
async fn branch_pull_picks_the_open_pr_even_when_a_closed_or_merged_one_has_a_higher_number() {
    // The lookup asks for `state=all` (Issue #1130) but this route still
    // answers only the open PR (docs/design.md §1, §32).
    let ctx = ctx(true, None).await;
    let closed = |number: u64, merged_at: Value| {
        let mut pr = Mock::pull(number);
        pr["state"] = json!("closed");
        pr["merged_at"] = merged_at;
        pr
    };
    ctx.mock.set(
        "/repos/o/r/pulls",
        200,
        json!([
            Mock::pull(3),
            closed(7, json!("2026-11-01T00:00:00Z")),
            closed(9, Value::Null),
        ]),
        false,
    );
    let value = branch_pull(&ctx, "feature").await;
    assert_eq!(value["pull_request"]["number"], json!(3), "{value}");
}

#[tokio::test]
async fn branch_pull_without_a_pr_is_null() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_branch_pulls(&[]);
    let value = branch_pull(&ctx, "feature").await;
    assert_eq!(value, json!({ "pull_request": null }));
}

#[tokio::test]
async fn a_failed_pr_lookup_falls_back_to_a_branch_session_with_a_note() {
    let ctx = ctx(true, None).await;
    let (_dir, worktree) = linked_worktree(&ctx, "wt-lookup");
    let common = ctx.clone.join(".git");
    ctx.mock
        .set("/repos/o/r/pulls", 500, json!({ "message": "boom" }), false);
    let id = post(&ctx, by_path(&worktree, &common, "wt-lookup", "auto", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(
        result["session"]["kind"],
        json!({ "type": "local_branch", "name": "wt-lookup" })
    );
    let notes = result["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1, "{notes:?}");
    let note = notes[0].as_str().unwrap();
    assert!(
        note.starts_with("note: could not look up the pull request of wt-lookup ("),
        "{note}"
    );
    assert!(note.ends_with("); creating a branch session"), "{note}");

    // For `--type pr` the same lookup failure is the error.
    let (_dir2, other) = linked_worktree(&ctx, "wt-lookup2");
    let id = post(&ctx, by_path(&other, &common, "wt-lookup2", "pr", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "failed");
    assert!(
        result["message"]
            .as_str()
            .unwrap()
            .starts_with("could not look up the pull request of wt-lookup2 ("),
        "{result}"
    );
}

#[tokio::test]
async fn an_unregistered_clone_is_registered_from_its_path_and_noted() {
    let ctx = ctx(true, None).await;
    let (other, _) = init_repo();
    write_file(other.path(), "b.txt", "x\n");
    commit_all(other.path(), "init");
    run(
        other.path(),
        &["remote", "add", "origin", "git@github.com:o/other.git"],
    );
    run(
        other.path(),
        &["update-ref", "refs/remotes/origin/main", "main"],
    );
    let top = other.path().to_path_buf();
    let common = top.join(".git");

    // `session open` does not register anything.
    let id = post(&ctx, by_path(&top, &common, "main", "auto", false)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(
        result["message"],
        format!(
            "{} is not a registered repository. Run `serp session add` on it first",
            top.display()
        )
    );

    let id = post(&ctx, by_path(&top, &common, "main", "branch", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    let notes = result["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(
        notes[0]
            .as_str()
            .unwrap()
            .starts_with("Registered o/other: "),
        "{notes:?}"
    );
    // Registered now: no note the second time, and `session open` finds it.
    let id = post(&ctx, by_path(&top, &common, "main", "branch", true)).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["existed"], true);
    assert_eq!(result["notes"], json!([]));
    let id = post(&ctx, by_path(&top, &common, "main", "auto", false)).await;
    assert_eq!(finished(&ctx, id).await["state"], "done");
    // The repo is in the list now.
    let repos = ctx.service.store().list_repos().unwrap();
    assert!(repos.iter().any(|r| r.name == "other"));
    let _ = ctx.repo_id;
}

#[tokio::test]
async fn only_the_newest_20_finished_results_are_kept() {
    let ctx = ctx(true, None).await;
    let mut ids = Vec::new();
    for _ in 0..22 {
        let id = post(&ctx, by_id(ctx.session_id.0)).await;
        finished(&ctx, id).await;
        ids.push(id);
    }
    // The two oldest are dropped, the newest 20 are known.
    for (n, id) in ids.iter().enumerate() {
        let (status, value) = call(
            &ctx.router,
            "GET",
            &format!("/api/open-requests/{id}"),
            None,
            None,
        )
        .await;
        if n < 2 {
            assert_eq!(status, StatusCode::NOT_FOUND, "request {n}");
        } else {
            assert_eq!(status, StatusCode::OK, "request {n}");
            assert_eq!(value["state"], "done");
        }
    }
    let (status, _) = call(&ctx.router, "GET", "/api/open-requests/999999", None, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_malformed_or_oversized_request_is_refused_and_starts_nothing() {
    let ctx = ctx(true, None).await;
    for body in [
        json!({}),
        json!({ "target": "t" }),
        json!({ "target": "t", "spec": { "type": "id", "id": 1 } }),
        json!({ "target": "t", "spec": { "type": "nope" }, "create": true }),
        json!({ "target": "t", "spec": { "type": "id", "id": 1 }, "create": false, "extra": 1 }),
        json!({ "target": 1, "spec": { "type": "id", "id": 1 }, "create": false }),
    ] {
        let (status, _) = call(
            &ctx.router,
            "POST",
            "/api/open-requests",
            Some(body.clone()),
            None,
        )
        .await;
        assert!(status.is_client_error(), "{body}: {status}");
    }
    let mut long = by_id(ctx.session_id.0);
    long["target"] = json!("x".repeat(8 * 1024 + 1));
    let (status, _) = call(&ctx.router, "POST", "/api/open-requests", Some(long), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(open_calls(&ctx), 0);
    assert_eq!(
        open_state(&ctx).await,
        json!({ "opening": false, "opening_modes": [], "session_id": null, "seq": null, "mode": null, "develop_pr": null })
    );
    // Exactly 8 KiB is accepted.
    let mut exact = by_id(ctx.session_id.0);
    exact["target"] = json!("x".repeat(8 * 1024));
    let (status, _) = call(&ctx.router, "POST", "/api/open-requests", Some(exact), None).await;
    assert_eq!(status, StatusCode::ACCEPTED);
}

#[tokio::test]
async fn a_session_id_cannot_be_added() {
    let ctx = ctx(true, None).await;
    let mut body = by_id(ctx.session_id.0);
    body["create"] = json!(true);
    let id = post(&ctx, body).await;
    assert_eq!(
        finished(&ctx, id).await["message"],
        "a session id cannot be added"
    );
}

#[tokio::test]
async fn a_relative_path_in_the_body_is_refused_and_starts_nothing() {
    let ctx = ctx(true, None).await;
    let mut cwd = by_branch("feature", None, Path::new("relative"), true);
    cwd["cwd"] = json!("relative/dir");
    let mut worktree = by_branch("feature", None, &ctx.clone, true);
    worktree["worktree"] = json!({ "path": "rel" });
    let mut path = by_path(&ctx.clone, &ctx.clone.join(".git"), "feature", "auto", true);
    path["spec"]["toplevel"] = json!("rel");
    for body in [cwd, worktree, path] {
        let (status, value) = call(
            &ctx.router,
            "POST",
            "/api/open-requests",
            Some(body.clone()),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {value}");
    }
    assert_eq!(open_calls(&ctx), 0);
    assert_eq!(
        open_state(&ctx).await,
        json!({ "opening": false, "opening_modes": [], "session_id": null, "seq": null, "mode": null, "develop_pr": null })
    );
}

#[tokio::test]
async fn a_failure_after_a_success_leaves_the_session_and_seq() {
    let ctx = ctx(true, None).await;
    let ok = post(&ctx, by_id(ctx.session_id.0)).await;
    assert_eq!(finished(&ctx, ok).await["state"], "done");
    // GitHub does not know PR #4.
    let failing = post(&ctx, by_pr("#4", None, 4, &ctx.clone, true)).await;
    assert_eq!(finished(&ctx, failing).await["state"], "failed");
    assert_eq!(
        open_state(&ctx).await,
        json!({ "opening": false, "opening_modes": [], "session_id": ctx.session_id.0, "seq": ok, "mode": "review", "develop_pr": null })
    );
}

/// A router over `ctx`'s service that also reads the links sent to the
/// returned sender (`serpiff://open?url=...`, docs/design.md §37).
fn with_external_opens(
    ctx: &Ctx,
) -> (
    Router,
    tokio::sync::mpsc::UnboundedSender<String>,
    Arc<AtomicUsize>,
) {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let open_hook = Arc::new(AtomicUsize::new(0));
    let calls = Arc::clone(&open_hook);
    let open: OpenSessionHook = Arc::new(move || {
        calls.fetch_add(1, Ordering::SeqCst);
    });
    let errors: CliErrorsHook = Arc::new(|| {});
    let router = serpiff_server::app_with_external_opens(
        Arc::clone(&ctx.service),
        open,
        errors,
        (ctx.mock.url.clone(), "tok".to_string()),
        rx,
    );
    (router, tx, open_hook)
}

#[tokio::test]
async fn an_external_pr_link_creates_the_session_like_session_add_open() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_pull(3, false);
    let (router, tx, hook) = with_external_opens(&ctx);
    let before = ctx.service.store().list_sessions().unwrap().len();

    // Percent-encoded, with a path below the number: `target` is the `url`
    // value itself and the session is PR #3 of o/r.
    tx.send("serpiff://open?url=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3%2Ffiles".to_string())
        .unwrap();
    let mut seen = None;
    for _ in 0..1000 {
        let (_, value) = call(&router, "GET", "/api/open", None, None).await;
        if value["session_id"].is_i64() {
            seen = Some(value);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let seen = seen.expect("the link opened a session");
    let (status, result) = call(&router, "GET", "/api/open-requests/1", None, None).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["existed"], false);
    assert_eq!(result["session"]["id"], seen["session_id"]);
    assert_eq!(result["session"]["kind"]["number"], 3, "{result}");
    assert_eq!(
        ctx.service.store().list_sessions().unwrap().len(),
        before + 1
    );
    assert!(hook.load(Ordering::SeqCst) >= 2, "accepted and finished");

    // The same link again finds the session.
    tx.send("serpiff://open?url=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3".to_string())
        .unwrap();
    for _ in 0..1000 {
        let (status, result) = call(&router, "GET", "/api/open-requests/2", None, None).await;
        if status == StatusCode::OK && result["state"] != "running" {
            assert_eq!(result["state"], "done", "{result}");
            assert_eq!(result["existed"], true, "{result}");
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the second link did not end");
}

#[tokio::test]
async fn an_external_link_that_is_not_a_pr_is_queued_as_a_cli_error() {
    let ctx = ctx(true, None).await;
    let (router, tx, _hook) = with_external_opens(&ctx);
    let before = ctx.service.store().list_sessions().unwrap().len();

    let long = format!("serpiff://open?url={}", "x".repeat(10_000));
    for raw in [
        "serpiff://open?url=https%3A%2F%2Fgithub.example.com%2Fo%2Fr%2Fpull%2F3",
        long.as_str(),
    ] {
        tx.send(raw.to_string()).unwrap();
    }
    let mut errors = Vec::new();
    for _ in 0..1000 {
        let (_, value) = call(&router, "GET", "/api/cli-errors", None, None).await;
        errors.extend(value["errors"].as_array().cloned().unwrap_or_default());
        if errors.len() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(errors.len(), 2, "{errors:?}");
    assert_eq!(
        errors[0]["target"],
        "serpiff://open?url=https%3A%2F%2Fgithub.example.com%2Fo%2Fr%2Fpull%2F3"
    );
    assert_eq!(
        errors[0]["message"],
        "serpiff can only open GitHub pull request URLs"
    );
    assert_eq!(errors[1]["target"].as_str().unwrap().len(), 8 * 1024);
    // Nothing was opened.
    assert_eq!(ctx.service.store().list_sessions().unwrap().len(), before);
    let (_, open) = call(&router, "GET", "/api/open", None, None).await;
    assert_eq!(open["opening"], false);
    assert!(open["session_id"].is_null());
}

#[tokio::test]
async fn an_external_link_to_an_unregistered_repo_fails_with_a_dialog_and_registers_nothing() {
    let ctx = ctx(true, None).await;
    let (router, tx, _hook) = with_external_opens(&ctx);
    let repos = ctx.service.store().list_repos().unwrap().len();
    let sessions = ctx.service.store().list_sessions().unwrap().len();

    tx.send("serpiff://open?url=https%3A%2F%2Fgithub.com%2Fx%2Fy%2Fpull%2F9%2Ffiles".to_string())
        .unwrap();
    let mut result = Value::Null;
    for _ in 0..1000 {
        let (status, value) = call(&router, "GET", "/api/open-requests/1", None, None).await;
        if status == StatusCode::OK && value["state"] != "running" {
            result = value;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(result["state"], "failed", "{result}");
    let message = result["message"].as_str().unwrap().to_string();
    assert!(
        message.starts_with("repository `x/y` is not registered"),
        "{message}"
    );

    let (_, errors) = call(&router, "GET", "/api/cli-errors", None, None).await;
    let errors = errors["errors"].as_array().unwrap();
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!(errors[0]["target"], "https://github.com/x/y/pull/9/files");
    assert_eq!(errors[0]["message"], message);
    assert_eq!(ctx.service.store().list_repos().unwrap().len(), repos);
    assert_eq!(ctx.service.store().list_sessions().unwrap().len(), sessions);
}

/// Makes a Develop worktree (and its session) in the repo, the way the app
/// does (`POST /api/repos/{id}/develop`).
async fn develop_session(ctx: &Ctx, name: &str) -> i64 {
    let (status, body) = call(
        &ctx.router,
        "POST",
        &format!("/api/repos/{}/develop", ctx.repo_id.0),
        Some(json!({ "name": name, "branch": format!("noi/{name}") })),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["develop"], json!(true));
    body["id"].as_i64().expect("id")
}

fn with_mode(mut body: Value, mode: &str) -> Value {
    body["mode"] = json!(mode);
    body
}

#[tokio::test]
async fn mode_defaults_to_review_and_is_reported_by_get_open() {
    let ctx = ctx(true, None).await;
    let id = post(&ctx, by_id(ctx.session_id.0)).await;
    assert_eq!(finished(&ctx, id).await["state"], "done");
    assert_eq!(open_state(&ctx).await["mode"], "review");
    // Said out loud, `review` is the same.
    let id = post(&ctx, with_mode(by_id(ctx.session_id.0), "review")).await;
    assert_eq!(finished(&ctx, id).await["state"], "done");
    assert_eq!(open_state(&ctx).await["mode"], "review");
}

#[tokio::test]
async fn a_develop_open_of_a_develop_session_succeeds_with_the_mode() {
    let ctx = ctx(true, None).await;
    let develop = develop_session(&ctx, "fix-login").await;
    let id = post(&ctx, with_mode(by_id(develop), "develop")).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["session"]["id"], develop);
    assert_eq!(
        open_state(&ctx).await,
        json!({ "opening": false, "opening_modes": [], "session_id": develop, "seq": id, "mode": "develop", "develop_pr": null })
    );
    // A Review open of the same session goes back to review.
    let id = post(&ctx, by_id(develop)).await;
    assert_eq!(finished(&ctx, id).await["state"], "done");
    assert_eq!(open_state(&ctx).await["mode"], "review");
    // The target may be the branch too.
    let id = post(
        &ctx,
        with_mode(
            by_branch("noi/fix-login", None, &ctx.clone, false),
            "develop",
        ),
    )
    .await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(open_state(&ctx).await["mode"], "develop");
}

#[tokio::test]
async fn a_develop_open_of_a_session_outside_the_develop_list_fails_untouched() {
    let ctx = ctx(true, None).await;
    let info = |ctx: &Ctx| {
        let uri = format!("/api/sessions/{}", ctx.session_id.0);
        let router = ctx.router.clone();
        async move { call(&router, "GET", &uri, None, None).await.1 }
    };
    // The Review session has never been opened: no worktree is assigned yet.
    let before = info(&ctx).await;
    assert_eq!(before["worktree_path"], "", "{before}");
    let state_before = open_state(&ctx).await;

    let id = post(&ctx, with_mode(by_id(ctx.session_id.0), "develop")).await;
    let result = finished(&ctx, id).await;
    assert_eq!(result["state"], "failed", "{result}");
    assert_eq!(result["session"], Value::Null);
    let message = result["message"].as_str().unwrap().to_string();
    assert_eq!(
        message,
        "the session is not a Develop session: it is not in the Develop list"
    );
    assert_eq!(open_state(&ctx).await, state_before);
    assert_eq!(
        take_errors(&ctx).await,
        json!([{ "target": ctx.session_id.0.to_string(), "message": message }])
    );
    // Refusing did not count as using the session: no `last_opened_at`, and
    // no worktree assignment started (docs/design.md §42). Time for one to
    // start, were it going to.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let after = info(&ctx).await;
    assert_eq!(after["last_opened_at"], before["last_opened_at"], "{after}");
    assert_eq!(after["worktree_path"], "", "{after}");
    assert_eq!(
        after["worktree_status"], before["worktree_status"],
        "{after}"
    );
    assert_ne!(after["worktree_status"], "preparing", "{after}");
}

#[tokio::test]
async fn a_develop_open_with_create_is_a_400() {
    let ctx = ctx(true, None).await;
    let state_before = open_state(&ctx).await;
    let body = with_mode(by_branch("new-branch", None, &ctx.clone, true), "develop");
    let (status, value) = call(&ctx.router, "POST", "/api/open-requests", Some(body), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
    assert_eq!(open_calls(&ctx), 0);
    assert_eq!(open_state(&ctx).await, state_before);
    let (_, sessions) = call(&ctx.router, "GET", "/api/sessions", None, None).await;
    assert_eq!(sessions.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn an_unknown_mode_is_a_400() {
    let ctx = ctx(true, None).await;
    let state_before = open_state(&ctx).await;
    let (status, _) = call(
        &ctx.router,
        "POST",
        "/api/open-requests",
        Some(with_mode(by_id(ctx.session_id.0), "bogus")),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(open_calls(&ctx), 0);
    assert_eq!(open_state(&ctx).await, state_before);
}

// serpiff://open?url=...&mode=develop (docs/design.md §37 "Review と Develop の
// どちらで開くか"): a Develop open of a PR goes through the open-requests state.

/// Sends `link` and waits for the request numbered `id` to end.
async fn external_result(
    router: &Router,
    tx: &tokio::sync::mpsc::UnboundedSender<String>,
    link: &str,
    id: u64,
) -> Value {
    tx.send(link.to_string()).unwrap();
    for _ in 0..1000 {
        let (status, value) = call(
            router,
            "GET",
            &format!("/api/open-requests/{id}"),
            None,
            None,
        )
        .await;
        if status == StatusCode::OK && value["state"] != "running" {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("open request {id} did not end");
}

fn develop_link(number: u64) -> String {
    format!("serpiff://open?url=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F{number}&mode=develop")
}

async fn open_of(router: &Router) -> Value {
    let (status, value) = call(router, "GET", "/api/open", None, None).await;
    assert_eq!(status, StatusCode::OK);
    value
}

#[tokio::test]
async fn a_develop_link_opens_the_develop_session_of_the_prs_head_branch() {
    let ctx = ctx(true, None).await;
    let develop = develop_session(&ctx, "fix-login").await;
    let mut pull = Mock::pull(4);
    pull["head"]["ref"] = json!("noi/fix-login");
    // A closed PR is looked up too.
    pull["state"] = json!("closed");
    ctx.mock.set("/repos/o/r/pulls/4", 200, pull, false);
    let (router, tx, hook) = with_external_opens(&ctx);
    let sessions = ctx.service.store().list_sessions().unwrap().len();

    let result = external_result(&router, &tx, &develop_link(4), 1).await;
    assert_eq!(result["state"], "done", "{result}");
    assert_eq!(result["session"]["id"], develop, "{result}");
    assert_eq!(result["existed"], true);
    let open = open_of(&router).await;
    assert_eq!(open["session_id"], develop);
    assert_eq!(open["seq"], 1);
    assert_eq!(open["mode"], "develop");
    assert!(open["develop_pr"].is_null(), "{open}");
    assert_eq!(open["opening"], false);
    assert!(hook.load(Ordering::SeqCst) >= 2);
    assert_eq!(ctx.service.store().list_sessions().unwrap().len(), sessions);
}

#[tokio::test]
async fn a_develop_link_without_a_develop_session_leaves_the_dialog_to_the_window() {
    let ctx = ctx(true, None).await;
    // A Review (branch, not develop) session on the head branch does not count.
    let mut pull = Mock::pull(4);
    pull["head"]["ref"] = json!("feature");
    ctx.mock.set("/repos/o/r/pulls/4", 200, pull, false);
    ctx.mock.set_pull(3, false);
    let (router, tx, _hook) = with_external_opens(&ctx);
    let sessions = ctx.service.store().list_sessions().unwrap().len();

    for (n, id) in [(4, 1), (3, 2)] {
        let result = external_result(&router, &tx, &develop_link(n), id).await;
        assert_eq!(result["state"], "done", "{result}");
        assert!(result["session"].is_null(), "{result}");
        let open = open_of(&router).await;
        assert!(open["session_id"].is_null(), "{open}");
        assert_eq!(open["seq"], id);
        assert_eq!(open["mode"], "develop");
        assert_eq!(
            open["develop_pr"],
            json!({ "repo_id": ctx.repo_id.0, "number": n })
        );
    }
    assert_eq!(ctx.service.store().list_sessions().unwrap().len(), sessions);
    assert_eq!(take_errors_of(&router).await, json!([]));

    // A later Review link replaces it.
    ctx.mock.set_pull(2, false);
    let result = external_result(
        &router,
        &tx,
        "serpiff://open?url=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F2",
        3,
    )
    .await;
    assert_eq!(result["state"], "done", "{result}");
    let open = open_of(&router).await;
    assert_eq!(open["mode"], "review");
    assert!(open["develop_pr"].is_null(), "{open}");
    assert!(open["session_id"].is_i64());
}

async fn take_errors_of(router: &Router) -> Value {
    let (_, value) = call(router, "GET", "/api/cli-errors", None, None).await;
    value["errors"].clone()
}

#[tokio::test]
async fn a_develop_link_of_a_fork_or_an_unreadable_pr_leaves_the_dialog_to_the_window() {
    let ctx = ctx(true, None).await;
    develop_session(&ctx, "topic").await;
    // A fork's PR whose head branch has the name of a Develop session.
    let mut fork = fork_pull(&"a".repeat(40));
    fork["head"]["ref"] = json!("noi/topic");
    ctx.mock.set("/repos/o/r/pulls/5", 200, fork, false);
    // PR 6: GitHub says 404; PR 7: an error.
    ctx.mock.set(
        "/repos/o/r/pulls/7",
        500,
        json!({ "message": "boom" }),
        false,
    );
    let (router, tx, _hook) = with_external_opens(&ctx);

    for (n, id) in [(5, 1), (6, 2), (7, 3)] {
        let result = external_result(&router, &tx, &develop_link(n), id).await;
        assert_eq!(result["state"], "done", "{n}: {result}");
        assert!(result["session"].is_null(), "{n}: {result}");
        let open = open_of(&router).await;
        assert_eq!(open["develop_pr"]["number"], n, "{open}");
        assert!(open["session_id"].is_null());
    }
    assert_eq!(take_errors_of(&router).await, json!([]));
}

#[tokio::test]
async fn a_develop_link_counts_as_opening_while_the_pr_is_read() {
    let ctx = ctx(true, None).await;
    ctx.mock.set_pull(3, true);
    let (router, tx, _hook) = with_external_opens(&ctx);
    tx.send(develop_link(3)).unwrap();
    for _ in 0..1000 {
        if open_of(&router).await["opening"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let running = open_of(&router).await;
    assert_eq!(running["opening"], true);
    // The Chrome extension's D is a Develop request (docs/design.md §89).
    assert_eq!(running["opening_modes"], json!(["develop"]));
    ctx.mock.release(1);
    for _ in 0..1000 {
        if open_of(&router).await["opening"] == false {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let open = open_of(&router).await;
    assert_eq!(open["opening"], false);
    assert_eq!(open["opening_modes"], json!([]));
    assert_eq!(open["develop_pr"]["number"], 3);
}

#[tokio::test]
async fn a_develop_link_to_an_unregistered_repo_fails_like_the_review_one() {
    let ctx = ctx(true, None).await;
    let (router, tx, _hook) = with_external_opens(&ctx);
    let repos = ctx.service.store().list_repos().unwrap().len();
    let result = external_result(
        &router,
        &tx,
        "serpiff://open?url=https%3A%2F%2Fgithub.com%2Fx%2Fy%2Fpull%2F9%2Ffiles&mode=develop",
        1,
    )
    .await;
    assert_eq!(result["state"], "failed", "{result}");
    let message = result["message"].as_str().unwrap().to_string();
    assert!(
        message.starts_with("repository `x/y` is not registered"),
        "{message}"
    );
    let errors = take_errors_of(&router).await;
    assert_eq!(errors.as_array().unwrap().len(), 1, "{errors}");
    assert_eq!(errors[0]["target"], "https://github.com/x/y/pull/9/files");
    assert_eq!(errors[0]["message"], message);
    assert_eq!(ctx.service.store().list_repos().unwrap().len(), repos);
    let open = open_of(&router).await;
    assert!(open["develop_pr"].is_null() && open["seq"].is_null());
}

#[tokio::test]
async fn a_link_with_a_bad_mode_is_queued_as_a_cli_error_and_opens_nothing() {
    let ctx = ctx(true, None).await;
    let (router, tx, hook) = with_external_opens(&ctx);
    let url = "https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F3";
    for raw in [
        format!("serpiff://open?url={url}&mode=other"),
        format!("serpiff://open?url={url}&mode=review&mode=develop"),
    ] {
        tx.send(raw).unwrap();
    }
    let mut errors = Vec::new();
    for _ in 0..1000 {
        errors.extend(
            take_errors_of(&router)
                .await
                .as_array()
                .cloned()
                .unwrap_or_default(),
        );
        if errors.len() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(errors.len(), 2, "{errors:?}");
    for error in &errors {
        assert_eq!(
            error["message"],
            "serpiff://open accepts mode=review or mode=develop"
        );
    }
    assert_eq!(
        errors[0]["target"],
        format!("serpiff://open?url={url}&mode=other")
    );
    assert_eq!(hook.load(Ordering::SeqCst), 0);
    let open = open_of(&router).await;
    assert_eq!(open["opening"], false);
    assert!(open["seq"].is_null());
}

#[tokio::test]
async fn get_open_has_develop_pr_null_until_a_dialog_open_succeeds() {
    let ctx = ctx(true, None).await;
    let open = open_state(&ctx).await;
    assert!(open["develop_pr"].is_null(), "{open}");
    assert!(open.as_object().unwrap().contains_key("develop_pr"));
}
