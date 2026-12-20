//! The server's review-request patrol and the sessions it creates (Issue #805,
//! docs/design.md §45): `GET /api/review-requests` answering from the last
//! search (`?refresh=1`, an unfetched cache, a failing search, a search shared
//! by callers that arrive together), and the creating and tidying that follow a
//! search, driven through the router. GitHub is a local
//! mock (`AppState::github_api_override`): the GraphQL search and the PR
//! lookup of session creation go to it, nothing leaves the machine.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::{NewRepo, RepoId, SessionId, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::AppState;

/// A GitHub mock: path (without the query) -> (status, body); 404 for the
/// rest. Records every path asked for. `/graphql` can be made slow.
struct Mock {
    url: String,
    routes: Arc<Mutex<HashMap<String, (u16, String)>>>,
    hits: Arc<Mutex<Vec<String>>>,
    graphql_delay_ms: Arc<Mutex<u64>>,
}

impl Mock {
    async fn spawn() -> Mock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let routes: Arc<Mutex<HashMap<String, (u16, String)>>> = Default::default();
        let hits: Arc<Mutex<Vec<String>>> = Default::default();
        let delay: Arc<Mutex<u64>> = Default::default();
        let (r, h, d) = (Arc::clone(&routes), Arc::clone(&hits), Arc::clone(&delay));
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let (r, h, d) = (Arc::clone(&r), Arc::clone(&h), Arc::clone(&d));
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
                    h.lock().unwrap().push(path.clone());
                    if path == "/graphql" {
                        let ms = *d.lock().unwrap();
                        tokio::time::sleep(Duration::from_millis(ms)).await;
                    }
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
        Mock {
            url,
            routes,
            hits,
            graphql_delay_ms: delay,
        }
    }

    fn set(&self, path: &str, status: u16, body: Value) {
        self.routes
            .lock()
            .unwrap()
            .insert(path.to_string(), (status, body.to_string()));
    }

    /// How many GraphQL requests were made.
    fn searches(&self) -> usize {
        self.hits
            .lock()
            .unwrap()
            .iter()
            .filter(|p| *p == "/graphql")
            .count()
    }

    /// `GET /repos/o/r/pulls/{number}`: a public PR of `o/r`.
    fn set_pull(&self, number: u64) {
        let sha = "a".repeat(40);
        self.set(
            &format!("/repos/o/r/pulls/{number}"),
            200,
            json!({
                "number": number, "title": format!("PR {number}"), "state": "open",
                "head": { "sha": sha, "ref": format!("pr-{number}"),
                          "repo": { "full_name": "o/r" } },
                "base": { "sha": sha, "ref": "main",
                          "repo": { "full_name": "o/r" } },
            }),
        );
    }

    /// The search answers these PRs of `o/r`: `(number, personal request time,
    /// from a fork)`. A `None` time is a request of a team only.
    fn set_search(&self, rows: &[(u64, Option<&str>, bool)]) {
        let nodes: Vec<Value> = rows
            .iter()
            .map(|(number, personal, fork)| {
                let reviewer = match personal {
                    Some(_) => json!({ "__typename": "User", "login": "Me" }),
                    None => json!({ "__typename": "Team", "slug": "core" }),
                };
                json!({
                    "number": number, "title": format!("PR {number}"), "isDraft": false,
                    "updatedAt": "2026-10-11T00:00:00Z", "author": null,
                    "createdAt": "2026-10-01T00:00:00Z", "isCrossRepository": fork,
                    "timelineItems": { "nodes": [{
                        "createdAt": personal.unwrap_or("2026-10-11T00:00:00Z"),
                        "requestedReviewer": reviewer,
                    }] },
                    "repository": { "owner": { "login": "o" }, "name": "r" },
                })
            })
            .collect();
        self.set(
            "/graphql",
            200,
            json!({ "data": { "viewer": { "login": "me" },
                              "r0": { "issueCount": rows.len(), "nodes": nodes } } }),
        );
    }
}

struct Ctx {
    router: Router,
    state: AppState,
    service: Arc<SessionService>,
    mock: Mock,
    repo_id: RepoId,
    _dirs: Vec<TempDir>,
}

/// Due: after any setting turned on in a test.
const LATER: &str = "2999-01-01T00:00:00Z";

