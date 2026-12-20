//! Integration tests for `GET`/`POST /api/sessions/{id}/merge`, `close`,
//! `reopen` and `delete-branch` (docs/design.md §16 "マージと close"), driven
//! like `tests/review.rs` through `tower::ServiceExt::oneshot`. GitHub's
//! GraphQL endpoint and the asynchronous merge REST endpoints are a local mock
//! (`AppState::github_api_override`) that answers with canned bodies and
//! records what it was sent.

use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::github::{BranchPrState, MergeWait};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{BranchPr, NewRepo, SessionId, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

/// Everything a test needs kept alive.
struct Ctx {
    service: Arc<SessionService>,
    router: Router,
    events: tokio::sync::broadcast::Sender<serpiff_server::Event>,
    _repo_dir: TempDir,
    _bare_dir: Option<TempDir>,
    _worktrees_dir: TempDir,
}

/// A repo with a plain local `feature` branch and a fake (never-dialed)
/// GitHub `origin` — for the `local_branch` 404 cases, which don't need a
/// real PR ref, or even a real network-fetchable `origin`, at all. Same
/// shape as `tests/api.rs`'s own `setup_repo`.
fn setup_local_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "hello\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "hello changed\n");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);
    dir
}

/// Builds a router over a fresh in-memory store, registers `setup_local_repo`'s
/// repo through the ordinary `POST /api/repos` route, and creates a
/// `local_branch` session on it through `POST /api/sessions` — both routes
/// work fine here since a `local_branch` session's head resolution never
/// touches `origin` at all (only `git_repo.branch_sha`, purely local).
async fn build_local_branch_ctx(mock: &Mock) -> (Ctx, i64) {
    let github_token = TokenSource::Gh;
    let repo_dir = setup_local_repo();
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token,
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
    let (router, events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app_with_hooks_github_api_and_merge_wait(
            Arc::clone(&service),
            None,
            None,
            None,
            (mock.url.clone(), "tok".to_string()),
            // A pending merge is polled fast and given up on soon.
            MergeWait {
                interval: std::time::Duration::from_millis(10),
                timeout: std::time::Duration::from_millis(300),
            },
        );

    let (status, repo) = send(
        &router,
        "POST",
        "/api/repos",
        Some(json!({ "path": repo_dir.path().to_str().expect("utf8 path") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "register_repo: {repo:?}");
    let repo_id = repo["id"].as_i64().expect("repo id");

    let (status, session) = send(
        &router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo_id,
            "kind": { "type": "local_branch", "name": "feature" },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "create_session: {session:?}");
    let session_id = session["id"].as_i64().expect("session id");

    (
        Ctx {
            router,
            events,
            service,
            _repo_dir: repo_dir,
            _bare_dir: None,
            _worktrees_dir: worktrees_dir,
        },
        session_id,
    )
}

/// Builds a router over a fresh in-memory store with ONE `pull_request`
/// session already created directly through [`SessionService`] (not
/// through `POST /api/repos`/`POST /api/sessions`, which both require
/// `origin` to parse as a real GitHub remote URL — unlike the local repo/bare
/// upstream pair this needs so `SessionService::create_session`'s own head
/// resolution can genuinely `git fetch` `refs/pull/1/head`; same reasoning as
/// `crates/server/tests/github_sync.rs`'s own `setup_pr_repo`/direct
/// `store.insert_repo` call). Returns the router and the new session's id.
async fn build_pull_request_ctx(mock: &Mock) -> (Ctx, i64) {
    let github_token = TokenSource::Gh;
    let (upstream, _repo) = init_repo();
    write_file(upstream.path(), "base.txt", "base\n");
    commit_all(upstream.path(), "base commit");
    run(upstream.path(), &["checkout", "-q", "-b", "pr-branch"]);
    write_file(upstream.path(), "pr.txt", "pr content\n");
    commit_all(upstream.path(), "pr commit");
    run(upstream.path(), &["checkout", "-q", "main"]);

    let bare_dir = TempDir::new().expect("bare tempdir");
    let bare_path = bare_dir.path().join("upstream.git");
    run(
        bare_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            upstream.path().to_str().unwrap(),
            bare_path.to_str().unwrap(),
        ],
    );
    run(&bare_path, &["update-ref", "refs/pull/1/head", "pr-branch"]);

    let (local, _repo) = init_repo();
    run(
        local.path(),
        &["remote", "add", "origin", bare_path.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);
    run(local.path(), &["branch", "main", "origin/main"]);

    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: local.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");

    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token,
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
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create pr session");

    let (router, events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app_with_hooks_github_api_and_merge_wait(
            Arc::clone(&service),
            None,
            None,
            None,
            (mock.url.clone(), "tok".to_string()),
            // A pending merge is polled fast and given up on soon.
            MergeWait {
                interval: std::time::Duration::from_millis(10),
                timeout: std::time::Duration::from_millis(300),
            },
        );

    (
        Ctx {
            router,
            events,
            service,
            _repo_dir: local,
            _bare_dir: Some(bare_dir),
            _worktrees_dir: worktrees_dir,
        },
        session.id.0,
    )
}

async fn send(
    router: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let request = match body {
        Some(b) => Request::builder()
            .method(method)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(serde_json::to_vec(&b).expect("serialize body")))
            .expect("build request"),
        None => Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::empty())
            .expect("build request"),
    };
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            panic!(
                "response body was not JSON: {e} (body: {:?})",
                String::from_utf8_lossy(&bytes)
            )
        })
    };
    (status, value)
}

/// A GitHub mock: the GraphQL read query (`repository(`) is answered with
/// `read`, each of the other mutations (`closePullRequest(` ...) with its own
/// field only, the asynchronous merge `PUT` with `put` and its result `GET`s
/// with `gets` in turn (the last one repeats); every request is recorded. With
/// `read_fails_after_mutation` a read that follows a served mutation or merge
/// fails.
struct Mock {
    url: String,
    state: Arc<Mutex<MockState>>,
}

