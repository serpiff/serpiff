//! The Develop mode's routes (docs/design.md §59, Issue #1093): creating and
//! adopting a worktree, the 400/409 answers, and deleting one through
//! `DELETE /api/sessions/{id}` (dirty → 409 `worktree_dirty` → `?force=1`).
//! Real git, a local bare repository as `origin`; GitHub is never reached.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::broadcast;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::{
    NewRepo, NewSession, RepoId, SessionId, SessionKind, Store, WorktreeMode,
};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::Event;

struct Ctx {
    router: Router,
    service: Arc<SessionService>,
    repo_id: RepoId,
    clone: TempDir,
    root: TempDir,
    _bare: TempDir,
}

fn config(root: &Path) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: root.join("worktrees"),
        develop_worktree_root: root.join("develop"),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: root.join("lfs-cache"),
        cargo_target_root: root.join("cargo-target"),
        kotlin_lsp_root: root.join("kotlin-lsp"),
        swiftpm_scratch_root: root.join("swiftpm-scratch"),
        jdtls_data_root: root.join("jdtls"),
        roslyn_artifacts_root: root.join("csharp"),
        clangd_data_root: root.join("cpp"),
        xcode_data_root: root.join("xcode"),
        lsp_orphans_root: root.join("lsp-orphans"),
        setup_logs_root: root.join("setup-logs"),
        storybook_root: root.join("storybook"),
        bot_avatars_root: root.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        suggestions: Default::default(),
    }
}

fn build_ctx() -> Ctx {
    assemble(None).0
}

/// A GitHub API mock: path (without the query) -> (status, body); 404 for anything else.
struct Mock {
    url: String,
    routes: Arc<Mutex<HashMap<String, (u16, String)>>>,
}

impl Mock {
    async fn spawn() -> Mock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let routes: Arc<Mutex<HashMap<String, (u16, String)>>> = Default::default();
        let r = Arc::clone(&routes);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let r = Arc::clone(&r);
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
                    let (status, body) = r
                        .lock()
                        .unwrap()
                        .get(&path)
                        .cloned()
                        .unwrap_or((404, r#"{"message":"Not Found"}"#.to_string()));
                    let response = format!(
                        "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Mock { url, routes }
    }

    /// `GET /repos/o/r/pulls/{number}`: a PR whose head is `branch`, in `o/r` or (`fork`) in
    /// `x/r`.
    fn set_pull(&self, number: u64, branch: &str, state: &str, fork: bool) {
        let sha = "a".repeat(40);
        let head_repo = if fork { "x/r" } else { "o/r" };
        self.routes.lock().unwrap().insert(
            format!("/repos/o/r/pulls/{number}"),
            (
                200,
                json!({
                    "number": number, "title": format!("PR {number}"), "state": state,
                    "head": { "sha": sha, "ref": branch, "label": format!("x:{branch}"),
                              "repo": { "full_name": head_repo, "private": false } },
                    "base": { "sha": sha, "ref": "main",
                              "repo": { "full_name": "o/r", "private": false } },
                })
                .to_string(),
            ),
        );
    }
}

/// [`build_ctx`] with a GitHub mock and the event stream.
async fn build_ctx_gh() -> (Ctx, Mock, broadcast::Sender<Event>) {
    let mock = Mock::spawn().await;
    let (ctx, events) = assemble(Some(mock.url.clone()));
    (ctx, mock, events.unwrap())
}

fn assemble(gh: Option<String>) -> (Ctx, Option<broadcast::Sender<Event>>) {
    assemble_with(gh, false)
}

/// `conflict`: the Develop root is inside the managed one (`develop_root_conflict`).
fn assemble_with(gh: Option<String>, conflict: bool) -> (Ctx, Option<broadcast::Sender<Event>>) {
    let upstream = init_repo().0;
    write_file(upstream.path(), "a.txt", "hello\n");
    commit_all(upstream.path(), "init");
    let bare = TempDir::new().unwrap();
    let bare_path = bare.path().join("origin.git");
    run(
        bare.path(),
        &[
            "clone",
            "-q",
            "--bare",
            upstream.path().to_str().unwrap(),
            bare_path.to_str().unwrap(),
        ],
    );
    let clone = init_repo().0;
    run(
        clone.path(),
        &["remote", "add", "origin", bare_path.to_str().unwrap()],
    );
    run(clone.path(), &["fetch", "-q", "origin"]);
    run(clone.path(), &["branch", "main", "origin/main"]);
    run(clone.path(), &["checkout", "-q", "main"]);

    let root = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let repo_id = store
        .insert_repo(&NewRepo {
            path: clone.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let mut cfg = config(root.path());
    if conflict {
        cfg.develop_worktree_root = cfg.worktree_root.join("develop");
    }
    let service = Arc::new(SessionService::new(store, cfg));
    let (router, events) = match gh {
        Some(url) => {
            let (router, events, ..) = serpiff_server::app_with_github_api(
                Arc::clone(&service),
                Some((url, "tok".to_string())),
            );
            (router, Some(events))
        }
        None => (serpiff_server::app(Arc::clone(&service)).0, None),
    };
    (
        Ctx {
            router,
            service,
            repo_id,
            clone,
            root,
            _bare: bare,
        },
        events,
    )
}

async fn call(
    router: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(uri);
    let body = match body {
        Some(b) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&b).unwrap())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, value)
}

impl Ctx {
    fn url(&self) -> String {
        format!("/api/repos/{}/develop", self.repo_id.0)
    }

    async fn create(&self, name: &str, branch: &str) -> (StatusCode, Value) {
        call(
            &self.router,
            "POST",
            &self.url(),
            Some(json!({ "name": name, "branch": branch })),
        )
        .await
    }

    fn worktree(&self, name: &str) -> PathBuf {
        self.root.path().join("develop").join("r").join(name)
    }

    fn has_branch(&self, branch: &str) -> bool {
        serpiff_core::git::Repo::open(self.clone.path())
            .unwrap()
            .local_branch_exists(branch)
    }
}

#[tokio::test]
async fn creating_a_worktree_returns_the_session_and_lists_it() {
    let ctx = build_ctx();
    let (status, body) = ctx.create("fix-login", "noi/fix-login").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["worktree_mode"], json!("develop"));
    assert_eq!(body["develop"], json!(true));
    assert_eq!(body["kind"]["name"], json!("noi/fix-login"));
    assert_eq!(body["base_ref"], json!("origin/main"));
    assert_eq!(body["notes"], json!([]));
    assert_eq!(
        body["worktree_path"],
        json!(ctx.worktree("fix-login").display().to_string())
    );
    assert!(ctx.worktree("fix-login").join("a.txt").exists());

    let id = body["id"].as_i64().unwrap();
    let (_, list) = call(&ctx.router, "GET", "/api/sessions", None).await;
    assert_eq!(list[0]["id"], json!(id));
    assert_eq!(list[0]["develop"], json!(true));
    let (_, status_list) = call(&ctx.router, "GET", "/api/develop/status", None).await;
    // A session with no chat row yet is not listed (docs/design.md §59): the
    // first connection without `chat` makes its default chat.
    assert_eq!(status_list, json!([]));
    ctx.service
        .store()
        .default_claude_chat(serpiff_core::store::SessionId(id))
        .unwrap();
    let (_, status_list) = call(&ctx.router, "GET", "/api/develop/status", None).await;
    let chat_id = status_list[0]["chat_id"].as_i64().unwrap();
    assert_eq!(
        status_list,
        json!([{ "session_id": id, "chat_id": chat_id, "title": "", "claude": null, "removing": false }])
    );

    // The repository list says where its Develop worktrees go.
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(
        repos[0]["develop_worktree_dir"],
        json!(
            ctx.root
                .path()
                .join("develop")
                .join("r")
                .display()
                .to_string()
        )
    );
}

/// A stacked PR's next layer is based on the previous layer's local branch,
/// which is not on `origin` (docs/design.md §65 "範囲外").
#[tokio::test]
async fn a_local_only_branch_can_be_the_base_ref() {
    let ctx = build_ctx();
    let clone = ctx.clone.path();
    run(clone, &["checkout", "-q", "-b", "noi/layer-1"]);
    write_file(clone, "layer1.txt", "one\n");
    commit_all(clone, "layer 1");
    run(clone, &["checkout", "-q", "main"]);

    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "name": "layer-2", "branch": "noi/layer-2", "base_ref": "noi/layer-1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["base_ref"], json!("noi/layer-1"));
    assert!(ctx.worktree("layer-2").join("layer1.txt").exists());
    assert!(ctx.has_branch("noi/layer-2"));
}

#[tokio::test]
async fn bad_requests_are_400_and_clashes_are_409_with_a_code() {
    let ctx = build_ctx();
    for body in [
        json!({}),
        json!({ "name": "a" }),
        json!({ "name": "a", "branch": "b", "existing_path": "/x" }),
        json!({ "name": "a b", "branch": "b" }),
        json!({ "name": "ok", "branch": "bad branch" }),
    ] {
        let (status, _) = call(&ctx.router, "POST", &ctx.url(), Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    let (status, _) = ctx.create("first", "first").await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = ctx.create("first", "other").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], json!("path_exists"));
    // A worktree has the branch: it is adopted, not a 409 (Issue #1129).
    let (status, body) = ctx.create("second", "first").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!ctx.worktree("second").exists());
    let (status, _) = call(
        &ctx.router,
        "POST",
        "/api/repos/999/develop",
        Some(json!({ "name": "a", "branch": "b" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn adopting_an_existing_worktree_by_path() {
    let ctx = build_ctx();
    let wt = ctx.root.path().join("mine");
    run(
        ctx.clone.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "mine",
            wt.to_str().unwrap(),
            "main",
        ],
    );
    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "existing_path": wt.display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["worktree_mode"], json!("external"));
    assert_eq!(body["develop"], json!(true));
    // Adopting it again finds the same session.
    let (status, again) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "existing_path": wt.display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["id"], body["id"]);
    // A path that is not a worktree is a 400.
    let (status, _) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "existing_path": ctx.root.path().display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Deleting it does not touch the disk.
    let id = body["id"].as_i64().unwrap();
    let (status, _) = call(&ctx.router, "DELETE", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(wt.exists());
    assert!(ctx.has_branch("mine"));
}

#[tokio::test]
async fn deleting_a_dirty_worktree_needs_force() {
    let ctx = build_ctx();
    let (_, body) = ctx.create("dirty", "dirty").await;
    let id = body["id"].as_i64().unwrap();
    let wt = ctx.worktree("dirty");
    write_file(&wt, "scratch.txt", "x\n");

    let uri = format!("/api/sessions/{id}");
    let remove = format!("{uri}?remove_worktree=1");
    let (status, body) = call(&ctx.router, "DELETE", &remove, None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], json!("worktree_dirty"));
    assert!(wt.exists());
    let (status, _) = call(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = call(&ctx.router, "DELETE", &format!("{remove}&force=1"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!wt.exists());
    // No commit of its own: the branch went with it.
    assert!(!ctx.has_branch("dirty"));
    let (status, _) = call(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn deleting_keeps_an_unpushed_branch_and_says_so() {
    let ctx = build_ctx();
    let (_, body) = ctx.create("work", "work").await;
    let id = body["id"].as_i64().unwrap();
    let wt = ctx.worktree("work");
    write_file(&wt, "b.txt", "b\n");
    commit_all(&wt, "work");

    let (status, body) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["notes"],
        json!([{ "code": "kept_branch", "branch": "work" }])
    );
    assert!(!wt.exists());
    assert!(ctx.has_branch("work"));
}

#[tokio::test]
async fn deleting_the_repository_leaves_develop_worktrees_on_disk() {
    let ctx = build_ctx();
    let (_, _) = ctx.create("stay", "stay").await;
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/repos/{}", ctx.repo_id.0),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(ctx.worktree("stay").exists());
    let _ = &ctx.service;
}

#[tokio::test]
async fn a_plain_delete_only_forgets_the_session_and_force_alone_means_nothing() {
    let ctx = build_ctx();
    let (_, body) = ctx.create("keep", "keep").await;
    let id = body["id"].as_i64().unwrap();
    let wt = ctx.worktree("keep");
    write_file(&wt, "scratch.txt", "x\n");
    // Dirty, but nothing on the disk is touched, so nothing to refuse.
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?force=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(wt.join("scratch.txt").exists());
    assert!(ctx.has_branch("keep"));
    let (status, _) = call(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn adopting_a_detached_or_managed_worktree_is_a_400_with_a_code() {
    let ctx = build_ctx();
    let wt = ctx.root.path().join("detached");
    run(
        ctx.clone.path(),
        &[
            "worktree",
            "add",
            "-q",
            "--detach",
            wt.to_str().unwrap(),
            "main",
        ],
    );
    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "existing_path": wt.display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], json!("detached_head"));

    let (status, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "main" }, "base_ref": "origin/main" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    let id = session["id"].as_i64().unwrap();
    let service = ctx.service.clone();
    let record = tokio::task::spawn_blocking(move || {
        service
            .assign_managed_worktree(serpiff_core::store::SessionId(id))
            .unwrap();
        service
            .store()
            .get_session(serpiff_core::store::SessionId(id))
            .unwrap()
            .unwrap()
    })
    .await
    .unwrap();
    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "existing_path": record.worktree_path.display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], json!("managed_worktree"));
}

#[tokio::test]
async fn adopting_a_branch_that_has_another_session_is_a_409_with_that_session() {
    let ctx = build_ctx();
    run(ctx.clone.path(), &["branch", "mine", "main"]);
    // A session for the branch `mine` that has no worktree of its own (a managed one).
    let (status, existing) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "mine" }, "base_ref": "origin/main" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{existing}");
    let wt = ctx.root.path().join("mine-wt");
    // `mine` is free to check out only when no worktree holds it: the managed session has none.
    run(
        ctx.clone.path(),
        &["worktree", "add", "-q", wt.to_str().unwrap(), "mine"],
    );
    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "existing_path": wt.display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["existing_session_id"], existing["id"]);
}

#[tokio::test]
async fn clone_true_makes_the_default_branch_row_a_session_and_reuses_it() {
    let ctx = build_ctx();
    let (status, first) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["develop"], json!(true));
    assert_eq!(first["worktree_mode"], json!("external"));
    assert_eq!(first["kind"]["name"], json!("main"));
    assert!(first["worktree_path"].is_string());
    // The same row again: the same session.
    let (status, again) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["id"], first["id"]);
    let (_, listed) = call(&ctx.router, "GET", "/api/develop/status", None).await;
    // No chat yet, so no row in the status (docs/design.md §59).
    assert_eq!(listed.as_array().unwrap().len(), 0);
    // Deleting it never touches the clone, even asked to remove.
    let id = first["id"].as_i64().unwrap();
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1&force=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(ctx.clone.path().join(".git").exists());
}