/// A clone of a bare `origin` whose `refs/pull/{1..6}/head` exist, registered
/// as `o/r` (inserted directly: `POST /api/repos` wants a GitHub `origin`).
/// `register: false` leaves the repository out.
async fn build_ctx(register: bool, max_managed: usize) -> Ctx {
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
    for n in 1..=6 {
        run(
            &bare,
            &["update-ref", &format!("refs/pull/{n}/head"), "main"],
        );
        mock.set_pull(n);
    }
    run(
        local.path(),
        &["remote", "add", "origin", bare.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);

    let worktrees = TempDir::new().unwrap();
    let store = Store::open_in_memory().unwrap();
    let repo_id = if register {
        store
            .insert_repo(&NewRepo {
                path: local.path().to_path_buf(),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .unwrap()
    } else {
        RepoId(0)
    };
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees.path().to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees.path().join("lfs-cache"),
        cargo_target_root: worktrees.path().join("cargo-target"),
        kotlin_lsp_root: worktrees.path().join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees.path().join("swiftpm-scratch"),
        jdtls_data_root: worktrees.path().join("jdtls"),
        roslyn_artifacts_root: worktrees.path().join("csharp"),
        clangd_data_root: worktrees.path().join("cpp"),
        xcode_data_root: worktrees.path().join("xcode"),
        lsp_orphans_root: worktrees.path().join("lsp-orphans"),
        setup_logs_root: worktrees.path().join("setup-logs"),
        storybook_root: worktrees.path().join("storybook"),
        bot_avatars_root: worktrees.path().join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: max_managed,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, state) = serpiff_server::app_with_github_api_and_state(
        Arc::clone(&service),
        (mock.url.clone(), "tok".to_string()),
    );
    Ctx {
        router,
        state,
        service,
        mock,
        repo_id,
        _dirs: vec![local, bare_dir, worktrees],
    }
}

async fn call(
    router: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    let body = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&v).unwrap())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(builder.body(body).unwrap())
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
    async fn list(&self, query: &str) -> (StatusCode, Value) {
        call(
            &self.router,
            "GET",
            &format!("/api/review-requests{query}"),
            None,
        )
        .await
    }

    async fn turn_auto_on(&self) {
        let (status, body) = call(
            &self.router,
            "PUT",
            &format!("/api/repos/{}/settings", self.repo_id.0),
            Some(json!({ "auto_review_sessions": true })),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["auto_review_sessions"], true);
        let since = body["auto_review_sessions_since"].clone();
        assert!(since.is_string(), "{body}");
        // Sending true again keeps the time; GET reads the same.
        let (_, again) = call(
            &self.router,
            "PUT",
            &format!("/api/repos/{}/settings", self.repo_id.0),
            Some(json!({ "auto_review_sessions": true })),
        )
        .await;
        assert_eq!(again["auto_review_sessions_since"], since);
        let (_, got) = call(
            &self.router,
            "GET",
            &format!("/api/repos/{}/settings", self.repo_id.0),
            None,
        )
        .await;
        assert_eq!(got["auto_review_sessions_since"], since);
    }

    fn sessions(&self) -> Vec<serpiff_core::store::SessionRecord> {
        self.service.store().list_sessions().unwrap()
    }

    fn session_of(&self, number: u64) -> Option<serpiff_core::store::SessionRecord> {
        self.sessions().into_iter().find(|s| {
            matches!(s.kind, serpiff_core::store::SessionKind::PullRequest { number: n } if n == number)
        })
    }
}

/// Polls `cond` for up to ten seconds.
async fn eventually(what: &str, mut cond: impl FnMut() -> bool) {
    for _ in 0..200 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

// -- the cache and `?refresh=1` ---------------------------------------------

#[tokio::test]
async fn without_a_repository_github_is_never_called() {
    let ctx = build_ctx(false, 3).await;
    for query in ["", "?refresh=1"] {
        let (status, body) = ctx.list(query).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!({ "items": [], "total": 0 }));
    }
    assert_eq!(ctx.mock.searches(), 0);
}