#[derive(Default)]
struct MockState {
    read: Value,
    mutations: std::collections::HashMap<&'static str, Value>,
    read_fails_after_mutation: bool,
    mutated: bool,
    requests: Vec<Value>,
    put: Option<(u16, Value)>,
    put_bodies: Vec<Value>,
    gets: std::collections::VecDeque<Value>,
    get_count: usize,
    get_status: Option<u16>,
    /// The REST `GET /repos/o/r/pulls/1` body (the manual refresh reads it).
    pull: Option<Value>,
}

const MUTATION_FIELDS: [&str; 5] = [
    "closePullRequest",
    "reopenPullRequest",
    "markPullRequestReadyForReview",
    "convertPullRequestToDraft",
    "deleteRef",
];

const MERGE_ASYNC_PATH: &str = "/repos/o/r/pulls/1/merge-async";

impl Mock {
    async fn spawn(read: Value) -> Mock {
        let state = Arc::new(Mutex::new(MockState {
            read,
            ..Default::default()
        }));
        let st = Arc::clone(&state);
        let put_state = Arc::clone(&state);
        let get_state = Arc::clone(&state);
        let pull_state = Arc::clone(&state);
        let router = Router::new()
            .route(
                "/repos/o/r/pulls/1",
                axum::routing::get(move || {
                    let st = Arc::clone(&pull_state);
                    async move {
                        match st.lock().unwrap().pull.clone() {
                            Some(pull) => (StatusCode::OK, axum::Json(pull)),
                            None => (StatusCode::NOT_FOUND, axum::Json(json!({}))),
                        }
                    }
                }),
            )
            .route(
                "/graphql",
                axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                    let st = Arc::clone(&st);
                    async move {
                        let mut st = st.lock().unwrap();
                        let query = body["query"].as_str().unwrap_or("").to_string();
                        st.requests.push(body);
                        let mutation = MUTATION_FIELDS
                            .iter()
                            .find(|f| query.contains(&format!("{f}(")));
                        let response = match mutation {
                            Some(field) => {
                                st.mutated = true;
                                st.mutations
                                    .get(field)
                                    .cloned()
                                    .unwrap_or_else(|| json!({ "data": { *field: null } }))
                            }
                            None if st.mutated && st.read_fails_after_mutation => {
                                json!({ "data": null, "errors": [{ "message": "boom" }] })
                            }
                            None => st.read.clone(),
                        };
                        axum::Json(response)
                    }
                }),
            )
            .route(
                MERGE_ASYNC_PATH,
                axum::routing::put(move |axum::Json(body): axum::Json<Value>| {
                    let st = Arc::clone(&put_state);
                    async move {
                        let mut st = st.lock().unwrap();
                        st.put_bodies.push(body);
                        st.mutated = true;
                        let (status, body) = st.put.clone().expect("a PUT response was set");
                        (StatusCode::from_u16(status).unwrap(), axum::Json(body))
                    }
                }),
            )
            .route(
                &format!("{MERGE_ASYNC_PATH}/{{uuid}}"),
                axum::routing::get(move || {
                    let st = Arc::clone(&get_state);
                    async move {
                        let mut st = st.lock().unwrap();
                        st.get_count += 1;
                        let body = if st.gets.len() > 1 {
                            st.gets.pop_front().unwrap()
                        } else {
                            st.gets.front().cloned().expect("a GET response was set")
                        };
                        let status = st.get_status.unwrap_or(200);
                        (StatusCode::from_u16(status).unwrap(), axum::Json(body))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Mock { url, state }
    }

    fn set_read(&self, read: Value) {
        self.state.lock().unwrap().read = read;
    }

    /// The REST pull request read answers `pull`.
    fn set_pull(&self, pull: Value) {
        self.state.lock().unwrap().pull = Some(pull);
    }

    fn set_mutation(&self, field: &'static str, response: Value) {
        self.state.lock().unwrap().mutations.insert(field, response);
    }

    /// The `PUT merge-async` answers `status` with `body`.
    fn set_put(&self, status: u16, body: Value) {
        self.state.lock().unwrap().put = Some((status, body));
    }

    /// The result `GET`s answer these in order, the last one for good.
    fn set_gets(&self, bodies: Vec<Value>) {
        self.state.lock().unwrap().gets = bodies.into();
    }

    /// The result `GET`s answer with this HTTP status (default 200).
    fn set_get_status(&self, status: u16) {
        self.state.lock().unwrap().get_status = Some(status);
    }

    /// A merge GitHub accepts (202 pending) and finishes on the second look.
    fn merge_succeeds(&self) {
        self.set_put(202, async_body("pending", json!({ "uuid": "u1" })));
        self.set_gets(vec![
            async_body("pending", json!({ "uuid": "u1" })),
            async_body("merged", json!({ "sha": "m".repeat(40) })),
        ]);
    }

    fn request_count(&self) -> usize {
        let st = self.state.lock().unwrap();
        st.requests.len() + st.put_bodies.len() + st.get_count
    }

    /// The bodies sent to `PUT merge-async`.
    fn put_bodies(&self) -> Vec<Value> {
        self.state.lock().unwrap().put_bodies.clone()
    }

    fn get_count(&self) -> usize {
        self.state.lock().unwrap().get_count
    }

    /// The `variables.input` of the recorded mutation named `field`.
    fn mutation_input(&self, field: &str) -> Option<Value> {
        self.state
            .lock()
            .unwrap()
            .requests
            .iter()
            .find(|r| {
                r["query"]
                    .as_str()
                    .is_some_and(|q| q.contains(&format!("{field}(")))
            })
            .map(|r| r["variables"]["input"].clone())
    }
}

/// A body of the asynchronous merge API: `{ status, details: { message, ... } }`.
fn async_body(status: &str, details: Value) -> Value {
    let mut details = details;
    details["message"] = format!("message of {status}").into();
    json!({ "status": status, "details": details })
}

/// The read response for a PR in `state` whose GitHub head is `head`.
fn read_body(state: &str, head: &str) -> Value {
    json!({ "data": { "repository": {
        "mergeCommitAllowed": true, "squashMergeAllowed": true, "rebaseMergeAllowed": false,
        "viewerDefaultMergeMethod": "SQUASH", "deleteBranchOnMerge": false,
        "viewerPermission": "ADMIN",
        "pullRequest": {
            "id": "PR_1", "number": 1, "state": state, "isDraft": false, "mergeable": "MERGEABLE",
            "mergeStateStatus": "CLEAN", "reviewDecision": null,
            "headRefOid": head, "headRef": { "id": "REF_1", "name": "pr-branch" },
            "commits": { "nodes": [{ "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }] },
            "mergeCommit": null,
            "viewerCanClose": true, "viewerCanUpdate": true, "baseRefName": "main",
            "viewerCanReopen": false, "viewerCanDeleteHeadRef": false,
            "isMergeQueueEnabled": false,
            "mergeHeadline": "Merge pull request #1", "mergeBody": "PR",
            "squashHeadline": "PR (#1)", "squashBody": "",
            "stack": null, "stackEntry": null
        }
    } } })
}

fn mutation_body(field: &str, state: &str) -> Value {
    json!({ "data": { field: { "pullRequest": { "id": "PR_1", "state": state,
                                                 "mergeCommit": { "oid": "m".repeat(40) } } } } })
}

async fn session_head(ctx: &Ctx, session_id: i64) -> String {
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    session["head_sha"].as_str().expect("head_sha").to_string()
}

/// `session_updated` events waiting on `rx`, for the session `id`.
fn session_updated_count(
    rx: &mut tokio::sync::broadcast::Receiver<serpiff_server::Event>,
    id: i64,
) -> usize {
    let mut n = 0;
    while let Ok(event) = rx.try_recv() {
        if let serpiff_server::Event::SessionUpdated { session_id } = event
            && session_id.0 == id
        {
            n += 1;
        }
    }
    n
}

async fn get_session_pr_state(ctx: &Ctx, session_id: i64) -> Value {
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    session["pr_state"].clone()
}

#[tokio::test]
async fn every_merge_route_on_a_local_branch_session_is_not_found() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    for (method, path, body) in [
        ("GET", "merge", None),
        (
            "POST",
            "merge",
            Some(json!({ "method": "squash", "title": "T" })),
        ),
        ("POST", "close", None),
        ("POST", "reopen", None),
        ("POST", "ready", None),
        ("POST", "draft", None),
        ("POST", "delete-branch", None),
    ] {
        let (status, _) = send(
            &ctx.router,
            method,
            &format!("/api/sessions/{session_id}/{path}"),
            body,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
    assert_eq!(mock.request_count(), 0, "no GitHub call");

    // A branch PR whose head is not stored yet (a row from before) is no
    // pull request target either.
    set_branch_pr(&ctx, session_id, BranchPrState::Open, None);
    for (method, path) in [("GET", "merge"), ("POST", "ready"), ("POST", "close")] {
        let (status, _) = send(
            &ctx.router,
            method,
            &format!("/api/sessions/{session_id}/{path}"),
            None,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "{method} {path} without head"
        );
    }
    assert_eq!(mock.request_count(), 0, "no GitHub call");
}

/// Gives the `local_branch` session of [`build_local_branch_ctx`] the branch PR
/// #1 in `state`, with PR head `head`.
fn set_branch_pr(ctx: &Ctx, session_id: i64, state: BranchPrState, head: Option<&str>) {
    ctx.service
        .store()
        .set_branch_pr(
            SessionId(session_id),
            Some(&BranchPr {
                number: 1,
                title: "t".to_string(),
                state,
                head_sha: head.map(str::to_string),
            }),
        )
        .expect("set branch pr");
}

async fn branch_pr_state_of(ctx: &Ctx, session_id: i64) -> Value {
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    session["branch_pr"]["state"].clone()
}

fn with_draft(mut read: Value, draft: bool) -> Value {
    read["data"]["repository"]["pullRequest"]["isDraft"] = json!(draft);
    read
}

#[tokio::test]
async fn a_branch_session_with_a_pr_reads_the_merge_box_of_that_pr() {
    let pr_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &pr_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Draft, Some(&pr_head));
    let mut rx = ctx.events.subscribe();

    let uri = format!("/api/sessions/{session_id}/merge");
    let (status, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    // The PR's head, not the worktree branch's.
    assert_eq!(info["head_sha"], pr_head.as_str());
    assert_eq!(info["head_matches"], true);
    assert_eq!(info["local_head_differs"], true);
    assert_eq!(info["base_ref_name"], "main");
    assert_eq!(info["can_update"], true);
    assert_eq!(info["is_draft"], false);
    // GitHub says open, not draft: the stored state follows.
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "open");
    assert_eq!(session_updated_count(&mut rx, session_id), 1);
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(session_updated_count(&mut rx, session_id), 0);
    let asked = mock.state.lock().unwrap().requests[0]["variables"]["number"].clone();
    assert_eq!(asked, 1);

    // The worktree branch is at the PR's head: nothing differs.
    let head = session_head(&ctx, session_id).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&head));
    mock.set_read(read_body("OPEN", &head));
    let (_, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(info["local_head_differs"], false);
}

#[tokio::test]
async fn the_local_head_is_compared_with_the_branch_tip_read_now() {
    let mock = Mock::spawn(read_body("OPEN", &"f".repeat(40))).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    let stored = session_head(&ctx, session_id).await;
    // The branch moves (a commit, or a push by someone else) after the last
    // poll: the stored head is stale.
    run(
        ctx._repo_dir.path(),
        &["branch", "-q", "-f", "feature", "main"],
    );
    let tip = String::from_utf8(
        std::process::Command::new("git")
            .arg("-C")
            .arg(ctx._repo_dir.path())
            .args(["rev-parse", "main"])
            .output()
            .expect("rev-parse")
            .stdout,
    )
    .expect("utf8")
    .trim()
    .to_string();
    assert_ne!(tip, stored);
    let uri = format!("/api/sessions/{session_id}/merge");

    // The PR is at the stored head: the worktree has moved on, so they differ.
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&stored));
    mock.set_read(read_body("OPEN", &stored));
    let (_, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(info["local_head_differs"], true);

    // The PR is at the branch's tip (just pushed): nothing differs.
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&tip));
    mock.set_read(read_body("OPEN", &tip));
    let (_, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(info["local_head_differs"], false);
}

/// Issue #1512: while a Develop clone has another branch checked out, the PR belongs to that
/// branch (`branch_pr_branch`), so its tip is what the PR head is compared with.
#[tokio::test]
async fn the_local_head_is_compared_with_the_branch_the_pr_was_looked_up_for() {
    let mock = Mock::spawn(read_body("OPEN", &"f".repeat(40))).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    let main_tip = String::from_utf8(
        std::process::Command::new("git")
            .arg("-C")
            .arg(ctx._repo_dir.path())
            .args(["rev-parse", "main"])
            .output()
            .expect("rev-parse")
            .stdout,
    )
    .expect("utf8")
    .trim()
    .to_string();
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&main_tip));
    ctx.service
        .store()
        .exec_raw("UPDATE sessions SET branch_pr_branch = 'main'")
        .expect("branch_pr_branch");
    mock.set_read(read_body("OPEN", &main_tip));
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/merge"),
        None,
    )
    .await;
    assert_eq!(info["local_head_differs"], false);

    // A branch whose tip cannot be read: the stored head is the session's branch's, so the gap is
    // not known and nothing is claimed.
    ctx.service
        .store()
        .exec_raw("UPDATE sessions SET branch_pr_branch = 'no-such-branch'")
        .expect("branch_pr_branch");
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/merge"),
        None,
    )
    .await;
    assert_eq!(info["local_head_differs"], false);
}

