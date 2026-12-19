//! Integration tests for `GET`/`POST`/`DELETE /api/sessions/{id}/reviewers` and
//! `.../reviewers/candidates` (docs/design.md §43), driven
//! like `tests/review.rs` through `tower::ServiceExt::oneshot`. GitHub's
//! GraphQL and REST endpoints are a local mock (`AppState::github_api_override`)
//! that answers with canned bodies and records what it was sent.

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

/// A GitHub mock: GraphQL queries are told apart by what they ask for, the
/// REST removal is `DELETE /repos/o/r/pulls/1/requested_reviewers`. A served
/// write switches the list read to `read_after`.
struct Mock {
    url: String,
    state: Arc<Mutex<MockState>>,
}

struct MockState {
    read: Value,
    read_after: Option<Value>,
    mutation: Value,
    candidates: Value,
    teams: Value,
    graphql_status: u16,
    delete_status: u16,
    delete_body: Value,
    graphql: Vec<Value>,
    deletes: Vec<Value>,
}

impl Mock {
    async fn spawn(read: Value) -> Mock {
        let state = Arc::new(Mutex::new(MockState {
            read,
            read_after: None,
            mutation: json!({ "data": { "requestReviewsByLogin": { "pullRequest": { "id": "PR_1" } } } }),
            candidates: Value::Null,
            teams: Value::Null,
            graphql_status: 200,
            delete_status: 200,
            delete_body: json!({}),
            graphql: Vec::new(),
            deletes: Vec::new(),
        }));
        let st = Arc::clone(&state);
        let st2 = Arc::clone(&state);
        let router = Router::new()
            .route(
                "/graphql",
                axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                    let st = Arc::clone(&st);
                    async move {
                        let mut st = st.lock().unwrap();
                        let query = body["query"].as_str().unwrap_or("").to_string();
                        st.graphql.push(body);
                        let response = if query.contains("requestReviewsByLogin(") {
                            if let Some(after) = st.read_after.clone() {
                                st.read = after;
                            }
                            st.mutation.clone()
                        } else if query.contains("organization(") {
                            st.teams.clone()
                        } else if query.contains("assignableUsers")
                            || query.contains("suggestedReviewers")
                        {
                            st.candidates.clone()
                        } else {
                            st.read.clone()
                        };
                        (
                            StatusCode::from_u16(st.graphql_status).unwrap(),
                            axum::Json(response),
                        )
                    }
                }),
            )
            .route(
                "/repos/o/r/pulls/1/requested_reviewers",
                axum::routing::delete(move |axum::Json(body): axum::Json<Value>| {
                    let st = Arc::clone(&st2);
                    async move {
                        let mut st = st.lock().unwrap();
                        st.deletes.push(body);
                        if let Some(after) = st.read_after.clone() {
                            st.read = after;
                        }
                        (
                            StatusCode::from_u16(st.delete_status).unwrap(),
                            axum::Json(st.delete_body.clone()),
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

    fn deletes(&self) -> Vec<Value> {
        self.state.lock().unwrap().deletes.clone()
    }

    fn mutation_input(&self) -> Option<Value> {
        self.state
            .lock()
            .unwrap()
            .graphql
            .iter()
            .find(|r| {
                r["query"]
                    .as_str()
                    .is_some_and(|q| q.contains("requestReviewsByLogin("))
            })
            .map(|r| r["variables"]["input"].clone())
    }
}

fn user(login: &str) -> Value {
    json!({ "__typename": "User", "login": login, "name": null, "avatarUrl": format!("https://a/{login}") })
}

/// A list read: `bob` awaiting, `cy` approved, `di` commented, a hidden Team.
fn read_body(state: &str, awaiting: &[&str]) -> Value {
    let mut requests: Vec<Value> = awaiting
        .iter()
        .map(|l| json!({ "asCodeOwner": false, "requestedReviewer": user(l) }))
        .collect();
    requests.push(json!({ "asCodeOwner": true, "requestedReviewer": null }));
    json!({ "data": {
        "repository": {
            "viewerPermission": "WRITE",
            "pullRequest": {
                "id": "PR_1", "state": state, "author": { "login": "al" },
                "reviewRequests": { "nodes": requests },
                "latestOpinionatedReviews": { "nodes": [{ "state": "APPROVED", "author": user("cy") }] },
                "latestReviews": { "nodes": [
                    { "state": "COMMENTED", "author": user("cy") },
                    { "state": "COMMENTED", "author": user("di") },
                    { "state": "COMMENTED", "author": user("al") },
                ] },
            },
        },
        "viewer": { "login": "me" },
    } })
}

#[tokio::test]
async fn get_returns_the_sorted_rows_the_permission_and_the_author() {
    let mock = Mock::spawn(read_body("OPEN", &["bob", "me"])).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["viewer_can_request"], true);
    assert_eq!(body["author_login"], "al");
    let rows: Vec<(&str, &str, &str)> = body["reviewers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["kind"].as_str().unwrap(),
                r["login"].as_str().unwrap(),
                r["state"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        rows,
        [
            ("hidden_team", "", "awaiting"),
            ("user", "bob", "awaiting"),
            ("user", "me", "awaiting"),
            ("user", "cy", "approved"),
            ("user", "di", "commented"),
        ]
    );
    let me = &body["reviewers"][2];
    assert_eq!(me["is_viewer"], true);
    assert_eq!(me["as_code_owner"], false);
    assert_eq!(me["avatar_url"], "https://a/me");
    assert_eq!(body["reviewers"][0]["as_code_owner"], true);
    assert!(body.get("pr_node_id").is_none());
    assert_eq!(body["poll_interval_secs"], 60);
}

#[tokio::test]
async fn a_closed_pull_request_cannot_be_changed() {
    let mock = Mock::spawn(read_body("MERGED", &[])).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (_, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers"),
        None,
    )
    .await;
    assert_eq!(body["viewer_can_request"], false);
}

#[tokio::test]
async fn post_sends_union_input_and_reports_what_was_not_added() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_body("OPEN", &["bob"])));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({ "users": ["bob", "stranger"], "teams": ["o/core"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        mock.mutation_input().unwrap(),
        json!({ "pullRequestId": "PR_1", "userLogins": ["bob", "stranger"],
                "teamSlugs": ["o/core"], "union": true })
    );
    assert_eq!(body["not_added"], json!(["stranger", "o/core"]));
    assert_eq!(body["poll_interval_secs"], 60);
    assert_eq!(body["reviewers"][1]["login"], "bob");
    assert_eq!(body["viewer_can_request"], true);
}

#[tokio::test]
async fn post_with_nobody_is_400_without_calling_github() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({ "users": [], "teams": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(mock.graphql_count(), 0);
}

#[tokio::test]
async fn post_propagates_a_github_refusal_as_422() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| {
        s.mutation = json!({ "data": { "requestReviewsByLogin": null },
            "errors": [{ "type": "NOT_FOUND", "message": "Could not resolve user with login 'nobody'." }] });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({ "users": ["nobody"] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert!(body.to_string().contains("Could not resolve user"));
}

#[tokio::test]
async fn delete_sends_the_rest_body_with_team_slugs_and_rereads() {
    let mock = Mock::spawn(read_body("OPEN", &["bob"])).await;
    mock.with(|s| s.read_after = Some(read_body("OPEN", &[])));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({ "users": ["bob"], "teams": ["o/core"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        mock.deletes(),
        [json!({ "reviewers": ["bob"], "team_reviewers": ["core"] })]
    );
    let logins: Vec<_> = body["reviewers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["login"].as_str().unwrap().to_string())
        .collect();
    assert!(!logins.contains(&"bob".to_string()), "{logins:?}");
    assert!(body.get("not_added").is_none());
    assert_eq!(body["poll_interval_secs"], 60);
}

#[tokio::test]
async fn delete_propagates_a_github_422() {
    let mock = Mock::spawn(read_body("OPEN", &["bob"])).await;
    mock.with(|s| {
        s.delete_status = 422;
        s.delete_body =
            json!({ "message": "Review cannot be requested from pull request author." });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({ "users": ["al"] })),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    assert_eq!(
        body["error"],
        "Review cannot be requested from pull request author."
    );
}

#[tokio::test]
async fn a_local_branch_session_is_404_on_every_route() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    let (ctx, id) = build_local_branch_ctx(&mock).await;
    let base = format!("/api/sessions/{id}/reviewers");
    for (method, uri, body) in [
        ("GET", base.clone(), None),
        ("GET", format!("{base}/candidates?q=x"), None),
        ("POST", base.clone(), Some(json!({ "users": ["bob"] }))),
        ("DELETE", base.clone(), Some(json!({ "users": ["bob"] }))),
    ] {
        let (status, _) = send(&ctx.router, method, &uri, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {uri}");
    }
    assert_eq!(mock.graphql_count(), 0);
}

#[tokio::test]
async fn an_empty_query_lists_the_suggestions_without_the_author_and_requested() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": { "pullRequest": {
            "author": { "login": "al" },
            "reviewRequests": { "nodes": [{ "requestedReviewer": user("asked") }] },
            "suggestedReviewers": [
                { "isAuthor": true, "isCommenter": true, "reviewer": { "login": "both", "name": "Both", "avatarUrl": "x" } },
                { "isAuthor": false, "isCommenter": true, "reviewer": { "login": "asked", "name": null, "avatarUrl": "x" } },
                { "isAuthor": true, "isCommenter": false, "reviewer": { "login": "al", "name": null, "avatarUrl": "x" } },
            ],
        } } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers/candidates?q="),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body,
        json!({ "items": [{ "kind": "user", "login": "both", "name": "Both",
                            "avatar_url": "x", "suggested_reason": "both",
                            "recent": false }] })
    );
}

#[tokio::test]
async fn a_query_searches_users_and_an_organizations_teams() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "owner": { "__typename": "Organization" },
            "assignableUsers": { "nodes": [
                { "login": "jack", "name": "Jack", "avatarUrl": "u" },
                { "login": "al", "name": null, "avatarUrl": "u" },
            ] },
            "pullRequest": { "author": { "login": "al" }, "reviewRequests": { "nodes": [] } },
        } } });
        s.teams = json!({ "data": { "organization": { "teams": { "nodes": [
            { "combinedSlug": "o/jackals", "name": "Jackals", "avatarUrl": null },
        ] } } } });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers/candidates?q=jack"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["items"],
        json!([
            { "kind": "user", "login": "jack", "name": "Jack", "avatar_url": "u", "suggested_reason": null, "recent": false },
            { "kind": "team", "login": "o/jackals", "name": "Jackals", "avatar_url": null, "suggested_reason": null, "recent": false },
        ])
    );
}

