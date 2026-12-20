//! The per-repository setup script (docs/design.md §39, Issue #416): the
//! settings route, the run when a managed worktree is given to a session (or
//! its directory is made again; output, exit code, timeout, cancel, log
//! limit), `Run again`, stopping with the session, the `lsp/*` 503 while it
//! runs, and which worktree changes run it.

#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::{SessionService, WorktreeRecreationHook};
use serpiff_core::store::SessionRecord;
use serpiff_core::store::{SessionId, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::setup_script::SetupHub;

const WAIT: Duration = Duration::from_secs(30);

struct Ctx {
    service: Arc<SessionService>,
    router: Router,
    hub: Arc<SetupHub>,
    repo_dir: TempDir,
    worktrees_dir: TempDir,
    /// A scratch directory for the scripts' side effects.
    scratch: TempDir,
}

fn build_ctx(timeout: Duration) -> Ctx {
    let (repo_dir, _repo) = init_repo();
    let d = repo_dir.path();
    write_file(d, "go.mod", "module example.com/fixture\n\ngo 1.21\n");
    write_file(d, "main.go", "package fixture\n\nfunc Greet() {}\n");
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(
        d,
        "main.go",
        "package fixture\n\nfunc Greet(loud bool) {}\n",
    );
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);

    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let w = worktrees_dir.path();
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: w.to_path_buf(),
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
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config,
    ));
    let (router, hub) = serpiff_server::app_with_setup_timeout(Arc::clone(&service), timeout);
    Ctx {
        service,
        router,
        hub,
        repo_dir,
        worktrees_dir,
        scratch: TempDir::new().expect("scratch"),
    }
}

async fn send(ctx: &Ctx, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    send_with(ctx, method, uri, body, &[]).await
}

/// `POST .../setup/run` with the header it requires (docs/design.md §3, §39).
async fn run_setup(ctx: &Ctx, uri: &str) -> (StatusCode, Value) {
    send_with(ctx, "POST", uri, None, &[("x-serpiff-setup", "1")]).await
}

