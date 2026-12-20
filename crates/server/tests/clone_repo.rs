//! `POST /api/repos/clone` and the job it starts (docs/design.md §78, Issue
//! #1372): the input is checked, `git clone` runs against a local bare
//! repository standing in for GitHub (the hub's `set_git_config` points
//! `url.<dir>.insteadOf` at it), the clone is registered, and a cancelled job
//! leaves no folder behind.

#![cfg(unix)]

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::clone_job::CloneHub;

const WAIT: Duration = Duration::from_secs(30);

struct Ctx {
    router: Router,
    hub: Arc<CloneHub>,
    /// Holds `o/n.git`, the bare repository `https://github.com/o/n.git` is
    /// sent to.
    remote: TempDir,
    parent: TempDir,
    scratch: TempDir,
}

fn config(w: &Path) -> Config {
    Config {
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
    }
}

fn build_ctx() -> Ctx {
    let scratch = TempDir::new().expect("scratch");
    let (src_dir, _src) = init_repo();
    write_file(src_dir.path(), "README.md", "hello\n");
    commit_all(src_dir.path(), "init");

    let remote = TempDir::new().expect("remote");
    std::fs::create_dir_all(remote.path().join("o")).expect("mkdir");
    run(
        remote.path(),
        &[
            "clone",
            "-q",
            "--bare",
            src_dir.path().to_str().expect("utf8"),
            "o/n.git",
        ],
    );

    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config(scratch.path()),
    ));
    let (router, hub) = serpiff_server::app_with_clone_hub(service);
    hub.set_git_config(&[(
        &format!("url.file://{}/.insteadOf", remote.path().display()),
        "https://github.com/",
    )]);
    Ctx {
        router,
        hub,
        remote,
        parent: TempDir::new().expect("parent"),
        scratch,
    }
}