#[tokio::test]
async fn a_user_owners_teams_result_is_dropped() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "owner": { "__typename": "User" },
            "assignableUsers": { "nodes": [{ "login": "jack", "name": null, "avatarUrl": "u" }] },
            "pullRequest": { "author": { "login": "al" }, "reviewRequests": { "nodes": [] } },
        } } });
        s.teams = json!({ "data": { "organization": null },
            "errors": [{ "type": "NOT_FOUND", "message": "Could not resolve to an Organization" }] });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers/candidates?q=j"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_failing_teams_search_still_returns_the_users() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "owner": { "__typename": "Organization" },
            "assignableUsers": { "nodes": [{ "login": "jack", "name": null, "avatarUrl": "u" }] },
            "pullRequest": { "author": { "login": "al" }, "reviewRequests": { "nodes": [] } },
        } } });
        s.teams = json!({ "data": null, "errors": [{ "type": "FORBIDDEN", "message": "needs read:org" }] });
    });
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers/candidates?q=j"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"][0]["login"], "jack");
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn github_statuses_reach_the_web() {
    for (github, expected) in [
        (401, StatusCode::UNAUTHORIZED),
        (500, StatusCode::BAD_GATEWAY),
        (503, StatusCode::BAD_GATEWAY),
    ] {
        let mock = Mock::spawn(read_body("OPEN", &[])).await;
        mock.with(|s| s.graphql_status = github);
        let (ctx, id) = build_pull_request_ctx(&mock).await;
        let (status, _) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{id}/reviewers"),
            None,
        )
        .await;
        assert_eq!(status, expected, "GitHub {github}");
    }
}