#[tokio::test]
async fn clone_true_adopts_an_existing_review_session_of_the_clone() {
    let ctx = build_ctx();
    let (status, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": ctx.repo_id.0,
            "kind": { "type": "local_branch", "name": "main" },
            "base_ref": "origin/main",
            "external_worktree": ctx.clone.path().display().to_string(),
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    assert_eq!(session["develop"], json!(false));
    let (status, joined) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{joined}");
    assert_eq!(joined["id"], session["id"]);
    assert_eq!(joined["develop"], json!(true));
}

#[tokio::test]
async fn clone_true_on_a_detached_clone_is_a_400_and_mixed_bodies_are_refused() {
    let ctx = build_ctx();
    run(ctx.clone.path(), &["checkout", "-q", "--detach"]);
    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], json!("detached_head"));
    for body in [
        json!({ "clone": true, "name": "a", "branch": "b" }),
        json!({ "clone": true, "existing_path": "/x" }),
        json!({ "clone": false }),
    ] {
        let (status, _) = call(&ctx.router, "POST", &ctx.url(), Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
}

#[tokio::test]
async fn the_repository_list_carries_the_branch_the_clone_has_checked_out() {
    let ctx = build_ctx();
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_branch"], json!("main"));
    run(ctx.clone.path(), &["checkout", "-q", "-b", "other"]);
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_branch"], json!("other"));
    run(ctx.clone.path(), &["checkout", "-q", "--detach"]);
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_branch"], serde_json::Value::Null);
}

#[cfg(unix)]
#[tokio::test]
async fn the_repository_list_matches_the_clone_session_through_a_symlink() {
    let ctx = build_ctx();
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_session_id"], serde_json::Value::Null);
    // A session written with a path that reaches the clone through a symlink.
    let link = ctx.root.path().join("link-to-clone");
    std::os::unix::fs::symlink(ctx.clone.path(), &link).unwrap();
    let (status, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": ctx.repo_id.0,
            "kind": { "type": "local_branch", "name": "main" },
            "base_ref": "origin/main",
            "external_worktree": link.display().to_string(),
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    // Not in the Develop list yet: not the row's.
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_session_id"], serde_json::Value::Null);
    // Choosing the row finds that same session (not a second one) and puts it in the list.
    let (status, joined) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{joined}");
    assert_eq!(joined["id"], session["id"]);
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["clone_session_id"], session["id"]);
}

/// `GET /api/develop/status` lists every saved chat of the Develop sessions
/// (also those with no process), by session and chat id, with its name
/// (docs/design.md §59).
#[tokio::test]
async fn status_lists_each_chat_of_a_develop_session_in_order() {
    use serpiff_core::store::SessionId;
    let ctx = build_ctx();
    let mut ids = Vec::new();
    for name in ["one", "two"] {
        let (status, body) = call(
            &ctx.router,
            "POST",
            &ctx.url(),
            Some(json!({ "name": name, "branch": name })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        ids.push(body["id"].as_i64().unwrap());
    }
    let store = ctx.service.store();
    // Made out of order: the answer goes by session, then chat id.
    let second_of_two = store.insert_claude_chat(SessionId(ids[1])).unwrap();
    let first_of_one = store.insert_claude_chat(SessionId(ids[0])).unwrap();
    let second_of_one = store.insert_claude_chat(SessionId(ids[0])).unwrap();
    store
        .set_claude_chat_title(second_of_one, Some("fix the bug"))
        .unwrap();
    let (code, listed) = call(&ctx.router, "GET", "/api/develop/status", None).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(
        listed,
        json!([
            { "session_id": ids[0], "chat_id": first_of_one.0, "title": "", "claude": null, "removing": false },
            { "session_id": ids[0], "chat_id": second_of_one.0, "title": "fix the bug", "claude": null, "removing": false },
            { "session_id": ids[1], "chat_id": second_of_two.0, "title": "", "claude": null, "removing": false },
        ])
    );
}

// --- Moving a Review session to the Develop mode (docs/design.md §59) -----------------------

fn git_out(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?} failed");
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

impl Ctx {
    /// Makes `branch` on the clone with one commit on top of main and pushes it to `origin`;
    /// returns the commit. The clone ends up on main, with the local branch left in place.
    fn push_branch(&self, branch: &str) -> String {
        let c = self.clone.path();
        run(c, &["checkout", "-q", "-b", branch, "main"]);
        write_file(c, &format!("{branch}.txt"), "x\n");
        commit_all(c, &format!("work on {branch}"));
        run(c, &["push", "-q", "origin", branch]);
        run(c, &["checkout", "-q", "main"]);
        git_out(c, &["rev-parse", branch])
    }

    /// A commit on top of `branch` (pushed when `push`), made in a scratch worktree; the clone's
    /// own checkout is untouched. Returns the new commit.
    fn advance_branch(&self, branch: &str, push: bool, content: &str) -> String {
        let wt = self.root.path().join(format!("scratch-{branch}"));
        run(
            self.clone.path(),
            &["worktree", "add", "-q", wt.to_str().unwrap(), branch],
        );
        write_file(&wt, &format!("{branch}-more.txt"), content);
        commit_all(&wt, "more");
        if push {
            run(&wt, &["push", "-q", "origin", branch]);
        }
        let sha = git_out(&wt, &["rev-parse", "HEAD"]);
        run(
            self.clone.path(),
            &["worktree", "remove", "--force", wt.to_str().unwrap()],
        );
        sha
    }

    async fn assign(&self, id: i64) {
        let service = self.service.clone();
        tokio::task::spawn_blocking(move || {
            service.assign_managed_worktree(SessionId(id)).unwrap()
        })
        .await
        .unwrap();
    }

    /// A managed `local_branch` session of `branch` that holds a slot.
    async fn managed_branch(&self, branch: &str) -> i64 {
        let (status, body) = call(
            &self.router,
            "POST",
            "/api/sessions",
            Some(json!({ "repo_id": self.repo_id.0, "kind": { "type": "local_branch", "name": branch }, "base_ref": "origin/main" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let id = body["id"].as_i64().unwrap();
        self.assign(id).await;
        id
    }

    /// A managed pull request session of `number` (head: `sha`) that holds a slot.
    async fn managed_pr(&self, number: u64, sha: &str, head_label: &str) -> i64 {
        let store = self.service.store();
        let id = store
            .insert_session(&NewSession {
                repo_id: self.repo_id,
                kind: SessionKind::PullRequest { number },
                title: Some(format!("PR {number}")),
                base_ref: "origin/main".to_string(),
                head_sha: sha.parse().unwrap(),
                merge_base_sha: git_out(self.clone.path(), &["rev-parse", "main"])
                    .parse()
                    .unwrap(),
                worktree_path: PathBuf::new(),
                worktree_mode: WorktreeMode::Managed,
            })
            .unwrap();
        store
            .update_session_head_label(id, Some(head_label))
            .unwrap();
        self.assign(id.0).await;
        id.0
    }

    async fn move_to_develop(&self, id: i64, body: Value) -> (StatusCode, Value) {
        call(
            &self.router,
            "POST",
            &format!("/api/sessions/{id}/develop"),
            Some(body),
        )
        .await
    }

    async fn plan_of(&self, id: i64) -> Value {
        let (status, body) = call(
            &self.router,
            "GET",
            &format!("/api/sessions/{id}/develop"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    fn record(&self, id: i64) -> serpiff_core::store::SessionRecord {
        self.service
            .store()
            .get_session(SessionId(id))
            .unwrap()
            .unwrap()
    }

    /// Whether `id` still holds a slot of the pool.
    fn has_slot(&self, id: i64) -> bool {
        self.service
            .store()
            .managed_slot_of_session(SessionId(id))
            .unwrap()
            .is_some()
    }

    fn branch_in(&self, dir: &Path) -> String {
        git_out(dir, &["symbolic-ref", "--short", "HEAD"])
    }
}

#[tokio::test]
async fn a_branch_session_moves_to_its_own_branch_and_keeps_its_marks() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let slot = ctx.record(id).worktree_path;
    assert!(ctx.has_slot(id) && slot.exists());
    ctx.service
        .store()
        .upsert_file_state(
            SessionId(id),
            "feat.txt",
            serpiff_core::store::FileStatePatch {
                viewed: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
    let before = git_out(ctx.clone.path(), &["rev-parse", "feat"]);

    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The same row, not a new session.
    assert_eq!(body["id"].as_i64(), Some(id));
    assert_eq!(body["notes"], json!([]));
    let wt = ctx.worktree("feat");
    let rec = ctx.record(id);
    assert_eq!(rec.worktree_path, wt);
    assert_eq!(rec.worktree_mode, WorktreeMode::Develop);
    assert!(rec.develop);
    assert_eq!(
        ctx.service
            .store()
            .get_develop_branch(SessionId(id))
            .unwrap()
            .as_deref(),
        Some("feat")
    );
    assert_eq!(ctx.branch_in(&wt), "feat");
    // The branch is as it was; its upstream is not touched (none was set).
    assert_eq!(git_out(ctx.clone.path(), &["rev-parse", "feat"]), before);
    assert!(
        std::process::Command::new("git")
            .arg("-C")
            .arg(&wt)
            .args(["rev-parse", "--abbrev-ref", "feat@{upstream}"])
            .output()
            .unwrap()
            .stdout
            .is_empty()
    );
    // The slot went back to the pool (its directory stays for the next owner).
    assert!(!ctx.has_slot(id));
    assert!(slot.exists());
    assert_eq!(
        ctx.service
            .store()
            .list_managed_slots(ctx.repo_id)
            .unwrap()
            .iter()
            .filter(|s| s.session_id.is_some())
            .count(),
        0
    );
    // Viewed marks stay on the row.
    let states = ctx.service.store().list_file_states(SessionId(id)).unwrap();
    assert!(states.iter().any(|f| f.path == "feat.txt" && f.viewed));
    // It is a Develop session now: listed, and a second move changes nothing.
    let (status, again) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(ctx.record(id).worktree_path, wt);
}

#[tokio::test]
async fn a_chosen_name_is_the_directory() {
    let ctx = build_ctx();
    ctx.push_branch("noi/fix-login");
    let id = ctx.managed_branch("noi/fix-login").await;
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["default_name"], json!("noi-fix-login"));
    let (status, body) = ctx.move_to_develop(id, json!({ "name": "mine" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(ctx.record(id).worktree_path, ctx.worktree("mine"));
}

#[tokio::test]
async fn a_pr_without_its_head_locally_tracks_origin() {
    let (ctx, mock, events) = build_ctx_gh().await;
    let mut rx = events.subscribe();
    let sha = ctx.push_branch("prb");
    // Only `origin` has it.
    run(ctx.clone.path(), &["branch", "-q", "-D", "prb"]);
    run(
        ctx.clone.path(),
        &["update-ref", "-d", "refs/remotes/origin/prb"],
    );
    mock.set_pull(7, "prb", "open", false);
    let id = ctx.managed_pr(7, &sha, "prb").await;

    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["action"], json!("move"));
    assert_eq!(plan["branch"], json!("prb"));
    assert_eq!(plan["upstream"], json!("origin/prb"));
    assert_eq!(plan["refusal"], Value::Null);
    // Reading changes nothing.
    assert!(ctx.has_slot(id) && !ctx.has_branch("prb"));

    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["notes"], json!([]));
    let wt = ctx.worktree("prb");
    assert_eq!(ctx.branch_in(&wt), "prb");
    assert_eq!(
        git_out(&wt, &["rev-parse", "--abbrev-ref", "prb@{upstream}"]),
        "origin/prb"
    );
    assert_eq!(git_out(&wt, &["rev-parse", "HEAD"]), sha);
    let rec = ctx.record(id);
    // Still the pull request's session, now with a Develop worktree.
    assert!(matches!(rec.kind, SessionKind::PullRequest { number: 7 }));
    assert_eq!(rec.worktree_mode, WorktreeMode::Develop);
    assert!(rec.develop && !ctx.has_slot(id));
    assert_eq!(
        ctx.service
            .store()
            .get_develop_branch(SessionId(id))
            .unwrap()
            .as_deref(),
        Some("prb")
    );
    // The web is told.
    let mut told = false;
    while let Ok(ev) = rx.try_recv() {
        told |= matches!(ev, Event::SessionUpdated { session_id } if session_id.0 == id);
    }
    assert!(told);
}

#[tokio::test]
async fn a_pr_head_behind_origin_is_fast_forwarded_and_a_diverged_one_is_kept_with_a_note() {
    // GitHub cannot be reached (no mock route): the stored label and state are used.
    let (ctx, _mock, _) = build_ctx_gh().await;
    let c1 = ctx.push_branch("ff");
    let c2 = ctx.advance_branch("ff", true, "y\n");
    run(ctx.clone.path(), &["branch", "-q", "-f", "ff", &c1]);
    let id = ctx.managed_pr(8, &c2, "ff").await;
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["notes"], json!([]));
    assert_eq!(git_out(ctx.clone.path(), &["rev-parse", "ff"]), c2);
    assert_eq!(ctx.branch_in(&ctx.worktree("ff")), "ff");

    let b1 = ctx.push_branch("div");
    let remote = ctx.advance_branch("div", true, "remote\n");
    run(ctx.clone.path(), &["branch", "-q", "-f", "div", &b1]);
    let local = ctx.advance_branch("div", false, "local\n");
    assert_ne!(local, remote);
    let id = ctx.managed_pr(9, &remote, "div").await;
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["notes"],
        json!([{ "code": "branch_diverged", "branch": "div" }])
    );
    // The local commits are kept as they are.
    assert_eq!(git_out(ctx.clone.path(), &["rev-parse", "div"]), local);
}

#[tokio::test]
async fn a_branch_checked_out_elsewhere_is_used_as_an_external_worktree() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let other = ctx.root.path().join("my-feat");
    run(
        ctx.clone.path(),
        &["worktree", "add", "-q", other.to_str().unwrap(), "feat"],
    );
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["action"], json!("adopt"));
    assert_eq!(
        crate_canon(Path::new(plan["existing_worktree"].as_str().unwrap())),
        crate_canon(&other)
    );
    assert_eq!(plan["refusal"], Value::Null);

    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rec = ctx.record(id);
    assert_eq!(rec.worktree_mode, WorktreeMode::External);
    assert!(rec.develop);
    assert_eq!(crate_canon(&rec.worktree_path), crate_canon(&other));
    assert!(!ctx.has_slot(id));
    // Nothing was made under the Develop root, and the branch is not ours to clean up.
    assert!(!ctx.worktree("feat").exists());
    assert_eq!(
        ctx.service
            .store()
            .get_develop_branch(SessionId(id))
            .unwrap(),
        None
    );
}

fn crate_canon(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap()
}

#[tokio::test]
async fn refusals_come_before_anything_changes() {
    let (ctx, mock, _) = build_ctx_gh().await;
    let sha = ctx.push_branch("prb");

    // A fork's PR.
    mock.set_pull(1, "prb", "open", true);
    let id = ctx.managed_pr(1, &sha, "x:prb").await;
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], json!("fork_pr"));
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["refusal"]["code"], json!("fork_pr"));
    assert!(ctx.has_slot(id));

    // Not open (GitHub says so, whatever was stored).
    mock.set_pull(2, "prb", "closed", false);
    let id2 = ctx.managed_pr(2, &sha, "prb").await;
    let (status, body) = ctx.move_to_develop(id2, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("pr_not_open"));
    assert!(ctx.has_slot(id2));

    // Work in the slot: untracked, then committed.
    let id3 = ctx.managed_branch("prb").await;
    let slot = ctx.record(id3).worktree_path;
    write_file(&slot, "scratch.txt", "x\n");
    let (status, body) = ctx.move_to_develop(id3, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("worktree_dirty"));
    let plan = ctx.plan_of(id3).await;
    assert_eq!(plan["refusal"]["code"], json!("worktree_dirty"));
    assert_eq!(plan["branch"], json!("prb"));
    commit_all(&slot, "moved");
    let (status, body) = ctx.move_to_develop(id3, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("head_moved"));
    let rec = ctx.record(id3);
    assert!(ctx.has_slot(id3) && rec.worktree_path == slot);
    assert_eq!(rec.worktree_mode, WorktreeMode::Managed);
    assert!(!rec.develop);
    // The commit is still there.
    assert_eq!(
        git_out(&slot, &["log", "-1", "--format=%s"]),
        "moved".to_string()
    );
}

#[tokio::test]
async fn a_directory_in_the_way_is_a_409_and_changes_nothing() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    std::fs::create_dir_all(ctx.worktree("feat")).unwrap();
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("path_exists"));
    assert!(ctx.has_slot(id));
    assert_eq!(ctx.record(id).worktree_mode, WorktreeMode::Managed);
    // Another name works.
    let (status, body) = ctx.move_to_develop(id, json!({ "name": "other" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(ctx.record(id).worktree_path, ctx.worktree("other"));
}

#[tokio::test]
async fn external_and_develop_sessions_only_get_marked() {
    let ctx = build_ctx();
    // Develop already: nothing happens.
    let (_, created) = ctx.create("dev", "dev").await;
    let dev = created["id"].as_i64().unwrap();
    let plan = ctx.plan_of(dev).await;
    assert_eq!(plan["action"], json!("open"));
    let (status, body) = ctx.move_to_develop(dev, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(ctx.record(dev).worktree_path, ctx.worktree("dev"));

    // An External Review session (its own worktree).
    run(ctx.clone.path(), &["branch", "ext", "main"]);
    let wt = ctx.root.path().join("ext-wt");
    run(
        ctx.clone.path(),
        &["worktree", "add", "-q", wt.to_str().unwrap(), "ext"],
    );
    let (status, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "ext" }, "base_ref": "origin/main", "external_worktree": wt.display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    let ext = session["id"].as_i64().unwrap();
    assert!(!ctx.record(ext).develop);
    let plan = ctx.plan_of(ext).await;
    assert_eq!(plan["action"], json!("adopt"));
    assert_eq!(plan["branch"], json!("ext"));
    let (status, body) = ctx.move_to_develop(ext, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rec = ctx.record(ext);
    assert!(rec.develop);
    assert_eq!(rec.worktree_mode, WorktreeMode::External);
    assert_eq!(rec.worktree_path, wt);

    // A detached HEAD cannot be listed.
    run(ctx.clone.path(), &["branch", "det", "main"]);
    let wt = ctx.root.path().join("det-wt");
    run(
        ctx.clone.path(),
        &["worktree", "add", "-q", wt.to_str().unwrap(), "det"],
    );
    let (_, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "det" }, "base_ref": "origin/main", "external_worktree": wt.display().to_string() })),
    )
    .await;
    let det = session["id"].as_i64().unwrap();
    run(&wt, &["checkout", "-q", "--detach"]);
    let (status, body) = ctx.move_to_develop(det, json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], json!("detached_head"));
    assert!(!ctx.record(det).develop);
}

#[tokio::test]
async fn the_read_api_says_what_would_happen_for_a_missing_session_too() {
    let ctx = build_ctx();
    let (status, body) = call(&ctx.router, "GET", "/api/sessions/999/develop", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, _) = ctx.move_to_develop(999, json!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["action"], json!("move"));
    assert_eq!(plan["branch"], json!("feat"));
    assert_eq!(plan["upstream"], Value::Null);
    assert_eq!(plan["existing_worktree"], Value::Null);
    assert_eq!(plan["default_name"], json!("feat"));
    // `~`-abbreviated when the dest sits under the home directory, same as
    // the production handler (`routes::develop::move_plan`,
    // `serpiff_core::session::display_path`) — which it does on Windows,
    // where the temp dir tests run under lives under `%USERPROFILE%`
    // (unlike macOS's `/var/folders/...`, outside the home).
    let dest_dir = ctx.root.path().join("develop").join("r");
    assert_eq!(
        plan["dest_dir_display"],
        json!(serpiff_core::session::display_path(
            &dest_dir,
            std::env::home_dir().as_deref()
        ))
    );
}

#[tokio::test]
async fn a_branch_switched_to_in_the_own_slot_is_freed_and_taken() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let slot = ctx.record(id).worktree_path;
    // `git switch feat` in the slot: still the commit serpiff placed.
    run(&slot, &["switch", "-q", "feat"]);
    assert_eq!(ctx.branch_in(&slot), "feat");
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["action"], json!("move"));
    assert_eq!(plan["refusal"], Value::Null);
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rec = ctx.record(id);
    assert_eq!(rec.worktree_path, ctx.worktree("feat"));
    assert_eq!(rec.worktree_mode, WorktreeMode::Develop);
    assert_eq!(ctx.branch_in(&ctx.worktree("feat")), "feat");
    // The slot is detached and goes back to the pool; it is never kept as the session's worktree.
    assert!(!ctx.has_slot(id));
    assert!(
        std::process::Command::new("git")
            .arg("-C")
            .arg(&slot)
            .args(["symbolic-ref", "-q", "HEAD"])
            .output()
            .unwrap()
            .stdout
            .is_empty()
    );
}