#[tokio::test]
async fn a_pull_request_session_never_has_a_local_head_that_differs() {
    let mock = Mock::spawn(read_body("OPEN", &"f".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/merge"),
        None,
    )
    .await;
    assert_eq!(info["head_matches"], false);
    assert_eq!(info["local_head_differs"], false);
}

#[tokio::test]
async fn merging_a_branch_pr_passes_the_pr_head_and_stores_merged() {
    let pr_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &pr_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&pr_head));
    let uri = format!("/api/sessions/{session_id}/merge");
    let session_head = session_head(&ctx, session_id).await;

    // The session's own head is not the PR's: head_moved, no GitHub call.
    let (status, body) = send(
        &ctx.router,
        "POST",
        &uri,
        Some(json!({ "method": "squash", "title": "T", "head_sha": session_head })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["code"], "head_moved");
    assert_eq!(mock.request_count(), 0);

    mock.merge_succeeds();
    let mut after = read_body("MERGED", &pr_head);
    after["data"]["repository"]["pullRequest"]["mergeCommit"] = json!({ "oid": "m".repeat(40) });
    mock.set_read(after);
    let mut rx = ctx.events.subscribe();
    let (status, info) = send(
        &ctx.router,
        "POST",
        &uri,
        Some(json!({ "method": "squash", "title": "T", "head_sha": pr_head })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "merged");
    assert_eq!(mock.put_bodies()[0]["sha"], pr_head.as_str());
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "merged");
    assert_eq!(session_updated_count(&mut rx, session_id), 1);

    // Merged is final: a stale read that says open does not undo it.
    mock.set_read(read_body("OPEN", &pr_head));
    let (_, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(info["state"], "merged");
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "merged");
}