#[tokio::test]
async fn a_missing_repository_or_pull_request_is_404() {
    for read in [
        json!({ "data": { "repository": null },
                "errors": [{ "type": "NOT_FOUND", "message": "Could not resolve to a Repository" }] }),
        json!({ "data": { "repository": { "viewerPermission": "READ", "pullRequest": null } } }),
    ] {
        let mock = Mock::spawn(read).await;
        let (ctx, id) = build_pull_request_ctx(&mock).await;
        let (status, _) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{id}/reviewers"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn re_requesting_an_approved_reviewer_makes_them_awaiting() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_body("OPEN", &["cy"])));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({ "users": ["cy"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["not_added"], json!([]));
    let cy = body["reviewers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["login"] == "cy")
        .unwrap();
    assert_eq!(cy["state"], "awaiting");
}

/// A list with a Copilot-like bot awaiting and an enterprise team requested.
fn read_with_bot_and_enterprise_team() -> Value {
    let mut v = read_body("OPEN", &[]);
    let nodes = v["data"]["repository"]["pullRequest"]["reviewRequests"]["nodes"]
        .as_array_mut()
        .unwrap();
    nodes.push(json!({ "asCodeOwner": false, "requestedReviewer":
        { "__typename": "Bot", "login": "copilot-pull-request-reviewer", "avatarUrl": "b" } }));
    nodes.push(json!({ "asCodeOwner": false, "requestedReviewer":
        { "__typename": "EnterpriseTeam", "combinedSlug": "ent/core", "name": "Core" } }));
    v
}

#[tokio::test]
async fn bots_are_refused_on_post_and_delete() {
    let mock = Mock::spawn(read_with_bot_and_enterprise_team()).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let uri = format!("/api/sessions/{id}/reviewers");
    let bot = json!({ "users": ["bob", "copilot-pull-request-reviewer"] });
    let (status, body) = send(&ctx.router, "DELETE", &uri, Some(bot.clone())).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(
        body.to_string()
            .contains("bots can't be removed from serpiff: copilot-pull-request-reviewer")
    );
    let (status, body) = send(&ctx.router, "POST", &uri, Some(bot)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(
        body.to_string()
            .contains("bots can't be requested from serpiff: copilot-pull-request-reviewer")
    );
    assert!(mock.deletes().is_empty());
    assert!(mock.mutation_input().is_none());
}

#[tokio::test]
async fn an_enterprise_team_is_a_hidden_team_row_with_its_slug() {
    let mock = Mock::spawn(read_with_bot_and_enterprise_team()).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let (_, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers"),
        None,
    )
    .await;
    let row = body["reviewers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["login"] == "ent/core")
        .expect("enterprise team row");
    assert_eq!(row["kind"], "hidden_team");
    assert_eq!(row["name"], "Core");
}

#[tokio::test]
async fn teams_must_be_org_slug_of_the_repository_owner() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let uri = format!("/api/sessions/{id}/reviewers");
    for team in ["core", "other/core", "o/a/b", "o/"] {
        for method in ["POST", "DELETE"] {
            let (status, _) =
                send(&ctx.router, method, &uri, Some(json!({ "teams": [team] }))).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {team}");
        }
    }
    // The owner compares without case.
    let (status, _) = send(
        &ctx.router,
        "DELETE",
        &uri,
        Some(json!({ "teams": ["O/core"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        mock.deletes(),
        [json!({ "reviewers": [], "team_reviewers": ["core"] })]
    );
}

#[tokio::test]
async fn a_branch_session_with_a_pr_reads_through_that_pr() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    let (ctx, id) = build_local_branch_ctx(&mock).await;
    let uri = format!("/api/sessions/{id}/reviewers");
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

// ---- Recent (Issue #1238, §43 "直近に依頼した人") ----

/// A list read with `bob` (named, with an avatar) and `o/core` awaiting.
fn read_with_named_bob() -> Value {
    json!({ "data": {
        "repository": {
            "viewerPermission": "WRITE",
            "pullRequest": {
                "id": "PR_1", "state": "OPEN", "author": { "login": "al" },
                "reviewRequests": { "nodes": [
                    { "asCodeOwner": false, "requestedReviewer":
                        { "__typename": "User", "login": "Bob", "name": "Bob B", "avatarUrl": "https://a/bob" } },
                    { "asCodeOwner": false, "requestedReviewer":
                        { "__typename": "Team", "combinedSlug": "o/core", "name": "Core", "avatarUrl": null } },
                ] },
                "latestOpinionatedReviews": { "nodes": [] },
                "latestReviews": { "nodes": [] },
            },
        },
        "viewer": { "login": "me" },
    } })
}

/// A suggestions response: the author `al`, `requested` already asked, and
/// the given `(login, commenter)` suggested.
fn suggestions(requested: &[&str], suggested: &[(&str, bool)]) -> Value {
    let nodes: Vec<Value> = requested
        .iter()
        .map(|l| json!({ "requestedReviewer": user(l) }))
        .collect();
    let sug: Vec<Value> = suggested
        .iter()
        .map(|(l, commenter)| {
            json!({ "isAuthor": !commenter, "isCommenter": commenter,
                    "reviewer": { "login": l, "name": null, "avatarUrl": "x" } })
        })
        .collect();
    json!({ "data": { "repository": { "pullRequest": {
        "author": { "login": "al" },
        "reviewRequests": { "nodes": nodes },
        "suggestedReviewers": sug,
    } } } })
}

async fn post_reviewers_ok(ctx: &Ctx, id: i64, body: Value) -> Value {
    let (status, body) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/reviewers"),
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

async fn candidates(ctx: &Ctx, id: i64, q: &str) -> Vec<Value> {
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/reviewers/candidates?q={q}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["items"].as_array().unwrap().clone()
}

fn summary(items: &[Value]) -> Vec<(String, bool)> {
    items
        .iter()
        .map(|c| {
            (
                c["login"].as_str().unwrap().to_string(),
                c["recent"].as_bool().unwrap(),
            )
        })
        .collect()
}

fn pair(login: &str, recent: bool) -> (String, bool) {
    (login.to_string(), recent)
}

#[tokio::test]
async fn a_requested_reviewer_comes_first_as_recent_with_the_listed_name_and_avatar() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    post_reviewers_ok(&ctx, id, json!({ "users": ["bob"], "teams": ["o/core"] })).await;
    mock.with(|s| s.candidates = suggestions(&[], &[("sug", true)]));
    let items = candidates(&ctx, id, "").await;
    // Requested together: users before Teams, logins as GitHub spells them.
    assert_eq!(
        summary(&items),
        [pair("Bob", true), pair("o/core", true), pair("sug", false)]
    );
    assert_eq!(items[1]["kind"], "team");
    assert_eq!(items[1]["name"], "Core");
    assert_eq!(items[0]["name"], "Bob B");
    assert_eq!(items[0]["avatar_url"], "https://a/bob");
}

#[tokio::test]
async fn someone_awaiting_now_is_left_out_of_recent() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    post_reviewers_ok(&ctx, id, json!({ "users": ["bob"], "teams": [] })).await;
    mock.with(|s| s.candidates = suggestions(&["bob"], &[("sug", true)]));
    assert_eq!(
        summary(&candidates(&ctx, id, "").await),
        [pair("sug", false)]
    );
}

#[tokio::test]
async fn what_github_did_not_add_is_not_recorded_and_is_forgotten() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    ctx._service
        .store()
        .record_recent_reviewers(
            "o",
            "r",
            &[serpiff_core::store::RecentReviewer {
                kind: serpiff_core::github::CandidateKind::User,
                login: "stranger".to_string(),
                display_name: None,
                avatar_url: None,
            }],
            &[],
        )
        .unwrap();
    let body = post_reviewers_ok(
        &ctx,
        id,
        json!({ "users": ["bob", "stranger", "ghost"], "teams": [] }),
    )
    .await;
    assert_eq!(body["not_added"], json!(["stranger", "ghost"]));
    mock.with(|s| s.candidates = suggestions(&[], &[]));
    assert_eq!(
        summary(&candidates(&ctx, id, "").await),
        [pair("Bob", true)]
    );
}

#[tokio::test]
async fn recent_is_per_github_repository_and_ignores_owner_name_case() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    let recent = |login: &str| serpiff_core::store::RecentReviewer {
        kind: serpiff_core::github::CandidateKind::User,
        login: login.to_string(),
        display_name: None,
        avatar_url: None,
    };
    let store = ctx._service.store();
    store
        .record_recent_reviewers("O", "R", &[recent("same")], &[])
        .unwrap();
    store
        .record_recent_reviewers("o", "other", &[recent("elsewhere")], &[])
        .unwrap();
    store
        .record_recent_reviewers("x", "r", &[recent("elsewhere2")], &[])
        .unwrap();
    mock.with(|s| s.candidates = suggestions(&[], &[]));
    assert_eq!(
        summary(&candidates(&ctx, id, "").await),
        [pair("same", true)]
    );
}

#[tokio::test]
async fn a_search_does_not_mix_recent_in() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    post_reviewers_ok(&ctx, id, json!({ "users": ["bob"], "teams": ["o/core"] })).await;
    mock.with(|s| {
        s.candidates = json!({ "data": { "repository": {
            "owner": { "__typename": "Organization" },
            "pullRequest": { "author": { "login": "al" },
                             "reviewRequests": { "nodes": [] } },
            "assignableUsers": { "nodes": [
                { "login": "bob", "name": "Bob B", "avatarUrl": "x" },
                { "login": "zed", "name": null, "avatarUrl": "x" },
            ] },
        } } });
    });
    let items = candidates(&ctx, id, "b").await;
    assert!(!items.is_empty());
    assert!(items.iter().all(|c| c["recent"] == false), "{items:?}");
}

#[tokio::test]
async fn someone_in_recent_and_suggested_shows_once_as_recent_with_the_reason() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    post_reviewers_ok(&ctx, id, json!({ "users": ["bob"], "teams": [] })).await;
    mock.with(|s| s.candidates = suggestions(&[], &[("bob", true), ("sug", true)]));
    let items = candidates(&ctx, id, "").await;
    assert_eq!(summary(&items), [pair("Bob", true), pair("sug", false)]);
    assert_eq!(items[0]["suggested_reason"], "commenter");
    assert_eq!(items[0]["name"], "Bob B");
}

#[tokio::test]
async fn delete_does_not_forget_recent() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    post_reviewers_ok(&ctx, id, json!({ "users": ["bob"], "teams": [] })).await;
    mock.with(|s| s.read_after = Some(read_body("OPEN", &[])));
    let (status, body) = send(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{id}/reviewers"),
        Some(json!({ "users": ["bob"], "teams": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    mock.with(|s| s.candidates = suggestions(&[], &[]));
    assert_eq!(
        summary(&candidates(&ctx, id, "").await),
        [pair("Bob", true)]
    );
}

#[tokio::test]
async fn someone_who_already_reviewed_stays_in_recent() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    post_reviewers_ok(&ctx, id, json!({ "users": ["bob"], "teams": [] })).await;
    // `Bob` has since approved and no longer awaits (the exclusion only
    // covers who is requested now).
    mock.with(|s| s.candidates = suggestions(&[], &[]));
    assert_eq!(
        summary(&candidates(&ctx, id, "").await),
        [pair("Bob", true)]
    );
}

#[tokio::test]
async fn the_same_login_in_another_case_is_one_recent_row() {
    let mock = Mock::spawn(read_body("OPEN", &[])).await;
    mock.with(|s| s.read_after = Some(read_with_named_bob()));
    let (ctx, id) = build_pull_request_ctx(&mock).await;
    ctx._service
        .store()
        .record_recent_reviewers(
            "o",
            "r",
            &[serpiff_core::store::RecentReviewer {
                kind: serpiff_core::github::CandidateKind::User,
                login: "BOB".to_string(),
                display_name: None,
                avatar_url: None,
            }],
            &[],
        )
        .unwrap();
    post_reviewers_ok(&ctx, id, json!({ "users": ["bob"], "teams": [] })).await;
    mock.with(|s| s.candidates = suggestions(&[], &[]));
    // One row, spelled as the latest list has it.
    assert_eq!(
        summary(&candidates(&ctx, id, "").await),
        [pair("Bob", true)]
    );
}