#[tokio::test]
async fn a_branch_in_another_sessions_slot_is_a_branch_in_slot_409() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    ctx.push_branch("other");
    let id = ctx.managed_branch("feat").await;
    let other = ctx.managed_branch("other").await;
    let other_slot = ctx.record(other).worktree_path;
    run(&other_slot, &["switch", "-q", "feat"]);
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["refusal"]["code"], json!("branch_in_slot"));
    // The slot's path is a field of its own, so the web does not read the message.
    // Compared as real paths: git reports `/` separators and long names on Windows.
    assert_eq!(
        serpiff_lsp::canonical_path(Path::new(plan["refusal"]["path"].as_str().unwrap())),
        serpiff_lsp::canonical_path(&other_slot)
    );
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("branch_in_slot"));
    assert_eq!(
        serpiff_lsp::canonical_path(Path::new(body["path"].as_str().unwrap())),
        serpiff_lsp::canonical_path(&other_slot)
    );
    assert!(body["display_path"].is_string());
    // The message names the slot as the answer's `path` spells it (on Windows that can be the long form of a
    // short 8.3 temp path, so it is not compared with `other_slot`'s own spelling).
    assert!(
        body["error"]
            .as_str()
            .unwrap()
            .contains(body["path"].as_str().unwrap())
    );
    assert!(ctx.has_slot(id));
    assert_eq!(ctx.record(id).worktree_mode, WorktreeMode::Managed);
}