#[tokio::test]
async fn closing_and_reopening_a_branch_pr_writes_its_state() {
    let pr_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &pr_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&pr_head));
    let mut rx = ctx.events.subscribe();

    mock.set_mutation(
        "closePullRequest",
        mutation_body("closePullRequest", "CLOSED"),
    );
    mock.set_read(read_body("CLOSED", &pr_head));
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/close"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "closed");
    assert_eq!(session_updated_count(&mut rx, session_id), 1);

    // Reopening a draft PR keeps it a draft.
    mock.set_mutation(
        "reopenPullRequest",
        mutation_body("reopenPullRequest", "OPEN"),
    );
    mock.set_read(with_draft(read_body("OPEN", &pr_head), true));
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/reopen"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "draft");
}

#[tokio::test]
async fn ready_and_draft_switch_the_pr_and_write_the_branch_state() {
    let pr_head = "f".repeat(40);
    let mock = Mock::spawn(with_draft(read_body("OPEN", &pr_head), true)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Draft, Some(&pr_head));
    let mut rx = ctx.events.subscribe();

    mock.set_mutation(
        "markPullRequestReadyForReview",
        json!({ "data": { "markPullRequestReadyForReview":
            { "pullRequest": { "id": "PR_1", "isDraft": false } } } }),
    );
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/ready"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(
        mock.mutation_input("markPullRequestReadyForReview"),
        Some(json!({ "pullRequestId": "PR_1" }))
    );
    // The mock keeps answering "draft" to the read after the mutation (a read
    // a moment after can be stale); the switch that succeeded decides.
    assert_eq!(info["is_draft"], false);
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "open");

    mock.set_read(with_draft(read_body("OPEN", &pr_head), false));
    mock.set_mutation(
        "convertPullRequestToDraft",
        json!({ "data": { "convertPullRequestToDraft":
            { "pullRequest": { "id": "PR_1", "isDraft": true } } } }),
    );
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&pr_head));
    let _ = session_updated_count(&mut rx, session_id);
    mock.set_read(with_draft(read_body("OPEN", &pr_head), true));
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/draft"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(
        mock.mutation_input("convertPullRequestToDraft"),
        Some(json!({ "pullRequestId": "PR_1" }))
    );
    assert_eq!(info["is_draft"], true);
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "draft");
    assert_eq!(session_updated_count(&mut rx, session_id), 1);

    mock.set_read(with_draft(read_body("OPEN", &pr_head), false));
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/ready"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "open");
}