async fn send(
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

const CLONE: &[(&str, &str)] = &[("x-serpiff-clone", "1")];

impl Ctx {
    fn parent_str(&self) -> &str {
        self.parent.path().to_str().expect("utf8")
    }

    async fn clone_req(&self, url: &str) -> (StatusCode, Value) {
        send(
            self,
            "POST",
            "/api/repos/clone",
            Some(json!({ "url": url, "parent": self.parent_str() })),
            CLONE,
        )
        .await
    }

    async fn start(&self, url: &str) -> u64 {
        let (status, body) = self.clone_req(url).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        body["job"].as_u64().expect("job id")
    }

    async fn wait_finished(&self, job: u64) -> Value {
        let deadline = Instant::now() + WAIT;
        loop {
            let (status, body) =
                send(self, "GET", &format!("/api/repos/clone/{job}"), None, &[]).await;
            assert_eq!(status, StatusCode::OK, "{body:?}");
            if body["state"] != "running" {
                return body;
            }
            assert!(Instant::now() < deadline, "job did not finish: {body:?}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

#[tokio::test]
async fn clones_and_registers() {
    let ctx = build_ctx();
    let job = ctx.start("https://github.com/o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "succeeded", "{done:?}");
    let repo_id = done["repo_id"].as_i64().expect("repo id");
    assert!(ctx.parent.path().join("n/README.md").is_file());

    let (status, repos) = send(&ctx, "GET", "/api/repos", None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    let repos = repos.as_array().expect("list");
    assert_eq!(repos.len(), 1, "{repos:?}");
    assert_eq!(repos[0]["id"], repo_id);
    assert_eq!(repos[0]["owner"], "o");
    assert_eq!(repos[0]["name"], "n");
}

#[tokio::test]
async fn the_short_form_clones_and_another_folder_is_another_repo() {
    let ctx = build_ctx();
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "succeeded", "{done:?}");
    let first = done["repo_id"].as_i64().expect("repo id");

    // The same repository cloned elsewhere is a different path: a new row.
    let other = TempDir::new().expect("other");
    let (status, body) = send(
        &ctx,
        "POST",
        "/api/repos/clone",
        Some(json!({ "url": "o/n", "parent": other.path().to_str().expect("utf8") })),
        CLONE,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let done = ctx.wait_finished(body["job"].as_u64().expect("job")).await;
    assert_eq!(done["state"], "succeeded", "{done:?}");
    assert_ne!(done["repo_id"].as_i64().expect("repo id"), first);
}

#[tokio::test]
async fn an_already_registered_clone_gives_its_id() {
    let ctx = build_ctx();
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "succeeded", "{done:?}");
    let first = done["repo_id"].as_i64().expect("repo id");

    // Remove the folder so the path is free again, leaving the row: the
    // second job re-clones into the registered path.
    std::fs::remove_dir_all(ctx.parent.path().join("n")).expect("remove");
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "succeeded", "{done:?}");
    assert_eq!(done["repo_id"].as_i64(), Some(first));
}

#[tokio::test]
async fn an_existing_path_is_a_409() {
    let ctx = build_ctx();
    let theirs = ctx.parent.path().join("n");
    std::fs::create_dir(&theirs).expect("mkdir");
    std::fs::write(theirs.join("mine.txt"), "keep").expect("write");
    let (status, body) = ctx.clone_req("o/n").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    // Not ours: left as it is.
    assert_eq!(
        std::fs::read_to_string(theirs.join("mine.txt")).expect("read"),
        "keep"
    );
    assert_eq!(body["code"], "path_exists");
    assert!(
        body["path"].as_str().is_some_and(|p| p.ends_with("/n")),
        "{body:?}"
    );
}

#[tokio::test]
async fn two_posts_for_one_destination_give_one_409_and_one_clone() {
    let ctx = build_ctx();
    let (a, b) = tokio::join!(
        ctx.clone_req("o/n"),
        ctx.clone_req("https://github.com/o/n.git")
    );
    let mut statuses = [a.0, b.0];
    statuses.sort();
    assert_eq!(
        statuses,
        [StatusCode::OK, StatusCode::CONFLICT],
        "{a:?} {b:?}"
    );
    let ok = if a.0 == StatusCode::OK { &a.1 } else { &b.1 };
    let done = ctx.wait_finished(ok["job"].as_u64().expect("job")).await;
    assert_eq!(done["state"], "succeeded", "{done:?}");
    assert!(ctx.parent.path().join("n/README.md").is_file());
}

#[tokio::test]
async fn the_header_is_required_before_the_body_is_read() {
    let ctx = build_ctx();
    let response = ctx
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/repos/clone")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("not json"))
                .expect("request"),
        )
        .await
        .expect("call router");
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn the_header_is_required() {
    let ctx = build_ctx();
    for headers in [&[][..], &[("x-serpiff-clone", "0")][..]] {
        let (status, body) = send(
            &ctx,
            "POST",
            "/api/repos/clone",
            Some(json!({ "url": "o/n", "parent": ctx.parent_str() })),
            headers,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body:?}");
    }
    assert!(!ctx.parent.path().join("n").exists());
}

#[tokio::test]
async fn bad_input_is_a_400() {
    let ctx = build_ctx();
    for url in [
        "",
        "o",
        "https://gitlab.com/o/n",
        "git@gitlab.com:o/n.git",
        "o/..",
        "../n",
        "--upload-pack=x/y",
        "ext::sh -c x",
    ] {
        let (status, body) = ctx.clone_req(url).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{url:?}: {body:?}");
    }
    let (_, body) = ctx.clone_req("https://gitlab.com/o/n").await;
    assert!(
        body["error"]
            .as_str()
            .is_some_and(|e| e.contains("not a github remote")),
        "{body:?}"
    );
    for parent in ["relative/dir", "/nonexistent/serpiff-clone-parent"] {
        let (status, body) = send(
            &ctx,
            "POST",
            "/api/repos/clone",
            Some(json!({ "url": "o/n", "parent": parent })),
            CLONE,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{parent:?}: {body:?}");
    }
    // A file is not a folder.
    let file = ctx.parent.path().join("file");
    std::fs::write(&file, "x").expect("write");
    let (status, _) = send(
        &ctx,
        "POST",
        "/api/repos/clone",
        Some(json!({ "url": "o/n", "parent": file.to_str().expect("utf8") })),
        CLONE,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn a_failed_clone_reports_the_error_and_leaves_no_folder() {
    let ctx = build_ctx();
    let job = ctx.start("o/missing").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "failed", "{done:?}");
    let error = done["error"].as_str().expect("error");
    assert!(error.contains("fatal:"), "{error:?}");
    assert!(
        error.lines().last().is_some_and(|l| !l.trim().is_empty()),
        "{error:?}"
    );
    assert!(!ctx.parent.path().join("missing").exists());
}

#[tokio::test]
async fn an_unknown_job_is_a_404() {
    let ctx = build_ctx();
    let (status, _) = send(&ctx, "GET", "/api/repos/clone/99", None, &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = send(&ctx, "POST", "/api/repos/clone/99/cancel", None, &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// Makes the clone hang: `https://github.com/` is sent to an `ext::` transport
/// that never speaks, so git waits, with its folder made, until it is stopped.
/// The transport's shell starts a `sleep` and writes its pid into the returned
/// file (a process of git's group that is not git itself).
fn slow_clone(ctx: &Ctx) -> std::path::PathBuf {
    let pid_file = ctx.remote.path().join("sleep.pid");
    let script = ctx.remote.path().join("hang.sh");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\nsleep 60 &\necho $! > {}\nwait\n",
            pid_file.display()
        ),
    )
    .expect("script");
    std::process::Command::new("chmod")
        .arg("+x")
        .arg(&script)
        .status()
        .expect("chmod");
    // The repository path the URL ends with is appended after the blank, as
    // the script's argument. The `ext::` command is split on blanks and `%`
    // is special in it, so this assumes the temp directory (TMPDIR) has
    // neither a space nor a `%` in its path.
    ctx.hub.set_git_config(&[
        (
            &format!("url.ext::{} .insteadOf", script.display()),
            "https://github.com/",
        ),
        ("protocol.ext.allow", "always"),
    ]);
    pid_file
}

/// Waits until git has written its first line ("Cloning into ...").
async fn wait_for_progress(ctx: &Ctx, job: u64) {
    let deadline = Instant::now() + WAIT;
    loop {
        let (status, body) = send(ctx, "GET", &format!("/api/repos/clone/{job}"), None, &[]).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["state"], "running", "{body:?}");
        if body["progress"].as_str().is_some_and(|p| !p.is_empty()) {
            return;
        }
        assert!(Instant::now() < deadline, "no progress: {body:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn process_exists(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

async fn read_pid(file: &Path) -> i32 {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Ok(text) = std::fs::read_to_string(file)
            && let Ok(pid) = text.trim().parse()
        {
            return pid;
        }
        assert!(Instant::now() < deadline, "the hook never ran");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn wait_gone(pid: i32) {
    let deadline = Instant::now() + WAIT;
    while process_exists(pid) {
        assert!(Instant::now() < deadline, "process {pid} is still alive");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn cancel_stops_git_with_its_helpers_and_removes_the_folder() {
    let ctx = build_ctx();
    let pid_file = slow_clone(&ctx);
    let job = ctx.start("o/n").await;
    let dest = ctx.parent.path().join("n");
    // The folder is made by the POST itself.
    assert!(dest.is_dir());
    wait_for_progress(&ctx, job).await;
    let sleeper = read_pid(&pid_file).await;
    assert!(process_exists(sleeper));

    let (status, body) = send(
        &ctx,
        "POST",
        &format!("/api/repos/clone/{job}/cancel"),
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "cancelled", "{body:?}");
    assert!(!dest.exists(), "the folder is left");
    // A process of git's group, not git itself, is gone too.
    wait_gone(sleeper).await;

    let (status, repos) = send(&ctx, "GET", "/api/repos", None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(repos.as_array().map(Vec::len), Some(0));
}

#[tokio::test]
async fn stop_all_cancels_the_jobs_and_refuses_new_ones() {
    let ctx = build_ctx();
    let pid_file = slow_clone(&ctx);
    let job = ctx.start("o/n").await;
    wait_for_progress(&ctx, job).await;
    let sleeper = read_pid(&pid_file).await;

    ctx.hub.stop_all().await;
    let (status, body) = send(&ctx, "GET", &format!("/api/repos/clone/{job}"), None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"], "cancelled", "{body:?}");
    assert!(!ctx.parent.path().join("n").exists());
    wait_gone(sleeper).await;

    let (status, body) = ctx.clone_req("o/n").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert!(!ctx.parent.path().join("n").exists());
}

#[tokio::test]
async fn the_default_remote_name_setting_does_not_matter() {
    let ctx = build_ctx();
    ctx.hub.set_git_config(&[
        (
            &format!("url.file://{}/.insteadOf", ctx.remote.path().display()),
            "https://github.com/",
        ),
        ("clone.defaultRemoteName", "upstream"),
    ]);
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "succeeded", "{done:?}");
    assert!(done["repo_id"].is_i64());
}

#[tokio::test]
async fn a_parent_that_cannot_be_written_to_is_a_400_with_the_reason() {
    let ctx = build_ctx();
    let locked = ctx.parent.path().join("locked");
    std::fs::create_dir(&locked).expect("mkdir");
    std::fs::set_permissions(&locked, std::os::unix::fs::PermissionsExt::from_mode(0o500))
        .expect("chmod");
    // root ignores the mode.
    if std::fs::create_dir(locked.join("probe")).is_ok() {
        return;
    }
    let (status, body) = send(
        &ctx,
        "POST",
        "/api/repos/clone",
        Some(json!({ "url": "o/n", "parent": locked.to_str().expect("utf8") })),
        CLONE,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(
        body["error"]
            .as_str()
            .is_some_and(|e| e.contains("ermission")),
        "{body:?}"
    );
}

#[tokio::test]
async fn cancelling_a_finished_job_keeps_the_clone() {
    let ctx = build_ctx();
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "succeeded");
    let (status, body) = send(
        &ctx,
        "POST",
        &format!("/api/repos/clone/{job}/cancel"),
        None,
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["state"], "succeeded", "{body:?}");
    assert!(ctx.parent.path().join("n").is_dir());
}

/// Sends `https://github.com/` to an `ext::` transport that prints `stderr`
/// and fails, as git's helpers do.
fn failing_transport(ctx: &Ctx, stderr: &str) {
    let script = ctx.remote.path().join("fail.sh");
    std::fs::write(
        &script,
        format!("#!/bin/sh\ncat >&2 <<'EOF'\n{stderr}\nEOF\nexit 128\n"),
    )
    .expect("script");
    std::process::Command::new("chmod")
        .arg("+x")
        .arg(&script)
        .status()
        .expect("chmod");
    ctx.hub.set_git_config(&[
        (
            &format!("url.ext::{} .insteadOf", script.display()),
            "https://github.com/",
        ),
        ("protocol.ext.allow", "always"),
    ]);
}

#[tokio::test]
async fn a_repository_github_does_not_show_ends_on_a_hint() {
    let ctx = build_ctx();
    failing_transport(
        &ctx,
        "ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.",
    );
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "failed", "{done:?}");
    let error = done["error"].as_str().expect("error");
    let last = error.lines().last().expect("a line");
    assert!(
        last.starts_with("hint:") && last.contains("not found"),
        "{error:?}"
    );
    assert!(!error.contains("Please make sure"), "{error:?}");
    // Only what git said: no `git clone ... failed:` prefix.
    assert!(!error.contains("end-of-options"), "{error:?}");
    assert!(!ctx.parent.path().join("n").exists());
}

#[tokio::test]
async fn an_ssh_that_could_not_ask_gets_the_clone_hint() {
    let ctx = build_ctx();
    failing_transport(
        &ctx,
        "Host key verification failed.\nfatal: Could not read from remote repository.",
    );
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "failed", "{done:?}");
    let error = done["error"].as_str().expect("error");
    let last = error.lines().last().expect("a line");
    assert!(
        last.starts_with("hint:") && last.contains("ssh -T git@github.com"),
        "{error:?}"
    );
    assert!(!last.contains("git fetch"), "{error:?}");
}

#[tokio::test]
async fn a_parent_in_a_folder_serpiff_manages_is_a_400() {
    let ctx = build_ctx();
    // `scratch` is the configured `worktree_root`.
    let inside = ctx.scratch.path().join("sub");
    std::fs::create_dir(&inside).expect("mkdir");
    let link = ctx.parent.path().join("link");
    std::os::unix::fs::symlink(&inside, &link).expect("symlink");
    for parent in [ctx.scratch.path(), inside.as_path(), link.as_path()] {
        let (status, body) = send(
            &ctx,
            "POST",
            "/api/repos/clone",
            Some(json!({ "url": "o/n", "parent": parent.to_str().expect("utf8") })),
            CLONE,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{parent:?}: {body:?}");
        assert!(
            body["error"]
                .as_str()
                .is_some_and(|e| e.contains("manages")),
            "{body:?}"
        );
    }
    assert!(!inside.join("n").exists());
}

#[tokio::test]
async fn a_clone_that_would_contain_a_managed_folder_is_a_400() {
    // `worktree_root` is `<scratch>`; clone `o/scratch-name` into its parent.
    let ctx = build_ctx();
    let name = ctx
        .scratch
        .path()
        .file_name()
        .expect("name")
        .to_str()
        .expect("utf8")
        .to_string();
    let parent = ctx.scratch.path().parent().expect("parent");
    let (status, body) = send(
        &ctx,
        "POST",
        "/api/repos/clone",
        Some(json!({ "url": format!("o/{name}"), "parent": parent.to_str().expect("utf8") })),
        CLONE,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
    assert!(
        body["error"]
            .as_str()
            .is_some_and(|e| e.contains("contain")),
        "{body:?}"
    );
}

#[tokio::test]
async fn an_unreachable_ssh_host_is_not_called_a_missing_repository() {
    let ctx = build_ctx();
    failing_transport(
        &ctx,
        "ssh: connect to host github.com port 22: Operation timed out\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.",
    );
    let job = ctx.start("o/n").await;
    let done = ctx.wait_finished(job).await;
    assert_eq!(done["state"], "failed", "{done:?}");
    let error = done["error"].as_str().expect("error");
    let last = error.lines().last().expect("a line");
    assert!(last.starts_with("ssh: connect to host"), "{error:?}");
    assert!(!error.contains("hint:"), "{error:?}");
}

async fn post_clone(ctx: &Ctx, url: &str, parent: &Path) -> (StatusCode, Value) {
    send(
        ctx,
        "POST",
        "/api/repos/clone",
        Some(json!({ "url": url, "parent": parent.to_str().expect("utf8") })),
        CLONE,
    )
    .await
}

/// Registers a repository whose own `worktree_root` is `root`.
async fn register_with_worktree_root(ctx: &Ctx, root: &Path) {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:x/y.git"],
    );
    let (status, body) = send(
        ctx,
        "POST",
        "/api/repos",
        Some(json!({ "path": dir.path().to_str().expect("utf8"), "worktree_root": root })),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    // The repository stays registered after its folder goes: only the row counts.
}

#[tokio::test]
async fn a_repositorys_own_worktree_root_is_managed_too() {
    let ctx = build_ctx();
    let root = ctx.parent.path().join("wt");
    std::fs::create_dir(&root).expect("mkdir");
    register_with_worktree_root(&ctx, &root).await;
    let (status, body) = post_clone(&ctx, "o/n", &root).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[tokio::test]
async fn a_root_that_does_not_exist_yet_is_compared_through_links() {
    let ctx = build_ctx();
    let real = ctx.parent.path().join("real");
    std::fs::create_dir(&real).expect("mkdir");
    std::os::unix::fs::symlink(&real, ctx.parent.path().join("link")).expect("symlink");
    // `link/wt` is `real/wt`, which nothing has made yet.
    register_with_worktree_root(&ctx, &ctx.parent.path().join("link/wt")).await;
    let (status, body) = post_clone(&ctx, "o/wt", &real).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_name_that_differs_only_in_case_overlaps_on_a_case_insensitive_disk() {
    let ctx = build_ctx();
    let name = ctx
        .scratch
        .path()
        .file_name()
        .expect("name")
        .to_str()
        .expect("utf8")
        .to_ascii_uppercase();
    let parent = ctx.scratch.path().parent().expect("parent");
    let (status, body) = post_clone(&ctx, &format!("o/{name}"), parent).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}");
}

#[tokio::test]
async fn a_relative_root_does_not_block_every_clone() {
    let ctx = build_ctx();
    register_with_worktree_root(&ctx, Path::new("relative/wt")).await;
    let (status, body) = ctx.clone_req("o/n").await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
}