#[tokio::test]
async fn the_registered_clone_is_adopted_only_when_it_has_no_session() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    // The clone's own row (a session of its path) was made while it was on main.
    let (status, row) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{row}");
    run(ctx.clone.path(), &["checkout", "-q", "feat"]);
    // Another session has that worktree: refused.
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["refusal"]["code"], json!("session_already_exists"));
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["existing_session_id"], row["id"]);
    assert!(ctx.has_slot(id));
}

#[tokio::test]
async fn the_clone_without_a_session_becomes_the_external_worktree() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    run(ctx.clone.path(), &["checkout", "-q", "feat"]);
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rec = ctx.record(id);
    assert_eq!(rec.worktree_mode, WorktreeMode::External);
    assert_eq!(
        crate_canon(&rec.worktree_path),
        crate_canon(ctx.clone.path())
    );
    assert!(rec.develop && !ctx.has_slot(id));
}

#[tokio::test]
async fn a_pr_whose_head_has_a_branch_session_is_refused() {
    let (ctx, mock, _) = build_ctx_gh().await;
    let sha = ctx.push_branch("prb");
    mock.set_pull(5, "prb", "open", false);
    let id = ctx.managed_pr(5, &sha, "prb").await;
    let (status, existing) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "prb" }, "base_ref": "origin/main" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{existing}");
    // Not the worktree's own session (`session_already_exists`): the web opens this one in Review.
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["refusal"]["code"], json!("branch_session_exists"));
    assert_eq!(plan["refusal"]["existing_session_id"], existing["id"]);
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("branch_session_exists"));
    assert_eq!(body["existing_session_id"], existing["id"]);
    assert!(ctx.has_slot(id));
}

#[tokio::test]
async fn develop_root_conflict_is_a_400_and_a_bad_name_is_refused_before_anything_stops() {
    let (ctx, _) = assemble_with(None, true);
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let plan = ctx.plan_of(id).await;
    assert_eq!(plan["refusal"]["code"], json!("develop_root_conflict"));
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], json!("develop_root_conflict"));

    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let (status, body) = ctx.move_to_develop(id, json!({ "name": "a/b" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(ctx.has_slot(id));
    let (status, _) = ctx.move_to_develop(id, json!({ "name": "-x" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(ctx.record(id).worktree_mode, WorktreeMode::Managed);
}

#[tokio::test]
async fn a_failed_fetch_is_a_note_for_a_head_at_hand_and_an_error_for_none() {
    let (ctx, _mock, _) = build_ctx_gh().await;
    let sha = ctx.push_branch("prb");
    let id = ctx.managed_pr(11, &sha, "prb").await;
    // Origin cannot be reached any more.
    run(
        ctx.clone.path(),
        &["remote", "set-url", "origin", "/nonexistent/origin.git"],
    );
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["notes"],
        json!([{ "code": "fetch_failed", "ref": "origin/prb" }])
    );
}

#[tokio::test]
async fn a_failed_fetch_with_nothing_at_hand_is_an_error() {
    let (ctx, _mock, _) = build_ctx_gh().await;
    let sha = ctx.push_branch("prb");
    run(ctx.clone.path(), &["branch", "-q", "-D", "prb"]);
    run(
        ctx.clone.path(),
        &["update-ref", "-d", "refs/remotes/origin/prb"],
    );
    let id = ctx.managed_pr(12, &sha, "prb").await;
    run(
        ctx.clone.path(),
        &["remote", "set-url", "origin", "/nonexistent/origin.git"],
    );
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert!(!status.is_success(), "{body}");
    assert!(ctx.has_slot(id));
    assert_eq!(ctx.record(id).worktree_mode, WorktreeMode::Managed);
    assert!(!ctx.worktree("prb").exists());
}

#[tokio::test]
async fn a_local_head_ahead_of_origin_is_used_without_a_note() {
    let (ctx, _mock, _) = build_ctx_gh().await;
    let c1 = ctx.push_branch("ahead");
    let local = ctx.advance_branch("ahead", false, "local only\n");
    assert_ne!(c1, local);
    let id = ctx.managed_pr(13, &c1, "ahead").await;
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["notes"], json!([]));
    assert_eq!(
        git_out(&ctx.worktree("ahead"), &["rev-parse", "HEAD"]),
        local
    );
}

#[tokio::test]
async fn a_session_without_a_slot_yet_moves_and_deleting_it_cleans_up() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    // Created but never opened: no slot, no worktree path.
    let (status, body) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "feat" }, "base_ref": "origin/main" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let id = body["id"].as_i64().unwrap();
    assert!(!ctx.has_slot(id));
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let wt = ctx.worktree("feat");
    assert_eq!(ctx.record(id).worktree_path, wt);
    assert!(ctx.record(id).develop);

    // The Develop deletion removes the worktree and the branch it recorded.
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!wt.exists());
    assert!(!ctx.has_branch("feat"));
}