#[tokio::test]
async fn a_null_node_without_errors_is_done_and_a_refusal_is_422() {
    let mock = Mock::spawn(with_draft(read_body("OPEN", &"a".repeat(40)), true)).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    // No mutation answer set: `data.convertPullRequestToDraft` is null with
    // no error (already a draft). `pull_request` sessions can switch too.
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/draft"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["is_draft"], true);
    assert_eq!(info["can_update"], true);

    mock.set_mutation(
        "markPullRequestReadyForReview",
        json!({ "data": { "markPullRequestReadyForReview": null }, "errors": [
            { "type": "FORBIDDEN", "message": "noi does not have permission to mark the pull request ready for review." },
            { "type": "OTHER", "message": "second" }
        ] }),
    );
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/ready"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body:?}");
    assert_eq!(
        body["error"],
        "noi does not have permission to mark the pull request ready for review."
    );
}

#[tokio::test]
async fn a_blank_title_is_refused_before_github_is_called() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    for method in ["squash", "merge"] {
        let (status, _) = send(
            &ctx.router,
            "POST",
            &format!("/api/sessions/{session_id}/merge"),
            Some(json!({ "method": method, "title": "  ", "head_sha": "a".repeat(40) })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method}");
    }
    assert_eq!(mock.request_count(), 0, "no GitHub call");
}

#[tokio::test]
async fn get_merge_returns_the_merge_box_and_stores_the_state_once() {
    let head = "d".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &head)).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let session_head = session_head(&ctx, session_id).await;
    mock.set_read(read_body("OPEN", &session_head));
    let mut rx = ctx.events.subscribe();

    let uri = format!("/api/sessions/{session_id}/merge");
    let (status, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "open");
    assert_eq!(info["head_sha"], session_head.as_str());
    assert_eq!(info["head_matches"], true);
    assert_eq!(info["methods"], json!(["merge", "squash"]));
    assert_eq!(info["default_method"], "squash");
    assert_eq!(info["messages"]["squash"]["title"], "PR (#1)");
    assert_eq!(info["mergeable"], "MERGEABLE");
    assert_eq!(info["checks_state"], "SUCCESS");
    assert_eq!(info["can_merge"], true);
    assert_eq!(info["head_branch"], "pr-branch");
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
    // The session was created without a stored state (direct service call),
    // so the first read changes it and announces it; the second changes
    // nothing and says nothing.
    assert_eq!(session_updated_count(&mut rx, session_id), 1);
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(session_updated_count(&mut rx, session_id), 0);
}

async fn get_session_pr_draft(ctx: &Ctx, session_id: i64) -> Value {
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    session["pr_draft"].clone()
}

/// Issue #1167: a `pull_request` session stores whether its PR is a draft, from
/// the merge box read and the ready / draft switches, and the API shows it
/// (the session itself and the list).
#[tokio::test]
async fn a_pull_request_session_stores_and_shows_whether_its_pr_is_a_draft() {
    let mock = Mock::spawn(with_draft(read_body("OPEN", &"a".repeat(40)), true)).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let mut rx = ctx.events.subscribe();
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, Value::Null);
    let uri = format!("/api/sessions/{session_id}/merge");

    // The read stores the state and the flag, and announces it once.
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, true);
    assert_eq!(session_updated_count(&mut rx, session_id), 1);
    let (_, list) = send(&ctx.router, "GET", "/api/sessions", None).await;
    let listed = list
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == session_id)
        .expect("listed");
    assert_eq!(listed["pr_draft"], true);

    // The same read changes nothing and says nothing.
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(session_updated_count(&mut rx, session_id), 0);

    // Ready for review: the flag follows the switch.
    mock.set_mutation(
        "markPullRequestReadyForReview",
        json!({ "data": { "markPullRequestReadyForReview":
            { "pullRequest": { "id": "PR_1", "isDraft": false } } } }),
    );
    mock.set_read(with_draft(read_body("OPEN", &"a".repeat(40)), false));
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/ready"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, false);
    assert_eq!(session_updated_count(&mut rx, session_id), 1);

    // And back to a draft.
    mock.set_mutation(
        "convertPullRequestToDraft",
        json!({ "data": { "convertPullRequestToDraft":
            { "pullRequest": { "id": "PR_1", "isDraft": true } } } }),
    );
    mock.set_read(with_draft(read_body("OPEN", &"a".repeat(40)), true));
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/draft"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, true);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
    assert_eq!(session_updated_count(&mut rx, session_id), 1);
}

/// Issue #1167: the read right after a ready switch can still say "draft"; the
/// switch that succeeded decides what is stored.
#[tokio::test]
async fn a_stale_draft_read_after_ready_does_not_put_the_flag_back() {
    let mock = Mock::spawn(with_draft(read_body("OPEN", &"a".repeat(40)), true)).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let uri = format!("/api/sessions/{session_id}/merge");
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, true);

    mock.set_mutation(
        "markPullRequestReadyForReview",
        json!({ "data": { "markPullRequestReadyForReview":
            { "pullRequest": { "id": "PR_1", "isDraft": false } } } }),
    );
    // The mock keeps answering "draft" to the read after the mutation.
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/ready"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["is_draft"], false);
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, false);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
}

/// Issue #1167: a manual refresh stores a change of the draft flag alone, and
/// announces it.
#[tokio::test]
async fn a_manual_refresh_stores_a_draft_change_alone() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let head = session_head(&ctx, session_id).await;
    let pull = |draft: bool| {
        json!({
            "number": 1, "title": "PR 1", "state": "open", "draft": draft, "merged_at": null,
            "head": { "sha": head, "ref": "pr-branch",
                      "repo": { "full_name": "o/r", "private": false } },
            "base": { "sha": head, "ref": "main",
                      "repo": { "full_name": "o/r", "private": false } },
        })
    };
    let refresh = format!("/api/sessions/{session_id}/refresh");

    mock.set_pull(pull(true));
    let (status, _) = send(&ctx.router, "POST", &refresh, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, true);

    // Only the flag changes: stored, and the session is announced as updated.
    let mut rx = ctx.events.subscribe();
    mock.set_pull(pull(false));
    let (status, _) = send(&ctx.router, "POST", &refresh, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
    assert_eq!(get_session_pr_draft(&ctx, session_id).await, false);
    assert!(session_updated_count(&mut rx, session_id) >= 1);
}