#[tokio::test]
async fn the_first_request_searches_then_the_cache_answers_until_refresh() {
    let ctx = build_ctx(true, 3).await;
    ctx.mock
        .set_search(&[(1, Some("2026-10-11T00:00:00Z"), false)]);

    // Nothing cached yet: searched on the spot, even without `refresh`.
    let (status, body) = ctx.list("").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["items"][0]["number"], 1);
    assert_eq!(ctx.mock.searches(), 1);

    // Then GitHub is not asked again, and the answer follows the changes the
    // server knows of (a dismissal) without it.
    ctx.mock.set_search(&[]);
    let (_, again) = ctx.list("").await;
    assert_eq!(again, body);
    assert_eq!(ctx.mock.searches(), 1);
    let (status, _) = call(
        &ctx.router,
        "PUT",
        "/api/review-requests/dismissed",
        Some(json!({ "owner": "o", "name": "r", "number": 1,
                     "requested_at": "2026-10-11T00:00:00Z", "dismissed": true })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, dismissed) = ctx.list("").await;
    assert_eq!(dismissed["items"][0]["dismissed"], true);
    assert_eq!(ctx.mock.searches(), 1);

    // `refresh=1` asks (and now sees no PR).
    let (_, refreshed) = ctx.list("?refresh=1").await;
    assert_eq!(refreshed["items"], json!([]));
    assert_eq!(ctx.mock.searches(), 2);
    let (_, cached) = ctx.list("").await;
    assert_eq!(cached["items"], json!([]));
    assert_eq!(ctx.mock.searches(), 2);
}

#[tokio::test]
async fn a_failing_search_keeps_the_last_result_except_for_refresh_and_the_first() {
    let ctx = build_ctx(true, 3).await;
    // The first search fails: the error.
    ctx.mock.set("/graphql", 500, json!({ "message": "boom" }));
    let (status, _) = ctx.list("").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);

    // A plain request right after is answered with that error, no new call;
    // `refresh=1` always asks.
    let asked = ctx.mock.searches();
    let (status, _) = ctx.list("").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(ctx.mock.searches(), asked);

    ctx.mock
        .set_search(&[(1, Some("2026-10-11T00:00:00Z"), false)]);
    let (status, ok) = ctx.list("?refresh=1").await;
    assert_eq!(status, StatusCode::OK);

    ctx.mock.set("/graphql", 500, json!({ "message": "boom" }));
    // Not asked: the last result. Asked: the error.
    let (status, kept) = ctx.list("").await;
    assert_eq!((status, &kept), (StatusCode::OK, &ok));
    let (status, _) = ctx.list("?refresh=1").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    // And the failed refresh did not throw the result away.
    let (status, kept) = ctx.list("").await;
    assert_eq!((status, &kept), (StatusCode::OK, &ok));
}

#[tokio::test]
async fn a_repository_registered_after_the_search_is_searched_for_at_once() {
    let ctx = build_ctx(true, 3).await;
    ctx.mock.set_search(&[]);
    ctx.list("").await;
    ctx.list("").await;
    assert_eq!(ctx.mock.searches(), 1);
    ctx.service
        .store()
        .insert_repo(&NewRepo {
            path: "/elsewhere".into(),
            owner: "o".to_string(),
            name: "later".to_string(),
            worktree_root: None,
        })
        .unwrap();
    ctx.list("").await;
    assert_eq!(ctx.mock.searches(), 2);
    ctx.list("").await;
    assert_eq!(ctx.mock.searches(), 2);
}

#[tokio::test]
async fn callers_that_arrive_together_share_the_search_that_starts_after_them() {
    let ctx = build_ctx(true, 3).await;
    ctx.mock.set_search(&[]);
    *ctx.mock.graphql_delay_ms.lock().unwrap() = 400;
    let refresh = |router: Router| {
        tokio::spawn(async move {
            call(&router, "GET", "/api/review-requests?refresh=1", None)
                .await
                .0
        })
    };
    // A is under way when B and C arrive: B searches after A, C takes B's.
    let a = refresh(ctx.router.clone());
    tokio::time::sleep(Duration::from_millis(100)).await;
    let b = refresh(ctx.router.clone());
    let c = refresh(ctx.router.clone());
    for handle in [a, b, c] {
        assert_eq!(handle.await.unwrap(), StatusCode::OK);
    }
    assert_eq!(ctx.mock.searches(), 2);
}

#[tokio::test]
async fn the_patrol_searches_on_its_own_and_keeps_the_result_when_it_fails() {
    let ctx = build_ctx(true, 3).await;
    ctx.mock
        .set_search(&[(1, Some("2026-10-11T00:00:00Z"), false)]);
    let handle = serpiff_server::review_request_poller::spawn(
        ctx.state.clone(),
        Duration::from_millis(10),
        Duration::from_millis(100),
    );
    eventually("two patrol searches", || ctx.mock.searches() >= 2).await;
    // Served from the patrol's result; no search by the request itself.
    let before = ctx.mock.searches();
    ctx.mock.set("/graphql", 500, json!({ "message": "boom" }));
    eventually("a failing patrol search", || {
        ctx.mock.searches() > before + 1
    })
    .await;
    let (status, body) = ctx.list("").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["items"][0]["number"], 1);

    ctx.state.shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("the patrol stops on shutdown")
        .unwrap();
}