#[tokio::test]
async fn a_failed_creation_puts_the_slot_back_on_its_branch() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let slot = ctx.record(id).worktree_path;
    run(&slot, &["switch", "-q", "feat"]);
    // `<develop root>/r` is a file: the directory for the worktree cannot be made.
    std::fs::create_dir_all(ctx.root.path().join("develop")).unwrap();
    std::fs::write(ctx.root.path().join("develop").join("r"), "x").unwrap();
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert!(!status.is_success(), "{body}");
    assert_eq!(ctx.branch_in(&slot), "feat");
    assert!(ctx.has_slot(id));
    let rec = ctx.record(id);
    assert_eq!(rec.worktree_mode, WorktreeMode::Managed);
    assert_eq!(rec.worktree_path, slot);
}

#[tokio::test]
async fn an_old_review_session_of_the_same_worktree_does_not_stop_a_move() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    // The clone is on `feat`; a Review session (not in the Develop list) has it as its External
    // worktree, under another branch name.
    run(ctx.clone.path(), &["checkout", "-q", "feat"]);
    let (status, old) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "main" }, "base_ref": "origin/main", "external_worktree": ctx.clone.path().display().to_string() })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{old}");
    assert!(!ctx.record(old["id"].as_i64().unwrap()).develop);
    let (status, body) = ctx.move_to_develop(id, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(ctx.record(id).worktree_mode, WorktreeMode::External);
}

/// `git_out` without the success check: for a `git config --get` that finds nothing.
fn git_out_unchecked(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

// ---- Issue #1129: the single Branch input (docs/design.md §59 "`Branch` の判定") ----

impl Ctx {
    /// A branch that exists on `origin` and in `refs/remotes/origin`, not locally.
    fn remote_only_branch(&self, branch: &str) {
        let clone = self.clone.path();
        run(clone, &["checkout", "-q", "-b", "tmp-remote-only", "main"]);
        write_file(clone, "remote.txt", "r\n");
        commit_all(clone, "remote work");
        run(
            clone,
            &["push", "-q", "origin", &format!("tmp-remote-only:{branch}")],
        );
        run(clone, &["checkout", "-q", "main"]);
        run(clone, &["branch", "-q", "-D", "tmp-remote-only"]);
        run(clone, &["fetch", "-q", "origin"]);
        assert!(!self.has_branch(branch));
    }

    async fn target(&self, query: &str) -> (StatusCode, Value) {
        call(
            &self.router,
            "GET",
            &format!("/api/repos/{}/develop/target?{query}", self.repo_id.0),
            None,
        )
        .await
    }
}

#[tokio::test]
async fn a_branch_checked_out_in_a_worktree_is_adopted_and_name_and_base_are_ignored() {
    let ctx = build_ctx();
    let wt = ctx.root.path().join("mine");
    run(
        ctx.clone.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "mine",
            wt.to_str().unwrap(),
            "main",
        ],
    );
    let (status, target) = ctx.target("branch=mine").await;
    assert_eq!(status, StatusCode::OK, "{target}");
    assert_eq!(target["kind"], json!("worktree"));
    assert_eq!(target["branch"], json!("mine"));
    assert_eq!(
        target["worktree"]["path"],
        json!(
            wt.canonicalize()
                .unwrap()
                .display()
                .to_string()
                .trim_start_matches(r"\\?\")
        )
    );
    assert_eq!(target["worktree"]["session_id"], Value::Null);
    assert_eq!(target["pull_request"], Value::Null);

    // `name` is not even checked, and `base_ref` is not used.
    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "name": "bad name!", "branch": "mine", "base_ref": "origin/nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["worktree_mode"], json!("external"));
    assert_eq!(body["develop"], json!(true));
    assert!(!ctx.worktree("bad name!").exists());
    // Again: the Develop session is returned.
    let (status, again) = ctx.create("other", "mine").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["id"], body["id"]);
    let (_, target) = ctx.target("branch=mine").await;
    assert_eq!(target["worktree"]["session_id"], body["id"]);
}

#[tokio::test]
async fn a_local_branch_gets_a_worktree_on_it_and_deleting_keeps_unpushed_work() {
    let ctx = build_ctx();
    run(ctx.clone.path(), &["branch", "wip", "main"]);
    let (status, target) = ctx.target("branch=wip").await;
    assert_eq!(status, StatusCode::OK, "{target}");
    assert_eq!(target["kind"], json!("branch"));
    assert_eq!(target["worktree"], Value::Null);

    // `base_ref` is ignored (it would be an error as a new branch's base).
    let (status, body) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "name": "wip", "branch": "wip", "base_ref": "origin/nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["worktree_mode"], json!("develop"));
    assert_eq!(body["kind"]["name"], json!("wip"));
    assert_eq!(body["base_ref"], json!("origin/main"));
    assert_eq!(body["develop_owns_branch"], json!(true));
    assert_eq!(
        git_out(&ctx.worktree("wip"), &["branch", "--show-current"]),
        "wip"
    );
    assert_eq!(
        ctx.service
            .store()
            .get_develop_branch(serpiff_core::store::SessionId(body["id"].as_i64().unwrap()))
            .unwrap(),
        Some("wip".to_string())
    );
    let (_, target) = ctx.target("branch=wip").await;
    assert_eq!(target["kind"], json!("worktree"));
    assert_eq!(target["worktree"]["session_id"], body["id"]);

    // Pushed (nothing of its own): the branch goes with the worktree.
    let id = body["id"].as_i64().unwrap();
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!ctx.worktree("wip").exists());
    assert!(!ctx.has_branch("wip"), "pushed (at main): deleted");

    // With a commit that is not pushed: the branch stays.
    run(ctx.clone.path(), &["branch", "wip2", "main"]);
    let (_, body) = ctx.create("wip2", "wip2").await;
    let wt = ctx.worktree("wip2");
    write_file(&wt, "own.txt", "x\n");
    commit_all(&wt, "own work");
    let id = body["id"].as_i64().unwrap();
    let (status, body) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["notes"],
        json!([{ "code": "kept_branch", "branch": "wip2" }])
    );
    assert!(ctx.has_branch("wip2"));
}

#[tokio::test]
async fn git_refusing_an_existing_branch_is_a_409_and_the_branch_stays() {
    let ctx = build_ctx();
    // The branch is checked out in a worktree that is gone (prunable): the suggestions leave it
    // out, so the branch is classified as free, but git still refuses to check it out twice.
    let gone = ctx.root.path().join("gone");
    run(
        ctx.clone.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "taken",
            gone.to_str().unwrap(),
            "main",
        ],
    );
    std::fs::remove_dir_all(&gone).unwrap();
    let tip = git_out(ctx.clone.path(), &["rev-parse", "taken"]);
    let (status, target) = ctx.target("branch=taken").await;
    assert_eq!(status, StatusCode::OK, "{target}");
    assert_eq!(target["kind"], json!("branch"));

    let (status, body) = ctx.create("taken", "taken").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("branch_exists"));
    assert!(!ctx.worktree("taken").exists());
    assert_eq!(git_out(ctx.clone.path(), &["rev-parse", "taken"]), tip);
}

#[tokio::test]
async fn an_existing_review_session_of_a_free_branch_is_a_409_with_its_id() {
    let ctx = build_ctx();
    run(ctx.clone.path(), &["branch", "reviewed", "main"]);
    let (status, session) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "reviewed" }, "base_ref": "origin/main" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    let (status, body) = ctx.create("reviewed", "reviewed").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["existing_session_id"], session["id"]);
    assert!(ctx.has_branch("reviewed"));
}

#[tokio::test]
async fn the_default_branch_is_not_ours_to_delete_with_the_worktree() {
    let ctx = build_ctx();
    // Free the default branch: the clone moves to another one.
    run(ctx.clone.path(), &["checkout", "-q", "-b", "elsewhere"]);
    let (status, body) = ctx.create("main-wt", "main").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["worktree_mode"], json!("develop"));
    // The default branch is not serpiff's to delete.
    assert_eq!(body["develop_owns_branch"], json!(false));
    let id = body["id"].as_i64().unwrap();
    assert_eq!(
        ctx.service
            .store()
            .get_develop_branch(serpiff_core::store::SessionId(id))
            .unwrap(),
        None
    );
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1"),
        None,
    )
    .await;
    assert!(status.is_success());
    assert!(!ctx.worktree("main-wt").exists());
    assert!(ctx.has_branch("main"), "the local default branch stays");
}

