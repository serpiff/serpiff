//! Integration tests for `GET`/`POST /api/sessions/{id}/storybook/{*path}`
//! (docs/design.md §21 "Storybook", Issue #161, implementation stage 1).
//!
//! Every session here is a `local_branch` one — auto-trusted (docs/design.md
//! §8 "信頼"), so these tests can reach the `trusted: true` path without any
//! GitHub call. None of them ever lets a real `install`/`storybook build`
//! subprocess spawn: the "no lockfile" fixture reaches `Failed` without
//! spawning anything at all (`serpiff_core::storybook::find_install`
//! returns `None` before any process is created), which is enough to
//! exercise the real build queue/worker end-to-end without ever touching
//! npm (docs/design.md §1's "no real npm/network call in tests" — the same
//! rule `crates/core/src/storybook.rs`'s own tests follow, just from the
//! HTTP side here).

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

struct Ctx {
    router: Router,
    repo_dir: TempDir,
    _worktrees_dir: TempDir,
}

fn build_ctx(repo_dir: TempDir) -> Ctx {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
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
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) = serpiff_server::app(service);
    Ctx {
        router,
        repo_dir,
        _worktrees_dir: worktrees_dir,
    }
}

/// `POST /api/sessions/{id}/storybook/{*path}` requires this header (review
/// "n5") — every `POST` in this file goes through [`send`], which adds it
/// automatically; `GET` never needs it.
const STORYBOOK_HEADER_NAME: &str = "x-serpiff-storybook";

async fn send(router: &Router, method: &str, uri: &str) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if method == "POST" {
        builder = builder.header(STORYBOOK_HEADER_NAME, "1");
    }
    let request = builder.body(Body::empty()).expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).expect("parse json")
    };
    (status, body)
}

async fn register_repo(router: &Router, path: &std::path::Path) -> Value {
    let request = Request::builder()
        .method("POST")
        .uri("/api/repos")
        .header(header::CONTENT_TYPE, "application/json")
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
    let request = Request::builder()
        .method("POST")
        .uri("/api/sessions")
        .header(header::CONTENT_TYPE, "application/json")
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

/// A repo with a story file but NO `.storybook/main.*` anywhere — every
/// side is `absent`.
fn repo_with_story_but_no_project() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "README.md", "hi\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(
        dir.path(),
        "src/Button.stories.tsx",
        "export const Primary = {};\n",
    );
    commit_all(dir.path(), "add a story, no storybook project");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

/// A repo with a story file AND a `.storybook/main.ts` project, but NO
/// lockfile anywhere — `find_install` reports "no lockfile" without ever
/// spawning a process (docs/design.md §21 "install").
fn repo_with_project_but_no_lockfile() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(
        dir.path(),
        "src/Button.stories.tsx",
        "export const Primary = {};\n",
    );
    commit_all(dir.path(), "add a story");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

/// A repo with a `.storybook/main.ts` project, a component
/// (`src/Button.tsx`) and its paired story (`src/Button.stories.tsx`)
/// UNCHANGED between base and head, plus an unrelated, unpaired story file
/// (`src/Other.stories.tsx`, also unchanged) — `feature` modifies ONLY the
/// component (docs/design.md §21 "コンポーネントとペアの story", Issue #161
/// stage 3). No lockfile anywhere, same reasoning as
/// `repo_with_project_but_no_lockfile` above: a triggered build reaches
/// `failed` without ever spawning a real subprocess.
fn repo_with_component_only_change() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
    write_file(
        dir.path(),
        "src/Button.tsx",
        "export function Button() { return null; }\n",
    );
    write_file(
        dir.path(),
        "src/Button.stories.tsx",
        "export const Primary = {};\n",
    );
    write_file(
        dir.path(),
        "src/Other.stories.tsx",
        "export const Primary = {};\n",
    );
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(
        dir.path(),
        "src/Button.tsx",
        "export function Button() { return 'x'; }\n",
    );
    commit_all(dir.path(), "change the component only");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

fn storybook_url(session_id: i64, path: &str) -> String {
    format!("/api/sessions/{session_id}/storybook/{path}")
}