// -- creating and tidying ---------------------------------------------------

#[tokio::test]
async fn nothing_is_created_while_the_setting_is_off() {
    let ctx = build_ctx(true, 3).await;
    ctx.mock.set_search(&[(1, Some(LATER), false)]);
    let (_, body) = ctx.list("?refresh=1").await;
    assert_eq!(body["items"][0]["session_id"], Value::Null);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(ctx.sessions().is_empty());
}

#[tokio::test]
async fn a_personal_request_creates_a_session_with_a_slot_that_reads_new_until_opened() {
    let ctx = build_ctx(true, 3).await;
    ctx.turn_auto_on().await;
    // PR 2 is asked of a team only; PR 1 of the viewer.
    ctx.mock
        .set_search(&[(1, Some(LATER), false), (2, None, false)]);
    ctx.list("?refresh=1").await;

    eventually("the session of PR 1", || {
        ctx.session_of(1)
            .is_some_and(|s| !s.worktree_path.as_os_str().is_empty())
    })
    .await;
    assert!(ctx.session_of(2).is_none(), "a team's request is not ours");
    let session = ctx.session_of(1).unwrap();
    assert_eq!(session.auto_requested_at.as_deref(), Some(LATER));
    // A slot was handed over, and the session was not marked as opened.
    assert_eq!(session.last_opened_at, session.created_at);
    assert_eq!(
        ctx.service
            .store()
            .list_managed_slots(ctx.repo_id)
            .unwrap()
            .iter()
            .map(|s| s.session_id)
            .collect::<Vec<_>>(),
        vec![Some(session.id)]
    );
    let marks = ctx.service.store().list_review_request_marks().unwrap();
    let mark = marks.iter().find(|m| m.number == 1).unwrap();
    assert_eq!(mark.auto_created_requested_at.as_deref(), Some(LATER));

    // The row now says Open, and is still new (the badge stays).
    let (_, body) = ctx.list("").await;
    let row = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["number"] == 1)
        .unwrap();
    assert_eq!(row["session_id"], session.id.0);
    assert_eq!(row["new"], true);

    // Opening it clears the mark and reads as seen.
    let (status, info) = call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}?open=1", session.id.0),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["auto_requested_at"], Value::Null);
    let (_, body) = ctx.list("").await;
    let row = body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["number"] == 1)
        .unwrap();
    assert_eq!(row["new"], false);

    // One request, one creation: deleting the session does not bring it back.
    let (status, _) = call(
        &ctx.router,
        "DELETE",
        &format!("/api/sessions/{}", session.id.0),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    ctx.list("?refresh=1").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(ctx.session_of(1).is_none());
}