#[tokio::test]
async fn a_head_that_moved_on_github_is_reported_as_not_matching() {
    let mock = Mock::spawn(read_body("OPEN", &"f".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/merge"),
        None,
    )
    .await;
    assert_eq!(info["head_matches"], false);
}

#[tokio::test]
async fn merging_passes_the_session_head_not_githubs_and_stores_merged() {
    // GitHub's head differs from the session's, so `sha` can
    // only be right if it is the session's own.
    let mock = Mock::spawn(read_body("OPEN", &"f".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let head = session_head(&ctx, session_id).await;
    assert_ne!(head, "f".repeat(40));
    mock.merge_succeeds();
    let after = {
        let mut r = read_body("MERGED", &"f".repeat(40));
        r["data"]["repository"]["pullRequest"]["mergeCommit"] = json!({ "oid": "m".repeat(40) });
        r
    };
    // The mock has one read response: it already says merged, which is what
    // the read after the mutation must see.
    mock.set_read(after);
    let mut rx = ctx.events.subscribe();
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "squash", "title": "T", "body": "B", "head_sha": head })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "merged");
    assert_eq!(info["merge_commit_sha"], "m".repeat(40).as_str());

    let puts = mock.put_bodies();
    assert_eq!(puts.len(), 1);
    assert_eq!(
        puts[0],
        json!({
            "merge_method": "squash",
            "merge_action": "direct_merge",
            "sha": head,
            "commit_title": "T",
            "commit_message": "B",
        })
    );
    assert_eq!(mock.get_count(), 2, "pending once, then merged");

    assert_eq!(get_session_pr_state(&ctx, session_id).await, "merged");
    assert_eq!(session_updated_count(&mut rx, session_id), 1);
}

#[tokio::test]
async fn merging_clears_the_poll_error() {
    let mock = Mock::spawn(read_body("MERGED", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    mock.merge_succeeds();
    ctx.service
        .store()
        .set_poll_error(
            serpiff_core::store::SessionId(session_id),
            Some("old failure"),
        )
        .expect("set poll_error");
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "rebase", "head_sha": session_head(&ctx, session_id).await })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(session["poll_error"], Value::Null);
}

#[tokio::test]
async fn a_failed_read_after_a_successful_merge_still_answers_and_stores_merged() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    mock.merge_succeeds();
    mock.state.lock().unwrap().read_fails_after_mutation = true;
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "rebase", "head_sha": session_head(&ctx, session_id).await })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "merged");
    assert_eq!(info["merge_commit_sha"], "m".repeat(40).as_str());
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "merged");
}

async fn post_merge_rebase(ctx: &Ctx, session_id: i64) -> (StatusCode, Value) {
    send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "rebase", "head_sha": session_head(ctx, session_id).await })),
    )
    .await
}

#[tokio::test]
async fn a_failed_result_is_a_422_with_its_message_and_a_rebase_sends_no_message() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(202, async_body("pending", json!({ "uuid": "u1" })));
    mock.set_gets(vec![
        async_body("pending", json!({})),
        json!({ "status": "failed", "details": {
            "message": "Pull request must be open and not in draft mode in order to be merged." } }),
    ]);
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body:?}");
    assert_eq!(
        body["error"],
        "Pull request must be open and not in draft mode in order to be merged."
    );
    let puts = mock.put_bodies();
    assert_eq!(puts[0]["merge_method"], "rebase");
    assert!(
        puts[0].get("commit_title").is_none(),
        "rebase sends no message"
    );
    assert!(puts[0].get("commit_message").is_none());
    assert_eq!(get_session_pr_state(&ctx, session_id).await, Value::Null);
}

#[tokio::test]
async fn a_400_failed_put_is_a_422_with_its_message() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(
        400,
        json!({ "status": "failed",
                "details": { "message": "Pull request head branch was modified." } }),
    );
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body:?}");
    assert_eq!(body["error"], "Pull request head branch was modified.");
    assert_eq!(mock.get_count(), 0);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, Value::Null);
}

#[tokio::test]
async fn a_409_put_is_a_422_and_does_not_wait_for_the_running_merge() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(409, async_body("pending", json!({ "uuid": "running" })));
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body:?}");
    assert_eq!(
        body["error"],
        "A merge of this pull request is already in progress on GitHub."
    );
    assert_eq!(body["code"], "merge_in_progress");
    assert_eq!(mock.get_count(), 0);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, Value::Null);
}

#[tokio::test]
async fn an_already_merged_200_is_a_success_without_waiting() {
    let mock = Mock::spawn(read_body("MERGED", &"a".repeat(40))).await;
    mock.set_put(200, async_body("merged", json!({ "sha": "m".repeat(40) })));
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, info) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "merged");
    assert_eq!(info["merge_commit_sha"], "m".repeat(40).as_str());
    assert_eq!(mock.get_count(), 0);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "merged");
}

#[tokio::test]
async fn a_merge_still_pending_after_the_wait_is_a_504() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(202, async_body("pending", json!({ "uuid": "u1" })));
    mock.set_gets(vec![async_body("pending", json!({}))]);
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT, "{body:?}");
    assert_eq!(
        body["error"],
        "GitHub accepted the merge but has not finished it yet. Check again in a moment."
    );
    assert!(mock.get_count() > 1, "polled more than once");
    assert_eq!(get_session_pr_state(&ctx, session_id).await, Value::Null);
}

#[tokio::test]
async fn a_result_get_that_keeps_failing_ends_as_a_504() {
    // 500 and 404 while waiting count as still pending (the merge may be going
    // on); the deadline decides.
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(202, async_body("pending", json!({ "uuid": "u1" })));
    mock.set_gets(vec![json!({ "message": "Server Error" })]);
    mock.set_get_status(500);
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT, "{body:?}");
    assert!(mock.get_count() > 1, "kept polling");
    mock.set_get_status(404);
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT, "{body:?}");
    assert_eq!(get_session_pr_state(&ctx, session_id).await, Value::Null);
}

#[tokio::test]
async fn a_pending_put_without_a_uuid_is_a_504() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(
        202,
        json!({ "status": "pending", "details": { "message": "x" } }),
    );
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT, "{body:?}");
    assert_eq!(mock.get_count(), 0);
}