#[tokio::test]
async fn get_404s_for_a_path_not_in_the_diff() {
    let ctx = build_ctx(repo_with_story_but_no_project());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let (status, _) = send(
        &ctx.router,
        "GET",
        &storybook_url(session_id, "src/Nonexistent.stories.tsx"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn get_404s_for_a_non_story_path() {
    let dir = repo_with_story_but_no_project();
    // Add a plain modified file too, so it's genuinely in the diff.
    write_file(dir.path(), "README.md", "hi changed\n");
    run(dir.path(), &["checkout", "-q", "feature"]);
    commit_all(dir.path(), "change readme too");
    run(dir.path(), &["checkout", "-q", "main"]);

    let ctx = build_ctx(dir);
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let (status, _) = send(&ctx.router, "GET", &storybook_url(session_id, "README.md")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn get_reports_absent_on_both_sides_when_no_project_covers_the_story() {
    let ctx = build_ctx(repo_with_story_but_no_project());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let (status, body) = send(
        &ctx.router,
        "GET",
        &storybook_url(session_id, "src/Button.stories.tsx"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["base"]["state"], "absent");
    assert_eq!(body["head"]["state"], "absent");
    assert_eq!(body["base"]["reason"], "no_file_at_revision");
    assert_eq!(body["head"]["reason"], "no_storybook_project");
    assert_eq!(body["trusted"], true);
    assert_eq!(body["stories"], json!([]));
}

#[tokio::test]
async fn get_reports_idle_for_a_project_that_has_never_been_built() {
    let ctx = build_ctx(repo_with_project_but_no_lockfile());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let (status, body) = send(
        &ctx.router,
        "GET",
        &storybook_url(session_id, "src/Button.stories.tsx"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // base: the story file doesn't exist at the merge-base at all (it was
    // added on `feature`) — `absent`. head: the project IS found, but `GET`
    // never starts a build — `idle`.
    assert_eq!(body["base"]["state"], "absent");
    assert_eq!(body["base"]["reason"], "no_file_at_revision");
    assert_eq!(body["head"]["state"], "idle");
    assert!(body["head"].get("reason").is_none());
}

#[tokio::test]
async fn post_untrusted_session_is_forbidden_with_the_untrusted_code() {
    // A `pull_request` session (not auto-trusted, and never explicitly
    // trusted) — inserted directly into the store, same convention
    // `tests/lsp_trust.rs` uses, so this never needs a real GitHub call.
    let dir = repo_with_project_but_no_lockfile();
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
        lsp: LspConfigToml::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let head_sha = serpiff_core::git::Repo::open(dir.path())
        .expect("open")
        .rev_parse("refs/heads/feature")
        .expect("rev-parse feature");
    let merge_base_sha = serpiff_core::git::Repo::open(dir.path())
        .expect("open")
        .rev_parse("main")
        .expect("rev-parse main");
    let repo_id = store
        .insert_repo(&serpiff_core::store::NewRepo {
            path: dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");
    let session_id = store
        .insert_session(&serpiff_core::store::NewSession {
            repo_id,
            kind: serpiff_core::store::SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: "main".to_string(),
            head_sha,
            merge_base_sha,
            worktree_path: dir.path().to_path_buf(),
            worktree_mode: serpiff_core::store::WorktreeMode::Managed,
        })
        .expect("insert session");

    let service = Arc::new(SessionService::new(store, config));
    let (router, ..) = serpiff_server::app(service);

    let request = Request::builder()
        .method("POST")
        .uri(storybook_url(session_id.0, "src/Button.stories.tsx"))
        .header(STORYBOOK_HEADER_NAME, "1")
        .body(Body::empty())
        .expect("build request");
    let response = router.oneshot(request).await.expect("call router");
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let body: Value = serde_json::from_slice(&bytes).expect("parse json");
    assert_eq!(body["code"], "untrusted");
}

#[tokio::test]
async fn post_then_get_reaches_failed_without_ever_spawning_a_subprocess() {
    let ctx = build_ctx(repo_with_project_but_no_lockfile());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();
    let path = storybook_url(session_id, "src/Button.stories.tsx");

    let (status, body) = send(&ctx.router, "POST", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["trusted"], true);
    // `absent` (base) stays `absent`; `head`'s project has no lockfile, so
    // it's already `queued`/`failed` by the time this first response comes
    // back (the queue is drained by a background task, so either is
    // possible depending on scheduling) — either way it must not be
    // `idle` any more (a build was actually requested).
    assert_ne!(body["head"]["state"], "idle");

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut last = body;
    while last["head"]["state"] != "failed" && std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let (status, body) = send(&ctx.router, "GET", &path).await;
        assert_eq!(status, StatusCode::OK);
        last = body;
    }
    assert_eq!(last["head"]["state"], "failed", "final response: {last:?}");
    assert_eq!(last["head"]["log_tail"], "no lockfile");

    // A second POST for the SAME failed key re-enqueues it (docs/design.md
    // §21 API: "失敗済みならやり直す") — still must not touch a real
    // subprocess (no lockfile, same as before), so it settles back on
    // `failed` again rather than hanging.
    let (status, body) = send(&ctx.router, "POST", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(body["head"]["state"], "idle");
}

/// Review "n9"(c): a rejected (untrusted) `POST` must never have enqueued
/// anything — a following `GET` still reports `idle`, not `queued`/`building`.
#[tokio::test]
async fn post_on_an_untrusted_session_leaves_the_key_idle() {
    let dir = repo_with_project_but_no_lockfile();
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
        lsp: LspConfigToml::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let head_sha = serpiff_core::git::Repo::open(dir.path())
        .expect("open")
        .rev_parse("refs/heads/feature")
        .expect("rev-parse feature");
    let merge_base_sha = serpiff_core::git::Repo::open(dir.path())
        .expect("open")
        .rev_parse("main")
        .expect("rev-parse main");
    let repo_id = store
        .insert_repo(&serpiff_core::store::NewRepo {
            path: dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");
    let session_id = store
        .insert_session(&serpiff_core::store::NewSession {
            repo_id,
            kind: serpiff_core::store::SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: "main".to_string(),
            head_sha,
            merge_base_sha,
            worktree_path: dir.path().to_path_buf(),
            worktree_mode: serpiff_core::store::WorktreeMode::Managed,
        })
        .expect("insert session");

    let service = Arc::new(SessionService::new(store, config));
    let (router, ..) = serpiff_server::app(service);
    let path = storybook_url(session_id.0, "src/Button.stories.tsx");

    let (status, _) = send(&router, "POST", &path).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body) = send(&router, "GET", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["head"]["state"], "idle");
}

#[tokio::test]
async fn post_without_the_header_is_forbidden() {
    let ctx = build_ctx(repo_with_project_but_no_lockfile());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let request = Request::builder()
        .method("POST")
        .uri(storybook_url(session_id, "src/Button.stories.tsx"))
        .body(Body::empty())
        .expect("build request");
    let response = ctx.router.oneshot(request).await.expect("call router");
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

/// Review "m1" regression (test itself corrected per review "a2" — `status()`
/// checks disk FIRST, so asserting `head.state == "ready"` right after the
/// `POST` passes trivially regardless of whether a rebuild was ALSO queued
/// in the background; it says nothing about whether `enqueue` itself
/// short-circuited). This instead deletes the on-disk `index.json` right
/// after the `POST` and checks the state a moment later: if `POST` had
/// (incorrectly) queued a rebuild, that build's own in-memory
/// `Queued`/`Building`/`Failed` entry would still be there once the disk
/// check no longer finds `index.json`; if `POST` correctly did nothing at
/// all, there is no entry, and the now-missing file falls through to
/// `idle`.
#[tokio::test]
async fn post_on_an_already_ready_key_does_not_rebuild() {
    let ctx = build_ctx(repo_with_project_but_no_lockfile());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let repo_id = repo["id"].as_i64().unwrap();
    let session = create_local_branch_session(&ctx.router, repo_id, "feature").await;
    let session_id = session["id"].as_i64().unwrap();
    let path = storybook_url(session_id, "src/Button.stories.tsx");

    let head_sha = session["head_sha"].as_str().unwrap();
    let out_dir = ctx
        ._worktrees_dir
        .path()
        .join("storybook")
        .join(repo_id.to_string())
        .join(head_sha)
        // Same `project_hash` a real `cache_out_dir("")` call would compute
        // — asserted independently in `crates/core/src/storybook.rs`'s own
        // `cache_out_dir_is_stable_and_keyed_by_repo_sha_and_project` test.
        .join(&serpiff_core::hash::content_hash(b"")[..16])
        .join("out");
    std::fs::create_dir_all(&out_dir).expect("mkdir out_dir");
    let index_json_path = out_dir.join("index.json");
    std::fs::write(&index_json_path, r#"{"v":5,"entries":{}}"#).expect("write index.json");

    let (status, body) = send(&ctx.router, "GET", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["head"]["state"], "ready");

    let (status, body) = send(&ctx.router, "POST", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["head"]["state"], "ready");

    // Give a wrongly-enqueued background rebuild (this repo has no
    // lockfile, so it would fail near-instantly, with no real subprocess
    // ever spawned) a brief moment to have left a mark, then look for one.
    tokio::time::sleep(Duration::from_millis(100)).await;
    std::fs::remove_file(&index_json_path).expect("remove index.json");
    let (status, body) = send(&ctx.router, "GET", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["head"]["state"], "idle",
        "a POST on an already-ready key must not have queued anything at all"
    );
}

// -- コンポーネントとペアの story (docs/design.md §21, Issue #161 stage 3) ----

#[tokio::test]
async fn files_reports_stories_path_for_a_component_only_change() {
    let ctx = build_ctx(repo_with_component_only_change());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = files.as_array().expect("files array");
    let entry = files
        .iter()
        .find(|f| f["path"] == "src/Button.tsx")
        .expect("Button.tsx entry");
    assert_eq!(entry["stories_path"], "src/Button.stories.tsx");
}

#[tokio::test]
async fn get_and_post_do_not_404_for_a_paired_story_not_in_the_diff() {
    let ctx = build_ctx(repo_with_component_only_change());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();
    let path = storybook_url(session_id, "src/Button.stories.tsx");

    // "src/Button.stories.tsx" was never itself changed — it's only in
    // scope because it's "src/Button.tsx"'s `stories_path`. Both sides are
    // looked up at this same path, so both come back covered by the root
    // project (`idle`, not `absent`).
    let (status, body) = send(&ctx.router, "GET", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["trusted"], true);
    assert_eq!(body["base"]["state"], "idle");
    assert_eq!(body["head"]["state"], "idle");

    let (status, body) = send(&ctx.router, "POST", &path).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(body["base"]["state"], "absent");
    assert_ne!(body["head"]["state"], "absent");
}

#[tokio::test]
async fn get_404s_for_an_unrelated_story_file_not_paired_with_any_change() {
    let ctx = build_ctx(repo_with_component_only_change());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    // "src/Other.stories.tsx" exists (unchanged) but pairs with nothing that
    // changed — must still 404, exactly as before stage 3.
    let (status, _) = send(
        &ctx.router,
        "GET",
        &storybook_url(session_id, "src/Other.stories.tsx"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// A repo where a component and its paired story are both deleted on
/// `feature` — the deleted component's own `stories_path` (docs/design.md
/// §21: "コンポーネントが... 削除されていれば base のツリーで探す") can only be
/// found by searching the BASE tree, since the story is gone from HEAD too.
fn repo_with_deleted_component_and_story() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
    write_file(
        dir.path(),
        "src/Card.tsx",
        "export function Card() { return null; }\n",
    );
    write_file(
        dir.path(),
        "src/Card.stories.tsx",
        "export const Primary = {};\n",
    );
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    std::fs::remove_file(dir.path().join("src/Card.tsx")).expect("rm component");
    std::fs::remove_file(dir.path().join("src/Card.stories.tsx")).expect("rm story");
    commit_all(dir.path(), "delete the component and its story");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

/// `src/A.tsx` deleted and `src/A.stories.tsx` renamed to `src/B.stories.tsx`
/// on `feature` (padding keeps rename detection above its threshold).
fn repo_with_deleted_component_and_renamed_story() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
    write_file(
        dir.path(),
        "src/A.tsx",
        "export function A() { return null; }\n",
    );
    let story: String = "export const Primary = {};\n".to_string()
        + &(0..20)
            .map(|i| format!("export const Variant{i} = {{ args: {{ n: {i} }} }};\n"))
            .collect::<String>();
    write_file(dir.path(), "src/A.stories.tsx", &story);
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    std::fs::remove_file(dir.path().join("src/A.tsx")).expect("rm component");
    run(
        dir.path(),
        &["mv", "src/A.stories.tsx", "src/B.stories.tsx"],
    );
    commit_all(dir.path(), "delete the component and rename its story");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

#[tokio::test]
async fn renamed_paired_story_is_named_by_its_new_path_over_http() {
    let ctx = build_ctx(repo_with_deleted_component_and_renamed_story());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = files.as_array().expect("files array");
    let component = files
        .iter()
        .find(|f| f["path"] == "src/A.tsx")
        .expect("A.tsx entry");
    assert_eq!(component["kind"]["type"], "deleted");
    assert_eq!(component["stories_path"], "src/B.stories.tsx");
    let story = files
        .iter()
        .find(|f| f["path"] == "src/B.stories.tsx")
        .expect("B.stories.tsx entry");
    assert_eq!(story["kind"]["type"], "renamed");
    assert_eq!(story["stories_path"], "src/B.stories.tsx");

    let (status, body) = send(
        &ctx.router,
        "GET",
        &storybook_url(session_id, "src/B.stories.tsx"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // The response does not echo the looked-up paths; `idle` (not `absent`)
    // on both sides means the base side found the story at its old path
    // `src/A.stories.tsx` and the head side at `src/B.stories.tsx`, each
    // covered by the root project. The exact old/new split is pinned in
    // core's `storybook_lookup` tests.
    assert_eq!(body["base"]["state"], "idle");
    assert_eq!(body["head"]["state"], "idle");
}

#[tokio::test]
async fn files_reports_stories_path_via_the_base_tree_for_a_deleted_component() {
    let ctx = build_ctx(repo_with_deleted_component_and_story());
    let repo = register_repo(&ctx.router, ctx.repo_dir.path()).await;
    let session =
        create_local_branch_session(&ctx.router, repo["id"].as_i64().unwrap(), "feature").await;
    let session_id = session["id"].as_i64().unwrap();

    let (status, files) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/files"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let files = files.as_array().expect("files array");
    let component = files
        .iter()
        .find(|f| f["path"] == "src/Card.tsx")
        .expect("Card.tsx entry");
    assert_eq!(component["kind"]["type"], "deleted");
    assert_eq!(component["stories_path"], "src/Card.stories.tsx");
}