#[tokio::test]
async fn an_origin_only_branch_is_fetched_and_tracks_origin() {
    let ctx = build_ctx();
    ctx.remote_only_branch("feature/remote");
    let (status, target) = ctx.target("branch=feature/remote").await;
    assert_eq!(status, StatusCode::OK, "{target}");
    assert_eq!(target["kind"], json!("remote_branch"));

    // A newer commit on origin: the creation fetches it.
    let other = TempDir::new().unwrap();
    let origin = git_out(ctx.clone.path(), &["remote", "get-url", "origin"]);
    run(other.path(), &["clone", "-q", &origin, "c"]);
    let c = other.path().join("c");
    run(&c, &["checkout", "-q", "feature/remote"]);
    run(&c, &["config", "user.email", "a@b.c"]);
    run(&c, &["config", "user.name", "a"]);
    write_file(&c, "newer.txt", "n\n");
    commit_all(&c, "newer");
    run(&c, &["push", "-q", "origin", "feature/remote"]);

    let (status, body) = ctx.create("remote", "feature/remote").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["notes"], json!([]));
    assert_eq!(body["base_ref"], json!("origin/main"));
    let wt = ctx.worktree("remote");
    assert!(wt.join("remote.txt").exists());
    assert!(wt.join("newer.txt").exists(), "fetched before it was made");
    let clone = ctx.clone.path();
    assert_eq!(
        git_out(clone, &["config", "branch.feature/remote.remote"]),
        "origin"
    );
    assert_eq!(
        git_out(
            clone,
            &["rev-parse", "--abbrev-ref", "feature/remote@{upstream}"]
        ),
        "origin/feature/remote"
    );
    // Its own work is local-only until pushed: removing keeps it; once pushed it goes.
    let id = body["id"].as_i64().unwrap();
    let (_, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1"),
        None,
    )
    .await;
    assert!(!ctx.has_branch("feature/remote"), "at its upstream: pushed");
}

#[tokio::test]
async fn an_unfetchable_origin_branch_is_made_from_the_ref_at_hand_with_a_note() {
    let ctx = build_ctx();
    ctx.remote_only_branch("gone-later");
    run(
        ctx.clone.path(),
        &["remote", "set-url", "origin", "/nonexistent/origin.git"],
    );
    let (status, body) = ctx.create("gl", "gone-later").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let notes = body["notes"].as_array().unwrap();
    assert!(
        notes
            .iter()
            .any(|n| n["code"] == json!("fetch_failed") && n["ref"] == json!("origin/gone-later")),
        "{notes:?}"
    );
    assert!(ctx.worktree("gl").join("remote.txt").exists());
}