#[tokio::test]
async fn an_http_error_on_the_put_is_passed_through_like_other_rest_errors() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(404, json!({ "message": "Not Found" }));
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    mock.set_put(422, json!({ "message": "Validation Failed" }));
    let (status, body) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body:?}");
    assert_eq!(body["error"], "Validation Failed");
}

#[tokio::test]
async fn an_enqueued_result_answers_with_the_read_and_stores_no_merged() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    mock.set_put(202, async_body("enqueued", json!({})));
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, info) = post_merge_rebase(&ctx, session_id).await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "open");
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
}

fn stack_entry(position: u32, number: u64, state: &str, draft: bool) -> Value {
    json!({ "position": position, "pullRequest": {
        "number": number, "title": format!("PR {number}"), "state": state,
        "isDraft": draft, "headRefOid": format!("{number:0>40}") } })
}

#[tokio::test]
async fn get_merge_reads_the_stack_with_the_open_pull_requests_below_nearest_first() {
    let mut read = read_body("OPEN", &"a".repeat(40));
    let pr = &mut read["data"]["repository"]["pullRequest"];
    pr["stackEntry"] = json!({ "position": 4 });
    pr["stack"] = json!({ "number": 9, "size": 5, "entries": { "nodes": [
        stack_entry(1, 140, "MERGED", false),
        stack_entry(2, 141, "OPEN", false),
        stack_entry(3, 142, "OPEN", true),
        stack_entry(4, 143, "OPEN", false),
        stack_entry(5, 144, "OPEN", false),
    ] } });
    let mock = Mock::spawn(read).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/merge"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(
        info["stack"],
        json!({
            "number": 9, "position": 4, "size": 5,
            "below": [
                { "number": 142, "title": "PR 142", "is_draft": true,
                  "head_sha": format!("{:0>40}", 142) },
                { "number": 141, "title": "PR 141", "is_draft": false,
                  "head_sha": format!("{:0>40}", 141) },
            ]
        })
    );
}

#[tokio::test]
async fn get_merge_has_a_null_stack_outside_a_stack() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (_, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/merge"),
        None,
    )
    .await;
    assert_eq!(info["stack"], Value::Null);
}

#[tokio::test]
async fn closing_stores_closed_and_reopening_stores_open() {
    let mock = Mock::spawn(read_body("CLOSED", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    mock.set_mutation(
        "closePullRequest",
        mutation_body("closePullRequest", "CLOSED"),
    );
    mock.set_mutation(
        "reopenPullRequest",
        mutation_body("reopenPullRequest", "OPEN"),
    );
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/close"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "closed");
    assert_eq!(
        mock.mutation_input("closePullRequest").unwrap()["pullRequestId"],
        "PR_1"
    );
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "closed");

    mock.set_read(read_body("OPEN", &"a".repeat(40)));
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/reopen"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "open");
    assert_eq!(
        mock.mutation_input("reopenPullRequest").unwrap()["pullRequestId"],
        "PR_1"
    );
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "open");
}

#[tokio::test]
async fn delete_branch_deletes_the_freshly_read_head_ref() {
    let mock = Mock::spawn(read_body("MERGED", &"a".repeat(40))).await;
    mock.set_mutation(
        "deleteRef",
        json!({ "data": { "deleteRef": { "clientMutationId": null } } }),
    );
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/delete-branch"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(
        mock.mutation_input("deleteRef").expect("mutation sent"),
        json!({ "refId": "REF_1" })
    );
}

#[tokio::test]
async fn delete_branch_without_a_head_ref_is_not_found() {
    let mut body = read_body("MERGED", &"a".repeat(40));
    body["data"]["repository"]["pullRequest"]["headRef"] = Value::Null;
    let mock = Mock::spawn(body).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/delete-branch"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(mock.mutation_input("deleteRef").is_none());
}

#[tokio::test]
async fn a_stale_read_after_a_successful_merge_does_not_undo_merged() {
    // GitHub's read right after the mutation can still say OPEN.
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    mock.merge_succeeds();
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "rebase", "head_sha": session_head(&ctx, session_id).await })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["state"], "merged");
    assert_eq!(info["merge_commit_sha"], "m".repeat(40).as_str());
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "merged");
}

#[tokio::test]
async fn a_get_after_a_merge_that_still_reads_open_answers_merged_and_keeps_it() {
    // Merged is final: a pull request cannot be unmerged, so a read that is
    // still stale (OPEN) neither shows `open` nor writes it back.
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    mock.merge_succeeds();
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "rebase", "head_sha": session_head(&ctx, session_id).await })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "merged");

    let (status, info) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/merge"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info["state"], "merged");
    assert_eq!(get_session_pr_state(&ctx, session_id).await, "merged");
}

#[tokio::test]
async fn a_head_other_than_the_sessions_is_a_409_without_a_github_call() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    let head = session_head(&ctx, session_id).await;
    let other = if head.starts_with('0') { "1" } else { "0" }.repeat(40);
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "rebase", "head_sha": other })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "head_moved");
    assert_eq!(mock.request_count(), 0, "no GitHub call");
}