async fn send_with(
    ctx: &Ctx,
    method: &str,
    uri: &str,
    body: Option<Value>,
    headers: &[(&str, &str)],
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let body = match body {
        Some(body) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = ctx
        .router
        .clone()
        .oneshot(builder.body(body).expect("request"))
        .await
        .expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("body");
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

impl Ctx {
    fn log_file(&self, id: i64) -> PathBuf {
        self.worktrees_dir
            .path()
            .join("setup-logs")
            .join(format!("{id}.log"))
    }

    fn scratch_file(&self, name: &str) -> PathBuf {
        self.scratch.path().join(name)
    }

    async fn register(&self) -> i64 {
        let (status, repo) = send(
            self,
            "POST",
            "/api/repos",
            Some(json!({ "path": self.repo_dir.path().to_str().expect("utf8") })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{repo:?}");
        repo["id"].as_i64().expect("repo id")
    }

    async fn set_script(&self, repo: i64, script: Option<&str>) {
        let (status, body) = send(
            self,
            "PATCH",
            &format!("/api/repos/{repo}"),
            Some(json!({ "setup_script": script })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
    }

    /// `POST /api/sessions` for the `feature` branch (a managed worktree),
    /// then opens it and waits for the worktree to be assigned (docs/design.md
    /// §42); returns the session as that last reported it. The repository's
    /// script starts with the assignment, like for a worktree made again.
    async fn create(&self, repo: i64) -> Value {
        let session = self.create_unopened(repo).await;
        let id = session["id"].as_i64().unwrap();
        let started = Instant::now();
        loop {
            let (_, info) = send(self, "GET", &format!("/api/sessions/{id}?open=1"), None).await;
            if info["worktree_status"] != "preparing" && info["worktree_status"] != "unassigned" {
                return info;
            }
            assert!(started.elapsed() < WAIT, "never assigned: {info:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// `POST /api/sessions` only: the session has no worktree yet.
    async fn create_unopened(&self, repo: i64) -> Value {
        let (status, session) = send(
            self,
            "POST",
            "/api/sessions",
            Some(json!({
                "repo_id": repo,
                "kind": { "type": "local_branch", "name": "feature" },
                "base_ref": "main",
            })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{session:?}");
        session
    }

    /// The session's stored record (`GET /api/sessions`), which does not
    /// open it, so it does not start the assignment of its worktree.
    async fn info_without_opening(&self, id: i64) -> Value {
        let (status, list) = send(self, "GET", "/api/sessions", None).await;
        assert_eq!(status, StatusCode::OK, "{list:?}");
        list.as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .cloned()
            .expect("listed")
    }

    async fn info(&self, id: i64) -> Value {
        let (status, info) = send(self, "GET", &format!("/api/sessions/{id}"), None).await;
        assert_eq!(status, StatusCode::OK, "{info:?}");
        info
    }

    /// Waits until the session's setup status is `status`; returns `setup`.
    async fn wait_for_status(&self, id: i64, status: &str) -> Value {
        let started = Instant::now();
        loop {
            let setup = self.info(id).await["setup"].clone();
            if setup["status"] == status {
                return setup;
            }
            assert!(
                started.elapsed() < WAIT,
                "setup never became {status}: {setup:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn log(&self, id: i64) -> Value {
        let (status, body) =
            send(self, "GET", &format!("/api/sessions/{id}/setup/log"), None).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        body
    }
}

fn pid_alive(pid: &str) -> bool {
    std::process::Command::new("kill")
        .args(["-0", pid.trim()])
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

async fn wait_until_dead(pid: &str) {
    let started = Instant::now();
    while pid_alive(pid) {
        assert!(started.elapsed() < WAIT, "process {pid} is still alive");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_for_file(path: &Path) -> String {
    let started = Instant::now();
    loop {
        if let Ok(text) = std::fs::read_to_string(path)
            && !text.is_empty()
        {
            return text;
        }
        assert!(
            started.elapsed() < WAIT,
            "{} never appeared",
            path.display()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// -- PATCH /api/repos/{id} ---------------------------------------------------

#[tokio::test]
async fn patch_sets_and_clears_the_script() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let uri = format!("/api/repos/{repo}");

    let (_, listed) = send(&ctx, "GET", "/api/repos", None).await;
    assert_eq!(listed[0]["setup_script"], Value::Null, "{listed:?}");

    let (status, body) = send(
        &ctx,
        "PATCH",
        &uri,
        Some(json!({ "setup_script": "make setup\ncp .env.example .env\n" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    // The repo as the listing returns it.
    assert_eq!(body["setup_script"], "make setup\ncp .env.example .env\n");
    assert_eq!(body["id"], repo);
    assert!(body["effective_worktree_root"].is_string(), "{body:?}");
    let (_, listed) = send(&ctx, "GET", "/api/repos", None).await;
    assert_eq!(
        listed[0]["setup_script"],
        "make setup\ncp .env.example .env\n"
    );

    // A body without the field changes nothing.
    let (status, body) = send(&ctx, "PATCH", &uri, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["setup_script"], "make setup\ncp .env.example .env\n");

    // null, an empty string and a blank one all mean "no script".
    for none in [json!(null), json!(""), json!("  \n")] {
        ctx.set_script(repo, Some("x")).await;
        let (status, body) = send(&ctx, "PATCH", &uri, Some(json!({ "setup_script": none }))).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["setup_script"], Value::Null, "{none:?}");
    }

    let (status, _) = send(
        &ctx,
        "PATCH",
        "/api/repos/999",
        Some(json!({ "setup_script": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// -- running -----------------------------------------------------------------

#[tokio::test]
async fn a_session_without_a_script_runs_nothing() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let session = ctx.create(repo).await;
    assert_eq!(session["setup"], Value::Null, "{session:?}");
    let id = session["id"].as_i64().unwrap();
    assert!(!ctx.log_file(id).exists());
    let body = ctx.log(id).await;
    assert_eq!(body["setup"], Value::Null);
    assert_eq!(body["log"], "");
    assert_eq!(body["truncated"], false);
}

#[tokio::test]
async fn a_new_session_runs_the_script_in_its_worktree_without_waiting_for_it() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let proof = ctx.scratch_file("proof");
    let go = ctx.scratch_file("go");
    ctx.set_script(
        repo,
        Some(&format!(
            "while [ ! -e {go} ]; do sleep 0.02; done\n\
             echo out-1\n\
             echo err-1 >&2\n\
             [ \"$(pwd -P)\" = \"$(cd \"$SERPIFF_WORKTREE_PATH\" && pwd -P)\" ] && echo cwd-ok\n\
             echo \"repo=$SERPIFF_REPO_PATH prompt=$GIT_TERMINAL_PROMPT\"\n\
             test -f main.go && echo has-main-go\n\
             cat > {proof:?}\n",
            go = go.display(),
            proof = proof.display(),
        )),
    )
    .await;

    // The script waits for a file only the test makes: opening the session
    // did not wait for it, and it runs from the assignment on.
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    ctx.wait_for_status(id, "running").await;
    assert!(ctx.hub.is_running(SessionId(id)));
    std::fs::write(&go, "go").unwrap();

    let setup = ctx.wait_for_status(id, "succeeded").await;
    assert_eq!(setup["exit_code"], 0);
    assert_eq!(setup["reason"], Value::Null);
    assert!(setup["finished_at"].is_string(), "{setup:?}");
    assert!(!ctx.hub.is_running(SessionId(id)));
    // stdin is null: `cat` saw an end of file at once.
    assert!(proof.exists());

    let body = ctx.log(id).await;
    let log = body["log"].as_str().unwrap();
    assert!(log.contains("out-1"), "{log:?}");
    assert!(log.contains("err-1"), "{log:?}");
    assert!(log.contains("cwd-ok"), "{log:?}");
    assert!(log.contains("has-main-go"), "{log:?}");
    assert!(log.contains("prompt=0"), "{log:?}");
    // The clone as the repository is registered: canonical.
    let repo_path = std::fs::canonicalize(ctx.repo_dir.path()).unwrap();
    assert!(
        log.contains(&format!("repo={}", repo_path.display())),
        "{log:?}"
    );
    assert_eq!(body["setup"]["status"], "succeeded");
    assert_eq!(body["truncated"], false);
    assert!(ctx.log_file(id).exists());
}

#[tokio::test]
async fn stdout_and_stderr_are_in_the_order_they_arrived() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(
        repo,
        Some("echo one; sleep 0.3; echo two >&2; sleep 0.3; echo three"),
    )
    .await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    ctx.wait_for_status(id, "succeeded").await;
    assert_eq!(ctx.log(id).await["log"], "one\ntwo\nthree\n");
}

#[tokio::test]
async fn a_failing_script_stores_its_exit_code() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(repo, Some("echo about to fail\nexit 7"))
        .await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    let setup = ctx.wait_for_status(id, "failed").await;
    assert_eq!(setup["exit_code"], 7);
    assert_eq!(setup["reason"], Value::Null);
    assert!(setup["finished_at"].is_string());
    assert!(
        ctx.log(id).await["log"]
            .as_str()
            .unwrap()
            .contains("about to fail")
    );
}

#[tokio::test]
async fn a_script_that_runs_too_long_is_killed_with_its_children() {
    let ctx = build_ctx(Duration::from_secs(2));
    let repo = ctx.register().await;
    let pids = ctx.scratch_file("pids");
    ctx.set_script(
        repo,
        Some(&format!(
            "sleep 600 &\necho \"$$ $!\" > {pids}\nwait",
            pids = pids.display()
        )),
    )
    .await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    let written = wait_for_file(&pids).await;
    let setup = ctx.wait_for_status(id, "failed").await;
    assert_eq!(setup["reason"], "timeout", "{setup:?}");
    assert_eq!(setup["exit_code"], Value::Null);
    for pid in written.split_whitespace() {
        wait_until_dead(pid).await;
    }
}

#[tokio::test]
async fn cancel_kills_the_process_tree_and_ends_canceled() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let pids = ctx.scratch_file("pids");
    ctx.set_script(
        repo,
        Some(&format!(
            "sleep 600 &\necho \"$$ $!\" > {pids}\nwait",
            pids = pids.display()
        )),
    )
    .await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    let written = wait_for_file(&pids).await;

    let (status, body) = send(
        &ctx,
        "POST",
        &format!("/api/sessions/{id}/setup/cancel"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["setup"]["status"], "canceled", "{body:?}");
    assert_eq!(body["setup"]["exit_code"], Value::Null);
    assert_eq!(body["setup"]["reason"], Value::Null);
    for pid in written.split_whitespace() {
        wait_until_dead(pid).await;
    }
    assert!(!ctx.hub.is_running(SessionId(id)));

    // Canceling again, with nothing running, changes nothing.
    let (status, body) = send(
        &ctx,
        "POST",
        &format!("/api/sessions/{id}/setup/cancel"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["setup"]["status"], "canceled");
    let (status, _) = send(&ctx, "POST", "/api/sessions/999/setup/cancel", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_log_stops_at_one_mebibyte_with_a_note_and_the_route_returns_the_tail() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    // 3 MB on stdout, then a line on stderr that must be discarded too.
    ctx.set_script(
        repo,
        Some("head -c 3000000 /dev/zero | tr '\\0' x\necho late-line >&2"),
    )
    .await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    ctx.wait_for_status(id, "succeeded").await;

    let size = std::fs::metadata(ctx.log_file(id)).unwrap().len();
    assert!(
        (1024 * 1024..1024 * 1024 + 200).contains(&size),
        "the file is {size} bytes"
    );
    let body = ctx.log(id).await;
    let log = body["log"].as_str().unwrap();
    assert_eq!(body["truncated"], true);
    assert!(log.len() <= 256 * 1024, "{} bytes", log.len());
    assert!(log.len() > 255 * 1024);
    assert!(
        log.ends_with("the rest of the output was discarded.\n"),
        "{:?}",
        &log[log.len() - 100..]
    );
    assert!(!log.contains("late-line"));
}

#[tokio::test]
async fn run_again_replaces_the_log_and_is_refused_while_running_or_when_it_cannot_run() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let go = ctx.scratch_file("go");

    // Without a script: 400.
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let run_uri = format!("/api/sessions/{id}/setup/run");
    let (status, body) = run_setup(&ctx, &run_uri).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");

    // A script that waits for a file: a second run is 409.
    ctx.set_script(
        repo,
        Some(&format!(
            "echo first-run\nwhile [ ! -e {go} ]; do sleep 0.05; done",
            go = go.display()
        )),
    )
    .await;
    let (status, body) = run_setup(&ctx, &run_uri).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body:?}");
    assert_eq!(body["setup"]["status"], "running");
    assert_eq!(
        ctx.info(id).await["setup"]["status"],
        "running",
        "the state is stored at once"
    );
    let (status, body) = run_setup(&ctx, &run_uri).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    std::fs::write(&go, "go").unwrap();
    ctx.wait_for_status(id, "succeeded").await;
    assert!(
        ctx.log(id).await["log"]
            .as_str()
            .unwrap()
            .contains("first-run")
    );

    // Another script, run again: the log is the new run's alone.
    ctx.set_script(repo, Some("echo second-run")).await;
    let (status, body) = run_setup(&ctx, &run_uri).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body:?}");
    // The old log is gone by the time the new run is reported.
    assert!(
        !ctx.log(id).await["log"]
            .as_str()
            .unwrap()
            .contains("first-run")
    );
    let started = Instant::now();
    let log = loop {
        let body = ctx.log(id).await;
        if body["setup"]["status"] == "succeeded" {
            break body["log"].as_str().unwrap().to_string();
        }
        assert!(started.elapsed() < WAIT);
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(log, "second-run\n");

    let (status, _) = run_setup(&ctx, "/api/sessions/999/setup/run").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn an_external_worktree_is_not_run_and_run_is_400() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let marker = ctx.scratch_file("ran");
    ctx.set_script(repo, Some(&format!("echo x > {}", marker.display())))
        .await;
    let external = TempDir::new().unwrap();
    let path = external.path().join("wt");
    run(
        ctx.repo_dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            "--detach",
            path.to_str().unwrap(),
            "feature",
        ],
    );
    let (status, session) = send(
        &ctx,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo,
            "kind": { "type": "local_branch", "name": "feature" },
            "base_ref": "main",
            "external_worktree": path,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session:?}");
    assert_eq!(session["worktree_mode"], "external");
    assert_eq!(session["setup"], Value::Null);
    let id = session["id"].as_i64().unwrap();
    let (status, body) = run_setup(&ctx, &format!("/api/sessions/{id}/setup/run")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!marker.exists());
}

// -- stopping ------------------------------------------------------------------

#[tokio::test]
async fn deleting_the_session_stops_the_script_and_removes_its_log() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let pids = ctx.scratch_file("pids");
    ctx.set_script(
        repo,
        Some(&format!(
            "echo started\nsleep 600 &\necho \"$$ $!\" > {pids}\nwait",
            pids = pids.display()
        )),
    )
    .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    let written = wait_for_file(&pids).await;
    assert!(ctx.log_file(id).exists());

    let (status, _) = send(&ctx, "DELETE", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for pid in written.split_whitespace() {
        wait_until_dead(pid).await;
    }
    assert!(!ctx.hub.is_running(SessionId(id)));
    // The slot (and its directory) goes back to the pool.
    assert!(worktree.exists());
    assert!(!ctx.log_file(id).exists());
}

#[tokio::test]
async fn stopping_every_run_at_shutdown_ends_them_failed_as_interrupted() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let pids = ctx.scratch_file("pids");
    ctx.set_script(
        repo,
        Some(&format!(
            "sleep 600 &\necho \"$$ $!\" > {pids}\nwait",
            pids = pids.display()
        )),
    )
    .await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    let written = wait_for_file(&pids).await;
    ctx.hub.stop_all().await;
    for pid in written.split_whitespace() {
        wait_until_dead(pid).await;
    }
    let setup = ctx.info(id).await["setup"].clone();
    assert_eq!(setup["status"], "failed", "{setup:?}");
    assert_eq!(setup["reason"], "interrupted");
    assert_eq!(setup["exit_code"], Value::Null);
}

// -- when the script runs ------------------------------------------------------

#[tokio::test]
async fn a_worktree_made_again_runs_the_script_but_a_push_follow_does_not() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    ctx.set_script(repo, Some(&format!("echo run >> {}", runs.display())))
        .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    ctx.wait_for_status(id, "succeeded").await;
    let count = || {
        std::fs::read_to_string(&runs)
            .map(|text| text.lines().count())
            .unwrap_or(0)
    };
    assert_eq!(count(), 1);

    // A push: the head moves and the existing worktree is checked out to it.
    let d = ctx.repo_dir.path();
    run(d, &["checkout", "-q", "feature"]);
    write_file(d, "more.txt", "more\n");
    commit_all(d, "push");
    run(d, &["checkout", "-q", "main"]);
    let (status, outcome) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK, "{outcome:?}");
    assert_eq!(outcome["type"], "updated");
    assert!(worktree.join("more.txt").exists());
    // And a manual refresh with nothing new.
    let (status, outcome) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK, "{outcome:?}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        count(),
        1,
        "a push-follow or a refresh must not run the script"
    );
    assert_eq!(ctx.info(id).await["setup"]["status"], "succeeded");

    // The directory removed by hand: the next refresh makes it again, and runs it.
    std::fs::remove_dir_all(&worktree).unwrap();
    let (status, outcome) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK, "{outcome:?}");
    assert!(worktree.exists());
    let started = Instant::now();
    while count() < 2 {
        assert!(started.elapsed() < WAIT, "the script did not run again");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    ctx.wait_for_status(id, "succeeded").await;
    assert_eq!(count(), 2);
}

#[tokio::test]
async fn a_script_set_after_the_session_exists_is_not_run_by_itself() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    let marker = ctx.scratch_file("ran");
    ctx.set_script(repo, Some(&format!("echo x > {}", marker.display())))
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!marker.exists());
    assert_eq!(ctx.info(id).await["setup"], Value::Null);
}

// -- language servers ------------------------------------------------------------

#[tokio::test]
async fn lsp_requests_are_503_preparing_setup_while_the_script_runs() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let marker = ctx.scratch_file("started");
    ctx.set_script(
        repo,
        Some(&format!("echo x > {}\nsleep 600", marker.display())),
    )
    .await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    wait_for_file(&marker).await;

    let (status, body) = send(
        &ctx,
        "GET",
        &format!("/api/sessions/{id}/lsp/hover?path=main.go&line=2&character=5"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["state"], "starting", "{body:?}");
    assert_eq!(body["preparing"], "setup", "{body:?}");
    assert!(body["reason"].is_string());

    let (status, body) = send(
        &ctx,
        "POST",
        &format!("/api/sessions/{id}/lsp/go/retry"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["preparing"], "setup", "{body:?}");

    // Canceled: the request is not held back by the setup any more.
    send(
        &ctx,
        "POST",
        &format!("/api/sessions/{id}/setup/cancel"),
        None,
    )
    .await;
    let (_, body) = send(
        &ctx,
        "GET",
        &format!("/api/sessions/{id}/lsp/hover?path=main.go&line=2&character=5"),
        None,
    )
    .await;
    assert!(body.get("preparing").is_none(), "{body:?}");
}

// -- ordering with deletion, relocation and refresh ---------------------------

/// docs/design.md §42: a session that has no worktree yet (it was never
/// opened) has nothing to run the script in: 409, and the script does not run.
#[tokio::test]
async fn a_run_for_a_session_without_a_worktree_is_a_409_with_a_code() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(repo, Some("echo ran")).await;
    let id = ctx.create_unopened(repo).await["id"].as_i64().unwrap();
    assert_eq!(ctx.info_without_opening(id).await["setup"], Value::Null);

    let (status, body) = run_setup(&ctx, &format!("/api/sessions/{id}/setup/run")).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "worktree_unassigned", "{body:?}");
    assert!(!ctx.hub.is_running(SessionId(id)));
}

/// docs/design.md §42: while the worktree is being assigned the `Run` is a
/// 409 `worktree_preparing`.
#[tokio::test]
async fn a_run_while_the_worktree_is_being_assigned_is_a_409_preparing() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(repo, Some("echo ran")).await;
    let id = ctx.create_unopened(repo).await["id"].as_i64().unwrap();
    // The mark an assignment under way holds.
    assert!(ctx.service.begin_managed_assignment(SessionId(id)).unwrap());

    let (status, body) = run_setup(&ctx, &format!("/api/sessions/{id}/setup/run")).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "worktree_preparing", "{body:?}");
}

/// docs/design.md §42: a run stopped because its worktree goes to another
/// session ends `canceled` (nobody's fault), with a line in the log saying so.
#[tokio::test]
async fn a_run_stopped_by_a_released_worktree_ends_canceled_with_a_note() {
    use serpiff_server::setup_script::StopKind;
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(repo, Some("echo started; sleep 600")).await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    ctx.wait_for_status(id, "running").await;

    assert!(ctx.hub.stop(SessionId(id), StopKind::Release).await);
    let setup = ctx.wait_for_status(id, "canceled").await;
    assert_eq!(setup["reason"], Value::Null, "{setup:?}");
    let log = ctx.log(id).await["log"].as_str().unwrap().to_string();
    assert!(
        log.contains("the worktree was given to another session"),
        "{log:?}"
    );
}

#[tokio::test]
async fn a_closed_session_refuses_a_new_run_until_it_is_allowed_again() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let runs = ctx.scratch_file("runs");
    ctx.set_script(repo, Some(&format!("echo run >> {}", runs.display())))
        .await;
    let run_uri = format!("/api/sessions/{id}/setup/run");

    // Deletion or relocation is stopping the session: nothing starts in it,
    // neither a `Run again` nor a worktree made again by a refresh.
    ctx.hub.stop_session(SessionId(id)).await;
    let (status, body) = run_setup(&ctx, &run_uri).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    std::fs::remove_dir_all(session["worktree_path"].as_str().unwrap()).unwrap();
    let (status, _) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!runs.exists());
    assert_eq!(ctx.info(id).await["setup"], Value::Null);

    ctx.hub.allow_session(SessionId(id));
    let (status, body) = run_setup(&ctx, &run_uri).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body:?}");
    ctx.wait_for_status(id, "succeeded").await;
}

#[tokio::test]
async fn a_run_in_a_missing_worktree_is_refused() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    ctx.set_script(repo, Some("true")).await;
    std::fs::remove_dir_all(session["worktree_path"].as_str().unwrap()).unwrap();
    let (status, body) = run_setup(&ctx, &format!("/api/sessions/{id}/setup/run")).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert!(body["error"].as_str().unwrap().contains("worktree"));
}

#[tokio::test]
async fn a_client_that_goes_away_while_a_run_starts_leaves_nothing_stuck() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    ctx.set_script(repo, Some("echo hi")).await;
    for delay_us in [0u64, 100, 300, 600, 1000, 2000, 4000] {
        let router = ctx.router.clone();
        let request = Request::builder()
            .method("POST")
            .uri(format!("/api/sessions/{id}/setup/run"))
            .header("x-serpiff-setup", "1")
            .body(Body::empty())
            .unwrap();
        let call = tokio::spawn(async move { router.oneshot(request).await });
        tokio::time::sleep(Duration::from_micros(delay_us)).await;
        call.abort();
        // Whatever point it was dropped at, the run (if it began) ends and
        // leaves the hub, and the row is not left `running`.
        let started = Instant::now();
        while ctx.hub.is_running(SessionId(id))
            || ctx.info(id).await["setup"]["status"] == "running"
        {
            assert!(
                started.elapsed() < WAIT,
                "stuck after a drop at {delay_us}us"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test]
async fn a_push_and_a_missing_directory_together_run_the_script_once() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    ctx.set_script(repo, Some(&format!("echo run >> {}", runs.display())))
        .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    ctx.wait_for_status(id, "succeeded").await;

    let d = ctx.repo_dir.path();
    std::fs::remove_dir_all(&worktree).unwrap();
    run(d, &["checkout", "-q", "feature"]);
    write_file(d, "more.txt", "more\n");
    commit_all(d, "push");
    run(d, &["checkout", "-q", "main"]);
    let (status, outcome) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK, "{outcome:?}");
    assert_eq!(outcome["type"], "updated");
    assert!(worktree.join("more.txt").exists());

    let started = Instant::now();
    while std::fs::read_to_string(&runs).map_or(0, |t| t.lines().count()) < 2 {
        assert!(started.elapsed() < WAIT, "the script did not run again");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    ctx.wait_for_status(id, "succeeded").await;
    // The next push, with the directory there, does not run it.
    run(d, &["checkout", "-q", "feature"]);
    write_file(d, "more2.txt", "more\n");
    commit_all(d, "push 2");
    run(d, &["checkout", "-q", "main"]);
    send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(std::fs::read_to_string(&runs).unwrap().lines().count(), 2);
}

#[tokio::test]
async fn a_worktree_made_again_cancels_a_run_still_going_and_sets_up_the_new_one() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    // The first run never ends by itself; the second one prints.
    ctx.set_script(
        repo,
        Some(&format!(
            "if [ -e {runs} ]; then echo second >> {runs}; else echo first >> {runs}; sleep 600; fi",
            runs = runs.display()
        )),
    )
    .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    wait_for_file(&runs).await;

    std::fs::remove_dir_all(&worktree).unwrap();
    let (status, _) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK);
    let setup = ctx.wait_for_status(id, "succeeded").await;
    assert_eq!(setup["exit_code"], 0);
    assert_eq!(std::fs::read_to_string(&runs).unwrap(), "first\nsecond\n");
}

#[tokio::test]
async fn relocating_the_clone_sets_up_the_worktree_that_is_put_back() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    ctx.set_script(repo, Some(&format!("echo run >> {}", runs.display())))
        .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    ctx.wait_for_status(id, "succeeded").await;

    let fresh_dir = TempDir::new().unwrap();
    let fresh = fresh_dir.path().join("fresh");
    run(
        fresh_dir.path(),
        &[
            "clone",
            "-q",
            ctx.repo_dir.path().to_str().unwrap(),
            "fresh",
        ],
    );
    run(&fresh, &["branch", "feature", "origin/feature"]);
    run(
        &fresh,
        &["remote", "set-url", "origin", "git@github.com:o/r.git"],
    );
    let gone = TempDir::new().unwrap();
    std::fs::rename(ctx.repo_dir.path(), gone.path().join("moved")).unwrap();

    let (status, body) = send(
        &ctx,
        "POST",
        &format!("/api/repos/{repo}/relocate"),
        Some(json!({ "path": fresh.to_str().unwrap() })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let started = Instant::now();
    while std::fs::read_to_string(&runs).map_or(0, |t| t.lines().count()) < 2 {
        assert!(started.elapsed() < WAIT, "the script did not run again");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    ctx.wait_for_status(id, "succeeded").await;
}

#[tokio::test]
async fn nothing_starts_while_a_session_is_being_deleted() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    // Every run is logged, and none ends by itself.
    ctx.set_script(
        repo,
        Some(&format!("echo run >> {}; sleep 600", runs.display())),
    )
    .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    wait_for_file(&runs).await;

    let delete_uri = format!("/api/sessions/{id}");
    let delete = send(&ctx, "DELETE", &delete_uri, None);
    let spam = async {
        // Runs and refreshes the whole time the deletion is going on.
        for _ in 0..200 {
            run_setup(&ctx, &format!("/api/sessions/{id}/setup/run")).await;
            send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
            tokio::task::yield_now().await;
        }
    };
    let (deleted, _) = tokio::join!(delete, spam);
    assert_eq!(deleted.0, StatusCode::NO_CONTENT);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(std::fs::read_to_string(&runs).unwrap().lines().count(), 1);
    assert!(!ctx.log_file(id).exists());
    assert!(!ctx.hub.is_running(SessionId(id)));
}

/// `Run again` starts a process, so it needs `X-Serpiff-Setup: 1` (docs/design.md
/// §3, §39): without it (or with another value) 403, nothing runs and no log is
/// made; the header is checked before the session is looked up.
#[tokio::test]
async fn run_needs_the_custom_header_and_checks_it_first() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    ctx.set_script(repo, Some("echo hi")).await;
    let uri = format!("/api/sessions/{id}/setup/run");

    for headers in [
        &[][..],
        &[("x-serpiff-setup", "0")][..],
        &[("x-serpiff-setup", "")][..],
    ] {
        let (status, body) = send_with(&ctx, "POST", &uri, None, headers).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "missing or invalid x-serpiff-setup header");
    }
    assert!(!ctx.hub.is_running(SessionId(id)));
    assert!(!ctx.log_file(id).exists());
    let (_, log) = send(&ctx, "GET", &format!("/api/sessions/{id}/setup/log"), None).await;
    assert_eq!(log["log"], "");

    // Checked before the session is looked up: a missing session answers 403 too.
    let (status, _) = send_with(&ctx, "POST", "/api/sessions/999/setup/run", None, &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = run_setup(&ctx, "/api/sessions/999/setup/run").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// -- a worktree made again: the reservation and the refresh that fails (#779) ------

/// Wraps the server's own recreation hook: remembers what the hub said right
/// after `before` and `after`, and can run something between the wrapped call
/// and the real one.
struct Spy {
    inner: Arc<dyn WorktreeRecreationHook>,
    hub: Arc<SetupHub>,
    /// `is_running` right after the real `before` / right before the real `after`.
    seen: std::sync::Mutex<Vec<(&'static str, bool)>>,
    /// Run first in `after`.
    on_after: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Spy {
    fn install(ctx: &Ctx) -> Arc<Spy> {
        let spy = Arc::new(Spy {
            inner: ctx.service.worktree_recreation_hook().expect("installed"),
            hub: Arc::clone(&ctx.hub),
            seen: Default::default(),
            on_after: Default::default(),
        });
        ctx.service.set_worktree_recreation_hook(Some(
            Arc::clone(&spy) as Arc<dyn WorktreeRecreationHook>
        ));
        spy
    }

    fn seen(&self) -> Vec<(&'static str, bool)> {
        self.seen.lock().unwrap().clone()
    }
}

impl WorktreeRecreationHook for Spy {
    fn before(&self, session: &SessionRecord) {
        self.inner.before(session);
        let running = self.hub.is_running(session.id);
        self.seen.lock().unwrap().push(("before", running));
    }

    fn after(&self, session: &SessionRecord, recreated: bool) {
        // Before the real `after`: a run it starts may be over by the time it
        // returns, and a failed recreation drops the reservation in it.
        let running = self.hub.is_running(session.id);
        self.seen.lock().unwrap().push(("after", running));
        if let Some(action) = self.on_after.lock().unwrap().take() {
            action();
        }
        self.inner.after(session, recreated);
    }
}

async fn wait_until_not_running(ctx: &Ctx, id: i64) {
    let started = Instant::now();
    while ctx.hub.is_running(SessionId(id)) {
        assert!(started.elapsed() < WAIT, "still running or reserved");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_refresh_that_fails_after_the_worktree_is_made_again_still_runs_the_script() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    ctx.set_script(repo, Some(&format!("echo run >> {}", runs.display())))
        .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    ctx.wait_for_status(id, "succeeded").await;

    // A push, the directory gone, and the base's tree unreadable: the refresh
    // makes the worktree again and then fails computing the diff.
    let d = ctx.repo_dir.path();
    std::fs::remove_dir_all(&worktree).unwrap();
    run(d, &["checkout", "-q", "feature"]);
    write_file(d, "more.txt", "more\n");
    commit_all(d, "push");
    run(d, &["checkout", "-q", "main"]);
    let tree = String::from_utf8(
        std::process::Command::new("git")
            .current_dir(d)
            .args(["rev-parse", "main^{tree}"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    let tree = tree.trim();
    let object = d.join(".git/objects").join(&tree[..2]).join(&tree[2..]);
    assert!(object.exists(), "a loose object");
    std::fs::remove_file(&object).unwrap();

    let (status, body) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert!(!status.is_success(), "the refresh must fail: {body:?}");
    assert!(worktree.join("more.txt").exists(), "the worktree is back");

    let started = Instant::now();
    while std::fs::read_to_string(&runs).map_or(0, |t| t.lines().count()) < 2 {
        assert!(started.elapsed() < WAIT, "the script did not run again");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    ctx.wait_for_status(id, "succeeded").await;
    wait_until_not_running(&ctx, id).await;
}

#[tokio::test]
async fn only_a_repository_with_a_script_reserves_the_session() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    let spy = Spy::install(&ctx);

    std::fs::remove_dir_all(&worktree).unwrap();
    let (status, _) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(worktree.exists());
    assert_eq!(spy.seen(), [("before", false), ("after", false)]);
    assert_eq!(ctx.info(id).await["setup"], Value::Null);

    ctx.set_script(repo, Some("true")).await;
    std::fs::remove_dir_all(&worktree).unwrap();
    let (status, _) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK);
    // Reserved from before the directory is made, and still held (or already
    // a run) once it is back.
    assert_eq!(
        spy.seen()[2..],
        [("before", true), ("after", true)],
        "{:?}",
        spy.seen()
    );
    ctx.wait_for_status(id, "succeeded").await;
    wait_until_not_running(&ctx, id).await;
}

#[tokio::test]
async fn a_worktree_that_cannot_be_made_again_drops_the_reservation() {
    use std::os::unix::fs::PermissionsExt;
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    ctx.set_script(repo, Some(&format!("echo run >> {}", runs.display())))
        .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    ctx.wait_for_status(id, "succeeded").await;
    let spy = Spy::install(&ctx);

    std::fs::remove_dir_all(&worktree).unwrap();
    let parent = worktree.parent().unwrap().to_path_buf();
    std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o555)).unwrap();
    let (status, _) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o755)).unwrap();
    if worktree.exists() {
        return; // the permission does not bind this user (root)
    }
    // A manual refresh with nothing new logs the failure and carries on.
    assert_eq!(status, StatusCode::OK);
    assert_eq!(spy.seen(), [("before", true), ("after", true)]);
    assert!(!ctx.hub.is_running(SessionId(id)));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(std::fs::read_to_string(&runs).unwrap().lines().count(), 1);
}

#[tokio::test]
async fn a_run_that_cannot_start_drops_the_reservation() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(repo, Some("true")).await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    ctx.wait_for_status(id, "succeeded").await;
    let spy = Spy::install(&ctx);
    // The script is removed after the reservation was made, before the run.
    let service = Arc::clone(&ctx.service);
    *spy.on_after.lock().unwrap() = Some(Box::new(move || {
        service
            .store()
            .set_repo_setup_script(serpiff_core::store::RepoId(repo), None)
            .unwrap();
    }));

    std::fs::remove_dir_all(&worktree).unwrap();
    let (status, _) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(spy.seen()[0], ("before", true));
    wait_until_not_running(&ctx, id).await;
    assert_eq!(ctx.info(id).await["setup"]["status"], "succeeded");
}

#[tokio::test]
async fn lsp_requests_are_503_preparing_setup_while_a_session_is_reserved() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    let hover = format!("/api/sessions/{id}/lsp/hover?path=main.go&line=2&character=5");

    let generation = ctx.hub.reserve(SessionId(id)).expect("reserved");
    let (status, body) = send(&ctx, "GET", &hover, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["state"], "starting", "{body:?}");
    assert_eq!(body["preparing"], "setup", "{body:?}");
    // The session's data does not change: only a run does.
    assert_eq!(ctx.info(id).await["setup"], Value::Null);

    ctx.hub.release_if(SessionId(id), generation);
    let (_, body) = send(&ctx, "GET", &hover, None).await;
    assert!(body.get("preparing").is_none(), "{body:?}");
}

#[tokio::test]
async fn a_manual_run_leaves_a_reservation_alone_and_is_refused() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(repo, Some("true")).await;
    let id = ctx.create(repo).await["id"].as_i64().unwrap();
    ctx.wait_for_status(id, "succeeded").await;

    let generation = ctx.hub.reserve(SessionId(id)).expect("reserved");
    let (status, body) = run_setup(&ctx, &format!("/api/sessions/{id}/setup/run")).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(ctx.hub.reservation(SessionId(id)), Some(generation));
    assert!(ctx.hub.is_running(SessionId(id)));
    ctx.hub.release_if(SessionId(id), generation);
}

#[tokio::test]
async fn a_manual_run_while_the_missing_worktree_is_being_made_again_is_already_running() {
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    ctx.set_script(repo, Some("true")).await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    ctx.wait_for_status(id, "succeeded").await;
    std::fs::remove_dir_all(&worktree).unwrap();
    let uri = format!("/api/sessions/{id}/setup/run");

    // Not reserved: the directory is missing, refresh is what to do.
    let (status, body) = run_setup(&ctx, &uri).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert!(body.to_string().contains("refresh"), "{body:?}");
    // Reserved (the refresh is making it): already running.
    let generation = ctx.hub.reserve(SessionId(id)).expect("reserved");
    let (status, body) = run_setup(&ctx, &uri).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert!(body.to_string().contains("already running"), "{body:?}");
    ctx.hub.release_if(SessionId(id), generation);
}

#[tokio::test]
async fn the_session_stays_running_while_an_earlier_run_is_canceled_for_the_new_worktree() {
    if !Path::new("/usr/bin/perl").exists() {
        eprintln!("skipped: /usr/bin/perl is not there");
        return;
    }
    let ctx = build_ctx(Duration::from_secs(60));
    let repo = ctx.register().await;
    let runs = ctx.scratch_file("runs");
    // The first run leaves a process in a session of its own holding the
    // output open, so canceling it takes the 2 s drain; the second one prints.
    ctx.set_script(
        repo,
        Some(&format!(
            "if [ -e {runs} ]; then echo second >> {runs}; else echo first >> {runs}; \
             perl -MPOSIX -e 'POSIX::setsid(); sleep 5' & sleep 600; fi",
            runs = runs.display()
        )),
    )
    .await;
    let session = ctx.create(repo).await;
    let id = session["id"].as_i64().unwrap();
    let worktree = PathBuf::from(session["worktree_path"].as_str().unwrap());
    wait_for_file(&runs).await;
    // The script is still running; give it a moment to start the process.
    tokio::time::sleep(Duration::from_millis(300)).await;

    std::fs::remove_dir_all(&worktree).unwrap();
    let (status, _) = send(&ctx, "POST", &format!("/api/sessions/{id}/refresh"), None).await;
    assert_eq!(status, StatusCode::OK);
    let hover = format!("/api/sessions/{id}/lsp/hover?path=main.go&line=2&character=5");
    let (status, body) = send(&ctx, "GET", &hover, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["preparing"], "setup", "{body:?}");
    // Until the second run has begun (the script only prints once it runs),
    // nothing opens the gap between the canceled run and it.
    let started = Instant::now();
    while !std::fs::read_to_string(&runs).is_ok_and(|text| text.contains("second")) {
        assert!(ctx.hub.is_running(SessionId(id)), "a gap in the setup");
        assert!(started.elapsed() < WAIT, "the second run never began");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    ctx.wait_for_status(id, "succeeded").await;
    // The previous log was dropped when the run began, not left set aside.
    assert!(!ctx.log_file(id).with_extension("log.prev").exists());
    wait_until_not_running(&ctx, id).await;
}