#[tokio::test]
async fn an_unknown_branch_is_still_a_new_branch_and_bad_names_are_400() {
    let ctx = build_ctx();
    let (status, target) = ctx.target("branch=brand-new").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(target["kind"], json!("new"));
    let (status, body) = ctx.create("bn", "brand-new").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        git_out_unchecked(
            ctx.clone.path(),
            &["config", "--get", "branch.brand-new.remote"]
        ),
        "",
        "--no-track"
    );
    // A leading `+` is a branch name like any other (the fetch spells its refspec out in full).
    let (status, target) = ctx.target("branch=%2Bplus").await;
    assert_eq!(status, StatusCode::OK, "{target}");
    assert_eq!(target["kind"], json!("new"));
    for bad in ["bad%20branch", "-x", "a..b"] {
        let (status, _) = ctx.target(&format!("branch={bad}")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, _) = ctx.target("").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = ctx.target("branch=a&pr=1").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

// ---- pull requests (GitHub is a local mock) ----

struct Github {
    url: String,
}

/// Answers `GET /repos/o/r/pulls/{n}` from `pulls` (number -> (state, merged, fork)); anything else
/// is 404.
async fn spawn_github(pulls: &'static [(u64, &'static str, bool, bool, &'static str)]) -> Github {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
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
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                let found = pulls
                    .iter()
                    .find(|p| path == format!("/repos/o/r/pulls/{}", p.0));
                let (status, body) = match found {
                    Some(&(number, state, merged, fork, head_ref)) => {
                        let sha = "a".repeat(40);
                        let head_repo = if fork { "x/r" } else { "o/r" };
                        (
                            200,
                            json!({
                                "number": number, "title": format!("PR {number}"),
                                "state": state, "merged": merged,
                                "draft": head_ref.contains("draft"),
                                "head": { "sha": sha, "ref": head_ref,
                                          "repo": { "full_name": head_repo, "private": false } },
                                "base": { "sha": sha, "ref": "main",
                                          "repo": { "full_name": "o/r", "private": false } },
                            })
                            .to_string(),
                        )
                    }
                    None => (404, r#"{"message":"Not Found"}"#.to_string()),
                };
                let response = format!(
                    "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    Github { url }
}

static PULLS: &[(u64, &str, bool, bool, &str)] = &[
    (1, "open", false, false, "pr/one"),
    (2, "open", false, true, "forked"),
    (3, "closed", false, false, "pr/closed"),
    (4, "closed", true, false, "pr/merged"),
    (5, "open", false, false, "pr/local"),
    // A head whose name has `draft` is a draft PR; `main` is the default branch.
    (6, "open", false, false, "pr/draft"),
    (7, "open", false, false, "main"),
];

fn github_router(ctx: &Ctx, github: &Github) -> Router {
    serpiff_server::app_with_hooks_and_github_api(
        Arc::clone(&ctx.service),
        None,
        None,
        None,
        (github.url.clone(), "tok".to_string()),
    )
    .0
}

#[tokio::test]
async fn a_pull_request_number_makes_its_head_branch_by_the_same_rules() {
    let ctx = build_ctx();
    let github = spawn_github(PULLS).await;
    let router = github_router(&ctx, &github);
    ctx.remote_only_branch("pr/one");
    let url = ctx.url();
    let target = |q: &str| format!("/api/repos/{}/develop/target?{q}", ctx.repo_id.0);

    // Not at hand: the target says so as a remote branch, never `new`.
    let (status, t) = call(&router, "GET", &target("pr=1"), None).await;
    assert_eq!(status, StatusCode::OK, "{t}");
    assert_eq!(t["kind"], json!("remote_branch"));
    assert_eq!(t["branch"], json!("pr/one"));
    assert_eq!(t["pull_request"], json!({ "number": 1, "title": "PR 1" }));

    let (status, body) = call(&router, "POST", &url, Some(json!({ "pr_number": 1 }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The name is made from the head ref.
    assert_eq!(body["kind"]["name"], json!("pr/one"));
    assert!(ctx.worktree("pr-one").join("remote.txt").exists());
    assert_eq!(
        git_out(
            ctx.clone.path(),
            &["rev-parse", "--abbrev-ref", "pr/one@{upstream}"]
        ),
        "origin/pr/one"
    );

    // Not on origin and not at hand either: fetching fails, nothing is made.
    let (status, body) = call(&router, "GET", &target("pr=5"), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["kind"], json!("remote_branch"));
    let (status, body) = call(
        &router,
        "POST",
        &url,
        Some(json!({ "pr_number": 5, "name": "local" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert_eq!(body["code"], json!("fetch_failed"));
    assert!(!ctx.worktree("local").exists());
    assert!(!ctx.has_branch("pr/local"));

    // A local branch of the head is used (an explicit name too).
    run(ctx.clone.path(), &["branch", "pr/local", "main"]);
    let (status, body) = call(
        &router,
        "POST",
        &url,
        Some(json!({ "pr_number": 5, "name": "local" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(ctx.worktree("local").exists());
    let (_, t) = call(&router, "GET", &target("pr=5"), None).await;
    assert_eq!(t["kind"], json!("worktree"));
}

fn stored_branch_pr(ctx: &Ctx, id: i64) -> Option<serpiff_core::store::BranchPr> {
    ctx.service
        .store()
        .get_session(SessionId(id))
        .unwrap()
        .unwrap()
        .branch_pr
}

#[tokio::test]
async fn a_session_made_from_a_pull_request_starts_with_its_badge() {
    let ctx = build_ctx();
    let github = spawn_github(PULLS).await;
    let router = github_router(&ctx, &github);
    ctx.remote_only_branch("pr/one");
    ctx.remote_only_branch("pr/draft");
    let url = ctx.url();

    let (status, body) = call(&router, "POST", &url, Some(json!({ "pr_number": 1 }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let sha = "a".repeat(40);
    let expected = json!({ "number": 1, "title": "PR 1", "state": "open", "head_sha": sha });
    assert_eq!(body["branch_pr"], expected);
    let id = body["id"].as_i64().unwrap();
    let (_, list) = call(&router, "GET", "/api/sessions", None).await;
    let listed = list
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == json!(id))
        .unwrap();
    assert_eq!(listed["branch_pr"], expected);
    assert_eq!(stored_branch_pr(&ctx, id).unwrap().number, 1);

    // Adopting the session again writes nothing: a value stored meanwhile stays.
    let other = serpiff_core::store::BranchPr {
        number: 9,
        title: "Other".into(),
        state: serpiff_core::github::BranchPrState::Open,
        head_sha: None,
    };
    ctx.service
        .store()
        .set_branch_pr(SessionId(id), Some(&other))
        .unwrap();
    let (status, body) = call(&router, "POST", &url, Some(json!({ "pr_number": 1 }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["id"], json!(id));
    assert_eq!(body["branch_pr"]["number"], json!(9));
    assert_eq!(stored_branch_pr(&ctx, id), Some(other));

    // A draft PR is a `draft`.
    let (status, body) = call(&router, "POST", &url, Some(json!({ "pr_number": 6 }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["branch_pr"]["state"], json!("draft"));
    let id = body["id"].as_i64().unwrap();
    assert_eq!(
        stored_branch_pr(&ctx, id).unwrap().state,
        serpiff_core::github::BranchPrState::Draft
    );
}

#[tokio::test]
async fn a_pull_request_whose_head_is_the_default_branch_writes_no_badge() {
    let ctx = build_ctx();
    let github = spawn_github(PULLS).await;
    let router = github_router(&ctx, &github);
    let (status, body) = call(&router, "POST", &ctx.url(), Some(json!({ "pr_number": 7 }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["branch_pr"], Value::Null);
    let id = body["id"].as_i64().unwrap();
    assert_eq!(stored_branch_pr(&ctx, id), None);
}

#[tokio::test]
async fn fork_closed_and_missing_pull_requests_are_refused() {
    let ctx = build_ctx();
    let github = spawn_github(PULLS).await;
    let router = github_router(&ctx, &github);
    for (number, status, code) in [
        (2, StatusCode::BAD_REQUEST, Some("fork_pull_request")),
        (3, StatusCode::BAD_REQUEST, Some("pull_request_closed")),
        (4, StatusCode::BAD_REQUEST, Some("pull_request_closed")),
        (99, StatusCode::NOT_FOUND, Some("pull_request_not_found")),
    ] {
        let (got, body) = call(
            &router,
            "POST",
            &ctx.url(),
            Some(json!({ "pr_number": number })),
        )
        .await;
        assert_eq!(got, status, "POST #{number}: {body}");
        let (got, target_body) = call(
            &router,
            "GET",
            &format!("/api/repos/{}/develop/target?pr={number}", ctx.repo_id.0),
            None,
        )
        .await;
        assert_eq!(got, status, "GET #{number}: {target_body}");
        if let Some(code) = code {
            assert_eq!(body["code"], json!(code));
            assert_eq!(target_body["code"], json!(code));
        }
    }
    assert!(ctx.service.store().list_sessions().unwrap().is_empty());
    // `pr_number` does not mix with the other shapes.
    let (status, _) = call(
        &router,
        "POST",
        &ctx.url(),
        Some(json!({ "pr_number": 1, "branch": "x", "name": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn the_removal_check_names_what_a_delete_would_refuse_with() {
    let ctx = build_ctx();
    let (_, body) = ctx.create("check", "check").await;
    let id = body["id"].as_i64().unwrap();
    let check = format!("/api/sessions/{id}/develop/removal-check");
    let wt = ctx.worktree("check");

    // Clean: nothing blocks.
    let (status, body) = call(&ctx.router, "GET", &check, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "blocker": null, "message": null }));

    // Uncommitted changes: the code and the message are the DELETE's 409.
    write_file(&wt, "scratch.txt", "x\n");
    let (status, body) = call(&ctx.router, "GET", &check, None).await;
    assert_eq!(status, StatusCode::OK);
    let remove = format!("/api/sessions/{id}?remove_worktree=1");
    let (conflict, refused) = call(&ctx.router, "DELETE", &remove, None).await;
    assert_eq!(conflict, StatusCode::CONFLICT);
    assert_eq!(body["blocker"], json!("worktree_dirty"));
    assert_eq!(body["blocker"], refused["code"]);
    assert_eq!(body["message"], refused["error"]);

    // Locked, even when it is clean.
    std::fs::remove_file(wt.join("scratch.txt")).unwrap();
    run(
        ctx.clone.path(),
        &["worktree", "lock", wt.to_str().unwrap()],
    );
    let (status, body) = call(&ctx.router, "GET", &check, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["blocker"], json!("worktree_locked"));
    let (_, refused) = call(&ctx.router, "DELETE", &remove, None).await;
    assert_eq!(body["message"], refused["error"]);
    assert!(wt.exists());
}

#[tokio::test]
async fn the_removal_check_passes_a_session_that_is_not_develop_and_404s_a_missing_one() {
    let ctx = build_ctx();
    ctx.push_branch("feat");
    let id = ctx.managed_branch("feat").await;
    let (status, body) = call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/develop/removal-check"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "blocker": null, "message": null }));
    let (status, _) = call(
        &ctx.router,
        "GET",
        "/api/sessions/99999/develop/removal-check",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// A chat row, so that the session is listed by `GET /api/develop/status`; whether it says
/// `removing`.
async fn removing_of(ctx: &Ctx, id: i64) -> Option<bool> {
    ctx.service
        .store()
        .default_claude_chat(SessionId(id))
        .ok()?;
    let (_, list) = call(&ctx.router, "GET", "/api/develop/status", None).await;
    list.as_array()?
        .iter()
        .find(|e| e["session_id"] == json!(id))
        .map(|e| e["removing"].as_bool().unwrap())
}

#[tokio::test]
async fn a_removal_is_marked_while_it_runs_and_finishes_when_the_connection_drops() {
    let ctx = build_ctx();
    let (_, body) = ctx.create("slow", "slow").await;
    let id = body["id"].as_i64().unwrap();
    let wt = ctx.worktree("slow");
    assert_eq!(removing_of(&ctx, id).await, Some(false));
    // Many ignored files, so that the removal takes a while (they do not make it dirty).
    let exclude = ctx.clone.path().join(".git/info/exclude");
    std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
    std::fs::write(&exclude, "big/\n").unwrap();
    for d in 0..60 {
        let dir = wt.join("big").join(format!("d{d}"));
        std::fs::create_dir_all(&dir).unwrap();
        for f in 0..500 {
            std::fs::write(dir.join(format!("f{f}")), "x").unwrap();
        }
    }

    // What the deletion removes after the blocking part, in the task: a handler that did the
    // teardown itself would be dropped before it got there.
    let log =
        serpiff_server::setup_script::log_path(&ctx.root.path().join("setup-logs"), SessionId(id));
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    std::fs::write(&log, "log\n").unwrap();

    let uri = format!("/api/sessions/{id}?remove_worktree=1");
    let mut delete = Box::pin(call(&ctx.router, "DELETE", &uri, None));
    let mut seen = false;
    for _ in 0..2000 {
        tokio::select! {
            _ = &mut delete => break,
            removing = removing_of(&ctx, id) => {
                if removing == Some(true) {
                    seen = true;
                    break;
                }
            }
        }
    }
    assert!(
        seen,
        "the status never said removing while the deletion ran (it finished first, or the mark is not set)"
    );
    // The connection goes away: the handler's future is dropped.
    drop(delete);
    for _ in 0..500 {
        if !wt.exists()
            && !log.exists()
            && matches!(ctx.service.store().get_session(SessionId(id)), Ok(None))
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(!wt.exists(), "the removal stopped with the connection");
    assert!(
        !log.exists(),
        "the cleanup after the removal did not run in its own task"
    );
    let (status, _) = call(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, list) = call(&ctx.router, "GET", "/api/develop/status", None).await;
    assert_eq!(list, json!([]));
}

#[cfg(unix)]
#[tokio::test]
async fn a_failed_removal_unmarks_the_session_and_keeps_it() {
    use std::os::unix::fs::PermissionsExt;
    let ctx = build_ctx();
    let (_, body) = ctx.create("stuck", "stuck").await;
    let id = body["id"].as_i64().unwrap();
    let wt = ctx.worktree("stuck");
    // Passes the check with `force` and then cannot be removed: a directory that cannot be
    // emptied.
    let locked = wt.join("locked");
    std::fs::create_dir_all(&locked).unwrap();
    std::fs::write(locked.join("f"), "x").unwrap();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o500)).unwrap();
    if std::fs::remove_file(locked.join("f")).is_ok() {
        // Running as a user that ignores permissions (root): nothing to test.
        return;
    }
    let (status, body) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1&force=1"),
        None,
    )
    .await;
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
    assert_eq!(removing_of(&ctx, id).await, Some(false));
    let (status, _) = call(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_refused_or_plain_delete_never_marks_the_session_removing() {
    let ctx = build_ctx();
    let (_, body) = ctx.create("refused", "refused").await;
    let id = body["id"].as_i64().unwrap();
    write_file(&ctx.worktree("refused"), "scratch.txt", "x\n");
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}?remove_worktree=1"),
        None,
    )
    .await;
    // The pre-check's 409: it never got in the set.
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(removing_of(&ctx, id).await, Some(false));

    // Without `remove_worktree` nothing is marked while it runs either.
    let uri = format!("/api/sessions/{id}");
    let mut delete = Box::pin(call(&ctx.router, "DELETE", &uri, None));
    loop {
        tokio::select! {
            (status, _) = &mut delete => {
                assert_eq!(status, StatusCode::NO_CONTENT);
                break;
            }
            removing = removing_of(&ctx, id) => {
                assert_ne!(removing, Some(true));
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
        }
    }
}

#[tokio::test]
async fn a_refusal_of_git_in_a_deletion_shows_in_the_removal_check_and_force_goes_past_it() {
    let ctx = build_ctx();
    let (_, body) = ctx.create("sub", "sub").await;
    let id = body["id"].as_i64().unwrap();
    let wt = ctx.worktree("sub");
    // A committed submodule: the worktree is clean, but `git worktree remove` refuses it.
    let (lib_dir, _) = init_repo();
    let lib = lib_dir.path().to_path_buf();
    write_file(&lib, "a.txt", "a\n");
    commit_all(&lib, "lib");
    run(
        &wt,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            lib.to_str().unwrap(),
            "lib",
        ],
    );
    commit_all(&wt, "add the submodule");
    let check = format!("/api/sessions/{id}/develop/removal-check");
    let remove = format!("/api/sessions/{id}?remove_worktree=1");

    // The pre-check cannot know: nothing blocks yet.
    let (_, body) = call(&ctx.router, "GET", &check, None).await;
    assert_eq!(body, json!({ "blocker": null, "message": null }));

    let (status, refused) = call(&ctx.router, "DELETE", &remove, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(refused["code"], json!("worktree_remove_refused"));

    // Now the check says so, with the DELETE's own message.
    let (status, body) = call(&ctx.router, "GET", &check, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["blocker"], json!("worktree_remove_refused"));
    assert_eq!(body["message"], refused["error"]);

    // `force` removes it.
    let (status, body) = call(&ctx.router, "DELETE", &format!("{remove}&force=1"), None).await;
    assert!(status.is_success(), "{body}");
    assert!(!wt.exists());
}

// ---- creating in the background (Issue #1226, docs/design.md §59 "作成を裏で進める") ----

#[tokio::test]
async fn the_target_says_whether_the_path_is_taken() {
    let ctx = build_ctx();
    run(ctx.clone.path(), &["branch", "feat/x", "main"]);

    // With and without a name (the default name is made from the branch).
    let (status, t) = ctx.target("branch=feat/x").await;
    assert_eq!(status, StatusCode::OK, "{t}");
    assert_eq!(t["kind"], json!("branch"));
    assert_eq!(t["path_exists"], json!(false));
    let (_, t) = ctx.target("branch=feat/x&name=mine").await;
    assert_eq!(t["path_exists"], json!(false));

    // A directory in the way: by the default name, and by a given one.
    std::fs::create_dir_all(ctx.worktree("feat-x")).unwrap();
    std::fs::create_dir_all(ctx.worktree("mine")).unwrap();
    let (_, t) = ctx.target("branch=feat/x").await;
    assert_eq!(t["path_exists"], json!(true));
    let (_, t) = ctx.target("branch=feat/x&name=mine").await;
    assert_eq!(t["path_exists"], json!(true));
    let (_, t) = ctx.target("branch=feat/x&name=other").await;
    assert_eq!(t["path_exists"], json!(false));
    // The POST agrees.
    let (status, body) = ctx.create("mine", "feat/x").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("path_exists"));

    // An invalid name is the POST's 400.
    let (status, t) = ctx.target("branch=feat/x&name=-bad").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{t}");

    // A worktree is adopted, so nothing is in the way, whatever the name says.
    run(ctx.clone.path(), &["branch", "wt", "main"]);
    let wt = ctx.root.path().join("wt-dir");
    run(
        ctx.clone.path(),
        &["worktree", "add", "-q", wt.to_str().unwrap(), "wt"],
    );
    std::fs::create_dir_all(ctx.worktree("wt")).unwrap();
    let (_, t) = ctx.target("branch=wt").await;
    assert_eq!(t["kind"], json!("worktree"));
    assert_eq!(t["path_exists"], json!(false));
    let (_, t) = ctx.target("branch=wt&name=-bad").await;
    assert_eq!(t["path_exists"], json!(false));
}

#[tokio::test]
async fn the_target_of_a_pull_request_uses_its_default_name_for_the_path() {
    let ctx = build_ctx();
    let github = spawn_github(PULLS).await;
    let router = github_router(&ctx, &github);
    ctx.remote_only_branch("pr/one");
    let target = |q: &str| format!("/api/repos/{}/develop/target?{q}", ctx.repo_id.0);
    let (_, t) = call(&router, "GET", &target("pr=1"), None).await;
    assert_eq!(t["path_exists"], json!(false));
    std::fs::create_dir_all(ctx.worktree("pr-one")).unwrap();
    let (_, t) = call(&router, "GET", &target("pr=1"), None).await;
    assert_eq!(t["path_exists"], json!(true));
    let (_, t) = call(&router, "GET", &target("pr=1&name=free"), None).await;
    assert_eq!(t["path_exists"], json!(false));
    let (status, body) = call(&router, "POST", &ctx.url(), Some(json!({ "pr_number": 1 }))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("path_exists"));
}

/// The work after `git worktree add` (here the PR's badge) belongs to a task of its own:
/// a request dropped meanwhile (the window closed) does not lose it.
#[tokio::test]
async fn a_creation_finishes_when_the_connection_drops() {
    let ctx = build_ctx();
    let github = spawn_github(PULLS).await;
    let router = github_router(&ctx, &github);
    ctx.remote_only_branch("pr/one");
    let wt = ctx.worktree("pr-one");
    let url = ctx.url();
    let mut post = Box::pin(call(&router, "POST", &url, Some(json!({ "pr_number": 1 }))));
    // Drop the request as soon as the worktree begins to appear, before the creation is over.
    let mut interrupted = false;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        tokio::select! {
            _ = &mut post => break,
            _ = tokio::time::sleep(std::time::Duration::from_millis(1)) => {
                if wt.exists() {
                    interrupted = true;
                    break;
                }
            }
        }
    }
    assert!(
        interrupted,
        "the creation was over before it could be interrupted"
    );
    drop(post);
    let mut badge = None;
    for _ in 0..500 {
        let (_, list) = call(&router, "GET", "/api/sessions", None).await;
        badge = list
            .as_array()
            .unwrap()
            .first()
            .and_then(|s| s["branch_pr"]["number"].as_i64());
        if badge.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(
        badge,
        Some(1),
        "the work after the worktree was lost with the connection"
    );
}

#[tokio::test]
async fn the_target_of_a_pull_request_whose_branch_has_a_worktree_adopts_it() {
    let ctx = build_ctx();
    let github = spawn_github(PULLS).await;
    let (router, ..) = serpiff_server::app_with_github_api(
        Arc::clone(&ctx.service),
        Some((github.url.clone(), "tok".to_string())),
    );
    let wt = ctx.root.path().join("pr-wt");
    run(
        ctx.clone.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "pr/one",
            wt.to_str().unwrap(),
            "main",
        ],
    );
    std::fs::create_dir_all(ctx.worktree("pr-one")).unwrap();
    let uri = format!("/api/repos/{}/develop/target?pr=1", ctx.repo_id.0);
    let (status, t) = call(&router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{t}");
    assert_eq!(t["kind"], json!("worktree"));
    assert_eq!(t["path_exists"], json!(false));
    let (status, body) = call(&router, "POST", &ctx.url(), Some(json!({ "pr_number": 1 }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn the_target_names_the_review_session_that_makes_the_post_a_409() {
    let ctx = build_ctx();
    run(ctx.clone.path(), &["branch", "mine", "main"]);
    let (_, t) = ctx.target("branch=mine").await;
    assert_eq!(t["existing_session_id"], Value::Null);

    // A Review session of the branch with no worktree (a managed one has none until it is opened).
    let (status, existing) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({ "repo_id": ctx.repo_id.0, "kind": { "type": "local_branch", "name": "mine" }, "base_ref": "origin/main" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{existing}");
    let (_, t) = ctx.target("branch=mine").await;
    assert_eq!(t["kind"], json!("branch"));
    assert_eq!(t["existing_session_id"], existing["id"]);
    let (status, body) = ctx.create("mine", "mine").await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["existing_session_id"], t["existing_session_id"]);

    // A worktree has it checked out: adopted, so no 409 and null.
    let wt = ctx.root.path().join("mine-wt");
    run(
        ctx.clone.path(),
        &["worktree", "add", "-q", wt.to_str().unwrap(), "mine"],
    );
    let (_, t) = ctx.target("branch=mine").await;
    assert_eq!(t["kind"], json!("worktree"));
    assert_eq!(t["existing_session_id"], Value::Null);
}

/// `PUT /api/develop/order` stores the cards' order as `develop_position`, which `GET /api/repos` and
/// `GET /api/sessions` send (`null` until reordered); the default-branch row's session and ids that
/// are not the repository's are ignored; a body of neither shape is 400 (docs/design.md §59).
#[tokio::test]
async fn put_develop_order_stores_positions_and_rejects_bad_bodies() {
    let ctx = build_ctx();
    let mut ids = Vec::new();
    for name in ["one", "two", "three"] {
        let (status, body) = ctx.create(name, &format!("noi/{name}")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        ids.push(body["id"].as_i64().unwrap());
    }
    let (status, clone) = call(
        &ctx.router,
        "POST",
        &ctx.url(),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{clone}");
    let clone_id = clone["id"].as_i64().unwrap();

    let positions = || async {
        let (_, sessions) = call(&ctx.router, "GET", "/api/sessions", None).await;
        sessions
            .as_array()
            .unwrap()
            .iter()
            .map(|s| (s["id"].as_i64().unwrap(), s["develop_position"].clone()))
            .collect::<HashMap<_, _>>()
    };
    let (_, listed) = call(&ctx.router, "GET", "/api/sessions", None).await;
    for session in listed.as_array().unwrap() {
        assert!(
            session
                .as_object()
                .unwrap()
                .contains_key("develop_position")
        );
    }
    let before = positions().await;
    assert!(before.values().all(Value::is_null), "{before:?}");
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert!(
        repos[0]
            .as_object()
            .unwrap()
            .contains_key("develop_position")
    );
    assert_eq!(repos[0]["develop_position"], Value::Null);

    // A session of another repository and a Review session (not in the Develop list).
    let other = ctx
        .service
        .store()
        .insert_repo(&NewRepo {
            path: ctx.root.path().join("other-clone"),
            owner: "o".to_string(),
            name: "other".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let new_session = |repo_id: RepoId, number: u64| NewSession {
        repo_id,
        kind: SessionKind::PullRequest { number },
        title: None,
        base_ref: "origin/main".to_string(),
        head_sha: "a".repeat(40).parse().unwrap(),
        merge_base_sha: "b".repeat(40).parse().unwrap(),
        worktree_path: ctx.root.path().join(format!("wt-{number}")),
        worktree_mode: WorktreeMode::External,
    };
    let foreign = ctx
        .service
        .store()
        .insert_session(&new_session(other, 501))
        .unwrap();
    ctx.service
        .store()
        .set_session_develop(foreign, true)
        .unwrap();
    let review = ctx
        .service
        .store()
        .insert_session(&new_session(ctx.repo_id, 502))
        .unwrap();

    let (status, body) = call(
        &ctx.router,
        "PUT",
        "/api/develop/order",
        Some(json!({
            "repo_id": ctx.repo_id.0,
            "session_ids": [ids[2], clone_id, 9999, foreign.0, review.0, ids[0]],
        })),
    )
    .await;
    assert_eq!((status, body), (StatusCode::NO_CONTENT, Value::Null));
    let after = positions().await;
    assert_eq!(after[&ids[2]], json!(0));
    assert_eq!(after[&ids[0]], json!(1));
    assert_eq!(after[&ids[1]], Value::Null);
    assert_eq!(after[&clone_id], Value::Null);
    assert_eq!(after[&foreign.0], Value::Null);
    assert_eq!(after[&review.0], Value::Null);

    let (status, body) = call(
        &ctx.router,
        "PUT",
        "/api/develop/order",
        Some(json!({ "repo_ids": [ctx.repo_id.0, 9999] })),
    )
    .await;
    assert_eq!((status, body), (StatusCode::NO_CONTENT, Value::Null));
    let (_, repos) = call(&ctx.router, "GET", "/api/repos", None).await;
    assert_eq!(repos[0]["develop_position"], json!(0));

    // Neither shape, both shapes, an unknown field, an unknown repository.
    for bad in [
        json!({}),
        json!({ "repo_ids": [], "repo_id": 1, "session_ids": [] }),
        json!({ "repo_id": 1 }),
        json!({ "session_ids": [1] }),
        json!({ "repo_ids": [1], "x": 1 }),
        json!({ "repo_ids": "1" }),
    ] {
        let (status, body) =
            call(&ctx.router, "PUT", "/api/develop/order", Some(bad.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad} -> {body}");
    }
    let (status, _) = call(
        &ctx.router,
        "PUT",
        "/api/develop/order",
        Some(json!({ "repo_id": 9999, "session_ids": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
