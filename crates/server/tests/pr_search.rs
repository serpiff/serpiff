//! `GET /api/repos/{id}/pulls/search`, `/labels` and `/users` (Issue #432,
//! docs/design.md §1「PR の検索」, §3). GitHub's GraphQL endpoint is a local
//! mock (`AppState::github_api_override`) that answers with a canned body and
//! records what it was sent; nothing leaves the machine.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::git::Sha;
use serpiff_core::session::SessionService;
use serpiff_core::store::{NewRepo, NewSession, RepoId, SessionKind, Store, WorktreeMode};

/// What the mock answers and the GraphQL requests it saw.
#[derive(Default)]
struct MockState {
    status: u16,
    body: Value,
    requests: Vec<Value>,
}

struct Mock {
    url: String,
    state: Arc<Mutex<MockState>>,
}

impl Mock {
    async fn spawn(body: Value) -> Mock {
        let state = Arc::new(Mutex::new(MockState {
            status: 200,
            body,
            ..Default::default()
        }));
        let st = Arc::clone(&state);
        let router = Router::new().route(
            "/graphql",
            axum::routing::post(move |axum::Json(req): axum::Json<Value>| {
                let st = Arc::clone(&st);
                async move {
                    let mut st = st.lock().unwrap();
                    st.requests.push(req);
                    (
                        StatusCode::from_u16(st.status).unwrap(),
                        axum::Json(st.body.clone()),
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

    fn respond(&self, status: u16, body: Value) {
        let mut st = self.state.lock().unwrap();
        st.status = status;
        st.body = body;
    }

    fn last_request(&self) -> Value {
        self.state
            .lock()
            .unwrap()
            .requests
            .last()
            .cloned()
            .expect("a GraphQL request")
    }

    fn request_count(&self) -> usize {
        self.state.lock().unwrap().requests.len()
    }
}

struct Ctx {
    router: Router,
    service: Arc<SessionService>,
    repo_id: RepoId,
    _dir: tempfile::TempDir,
}

fn config(dir: &std::path::Path) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: dir.join("worktrees"),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: dir.join("lfs-cache"),
        cargo_target_root: dir.join("cargo-target"),
        kotlin_lsp_root: dir.join("kotlin-lsp"),
        swiftpm_scratch_root: dir.join("swiftpm-scratch"),
        jdtls_data_root: dir.join("jdtls"),
        roslyn_artifacts_root: dir.join("csharp"),
        clangd_data_root: dir.join("cpp"),
        xcode_data_root: dir.join("xcode"),
        lsp_orphans_root: dir.join("lsp-orphans"),
        setup_logs_root: dir.join("setup-logs"),
        storybook_root: dir.join("storybook"),
        bot_avatars_root: dir.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

/// A repo row `o/r` (inserted directly, no clone needed: these routes only
/// read the store and call the mock). `mock` `None` -> no GitHub override.
fn build_ctx(mock: Option<&Mock>) -> Ctx {
    let dir = tempfile::TempDir::new().expect("tempdir");
    let store = Store::open_in_memory().expect("open store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: dir.path().join("repo"),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("repo");
    let service = Arc::new(SessionService::new(store, config(dir.path())));
    let (router, ..) = serpiff_server::app_with_github_api(
        Arc::clone(&service),
        mock.map(|m| (m.url.clone(), "tok".to_string())),
    );
    Ctx {
        router,
        service,
        repo_id,
        _dir: dir,
    }
}

async fn get(router: &Router, uri: &str) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("GET")
        .uri(uri)
        .body(Body::empty())
        .expect("build request");
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("read body");
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

fn sha(c: char) -> Sha {
    c.to_string().repeat(40).parse().expect("sha")
}

fn search_body() -> Value {
    json!({ "data": { "search": {
        "issueCount": 40,
        "pageInfo": { "hasNextPage": true, "endCursor": "Y3Vyc29yOjI1" },
        "nodes": [
            { "number": 7, "title": "Tracked", "isDraft": false, "updatedAt": "2026-10-20T00:00:00Z",
              "author": { "login": "alice", "avatarUrl": "https://a" },
              "state": "MERGED", "merged": true, "reviewDecision": "APPROVED",
              "labels": { "totalCount": 11, "nodes": [{ "name": "bug", "color": "d73a4a" }] } },
            null,
            { "number": 8, "title": "Fresh", "isDraft": true, "updatedAt": "2026-10-19T00:00:00Z",
              "author": null, "state": "OPEN", "merged": false, "reviewDecision": null,
              "labels": { "totalCount": 0, "nodes": [] } }
        ]
    } } })
}

#[tokio::test]
async fn search_returns_rows_with_session_ids_and_the_ignored_tokens() {
    let mock = Mock::spawn(search_body()).await;
    let ctx = build_ctx(Some(&mock));
    ctx.service
        .store()
        .insert_session(&NewSession {
            repo_id: ctx.repo_id,
            kind: SessionKind::PullRequest { number: 7 },
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha('a'),
            merge_base_sha: sha('b'),
            worktree_path: PathBuf::from("/nonexistent/worktree"),
            worktree_mode: WorktreeMode::Managed,
        })
        .expect("insert session");

    let uri = format!(
        "/api/repos/{}/pulls/search?q=repo%3Aa%2Fb%20label%3A%22good%20first%20issue%22%20IS%3Aissue",
        ctx.repo_id.0
    );
    let (status, body) = get(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["total"], 40);
    assert_eq!(body["end_cursor"], "Y3Vyc29yOjI1");
    assert_eq!(body["ignored"], json!(["repo:a/b", "IS:issue"]));
    let items = body["items"].as_array().expect("items");
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["number"], 7);
    assert_eq!(items[0]["session_id"], 1);
    assert_eq!(items[0]["state"], "merged");
    assert_eq!(items[0]["review_decision"], "approved");
    assert_eq!(items[0]["labels_total"], 11);
    assert_eq!(
        items[0]["labels"],
        json!([{ "name": "bug", "color": "d73a4a" }])
    );
    assert_eq!(items[1]["session_id"], Value::Null);
    assert_eq!(items[1]["state"], "open");
    assert_eq!(items[1]["draft"], true);
    assert_eq!(items[1]["review_decision"], Value::Null);
    assert_eq!(items[1]["author"], Value::Null);

    let request = mock.last_request();
    assert_eq!(
        request["variables"]["q"],
        r#"repo:o/r is:pr label:"good first issue" sort:updated-desc"#
    );
    assert_eq!(request["variables"]["after"], Value::Null);
}

#[tokio::test]
async fn search_passes_after_and_accepts_an_empty_or_missing_q() {
    let mock = Mock::spawn(json!({ "data": { "search": {
        "issueCount": 0,
        "pageInfo": { "hasNextPage": false, "endCursor": "Y3Vyc29yOjA=" },
        "nodes": []
    } } }))
    .await;
    let ctx = build_ctx(Some(&mock));
    let id = ctx.repo_id.0;

    let (status, body) = get(
        &ctx.router,
        &format!("/api/repos/{id}/pulls/search?after=abc"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "items": [], "total": 0, "end_cursor": null, "ignored": [] })
    );
    let request = mock.last_request();
    assert_eq!(
        request["variables"]["q"],
        "repo:o/r is:pr sort:updated-desc"
    );
    assert_eq!(request["variables"]["after"], "abc");

    let (status, _) = get(&ctx.router, &format!("/api/repos/{id}/pulls/search?q=")).await;
    assert_eq!(status, StatusCode::OK);

    // An empty `after=` is no cursor.
    let (status, _) = get(
        &ctx.router,
        &format!("/api/repos/{id}/pulls/search?q=&after="),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(mock.last_request()["variables"]["after"], Value::Null);
}

#[tokio::test]
async fn search_for_an_unknown_repo_is_not_found() {
    let mock = Mock::spawn(search_body()).await;
    let ctx = build_ctx(Some(&mock));
    let (status, body) = get(&ctx.router, "/api/repos/999/pulls/search?q=x").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(mock.request_count(), 0);
}

#[tokio::test]
async fn search_is_unauthorized_without_a_token() {
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let ctx = build_ctx(None);
    for path in ["pulls/search?q=x", "labels", "users?role=mentionable"] {
        let (status, body) =
            get(&ctx.router, &format!("/api/repos/{}/{path}", ctx.repo_id.0)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}: {body:?}");
    }
}

#[tokio::test]
async fn github_failures_are_a_bad_gateway() {
    let mock =
        Mock::spawn(json!({ "data": null, "errors": [{ "message": "rate limited" }] })).await;
    let ctx = build_ctx(Some(&mock));
    let id = ctx.repo_id.0;
    let uris = [
        format!("/api/repos/{id}/pulls/search?q=x"),
        format!("/api/repos/{id}/labels?query=b"),
        format!("/api/repos/{id}/users?role=assignable&query=a"),
    ];
    for uri in &uris {
        let (status, body) = get(&ctx.router, uri).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{uri}: {body:?}");
        assert!(body["error"].as_str().unwrap().contains("rate limited"));
    }
    // An HTTP-level failure maps the same way.
    mock.respond(500, json!({ "message": "boom" }));
    for uri in &uris {
        let (status, _) = get(&ctx.router, uri).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{uri}");
    }
}

#[tokio::test]
async fn labels_returns_name_color_and_description() {
    let mock = Mock::spawn(json!({ "data": { "repository": { "labels": { "nodes": [
        { "name": "bug", "color": "d73a4a", "description": "Something is broken" },
        null,
        { "name": "ui", "color": "ededed", "description": null }
    ] } } } }))
    .await;
    let ctx = build_ctx(Some(&mock));

    let (status, body) = get(
        &ctx.router,
        &format!("/api/repos/{}/labels?query=b", ctx.repo_id.0),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "labels": [
            { "name": "bug", "color": "d73a4a", "description": "Something is broken" },
            { "name": "ui", "color": "ededed", "description": null }
        ] })
    );
    let request = mock.last_request();
    assert_eq!(request["variables"]["owner"], "o");
    assert_eq!(request["variables"]["name"], "r");
    assert_eq!(request["variables"]["q"], "b");

    // No `query`: the argument is omitted (null), not sent as "".
    let (status, _) = get(&ctx.router, &format!("/api/repos/{}/labels", ctx.repo_id.0)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(mock.last_request()["variables"]["q"], Value::Null);

    let (status, _) = get(&ctx.router, "/api/repos/999/labels").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn labels_are_ranked_and_the_exact_match_is_added() {
    let mock = Mock::spawn(json!({ "data": { "repository": {
        "labels": { "nodes": [
            { "name": "C-bug", "color": "f00", "description": null },
            { "name": "bugfix", "color": "f00", "description": null },
            { "name": "docs", "color": "f00", "description": "bug" }
        ] },
        "exact": { "name": "bug", "color": "d73a4a", "description": null }
    } } }))
    .await;
    let ctx = build_ctx(Some(&mock));
    let uri = format!("/api/repos/{}/labels?query=%20bug", ctx.repo_id.0);
    let (status, body) = get(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let names: Vec<&str> = body["labels"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["bug", "bugfix", "C-bug", "docs"]);
    let request = mock.last_request();
    assert_eq!(request["variables"]["q"], " bug");
    assert_eq!(request["variables"]["exact"], "bug");

    // A query with `exact` null, then with `exact` missing: just ranked.
    for exact in [json!({ "exact": null }), json!({})] {
        let mut repo = json!({ "labels": { "nodes": [
            { "name": "C-bug", "color": "fff" }, { "name": "bugfix", "color": "fff" }
        ] } });
        repo.as_object_mut()
            .unwrap()
            .extend(exact.as_object().unwrap().clone());
        mock.respond(200, json!({ "data": { "repository": repo } }));
        let (status, body) = get(&ctx.router, &uri).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["labels"][0]["name"], "bugfix");
        assert_eq!(body["labels"][1]["name"], "C-bug");
    }

    // No `exact` in the answer, and no query: the list is untouched.
    mock.respond(
        200,
        json!({ "data": { "repository": { "labels": { "nodes": [
            { "name": "b", "color": "fff" }, { "name": "a", "color": "fff" }
        ] } } } }),
    );
    let (_, body) = get(&ctx.router, &format!("/api/repos/{}/labels", ctx.repo_id.0)).await;
    assert_eq!(body["labels"][0]["name"], "b");
    assert_eq!(mock.last_request()["variables"]["exact"], "");
}

#[tokio::test]
async fn users_reads_the_connection_of_the_role() {
    let mock = Mock::spawn(json!({ "data": { "repository": {
        "mentionableUsers": { "nodes": [
            { "login": "gaearon", "name": "Dan", "avatarUrl": "https://g" }
        ] },
        "assignableUsers": { "nodes": [
            { "login": "noi", "name": null, "avatarUrl": "https://n" }, null
        ] }
    } } }))
    .await;
    let ctx = build_ctx(Some(&mock));
    let id = ctx.repo_id.0;

    let (status, body) = get(
        &ctx.router,
        &format!("/api/repos/{id}/users?role=mentionable&query=gae"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "users": [{ "login": "gaearon", "name": "Dan", "avatar_url": "https://g" }] })
    );
    let query = mock.last_request()["query"].as_str().unwrap().to_string();
    assert!(
        query.contains("mentionableUsers(query:$q, first: 20)"),
        "{query}"
    );
    assert_eq!(mock.last_request()["variables"]["q"], "gae");

    let (status, body) = get(
        &ctx.router,
        &format!("/api/repos/{id}/users?role=assignable"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "users": [{ "login": "noi", "name": null, "avatar_url": "https://n" }] })
    );
    let query = mock.last_request()["query"].as_str().unwrap().to_string();
    assert!(
        query.contains("assignableUsers(query:$q, first: 20)"),
        "{query}"
    );
}

#[tokio::test]
async fn users_rejects_a_missing_or_unknown_role_and_an_unknown_repo() {
    let mock = Mock::spawn(json!({ "data": { "repository": null } })).await;
    let ctx = build_ctx(Some(&mock));
    let id = ctx.repo_id.0;
    for uri in [
        format!("/api/repos/{id}/users"),
        format!("/api/repos/{id}/users?query=a"),
        format!("/api/repos/{id}/users?role=owner"),
        format!("/api/repos/{id}/users?role="),
    ] {
        let (status, body) = get(&ctx.router, &uri).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body:?}");
    }
    assert_eq!(mock.request_count(), 0);

    let (status, _) = get(&ctx.router, "/api/repos/999/users?role=mentionable").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // The repository itself is gone on GitHub: GitHub's 404 is a 404.
    let (status, _) = get(
        &ctx.router,
        &format!("/api/repos/{id}/users?role=mentionable"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
