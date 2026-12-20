//! Integration tests for `GET /api/sessions/{id}/details`, the assignee /
//! label / milestone writes, `.../details/candidates` (docs/design.md §54) and
//! `GET .../stack` (§74),
//! driven like `tests/reviewers.rs` through `tower::ServiceExt::oneshot` with a
//! local GitHub GraphQL mock (`AppState::github_api_override`) that answers
//! with canned bodies and records what it was sent.

use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::github::BranchPrState;
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{BranchPr, NewRepo, SessionId, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

/// Everything a test needs kept alive.
struct Ctx {
    _service: Arc<SessionService>,
    router: Router,
    _events: tokio::sync::broadcast::Sender<serpiff_server::Event>,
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
        serpiff_server::app_with_hooks_and_github_api(
            Arc::clone(&service),
            None,
            None,
            None,
            (mock.url.clone(), "tok".to_string()),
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
            _events: events,
            _service: service,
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
    build_pull_request_ctx_with(mock, TokenSource::Gh).await
}

async fn build_pull_request_ctx_with(mock: &Mock, github_token: TokenSource) -> (Ctx, i64) {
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
        serpiff_server::app_with_hooks_and_github_api(
            Arc::clone(&service),
            None,
            None,
            None,
            (mock.url.clone(), "tok".to_string()),
        );

    (
        Ctx {
            router,
            _events: events,
            _service: service,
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

/// A GitHub mock: GraphQL requests are told apart by what they ask for. A
/// served mutation switches the details read to `read_after`.
struct Mock {
    url: String,
    state: Arc<Mutex<MockState>>,
}

struct MockState {
    read: Value,
    read_after: Option<Value>,
    resolve: Value,
    candidates: Value,
    /// Replaces the canned mutation answer.
    mutation: Option<Value>,
    /// The status every request gets once a mutation has been served.
    status_after_mutation: Option<u16>,
    graphql_status: u16,
    graphql: Vec<Value>,
    /// Answers of the Projects requests (§55): the list, the scope-free count
    /// re-read, and the list after a mutation.
    projects: Value,
    projects_count: Value,
    projects_after: Option<Value>,
    /// Answers of the `createLabel` mutations in order (§54 「ラベルを作る」);
    /// once they run out, a success with the id `L_created_<n>`.
    create_label: std::collections::VecDeque<Value>,
    created: usize,
    /// The HTTP status of every `createLabel` answer, when set.
    create_label_status: Option<u16>,
}

impl Mock {
    async fn spawn(read: Value) -> Mock {
        let state = Arc::new(Mutex::new(MockState {
            read,
            read_after: None,
            resolve: Value::Null,
            candidates: Value::Null,
            mutation: None,
            status_after_mutation: None,
            graphql_status: 200,
            graphql: Vec::new(),
            projects: Value::Null,
            projects_count: Value::Null,
            projects_after: None,
            create_label: Default::default(),
            created: 0,
            create_label_status: None,
        }));
        let st = Arc::clone(&state);
        let router = Router::new().route(
            "/graphql",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let st = Arc::clone(&st);
                async move {
                    let mut st = st.lock().unwrap();
                    let query = body["query"].as_str().unwrap_or("").to_string();
                    st.graphql.push(body);
                    let response = if query.contains("createLabel(") {
                        st.created += 1;
                        if let Some(code) = st.create_label_status {
                            st.graphql_status = code;
                        }
                        let n = st.created;
                        st.create_label.pop_front().unwrap_or_else(|| {
                            json!({ "data": { "createLabel": { "label": { "id": format!("L_created_{n}") } } } })
                        })
                    } else if query.starts_with("\nmutation(") {
                        if let Some(after) = st.read_after.clone() {
                            st.read = after;
                        }
                        if let Some(after) = st.projects_after.clone() {
                            st.projects = after;
                        }
                        if let Some(code) = st.status_after_mutation {
                            st.graphql_status = code;
                        }
                        st.mutation.clone().unwrap_or_else(|| {
                            json!({ "data": {
                            "addAssigneesToAssignable": { "clientMutationId": null },
                            "removeAssigneesFromAssignable": { "clientMutationId": null },
                            "addLabelsToLabelable": { "clientMutationId": null },
                            "removeLabelsFromLabelable": { "clientMutationId": null },
                            "updatePullRequest": { "pullRequest": { "id": "PR_1" } },
                            "updateSubscription": { "clientMutationId": null },
                            "lockLockable": { "clientMutationId": null },
                            "unlockLockable": { "clientMutationId": null },
                        } })
                        })
                    // Order matters: the Projects candidates query also reads
                    // `projectItems` (to drop the current ones), so
                    // `projectsV2(` goes first; the list query is told from
                    // the count re-read by `fieldValueByName`, and both must
                    // come before the §54 branches (`viewerPermission` is in
                    // the Projects reads too).
                    } else if query.contains("projectsV2(") {
                        st.candidates.clone()
                    } else if query.contains("fieldValueByName") {
                        st.projects.clone()
                    } else if query.contains("projectItems") {
                        st.projects_count.clone()
                    } else if query.contains("assignableUsers")
                        || query.contains("labels(query")
                        || query.contains("milestones(")
                    {
                        st.candidates.clone()
                    } else if query.contains("viewerPermission") {
                        st.read.clone()
                    } else {
                        st.resolve.clone()
                    };
                    (
                        StatusCode::from_u16(st.graphql_status).unwrap(),
                        axum::Json(response),
                    )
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

    fn with(&self, f: impl FnOnce(&mut MockState)) {
        f(&mut self.state.lock().unwrap());
    }

    fn graphql_count(&self) -> usize {
        self.state.lock().unwrap().graphql.len()
    }

    /// The `input` of the (one) mutation sent, and its query text.
    fn mutation(&self) -> Option<(String, Value)> {
        self.state
            .lock()
            .unwrap()
            .graphql
            .iter()
            .find(|r| {
                r["query"]
                    .as_str()
                    .is_some_and(|q| q.starts_with("\nmutation("))
            })
            .map(|r| {
                (
                    r["query"].as_str().unwrap().to_string(),
                    r["variables"]["input"].clone(),
                )
            })
    }

    /// Every mutation sent, in order: its query text and `input`.
    fn mutations(&self) -> Vec<(String, Value)> {
        self.state
            .lock()
            .unwrap()
            .graphql
            .iter()
            .filter(|r| {
                r["query"]
                    .as_str()
                    .is_some_and(|q| q.starts_with("\nmutation("))
            })
            .map(|r| {
                (
                    r["query"].as_str().unwrap().to_string(),
                    r["variables"]["input"].clone(),
                )
            })
            .collect()
    }

    fn requests_with(&self, needle: &str) -> Vec<Value> {
        self.state
            .lock()
            .unwrap()
            .graphql
            .iter()
            .filter(|r| r["query"].as_str().is_some_and(|q| q.contains(needle)))
            .cloned()
            .collect()
    }
}

fn read_body(permission: &str, assignees: &[&str], labels: &[&str], milestone: Value) -> Value {
    json!({ "data": {
        "repository": { "nameWithOwner": "O/r", "viewerPermission": permission, "pullRequest": {
            "state": "MERGED",
            "assignees": { "nodes": assignees.iter().map(|l| json!({
                "login": l, "name": null, "avatarUrl": format!("https://a/{l}"), "__typename": "User"
            })).collect::<Vec<_>>() },
            "labels": { "nodes": labels.iter().map(|n| json!({
                "name": n, "color": "d73a4a", "description": null
            })).collect::<Vec<_>>() },
            "milestone": milestone,
        } },
        "viewer": { "login": "me" },
    } })
}

fn url(id: i64, tail: &str) -> String {
    format!("/api/sessions/{id}/details{tail}")
}

#[tokio::test]
async fn get_returns_sorted_rows_and_edit_permission_even_when_merged() {
    let mock = Mock::spawn(read_body(
        "TRIAGE",
        &["zed", "Amy"],
        &["bug", "Area"],
        json!({ "number": 3, "title": "v1", "state": "OPEN", "dueOn": "2026-12-01T00:00:00Z" }),
    ))
    .await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &url(id, ""), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["assignees"][0]["login"], "Amy");
    assert_eq!(body["assignees"][1]["login"], "zed");
    assert_eq!(body["assignees"][0]["bot"], false);
    assert_eq!(body["labels"][0]["name"], "Area");
    assert_eq!(body["milestone"]["state"], "open");
    assert_eq!(body["milestone"]["due_on"], "2026-12-01T00:00:00Z");
    assert_eq!(body["viewer_can_edit"], true);
    assert_eq!(body["viewer_can_create_labels"], false);
    assert_eq!(body["viewer_login"], "me");
    assert_eq!(body["poll_interval_secs"], 60);
    assert!(body.get("pr_node_id").is_none());
}

#[tokio::test]
async fn a_reader_cannot_edit_and_no_milestone_is_null() {
    let mock = Mock::spawn(read_body("READ", &[], &[], Value::Null)).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (_, body) = send(&ctx.router, "GET", &url(id, ""), None).await;
    assert_eq!(body["viewer_can_edit"], false);
    assert_eq!(body["viewer_can_create_labels"], false);
    assert_eq!(body["milestone"], Value::Null);
}

#[tokio::test]
async fn creating_labels_needs_write_not_triage() {
    for (permission, expected) in [("WRITE", true), ("MAINTAIN", true), ("TRIAGE", false)] {
        let mock = Mock::spawn(read_body(permission, &[], &[], Value::Null)).await;
        let (ctx, id) = build_pull_request_ctx(&mock).await;
        let (_, body) = send(&ctx.router, "GET", &url(id, ""), None).await;
        assert_eq!(body["viewer_can_create_labels"], expected, "{permission}");
        assert_eq!(body["viewer_can_edit"], true, "{permission}");
    }
}

fn resolve_with_repository(labels: &[(&str, Option<&str>)]) -> Value {
    let mut repository = json!({ "id": "R_1", "pullRequest": { "id": "PR_1" } });
    for (i, (_, id)) in labels.iter().enumerate() {
        repository[format!("l{i}")] = match id {
            Some(id) => json!({ "id": id }),
            None => Value::Null,
        };
    }
    json!({ "data": { "repository": repository } })
}

#[tokio::test]
async fn create_only_makes_the_label_then_adds_it() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.read_after = Some(read_body("WRITE", &[], &["New"], Value::Null));
        s.resolve = resolve_with_repository(&[]);
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({ "create": [{ "name": " New ", "color": "0e8a16" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["labels"][0]["name"], "New");
    assert_eq!(body["viewer_can_create_labels"], true);
    let sent = mock.mutations();
    assert_eq!(sent.len(), 2);
    assert!(sent[0].0.contains("createLabel"));
    assert_eq!(
        sent[0].1,
        json!({ "repositoryId": "R_1", "name": "New", "color": "0e8a16" })
    );
    assert!(sent[1].0.contains("addLabelsToLabelable"));
    assert_eq!(
        sent[1].1,
        json!({ "labelableId": "PR_1", "labelIds": ["L_created_1"] })
    );
    let resolve = &mock.requests_with("repository(owner:$owner,name:$name)")[0];
    assert!(resolve["query"].as_str().unwrap().contains("\nid\n"));
}

#[tokio::test]
async fn names_and_create_are_added_in_one_call_with_the_existing_ids_first() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = resolve_with_repository(&[("bug", Some("L_bug"))]);
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({
            "names": ["bug"],
            "create": [
                { "name": "one", "color": "ededed" },
                { "name": "two", "color": "fbca04" },
            ],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let sent = mock.mutations();
    assert_eq!(sent.len(), 3);
    assert_eq!(sent[0].1["name"], "one");
    assert_eq!(sent[1].1["name"], "two");
    assert_eq!(
        sent[2].1,
        json!({ "labelableId": "PR_1", "labelIds": ["L_bug", "L_created_1", "L_created_2"] })
    );
}

#[tokio::test]
async fn a_create_name_that_already_exists_is_attached_not_made_again() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        let mut r = resolve_with_repository(&[("bug", Some("L_bug"))]);
        r["data"]["repository"]["e0"] = json!({ "id": "L_one" });
        r["data"]["repository"]["e1"] = Value::Null;
        s.resolve = r;
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({
            "names": ["bug"],
            "create": [
                { "name": "one", "color": "ededed" },
                { "name": "two", "color": "fbca04" },
            ],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let sent = mock.mutations();
    assert_eq!(sent.len(), 2);
    assert!(sent[0].0.contains("createLabel"));
    assert_eq!(sent[0].1["name"], "two");
    assert_eq!(
        sent[1].1,
        json!({ "labelableId": "PR_1", "labelIds": ["L_bug", "L_one", "L_created_1"] })
    );
    let resolve = &mock.requests_with("e1: label(name:$e1)")[0];
    assert_eq!(resolve["variables"]["e0"], "one");
}

#[tokio::test]
async fn an_unknown_name_is_422_and_nothing_is_created() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = resolve_with_repository(&[("ghost", None)]);
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({
            "names": ["ghost"],
            "create": [{ "name": "new", "color": "ededed" }],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["error"], "label not found: ghost");
    assert!(mock.mutations().is_empty());
}

fn taken() -> Value {
    json!({
        "data": { "createLabel": { "label": null } },
        "errors": [{ "type": "UNPROCESSABLE", "path": ["createLabel"],
                     "message": "Name has already been taken" }],
    })
}

#[tokio::test]
async fn a_refused_create_is_422_and_nothing_is_added() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = resolve_with_repository(&[]);
        s.create_label.push_back(taken());
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({ "create": [{ "name": "bug", "color": "ededed" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["error"], "Name has already been taken");
    let sent = mock.mutations();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].0.contains("createLabel"));
}

#[tokio::test]
async fn a_refused_create_with_a_null_data_node_is_also_422() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = resolve_with_repository(&[]);
        s.create_label.push_back(json!({
            "data": { "createLabel": null },
            "errors": [{ "type": "UNPROCESSABLE", "path": ["createLabel"],
                         "message": "Name is too long (maximum is 50 characters)" }],
        }));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({ "create": [{ "name": "x", "color": "ededed" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["error"], "Name is too long (maximum is 50 characters)");
}

#[tokio::test]
async fn a_create_that_fails_over_http_maps_like_other_mutations() {
    for code in [401, 403, 500] {
        let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
        mock.with(|s| {
            s.resolve = resolve_with_repository(&[]);
            s.create_label_status = Some(code);
        });
        let (ctx, id) = build_pull_request_ctx(&mock).await;
        let (status, _) = send(
            &ctx.router,
            "POST",
            &url(id, "/labels"),
            Some(json!({ "create": [{ "name": "x", "color": "ededed" }] })),
        )
        .await;
        // Same answer as a refused addLabelsToLabelable of that status.
        let other = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
        other.with(|s| {
            s.resolve = resolve_with_repository(&[("bug", Some("L_bug"))]);
            s.status_after_mutation = Some(code);
        });
        let (ctx2, id2) = build_pull_request_ctx(&other).await;
        let (expected, _) = send(
            &ctx2.router,
            "POST",
            &url(id2, "/labels"),
            Some(json!({ "names": ["bug"] })),
        )
        .await;
        assert_eq!(status, expected, "{code}");
        assert!(
            status.is_client_error() || status.is_server_error(),
            "{code}"
        );
        let sent = mock.mutations();
        assert_eq!(sent.len(), 1, "{code}");
        assert!(sent[0].0.contains("createLabel"), "{code}");
    }
}

#[tokio::test]
async fn a_failing_second_create_keeps_the_first_label_and_adds_nothing() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = resolve_with_repository(&[]);
        s.create_label
            .push_back(json!({ "data": { "createLabel": { "label": { "id": "L_one" } } } }));
        s.create_label.push_back(taken());
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({ "create": [
            { "name": "one", "color": "ededed" },
            { "name": "two", "color": "ededed" },
        ] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["error"], "Name has already been taken");
    let sent = mock.mutations();
    // Two createLabel calls, no addLabelsToLabelable, and no delete of "one".
    assert_eq!(sent.len(), 2);
    assert!(sent.iter().all(|(q, _)| q.contains("createLabel")));
}

#[tokio::test]
async fn nothing_to_add_is_400_without_calling_github() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    for body in [
        json!({}),
        json!({ "names": [], "create": [] }),
        json!({ "names": [" "], "create": [{ "name": " ", "color": "ededed" }] }),
    ] {
        let (status, _) = send(&ctx.router, "POST", &url(id, "/labels"), Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    assert_eq!(mock.graphql_count(), 0);
}

#[tokio::test]
async fn post_assignees_resolves_ids_sends_them_and_reports_not_added() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.read_after = Some(read_body("WRITE", &["bob"], &[], Value::Null));
        s.resolve = json!({ "data": {
            "u0": { "id": "U_bob" }, "u1": { "id": "U_str" },
            "repository": { "pullRequest": { "id": "PR_1" } },
        } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/assignees"),
        Some(json!({ "logins": ["bob", "Stranger"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (query, input) = mock.mutation().unwrap();
    assert!(query.contains("addAssigneesToAssignable"));
    assert_eq!(
        input,
        json!({ "assignableId": "PR_1", "assigneeIds": ["U_bob", "U_str"] })
    );
    let resolve = mock.requests_with("u0: user(login:$u0)");
    assert_eq!(resolve.len(), 1);
    assert_eq!(resolve[0]["variables"]["u1"], "Stranger");
    assert_eq!(body["not_added"], json!(["Stranger"]));
    assert_eq!(body["assignees"][0]["login"], "bob");
    assert_eq!(body["poll_interval_secs"], 60);
}

#[tokio::test]
async fn delete_assignees_uses_the_remove_mutation() {
    let mock = Mock::spawn(read_body("WRITE", &["bob"], &[], Value::Null)).await;
    mock.with(|s| {
        s.read_after = Some(read_body("WRITE", &[], &[], Value::Null));
        s.resolve = json!({ "data": {
            "u0": { "id": "U_bob" }, "repository": { "pullRequest": { "id": "PR_1" } },
        } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &url(id, "/assignees"),
        Some(json!({ "logins": ["bob"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(
        mock.mutation()
            .unwrap()
            .0
            .contains("removeAssigneesFromAssignable")
    );
    assert_eq!(body["assignees"], json!([]));
    assert!(body.get("not_added").is_none());
}

#[tokio::test]
async fn labels_are_resolved_by_name_and_an_unknown_one_is_422() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.read_after = Some(read_body("WRITE", &[], &["bug"], Value::Null));
        s.resolve = json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "l0": { "id": "L_bug" },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({ "names": ["bug"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (query, input) = mock.mutation().unwrap();
    assert!(query.contains("addLabelsToLabelable"));
    assert_eq!(
        input,
        json!({ "labelableId": "PR_1", "labelIds": ["L_bug"] })
    );
    assert_eq!(body["labels"][0]["name"], "bug");

    // An unknown label: 422, nothing is sent.
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "l0": null,
        } } });
    });
    let before = mock.requests_with("mutation(").len();
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &url(id, "/labels"),
        Some(json!({ "names": ["ghost"] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["error"], "label not found: ghost");
    assert_eq!(mock.requests_with("mutation(").len(), before);
}

#[tokio::test]
async fn milestone_is_set_by_number_and_cleared_with_null() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "m": { "id": "M_3" },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &url(id, "/milestone"),
        Some(json!({ "number": 3 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        mock.mutation().unwrap().1,
        json!({ "pullRequestId": "PR_1", "milestoneId": "M_3" })
    );

    let (status, _) = send(
        &ctx.router,
        "PUT",
        &url(id, "/milestone"),
        Some(json!({ "number": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let inputs: Vec<Value> = mock
        .requests_with("mutation(")
        .into_iter()
        .map(|r| r["variables"]["input"].clone())
        .collect();
    assert_eq!(
        inputs[1],
        json!({ "pullRequestId": "PR_1", "milestoneId": null })
    );

    // An unknown number is a 422.
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "m": null,
        } } });
    });
    let (status, _) = send(
        &ctx.router,
        "PUT",
        &url(id, "/milestone"),
        Some(json!({ "number": 99 })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn bad_bodies_are_400_without_calling_github() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    for (method, tail, body) in [
        ("POST", "/assignees", json!({ "logins": [] })),
        ("DELETE", "/labels", json!({ "names": [" "] })),
        ("POST", "/labels", json!({})),
        ("PUT", "/milestone", json!({ "number": "x" })),
        ("PUT", "/milestone", json!({ "number": 0 })),
    ] {
        let (status, _) = send(&ctx.router, method, &url(id, tail), Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {tail}");
    }
    let (status, _) = send(&ctx.router, "GET", &url(id, "/candidates?kind=x"), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(mock.graphql_count(), 0);
}

#[tokio::test]
async fn github_refusals_reach_the_web() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" }, "m": { "id": "M" } } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    mock.with(|s| s.graphql_status = 401);
    let (status, _) = send(&ctx.router, "GET", &url(id, ""), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_local_branch_session_is_404_on_every_route() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    let (ctx, id) = build_local_branch_ctx(&mock).await;
    for (method, tail, body) in [
        ("GET", "", None),
        ("POST", "/assignees", Some(json!({ "logins": ["a"] }))),
        ("DELETE", "/assignees", Some(json!({ "logins": ["a"] }))),
        ("POST", "/labels", Some(json!({ "names": ["a"] }))),
        ("DELETE", "/labels", Some(json!({ "names": ["a"] }))),
        ("PUT", "/milestone", Some(json!({ "number": null }))),
        ("GET", "/candidates?kind=labels", None),
        ("GET", "/candidates?kind=projects", None),
        ("GET", "/projects", None),
        ("POST", "/projects", Some(json!({ "project_ids": ["P"] }))),
        (
            "DELETE",
            "/projects",
            Some(json!({ "items": [{ "project_id": "P", "item_id": "I" }] })),
        ),
        (
            "PUT",
            "/projects/status",
            Some(json!({ "project_id": "P", "item_id": "I", "field_id": "F", "option_id": null })),
        ),
    ] {
        let (status, _) = send(&ctx.router, method, &url(id, tail), body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {tail}");
    }
    assert_eq!(mock.graphql_count(), 0);
}

#[tokio::test]
async fn assignee_candidates_start_with_the_viewer_and_skip_the_assigned() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.candidates = json!({ "data": {
            "repository": {
                "assignableUsers": { "nodes": [
                    { "login": "amy", "name": "Amy", "avatarUrl": "a", "__typename": "User" },
                    { "login": "bob", "name": null, "avatarUrl": "b", "__typename": "User" },
                ] },
                "pullRequest": { "assignees": { "nodes": [{ "login": "bob" }] } },
            },
            "viewer": { "login": "me", "name": null, "avatarUrl": "m", "__typename": "User" },
        } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=assignees"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let logins: Vec<&str> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["login"].as_str().unwrap())
        .collect();
    assert_eq!(logins, ["me", "amy"]);
    assert_eq!(body["items"][1]["bot"], false);

    let (_, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=assignees&q=a"),
        None,
    )
    .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    let sent = mock.requests_with("assignableUsers");
    assert_eq!(sent[0]["variables"]["q"], Value::Null);
    assert_eq!(sent[1]["variables"]["q"], "a");
}

#[tokio::test]
async fn label_candidates_skip_the_attached() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "labels": { "nodes": [
                { "name": "Bug", "color": "f00", "description": "broken" },
                { "name": "docs", "color": "00f", "description": null },
            ] },
            "pullRequest": { "labels": { "nodes": [{ "name": "bug" }] } },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=labels"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["items"],
        json!([{ "name": "docs", "color": "00f", "description": null }])
    );
}

#[tokio::test]
async fn label_candidates_are_ranked_with_the_exact_match_added() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "labels": { "nodes": [
                { "name": "C-bug", "color": "f00", "description": null },
                { "name": "bugfix", "color": "f00", "description": "" },
                { "name": "other", "color": "f00", "description": "bug here" },
            ] },
            "exact": { "name": "bug", "color": "0f0", "description": "exact" },
            "pullRequest": { "labels": { "nodes": [{ "name": "other" }] } },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=labels&q=%20bug%20"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let names: Vec<&str> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["bug", "bugfix", "C-bug"]);
    let sent = mock.requests_with("exact: label");
    assert_eq!(sent[0]["variables"]["q"], "bug");
    assert_eq!(sent[0]["variables"]["exact"], "bug");

    // An attached exact match is dropped; a null `exact` is fine.
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "labels": { "nodes": [{ "name": "bugfix", "color": "f00" }] },
            "exact": { "name": "bug", "color": "0f0" },
            "pullRequest": { "labels": { "nodes": [{ "name": "BUG" }] } },
        } } });
    });
    let (_, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=labels&q=bug"),
        None,
    )
    .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["items"][0]["name"], "bugfix");
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "labels": { "nodes": [{ "name": "bugfix", "color": "f00" }] },
            "exact": null,
            "pullRequest": { "labels": { "nodes": [] } },
        } } });
    });
    let (_, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=labels&q=bug"),
        None,
    )
    .await;
    assert_eq!(body["items"].as_array().unwrap().len(), 1);

    // Without a query nothing is exact-matched or reordered.
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "labels": { "nodes": [
                { "name": "b", "color": "f00" },
                { "name": "a", "color": "f00" },
            ] },
            "exact": null,
            "pullRequest": { "labels": { "nodes": [] } },
        } } });
    });
    let (_, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=labels"),
        None,
    )
    .await;
    assert_eq!(body["items"][0]["name"], "b");
    assert_eq!(body["items"][1]["name"], "a");
    let sent = mock.requests_with("exact: label");
    assert_eq!(sent.last().unwrap()["variables"]["exact"], "");
    assert_eq!(sent.last().unwrap()["variables"]["q"], Value::Null);
}

#[tokio::test]
async fn milestone_candidates_sort_by_due_date_and_search_includes_closed() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "milestones": { "nodes": [
                { "number": 1, "title": "none", "state": "OPEN", "dueOn": null },
                { "number": 2, "title": "late", "state": "OPEN", "dueOn": "2026-12-01T00:00:00Z" },
                { "number": 3, "title": "soon", "state": "OPEN", "dueOn": "2026-11-01T00:00:00Z" },
                { "number": 4, "title": "current", "state": "OPEN", "dueOn": null },
            ] },
            "pullRequest": { "milestone": { "number": 4 } },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=milestones"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let titles: Vec<&str> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["soon", "late", "none"]);
    assert_eq!(body["items"][0]["state"], "open");

    let (_, _) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=milestones&q=v"),
        None,
    )
    .await;
    let sent = mock.requests_with("milestones(");
    assert_eq!(sent[0]["variables"]["states"], json!(["OPEN"]));
    assert_eq!(sent[1]["variables"]["states"], Value::Null);
    assert_eq!(sent[1]["variables"]["q"], "v");
}

#[tokio::test]
async fn a_refused_mutation_is_a_422_with_githubs_message() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "m": { "id": "M_3" },
        } } });
        s.mutation = Some(json!({
            "data": { "updatePullRequest": null },
            "errors": [{ "type": "UNPROCESSABLE", "path": ["updatePullRequest"], "message": "Nope" }],
        }));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &url(id, "/milestone"),
        Some(json!({ "number": 3 })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(body["error"], "Nope");
}

#[tokio::test]
async fn a_failed_reread_after_a_write_is_an_error() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": {
            "pullRequest": { "id": "PR_1" }, "m": { "id": "M_3" },
        } } });
        s.status_after_mutation = Some(401);
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, _) = send(
        &ctx.router,
        "PUT",
        &url(id, "/milestone"),
        Some(json!({ "number": 3 })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(mock.mutation().is_some());
}

#[tokio::test]
async fn the_write_path_maps_401_and_a_null_data_502() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    mock.with(|s| s.graphql_status = 401);
    let (status, _) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({ "names": ["bug"] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    mock.with(|s| {
        s.graphql_status = 200;
        s.resolve = json!({ "data": null, "errors": [{ "message": "boom" }] });
    });
    let (status, _) = send(
        &ctx.router,
        "POST",
        &url(id, "/labels"),
        Some(json!({ "names": ["bug"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(mock.mutation().is_none());
}

#[tokio::test]
async fn put_milestone_needs_the_number_field() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, _) = send(&ctx.router, "PUT", &url(id, "/milestone"), Some(json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(mock.graphql_count(), 0);
}

// ---- Projects (§55) ----

fn project_node(
    item: &str,
    project: &str,
    title: &str,
    closed: bool,
    status: Option<(&str, &str)>,
    with_field: bool,
) -> Value {
    json!({
        "id": item,
        "project": {
            "id": project, "number": 1, "title": title, "url": format!("https://p/{project}"),
            "closed": closed, "viewerCanUpdate": true, "owner": { "login": "noi" },
            // A project without a Status field answers an empty object.
            "field": if with_field { json!({
                "id": format!("F_{project}"),
                "options": [
                    { "id": "O1", "name": "Todo", "color": "GRAY" },
                    { "id": "O2", "name": "Done", "color": "GREEN" },
                ],
            }) } else { json!({}) },
        },
        "fieldValueByName": match status {
            Some((id, name)) => json!({ "optionId": id, "name": name, "color": "GREEN" }),
            None => json!({}),
        },
    })
}

fn projects_body(permission: &str, nodes: Vec<Value>) -> Value {
    json!({ "data": { "repository": {
        "viewerPermission": permission,
        "pullRequest": { "projectItems": { "nodes": nodes } },
    } } })
}

fn scope_error_body() -> Value {
    json!({ "errors": [
        { "type": "INSUFFICIENT_SCOPES", "path": ["repository"], "message": "needs read:project" },
        { "type": "INSUFFICIENT_SCOPES", "path": ["repository"], "message": "needs read:project" },
    ] })
}

#[tokio::test]
async fn projects_list_is_sorted_skips_archived_and_handles_no_status_and_closed() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.projects = projects_body(
            "READ",
            vec![
                project_node("I2", "P2", "zebra", true, Some(("O2", "Done")), true),
                project_node("I1", "P1", "Alpha", false, None, true),
                project_node("I3", "P3", "beta", false, None, false),
            ],
        );
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &url(id, "/projects"), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let titles: Vec<_> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["project"]["title"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(titles, ["Alpha", "beta", "zebra"]);
    let alpha = &body["items"][0];
    assert_eq!(alpha["item_id"], "I1");
    assert_eq!(alpha["project"]["id"], "P1");
    assert_eq!(alpha["project"]["owner_login"], "noi");
    assert_eq!(alpha["project"]["viewer_can_update"], true);
    assert_eq!(alpha["status"], Value::Null);
    assert_eq!(alpha["status_field"]["id"], "F_P1");
    assert_eq!(alpha["status_field"]["options"][1]["name"], "Done");
    assert_eq!(body["items"][1]["status_field"], Value::Null);
    assert_eq!(body["items"][2]["project"]["closed"], true);
    assert_eq!(body["items"][2]["status"]["option_id"], "O2");
    assert_eq!(body["items"][2]["status"]["name"], "Done");
    assert_eq!(body["items"][2]["status"]["color"], "GREEN");
    assert_eq!(body["scope_missing"], false);
    assert_eq!(body["hidden_count"], 0);
    assert_eq!(body["viewer_can_edit"], false);
    assert_eq!(body["poll_interval_secs"], 60);
    assert_eq!(body["token_source"], "gh");
    // The query says archived items are out, and is one request.
    let reads = mock.requests_with("fieldValueByName");
    assert_eq!(reads.len(), 1);
    let query = reads[0]["query"].as_str().unwrap();
    for needle in [
        "includeArchived:false",
        r#"field(name:"Status")"#,
        r#"fieldValueByName(name:"Status")"#,
        "... on Organization",
        "... on User",
        "viewerPermission",
    ] {
        assert!(query.contains(needle), "{needle}");
    }
    assert_eq!(mock.graphql_count(), 1);
}

#[tokio::test]
async fn missing_scope_rereads_only_the_count() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.projects = scope_error_body();
        s.projects_count = json!({ "data": { "repository": {
            "viewerPermission": "WRITE",
            "pullRequest": { "projectItems": { "totalCount": 3 } },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &url(id, "/projects"), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["scope_missing"], true);
    assert_eq!(body["items"], json!([]));
    assert_eq!(body["hidden_count"], 3);
    assert_eq!(body["viewer_can_edit"], true);
    assert_eq!(body["token_source"], "gh");
    assert_eq!(mock.graphql_count(), 2);
    let count = mock.requests_with("totalCount");
    assert_eq!(count.len(), 1);
    let count_query = count[0]["query"].as_str().unwrap();
    assert!(!count_query.contains("fieldValueByName"));
    assert!(count_query.contains("includeArchived:false"));
}

#[tokio::test]
async fn partial_data_with_a_scope_error_is_used_without_a_reread() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        let mut body = projects_body(
            "WRITE",
            vec![project_node("I1", "P1", "Alpha", false, None, true)],
        );
        body["errors"] =
            json!([{ "type": "INSUFFICIENT_SCOPES", "message": "needs read:project" }]);
        s.projects = body;
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &url(id, "/projects"), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["scope_missing"], false);
    assert_eq!(body["items"][0]["item_id"], "I1");
    assert_eq!(mock.graphql_count(), 1);
}

#[tokio::test]
async fn a_null_repository_with_a_scope_error_counts_as_missing_scope() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.projects = json!({
            "data": { "repository": null },
            "errors": [{ "type": "INSUFFICIENT_SCOPES", "message": "needs read:project" }],
        });
        s.projects_count = json!({ "data": { "repository": {
            "viewerPermission": "READ",
            "pullRequest": { "projectItems": { "totalCount": 1 } },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (_, body) = send(&ctx.router, "GET", &url(id, "/projects"), None).await;
    assert_eq!(body["scope_missing"], true);
    assert_eq!(body["hidden_count"], 1);
    assert_eq!(body["viewer_can_edit"], false);
}

#[tokio::test]
async fn an_unreadable_count_reread_is_still_scope_missing_with_zero() {
    // `null` (the unset mock answer) is not a GraphQL response at all, so the
    // re-read itself fails; the others are responses without usable data.
    for count in [
        Value::Null,
        json!({}),
        json!({ "data": null, "errors": [{ "message": "x" }] }),
    ] {
        let mock = Mock::spawn(Value::Null).await;
        mock.with(|s| {
            s.projects = scope_error_body();
            s.projects_count = count;
        });
        let (ctx, id) = build_pull_request_ctx(&mock).await;
        let (status, body) = send(&ctx.router, "GET", &url(id, "/projects"), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["scope_missing"], true);
        assert_eq!(body["hidden_count"], 0);
        assert_eq!(body["viewer_can_edit"], false);
        assert_eq!(body["items"], json!([]));
    }
}

#[tokio::test]
async fn token_source_env_is_in_the_list_and_the_scope_403() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.projects = projects_body("WRITE", vec![]);
        s.mutation = Some(json!({ "errors": [{ "type": "INSUFFICIENT_SCOPES", "message": "x" }] }));
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
    });
    let (ctx, id) = build_pull_request_ctx_with(&mock, TokenSource::Env).await;
    let (_, body) = send(&ctx.router, "GET", &url(id, "/projects"), None).await;
    assert_eq!(body["token_source"], "env");
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/projects"),
        Some(json!({ "project_ids": ["P1"] })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "project_scope");
    assert_eq!(body["token_source"], "env");
}

#[tokio::test]
async fn a_plain_graphql_403_has_no_code() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| s.graphql_status = 403);
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &url(id, "/projects"), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body.get("code"), None);
    assert_eq!(body.get("token_source"), None);
}

#[tokio::test]
async fn the_message_of_the_alias_that_failed_is_used() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
        s.mutation = Some(json!({
            "data": { "a0": { "item": { "id": "I0" } }, "a1": null, "a2": null },
            "errors": [
                { "type": "NOT_FOUND", "path": ["a2"], "message": "project P3 is gone" },
                { "type": "NOT_FOUND", "path": ["a1"], "message": "project P2 is gone" },
            ],
        }));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/projects"),
        Some(json!({ "project_ids": ["P1", "P2", "P3"] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["error"], "project P2 is gone");
}

#[tokio::test]
async fn a_scope_error_next_to_complete_mutation_results_is_not_a_failure() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.mutation = Some(json!({
            "data": { "a0": { "deletedItemId": "I1" } },
            "errors": [{ "type": "INSUFFICIENT_SCOPES", "message": "x" }],
        }));
        s.projects = projects_body("WRITE", vec![]);
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, _) = send(
        &ctx.router,
        "DELETE",
        &url(id, "/projects"),
        Some(json!({ "items": [{ "project_id": "P1", "item_id": "I1" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn project_candidates_dedupe_put_linked_first_and_skip_current() {
    let mock = Mock::spawn(Value::Null).await;
    let p = |id: &str, title: &str| json!({ "id": id, "number": 1, "title": title, "closed": false, "owner": { "login": "noi" } });
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "projectsV2": { "nodes": [p("B", "beta"), p("Z", "Zed")] },
            "owner": { "projectsV2": { "nodes": [p("B", "beta"), p("A", "alpha"), p("C", "Charlie")] } },
            "pullRequest": { "projectItems": { "nodes": [{ "project": { "id": "C" } }] } },
        } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=projects&q=%20roadmap%20"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let got: Vec<_> = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["id"].as_str().unwrap().to_string(),
                i["linked"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("B".to_string(), true),
            ("Z".to_string(), true),
            ("A".to_string(), false)
        ]
    );
    assert_eq!(body["items"][0]["owner_login"], "noi");
    assert_eq!(body["items"][0]["closed"], false);
    let sent = &mock.requests_with("projectsV2(")[0];
    assert_eq!(sent["variables"]["q"], "is:open roadmap");
    let query = sent["query"].as_str().unwrap();
    for needle in [
        "minPermissionLevel:WRITE",
        "first:20",
        "... on ProjectV2Owner",
        "includeArchived:false",
    ] {
        assert!(query.contains(needle), "{needle}");
    }

    // No input: just `is:open`.
    let (_, _) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=projects"),
        None,
    )
    .await;
    assert_eq!(
        mock.requests_with("projectsV2(")[1]["variables"]["q"],
        "is:open"
    );
}

#[tokio::test]
async fn project_candidates_without_the_scope_are_a_project_scope_403() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| s.candidates = scope_error_body());
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &url(id, "/candidates?kind=projects"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["code"], "project_scope");
}

#[tokio::test]
async fn adding_projects_resolves_the_pr_id_sends_aliases_and_rereads() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
        s.mutation = Some(json!({ "data": {
            "a0": { "item": { "id": "I1" } }, "a1": { "item": { "id": "I2" } },
        } }));
        s.projects = projects_body("WRITE", vec![]);
        s.projects_after = Some(projects_body(
            "WRITE",
            vec![project_node("I1", "P1", "Alpha", false, None, true)],
        ));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &url(id, "/projects"),
        Some(json!({ "project_ids": ["P1", "P2", "P1"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"][0]["item_id"], "I1");
    assert_eq!(body["viewer_can_edit"], true);
    let (query, _) = mock.mutation().expect("a mutation");
    assert!(query.contains("addProjectV2ItemById"));
    let sent = mock
        .state
        .lock()
        .unwrap()
        .graphql
        .iter()
        .find(|r| {
            r["query"]
                .as_str()
                .is_some_and(|q| q.starts_with("\nmutation("))
        })
        .cloned()
        .unwrap();
    assert_eq!(
        sent["variables"],
        json!({
            "i0": { "projectId": "P1", "contentId": "PR_1" },
            "i1": { "projectId": "P2", "contentId": "PR_1" },
        })
    );
}

#[tokio::test]
async fn removing_a_project_sends_both_ids() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.mutation = Some(json!({ "data": { "a0": { "deletedItemId": "I1" } } }));
        s.projects = projects_body(
            "WRITE",
            vec![project_node("I1", "P1", "Alpha", false, None, true)],
        );
        s.projects_after = Some(projects_body("WRITE", vec![]));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &url(id, "/projects"),
        Some(json!({ "items": [{ "project_id": "P1", "item_id": "I1" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"], json!([]));
    let (query, input) = mock.mutation().unwrap();
    assert!(query.contains("deleteProjectV2Item"));
    assert_eq!(input, Value::Null); // aliased: variables are i0, not input
    let all = mock.state.lock().unwrap().graphql.clone();
    let sent = all
        .iter()
        .find(|r| {
            r["query"]
                .as_str()
                .is_some_and(|q| q.starts_with("\nmutation("))
        })
        .unwrap();
    assert_eq!(
        sent["variables"]["i0"],
        json!({ "projectId": "P1", "itemId": "I1" })
    );
}

#[tokio::test]
async fn status_is_set_with_an_option_and_cleared_with_null() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.mutation = Some(json!({ "data": { "a0": { "projectV2Item": { "id": "I1" } } } }));
        s.projects = projects_body(
            "WRITE",
            vec![project_node("I1", "P1", "Alpha", false, None, true)],
        );
        s.projects_after = Some(projects_body(
            "WRITE",
            vec![project_node(
                "I1",
                "P1",
                "Alpha",
                false,
                Some(("O2", "Done")),
                true,
            )],
        ));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &url(id, "/projects/status"),
        Some(json!({ "project_id": "P1", "item_id": "I1", "field_id": "F1", "option_id": "O2" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"][0]["status"]["name"], "Done");
    let sent = |mock: &Mock| {
        mock.state
            .lock()
            .unwrap()
            .graphql
            .iter()
            .filter(|r| {
                r["query"]
                    .as_str()
                    .is_some_and(|q| q.starts_with("\nmutation("))
            })
            .cloned()
            .collect::<Vec<_>>()
    };
    let first = sent(&mock);
    assert!(
        first[0]["query"]
            .as_str()
            .unwrap()
            .contains("updateProjectV2ItemFieldValue")
    );
    assert_eq!(
        first[0]["variables"]["i0"],
        json!({
            "projectId": "P1", "itemId": "I1", "fieldId": "F1",
            "value": { "singleSelectOptionId": "O2" },
        })
    );

    let (status, _) = send(
        &ctx.router,
        "PUT",
        &url(id, "/projects/status"),
        Some(json!({ "project_id": "P1", "item_id": "I1", "field_id": "F1", "option_id": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let second = sent(&mock);
    assert!(
        second[1]["query"]
            .as_str()
            .unwrap()
            .contains("clearProjectV2ItemFieldValue")
    );
    assert_eq!(
        second[1]["variables"]["i0"],
        json!({ "projectId": "P1", "itemId": "I1", "fieldId": "F1" })
    );
}

#[tokio::test]
async fn a_mutation_without_the_scope_is_403_project_scope() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.mutation = Some(json!({ "errors": [
            { "type": "INSUFFICIENT_SCOPES", "message": "needs project" },
        ] }));
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    for (method, tail, body) in [
        ("POST", "/projects", json!({ "project_ids": ["P1"] })),
        (
            "DELETE",
            "/projects",
            json!({ "items": [{ "project_id": "P1", "item_id": "I1" }] }),
        ),
        (
            "PUT",
            "/projects/status",
            json!({ "project_id": "P1", "item_id": "I1", "field_id": "F1", "option_id": "O1" }),
        ),
    ] {
        let (status, resp) = send(&ctx.router, method, &url(id, tail), Some(body)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {tail}");
        assert_eq!(resp["code"], "project_scope");
        assert_eq!(resp["token_source"], "gh");
    }
}

#[tokio::test]
async fn a_refused_project_mutation_is_422_and_bad_bodies_are_400() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.mutation = Some(json!({ "data": { "a0": null }, "errors": [
            { "type": "VALIDATION", "message": "The single select option Id does not belong to the field" },
        ] }));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &url(id, "/projects/status"),
        Some(json!({ "project_id": "P1", "item_id": "I1", "field_id": "F1", "option_id": "X" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(resp["error"].as_str().unwrap().contains("does not belong"));
    assert_eq!(resp.get("code"), None);
    assert_eq!(resp.get("token_source"), None);

    let before = mock.graphql_count();
    for (method, tail, body) in [
        ("POST", "/projects", json!({ "project_ids": [] })),
        ("DELETE", "/projects", json!({ "items": [] })),
        (
            "PUT",
            "/projects/status",
            json!({ "project_id": "", "item_id": "I", "field_id": "F", "option_id": null }),
        ),
        (
            "PUT",
            "/projects/status",
            json!({ "project_id": "P", "item_id": "I", "field_id": "F" }),
        ),
    ] {
        let (status, _) = send(&ctx.router, method, &url(id, tail), Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {tail}");
    }
    assert_eq!(mock.graphql_count(), before);
}

#[tokio::test]
async fn an_unknown_candidates_kind_is_400() {
    let mock = Mock::spawn(Value::Null).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, _) = send(&ctx.router, "GET", &url(id, "/candidates?kind=nope"), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

// ---- Development / Notifications / Participants / Lock (§56) ----

fn read_with_extras(extra: Value) -> Value {
    let mut body = read_body("READ", &[], &[], Value::Null);
    for (k, v) in extra.as_object().unwrap() {
        body["data"]["repository"]["pullRequest"][k] = v.clone();
    }
    body
}

#[tokio::test]
async fn get_returns_development_subscription_participants_and_lock() {
    let mock = Mock::spawn(read_with_extras(json!({
        "closingIssuesReferences": { "totalCount": 2, "nodes": [
            { "number": 7, "title": "Here", "url": "https://github.com/o/r/issues/7",
              "state": "OPEN", "stateReason": null, "repository": { "nameWithOwner": "o/r" } },
            { "number": 3, "title": "There", "url": "https://github.com/x/y/issues/3",
              "state": "CLOSED", "stateReason": "NOT_PLANNED",
              "repository": { "nameWithOwner": "x/y" } },
        ] },
        "viewerSubscription": "IGNORED",
        "viewerCanSubscribe": true,
        "participants": { "totalCount": 1, "nodes": [
            { "login": "amy", "name": "Amy", "avatarUrl": "https://a/amy" },
        ] },
        "locked": true,
        "activeLockReason": "SPAM",
    })))
    .await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &url(id, ""), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let q = mock.requests_with("viewerPermission")[0]["query"]
        .as_str()
        .unwrap()
        .to_string();
    for needle in [
        "closingIssuesReferences(first:20)",
        "nameWithOwner",
        "stateReason",
        "viewerSubscription",
        "viewerCanSubscribe",
        "participants(first:100)",
        "locked",
        "activeLockReason",
    ] {
        assert!(q.contains(needle), "{needle} missing from {q}");
    }
    assert_eq!(
        body["development"],
        json!({ "repo": "O/r", "total_count": 2, "issues": [
            { "number": 7, "title": "Here", "url": "https://github.com/o/r/issues/7",
              "state": "open", "state_reason": null, "repo": "o/r" },
            { "number": 3, "title": "There", "url": "https://github.com/x/y/issues/3",
              "state": "closed", "state_reason": "not_planned", "repo": "x/y" },
        ] })
    );
    assert_eq!(
        body["subscription"],
        json!({ "state": "ignored", "viewer_can_subscribe": true })
    );
    assert_eq!(
        body["participants"],
        json!({ "total_count": 1, "users": [
            { "login": "amy", "name": "Amy", "avatar_url": "https://a/amy" },
        ] })
    );
    assert_eq!(body["lock"], json!({ "locked": true, "reason": "spam" }));
    assert_eq!(mock.graphql_count(), 1);
}

#[tokio::test]
async fn put_subscription_sends_the_state_and_returns_the_reread() {
    let mock = Mock::spawn(read_with_extras(
        json!({ "viewerSubscription": "SUBSCRIBED" }),
    ))
    .await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
        s.read_after = Some(read_with_extras(json!({
            "viewerSubscription": "UNSUBSCRIBED", "viewerCanSubscribe": true,
        })));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &url(id, "/subscription"),
        Some(json!({ "state": "unsubscribed" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        mock.mutation().unwrap().1,
        json!({ "subscribableId": "PR_1", "state": "UNSUBSCRIBED" })
    );
    assert_eq!(body["subscription"]["state"], "unsubscribed");

    let (status, _) = send(
        &ctx.router,
        "PUT",
        &url(id, "/subscription"),
        Some(json!({ "state": "subscribed" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let inputs: Vec<Value> = mock
        .requests_with("mutation(")
        .into_iter()
        .map(|r| r["variables"]["input"].clone())
        .collect();
    assert_eq!(inputs[1]["state"], "SUBSCRIBED");
}

#[tokio::test]
async fn put_subscription_without_the_scope_is_403_notifications_scope() {
    for (source, name) in [(TokenSource::Gh, "gh"), (TokenSource::Env, "env")] {
        let mock = Mock::spawn(Value::Null).await;
        mock.with(|s| {
            s.mutation = Some(json!({ "errors": [
                { "type": "INSUFFICIENT_SCOPES", "message": "needs notifications" },
            ] }));
            s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
        });
        let (ctx, id) = build_pull_request_ctx_with(&mock, source).await;
        let (status, resp) = send(
            &ctx.router,
            "PUT",
            &url(id, "/subscription"),
            Some(json!({ "state": "subscribed" })),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
        assert_eq!(resp["code"], "notifications_scope");
        assert_eq!(resp["token_source"], name);
    }
}

#[tokio::test]
async fn bad_subscription_and_lock_bodies_are_400_without_calling_github() {
    let mock = Mock::spawn(Value::Null).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    for (tail, body) in [
        ("/subscription", json!({ "state": "ignored" })),
        ("/subscription", json!({ "state": "nope" })),
        ("/subscription", json!({})),
        ("/lock", json!({ "locked": true, "reason": "rude" })),
        ("/lock", json!({ "locked": false, "reason": "rude" })),
        ("/lock", json!({ "reason": "spam" })),
    ] {
        let (status, _) = send(&ctx.router, "PUT", &url(id, tail), Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{tail} {body}");
    }
    assert_eq!(mock.graphql_count(), 0);
}

#[tokio::test]
async fn put_lock_locks_with_or_without_a_reason_and_unlocks() {
    let mock = Mock::spawn(read_with_extras(json!({ "locked": false }))).await;
    mock.with(|s| {
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
        s.read_after = Some(read_with_extras(json!({
            "locked": true, "activeLockReason": "RESOLVED",
        })));
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "PUT",
        &url(id, "/lock"),
        Some(json!({ "locked": true, "reason": "resolved" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["lock"],
        json!({ "locked": true, "reason": "resolved" })
    );

    for lock_body in [
        json!({ "locked": true, "reason": null }),
        json!({ "locked": true }),
        json!({ "locked": false, "reason": "spam" }),
    ] {
        let (status, _) = send(&ctx.router, "PUT", &url(id, "/lock"), Some(lock_body)).await;
        assert_eq!(status, StatusCode::OK);
    }
    let reqs = mock.requests_with("mutation(");
    let queries: Vec<&str> = reqs.iter().map(|r| r["query"].as_str().unwrap()).collect();
    for q in &queries[..3] {
        assert!(q.contains("lockLockable") && !q.contains("unlockLockable"));
    }
    assert!(queries[3].contains("unlockLockable"));
    let inputs: Vec<Value> = reqs
        .iter()
        .map(|r| r["variables"]["input"].clone())
        .collect();
    assert_eq!(
        inputs[0],
        json!({ "lockableId": "PR_1", "lockReason": "RESOLVED" })
    );
    assert_eq!(inputs[1], json!({ "lockableId": "PR_1" }));
    assert_eq!(inputs[2], json!({ "lockableId": "PR_1" }));
    assert_eq!(inputs[3], json!({ "lockableId": "PR_1" }));
}

#[tokio::test]
async fn subscription_and_lock_are_404_for_a_local_branch_session() {
    let mock = Mock::spawn(Value::Null).await;
    let (ctx, id) = build_local_branch_ctx(&mock).await;
    for (tail, body) in [
        ("/subscription", json!({ "state": "subscribed" })),
        ("/lock", json!({ "locked": false })),
    ] {
        let (status, _) = send(&ctx.router, "PUT", &url(id, tail), Some(body)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{tail}");
    }
    assert_eq!(mock.graphql_count(), 0);
}

#[tokio::test]
async fn refused_subscription_and_lock_mutations_are_422() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| {
        s.mutation = Some(
            json!({ "data": { "updateSubscription": null, "lockLockable": null },
            "errors": [{ "type": "UNPROCESSABLE", "message": "refused" }] }),
        );
        s.resolve = json!({ "data": { "repository": { "pullRequest": { "id": "PR_1" } } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    for (tail, body) in [
        ("/subscription", json!({ "state": "subscribed" })),
        ("/lock", json!({ "locked": true, "reason": "spam" })),
    ] {
        let (status, resp) = send(&ctx.router, "PUT", &url(id, tail), Some(body)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{tail} {resp}");
        assert_eq!(
            resp["error"].as_str().unwrap_or_default(),
            "refused",
            "{resp}"
        );
    }
}

#[tokio::test]
async fn a_branch_session_with_a_pr_reads_through_that_pr() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    let (ctx, id) = build_local_branch_ctx(&mock).await;
    let uri = url(id, "");
    let (status, _) = send(&ctx.router, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "no branch PR yet");
    for head in [None, Some("f".repeat(40))] {
        ctx._service
            .store()
            .set_branch_pr(
                SessionId(id),
                Some(&BranchPr {
                    number: 1,
                    title: "t".to_string(),
                    state: BranchPrState::Open,
                    head_sha: head.clone(),
                }),
            )
            .expect("set branch pr");
        let (status, body) = send(&ctx.router, "GET", &uri, None).await;
        if head.is_some() {
            assert_eq!(status, StatusCode::OK, "{body}");
        } else {
            assert_eq!(status, StatusCode::NOT_FOUND, "a branch PR without a head");
        }
    }
}

// ---- GET /api/sessions/{id}/stack (§74) ----

fn stack_url(id: i64) -> String {
    format!("/api/sessions/{id}/stack")
}

/// The stack query has no `viewerPermission`, so the mock answers it with
/// `resolve`.
fn stack_body(stack: Value, entry: Value) -> Value {
    json!({ "data": { "repository": { "pullRequest": { "stack": stack, "stackEntry": entry } } } })
}

fn three_entries_with_a_null_one_stack() -> Value {
    stack_body(
        json!({ "number": 9, "size": 3, "baseRefName": "main", "entries": {
            "totalCount": 3,
            "nodes": [
                { "position": 2, "pullRequest": { "number": 1, "title": "second", "state": "OPEN", "isDraft": true, "headRefName": "s2" } },
                { "position": 1, "pullRequest": { "number": 5, "title": "first", "state": "MERGED", "isDraft": false, "headRefName": "s1" } },
                { "position": 3, "pullRequest": null },
            ] } }),
        json!({ "position": 2 }),
    )
}

#[tokio::test]
async fn stack_returns_the_entries_the_url_and_the_poll_interval() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| s.resolve = three_entries_with_a_null_one_stack());
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &stack_url(id), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["poll_interval_secs"], 60);
    let s = &body["stack"];
    assert_eq!(s["number"], 9);
    assert_eq!(s["url"], "https://github.com/o/r/stack/9");
    assert_eq!(
        (s["position"].clone(), s["size"].clone()),
        (json!(2), json!(3))
    );
    assert_eq!(s["base_ref"], "main");
    assert_eq!(s["total"], 3);
    assert_eq!(s["entries"].as_array().unwrap().len(), 2);
    assert_eq!(
        s["entries"][0],
        json!({ "position": 1, "number": 5, "title": "first", "state": "merged", "head_ref": "s1" })
    );
    assert_eq!(
        s["entries"][1],
        json!({ "position": 2, "number": 1, "title": "second", "state": "draft", "head_ref": "s2" })
    );
    let sent = mock.requests_with("stackEntry");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["variables"]["number"], 1);
}

#[tokio::test]
async fn stack_is_null_when_the_pr_is_in_none() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| s.resolve = stack_body(Value::Null, Value::Null));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(&ctx.router, "GET", &stack_url(id), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["stack"].is_null());
    assert_eq!(body["poll_interval_secs"], 60);
}

#[tokio::test]
async fn stack_does_not_write_the_session() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| s.resolve = three_entries_with_a_null_one_stack());
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let store = ctx._service.store();
    let before = store.get_session(SessionId(id)).unwrap().unwrap();
    let (status, _) = send(&ctx.router, "GET", &stack_url(id), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(store.get_session(SessionId(id)).unwrap().unwrap(), before);

    let (ctx, id) = build_local_branch_ctx(&mock).await;
    let store = ctx._service.store();
    store
        .set_branch_pr(
            SessionId(id),
            Some(&BranchPr {
                number: 1,
                title: "t".to_string(),
                state: BranchPrState::Open,
                head_sha: Some("f".repeat(40)),
            }),
        )
        .expect("set branch pr");
    let before = store.get_session(SessionId(id)).unwrap().unwrap();
    let (status, _) = send(&ctx.router, "GET", &stack_url(id), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(store.get_session(SessionId(id)).unwrap().unwrap(), before);
}

#[tokio::test]
async fn stack_of_a_branch_session_follows_its_pr_and_is_404_without_one() {
    let mock = Mock::spawn(Value::Null).await;
    mock.with(|s| s.resolve = three_entries_with_a_null_one_stack());
    let (ctx, id) = build_local_branch_ctx(&mock).await;
    let (status, _) = send(&ctx.router, "GET", &stack_url(id), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(mock.graphql_count(), 0);
    ctx._service
        .store()
        .set_branch_pr(
            SessionId(id),
            Some(&BranchPr {
                number: 5,
                title: "t".to_string(),
                state: BranchPrState::Open,
                head_sha: Some("f".repeat(40)),
            }),
        )
        .expect("set branch pr");
    let (status, body) = send(&ctx.router, "GET", &stack_url(id), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["stack"]["number"], 9);
    assert_eq!(
        mock.requests_with("stackEntry")[0]["variables"]["number"],
        5
    );
}

#[tokio::test]
async fn stack_errors_map_like_details() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    mock.with(|s| s.resolve = three_entries_with_a_null_one_stack());
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    for code in [401u16, 403, 404, 502] {
        mock.with(|s| {
            s.graphql_status = code;
            s.resolve = json!({ "message": "nope" });
            s.read = json!({ "message": "nope" });
        });
        let (d_status, d_body) = send(&ctx.router, "GET", &url(id, ""), None).await;
        let (s_status, s_body) = send(&ctx.router, "GET", &stack_url(id), None).await;
        assert_eq!(s_status, d_status, "status {code}");
        assert_eq!(s_body, d_body, "body {code}");
        assert!(s_body.get("code").is_none(), "no code for {code}");
    }
}

#[tokio::test]
async fn stack_rate_limit_carries_its_code_like_details() {
    let mock = Mock::spawn(read_body("WRITE", &[], &[], Value::Null)).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    mock.with(|s| {
        s.graphql_status = 403;
        s.resolve = json!({ "message": "API rate limit exceeded" });
        s.read = json!({ "message": "API rate limit exceeded" });
    });
    let (d_status, d_body) = send(&ctx.router, "GET", &url(id, ""), None).await;
    let (s_status, s_body) = send(&ctx.router, "GET", &stack_url(id), None).await;
    assert_eq!(s_status, StatusCode::FORBIDDEN);
    assert_eq!((s_status, &s_body), (d_status, &d_body));
    assert_eq!(s_body["code"], "rate_limited");
}