#[tokio::test]
async fn a_missing_or_malformed_head_sha_is_a_400_without_a_github_call() {
    let mock = Mock::spawn(read_body("OPEN", &"a".repeat(40))).await;
    let (ctx, session_id) = build_pull_request_ctx(&mock).await;
    for body in [
        json!({ "method": "rebase" }),
        json!({ "method": "rebase", "head_sha": "abc" }),
        json!({ "method": "rebase", "head_sha": "g".repeat(40) }),
    ] {
        let (status, _) = send(
            &ctx.router,
            "POST",
            &format!("/api/sessions/{session_id}/merge"),
            Some(body),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    assert_eq!(mock.request_count(), 0, "no GitHub call");
}

#[tokio::test]
async fn a_branch_pr_head_that_the_patrol_has_not_caught_up_with_is_taken_from_github() {
    let old_head = "e".repeat(40);
    let new_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &new_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&old_head));
    let mut rx = ctx.events.subscribe();
    let uri = format!("/api/sessions/{session_id}/merge");

    let (status, info) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["head_sha"], new_head.as_str());
    assert_eq!(info["head_matches"], true);
    assert_eq!(info["local_head_differs"], true);
    assert!(session_updated_count(&mut rx, session_id) >= 1);
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(session["branch_pr"]["head_sha"], new_head.as_str());

    // The dialog's POST with the head it was shown now goes through.
    mock.merge_succeeds();
    let mut after = read_body("MERGED", &new_head);
    after["data"]["repository"]["pullRequest"]["mergeCommit"] = json!({ "oid": "m".repeat(40) });
    mock.set_read(after);
    let (status, info) = send(
        &ctx.router,
        "POST",
        &uri,
        Some(json!({ "method": "squash", "title": "T", "head_sha": new_head })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(mock.put_bodies()[0]["sha"], new_head.as_str());
}

// Regression test of the fallback path: when the read after the switch
// fails, the answer is built from the read before it, whose `is_draft` the
// route has already set to the new value.
#[tokio::test]
async fn the_fallback_answer_after_a_draft_switch_with_a_failed_reread_has_the_new_state() {
    let pr_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &pr_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&pr_head));
    mock.set_mutation(
        "convertPullRequestToDraft",
        json!({ "data": { "convertPullRequestToDraft":
            { "pullRequest": { "id": "PR_1", "isDraft": true } } } }),
    );
    mock.state.lock().unwrap().read_fails_after_mutation = true;
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/draft"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["is_draft"], true);
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "draft");
}

#[tokio::test]
async fn reading_the_checks_of_a_branch_pr_stores_the_mark_against_the_pr_head() {
    let pr_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &pr_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    // The worktree branch's own head is not the PR's head.
    assert_ne!(session_head(&ctx, session_id).await, pr_head);
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&pr_head));
    mock.set_read(json!({ "data": { "repository": { "object": { "statusCheckRollup": null } } } }));
    let mut rx = ctx.events.subscribe();
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}/checks"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["head_sha"], pr_head.as_str());
    assert_eq!(session_updated_count(&mut rx, session_id), 1);
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(session["checks_sha"], pr_head.as_str());
}

#[tokio::test]
async fn merging_a_branch_pr_keeps_the_poll_error_of_the_branch() {
    let pr_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("MERGED", &pr_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&pr_head));
    mock.merge_succeeds();
    ctx.service
        .store()
        .set_poll_error(SessionId(session_id), Some("old failure"))
        .expect("set poll_error");
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/merge"),
        Some(json!({ "method": "rebase", "head_sha": pr_head })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(branch_pr_state_of(&ctx, session_id).await, "merged");
    // The branch goes on being polled as a branch: its error stays.
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(session["poll_error"], "old failure");
}

#[tokio::test]
async fn a_failed_reread_still_brings_the_branch_pr_head_up_from_the_earlier_read() {
    let old_head = "e".repeat(40);
    let new_head = "f".repeat(40);
    let mock = Mock::spawn(read_body("OPEN", &new_head)).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    set_branch_pr(&ctx, session_id, BranchPrState::Open, Some(&old_head));
    mock.set_mutation(
        "closePullRequest",
        mutation_body("closePullRequest", "CLOSED"),
    );
    mock.state.lock().unwrap().read_fails_after_mutation = true;
    let (status, info) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{session_id}/close"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info:?}");
    assert_eq!(info["head_sha"], new_head.as_str());
    assert_eq!(info["head_matches"], true);
    let (_, session) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{session_id}"),
        None,
    )
    .await;
    assert_eq!(session["branch_pr"]["head_sha"], new_head.as_str());
    assert_eq!(session["branch_pr"]["state"], "closed");
}

/// `GET /threads` follows the branch PR (docs/design.md §68): the GraphQL variables carry `branch_pr.number`, and
/// each comment carries its GitHub URL.
#[tokio::test]
async fn a_branch_session_reads_the_threads_of_its_branch_pr() {
    let comment = json!({
        "id": "PRRC_1", "state": "SUBMITTED", "body": "hi",
        "createdAt": "2026-10-15T01:00:00Z", "publishedAt": "2026-10-15T01:00:02Z",
        "url": "https://github.com/o/r/pull/7#discussion_r1",
        "startLine": null, "pullRequestReview": { "id": "PRR_a" },
        "author": { "login": "alice", "avatarUrl": "u", "__typename": "User" },
        "viewerDidAuthor": false
    });
    let thread = json!({
        "id": "PRRT_1", "path": "a.txt", "line": 1, "originalLine": 1,
        "diffSide": "RIGHT", "startDiffSide": null, "isResolved": false,
        "isOutdated": false, "viewerCanResolve": true, "viewerCanUnresolve": false,
        "resolvedBy": null, "subjectType": "LINE",
        "comments": { "pageInfo": { "hasNextPage": false }, "nodes": [comment] }
    });
    let pull_request = json!({
        "id": "PR_node",
        "headRefOid": "f".repeat(40),
        "viewerLatestReview": null,
        "reviewThreads": {
            "pageInfo": { "hasNextPage": false, "endCursor": null },
            "nodes": [thread]
        }
    });
    let page = json!({ "data": { "repository": { "pullRequest": pull_request } } });
    let mock = Mock::spawn(page).await;
    let (ctx, session_id) = build_local_branch_ctx(&mock).await;
    let uri = format!("/api/sessions/{session_id}/threads");

    // No branch PR: 404, and GitHub is not asked.
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(mock.request_count(), 0);

    ctx.service
        .store()
        .set_branch_pr(
            SessionId(session_id),
            Some(&BranchPr {
                number: 7,
                title: "t".to_string(),
                state: BranchPrState::Open,
                head_sha: Some("f".repeat(40)),
            }),
        )
        .expect("set branch pr");
    let (status, body) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["head_sha"], "f".repeat(40));
    assert_eq!(
        body["threads"][0]["comments"][0]["url"],
        "https://github.com/o/r/pull/7#discussion_r1"
    );
    let asked = mock.state.lock().unwrap().requests[0]["variables"]["number"].clone();
    assert_eq!(asked, 7);
}