#[tokio::test]
async fn a_fork_gets_a_session_but_no_slot() {
    let ctx = build_ctx(true, 3).await;
    ctx.turn_auto_on().await;
    ctx.mock.set_search(&[(1, Some(LATER), true)]);
    ctx.list("?refresh=1").await;
    eventually("the session of PR 1", || ctx.session_of(1).is_some()).await;
    eventually("its mark", || {
        ctx.session_of(1)
            .is_some_and(|s| s.auto_requested_at.is_some())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        ctx.session_of(1)
            .unwrap()
            .worktree_path
            .as_os_str()
            .is_empty()
    );
    assert!(
        ctx.service
            .store()
            .list_managed_slots(ctx.repo_id)
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn a_full_pool_leaves_the_new_session_without_a_slot_and_takes_nobodys_slot() {
    let ctx = build_ctx(true, 1).await;
    ctx.turn_auto_on().await;
    ctx.mock
        .set_search(&[(1, Some(LATER), false), (2, Some(LATER), false)]);
    ctx.list("?refresh=1").await;
    eventually("both sessions", || {
        ctx.session_of(1)
            .is_some_and(|s| s.auto_requested_at.is_some())
            && ctx
                .session_of(2)
                .is_some_and(|s| s.auto_requested_at.is_some())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let slots = ctx.service.store().list_managed_slots(ctx.repo_id).unwrap();
    assert_eq!(slots.len(), 1, "the limit is one");
    let holder = slots[0].session_id.expect("one of them holds it");
    let holders: Vec<SessionId> = [1, 2]
        .iter()
        .filter_map(|n| ctx.session_of(*n))
        .filter(|s| !s.worktree_path.as_os_str().is_empty())
        .map(|s| s.id)
        .collect();
    assert_eq!(holders, vec![holder]);
}

#[tokio::test]
async fn an_unopened_session_goes_when_its_request_does_but_an_opened_one_stays() {
    let ctx = build_ctx(true, 3).await;
    ctx.turn_auto_on().await;
    ctx.mock
        .set_search(&[(1, Some(LATER), false), (2, Some(LATER), false)]);
    ctx.list("?refresh=1").await;
    eventually("both sessions marked", || {
        ctx.session_of(1)
            .is_some_and(|s| s.auto_requested_at.is_some())
            && ctx
                .session_of(2)
                .is_some_and(|s| s.auto_requested_at.is_some())
    })
    .await;
    // Wait for the slots too, so nothing is mid-assignment when it goes.
    eventually("both slots", || {
        ctx.service
            .store()
            .list_managed_slots(ctx.repo_id)
            .unwrap()
            .iter()
            .filter(|s| s.session_id.is_some())
            .count()
            == 2
    })
    .await;
    let opened = ctx.session_of(2).unwrap().id;
    call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}?open=1", opened.0),
        None,
    )
    .await;

    // Both PRs leave the search (closed, or the request withdrawn).
    ctx.mock.set_search(&[]);
    ctx.list("?refresh=1").await;
    eventually("the unopened session to go", || ctx.session_of(1).is_none()).await;
    assert!(ctx.session_of(2).is_some(), "an opened session is ordinary");
    // The deleted session's slot is free again.
    let slots = ctx.service.store().list_managed_slots(ctx.repo_id).unwrap();
    assert_eq!(slots.iter().filter(|s| s.session_id.is_none()).count(), 1);
}

#[tokio::test]
async fn a_cut_search_tidies_nothing() {
    let ctx = build_ctx(true, 3).await;
    ctx.turn_auto_on().await;
    ctx.mock.set_search(&[(1, Some(LATER), true)]);
    ctx.list("?refresh=1").await;
    eventually("the session", || {
        ctx.session_of(1)
            .is_some_and(|s| s.auto_requested_at.is_some())
    })
    .await;
    // `issueCount` above the rows read: cut at `first: 50`.
    ctx.mock.set(
        "/graphql",
        200,
        json!({ "data": { "viewer": { "login": "me" }, "r0": { "issueCount": 80, "nodes": [] } } }),
    );
    ctx.list("?refresh=1").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(ctx.session_of(1).is_some());
}

#[tokio::test]
async fn a_session_opened_between_the_judgement_and_the_deletion_is_not_deleted() {
    let ctx = build_ctx(true, 3).await;
    ctx.turn_auto_on().await;
    ctx.mock.set_search(&[(1, Some(LATER), false)]);
    ctx.list("?refresh=1").await;
    eventually("the session", || {
        ctx.session_of(1)
            .is_some_and(|s| s.auto_requested_at.is_some())
    })
    .await;
    let id = ctx.session_of(1).unwrap().id;
    eventually("its slot", || {
        !ctx.session_of(1)
            .unwrap()
            .worktree_path
            .as_os_str()
            .is_empty()
    })
    .await;

    // The reader opens it just after the patrol judged it unwanted.
    let service = Arc::clone(&ctx.service);
    ctx.state
        .review_requests
        .set_after_judged_hook(Some(Arc::new(move |judged| {
            service.touch(judged).unwrap();
        })));
    ctx.mock.set_search(&[]);
    ctx.list("?refresh=1").await;
    eventually("the pass to judge", || {
        ctx.session_of(1)
            .is_some_and(|s| s.auto_requested_at.is_none())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(ctx.session_of(1).map(|s| s.id), Some(id), "opened, so kept");
}

#[tokio::test]
async fn a_409_while_creating_is_recorded_as_created() {
    let ctx = build_ctx(true, 3).await;
    ctx.turn_auto_on().await;
    // Somebody makes the session after the pass decided to.
    let (service, repo_id) = (Arc::clone(&ctx.service), ctx.repo_id);
    ctx.state
        .review_requests
        .set_before_create_hook(Some(Arc::new(move |number| {
            service
                .create_session(serpiff_core::session::CreateSession {
                    repo_id,
                    kind: serpiff_core::store::SessionKind::PullRequest { number },
                    title: None,
                    base_ref: Some("origin/main".to_string()),
                    external_worktree: None,
                })
                .unwrap();
        })));
    ctx.mock.set_search(&[(1, Some(LATER), false)]);
    ctx.list("?refresh=1").await;
    eventually("the mark", || {
        ctx.service
            .store()
            .list_review_request_marks()
            .unwrap()
            .iter()
            .any(|m| m.number == 1 && m.auto_created_requested_at.as_deref() == Some(LATER))
    })
    .await;
    // The one that exists is the other's: not marked as automatic.
    assert_eq!(ctx.sessions().len(), 1);
    assert_eq!(ctx.session_of(1).unwrap().auto_requested_at, None);
}

#[tokio::test]
async fn a_re_request_raises_an_unopened_session_so_opening_it_reads_it_seen() {
    let ctx = build_ctx(true, 3).await;
    ctx.turn_auto_on().await;
    ctx.mock.set_search(&[(1, Some(LATER), true)]);
    ctx.list("?refresh=1").await;
    eventually("the session", || {
        ctx.session_of(1)
            .is_some_and(|s| s.auto_requested_at.is_some())
    })
    .await;
    let again = "2999-06-01T00:00:00Z";
    ctx.mock.set_search(&[(1, Some(again), true)]);
    ctx.list("?refresh=1").await;
    eventually("the raise", || {
        ctx.session_of(1)
            .and_then(|s| s.auto_requested_at)
            .as_deref()
            == Some(again)
    })
    .await;
    assert_eq!(ctx.sessions().len(), 1, "no second session");
    let id = ctx.session_of(1).unwrap().id;
    call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{}?open=1", id.0),
        None,
    )
    .await;
    let (_, body) = ctx.list("").await;
    assert_eq!(body["items"][0]["new"], false);
}

#[tokio::test]
async fn the_patrol_skips_a_round_when_a_search_just_ran() {
    let ctx = build_ctx(true, 3).await;
    ctx.mock.set_search(&[]);
    // The web's first request searches...
    ctx.list("").await;
    assert_eq!(ctx.mock.searches(), 1);
    // ...so the patrol's first round (right away) is skipped, and a later one
    // (the search is older than half the interval by then) searches.
    let handle = serpiff_server::review_request_poller::spawn(
        ctx.state.clone(),
        Duration::from_millis(10),
        Duration::from_millis(2000),
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(ctx.mock.searches(), 1);
    eventually("the next round", || ctx.mock.searches() >= 2).await;
    ctx.state.shutdown.cancel();
    handle.await.unwrap();
}

// -- the prefetch of the heads (docs/design.md §50) -------------------------

#[tokio::test]
async fn a_search_prefetches_a_missing_head_without_touching_its_answer_and_tidies_later() {
    let ctx = build_ctx(true, 3).await;
    let local = ctx._dirs[0].path().to_path_buf();
    let bare = ctx._dirs[1].path().join("upstream.git");
    // PR 3's head is a commit the clone does not have.
    let scratch = TempDir::new().unwrap();
    run(
        scratch.path(),
        &["clone", "-q", bare.to_str().unwrap(), "work"],
    );
    let work = scratch.path().join("work");
    write_file(&work, "pr3.txt", "pr 3\n");
    commit_all(&work, "pr 3");
    let head = serpiff_core::git::Repo::open(&work)
        .unwrap()
        .rev_parse("HEAD")
        .unwrap();
    run(&work, &["push", "-q", "origin", "+HEAD:refs/pull/3/head"]);

    let prefetched = |local: &std::path::Path| {
        serpiff_core::git::Repo::open(local)
            .unwrap()
            .rev_parse("refs/serpiff/prefetch/3")
            .ok()
    };
    assert_eq!(prefetched(&local), None);
    ctx.mock.set(
        "/graphql",
        200,
        json!({ "data": { "viewer": { "login": "me" }, "r0": { "issueCount": 1, "nodes": [{
            "number": 3, "title": "PR 3", "isDraft": false,
            "updatedAt": "2026-10-11T00:00:00Z", "author": null,
            "createdAt": "2026-10-01T00:00:00Z", "isCrossRepository": false,
            "headRefOid": head.as_ref(), "baseRefName": "main",
            "timelineItems": { "nodes": [] },
            "repository": { "owner": { "login": "o" }, "name": "r" },
        }] } } }),
    );
    let (status, body) = ctx.list("?refresh=1").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["total"], 1);
    eventually("the prefetched head", || prefetched(&local).is_some()).await;
    assert_eq!(prefetched(&local), Some(head));

    // An uncut search without the PR: its ref goes.
    ctx.mock.set_search(&[]);
    ctx.list("?refresh=1").await;
    eventually("the prefetched head to go", || prefetched(&local).is_none()).await;
}
