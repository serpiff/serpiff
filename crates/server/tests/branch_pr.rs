//! HTTP tests for `POST /api/sessions/{id}/branch-pr` (Issue #1130,
//! docs/design.md §59 "ブランチの PR の印"). GitHub is a local mock reached
//! through `app_with_hooks_and_github_api`.

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::git::Sha;
use serpiff_core::session::SessionService;
use serpiff_core::store::{
    NewRepo, NewSession, RepoId, SessionId, SessionKind, Store, WorktreeMode,
};

struct Ctx {
    router: Router,
    events: tokio::sync::broadcast::Sender<serpiff_server::Event>,
    mock: Mock,
    service: Arc<SessionService>,
    repo_id: RepoId,
    _dir: tempfile::TempDir,
}

fn sha(c: char) -> Sha {
    c.to_string().repeat(40).parse().expect("sha")
}

async fn build_ctx() -> Ctx {
    build_ctx_with(true).await
}

/// `use_mock: false` builds the plain app, whose token comes from the
/// environment (for the 401).
async fn build_ctx_with(use_mock: bool) -> Ctx {
    let mock = Mock::spawn().await;
    let dir = tempfile::TempDir::new().expect("tempdir");
    let store = Store::open_in_memory().expect("open store");
    // A clone directory with a `.git` (not a working repository: the default
    // base then falls back to origin/main).
    std::fs::create_dir_all(dir.path().join("repo/.git")).expect("clone dir");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: dir.path().join("repo"),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("repo");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: dir.path().join("worktrees"),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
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
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, events, ..) = if use_mock {
        serpiff_server::app_with_hooks_and_github_api(
            Arc::clone(&service),
            None,
            None,
            None,
            (mock.url.clone(), "tok".to_string()),
        )
    } else {
        serpiff_server::app(Arc::clone(&service))
    };
    Ctx {
        router,
        events,
        mock,
        service,
        repo_id,
        _dir: dir,
    }
}

/// Inserts a session row directly (no git work: the routes under test only
/// read the store before they would call GitHub).
fn insert(ctx: &Ctx, kind: SessionKind) -> SessionId {
    ctx.service
        .store()
        .insert_session(&NewSession {
            repo_id: ctx.repo_id,
            kind,
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha('a'),
            merge_base_sha: sha('b'),
            worktree_path: PathBuf::from("/nonexistent/worktree"),
            worktree_mode: WorktreeMode::Managed,
        })
        .expect("insert session")
}

fn branch(ctx: &Ctx) -> SessionId {
    insert(
        ctx,
        SessionKind::LocalBranch {
            name: "feature".to_string(),
        },
    )
}

/// A GitHub API mock answering `GET /repos/o/r/pulls` with a settable body.
struct Mock {
    url: String,
    answer: Arc<std::sync::Mutex<(u16, String)>>,
    /// The body of the answer to `POST /graphql` (the Checks read); `None`
    /// answers it like everything else.
    graphql: Arc<std::sync::Mutex<Option<String>>>,
    /// The JSON body of every `POST /graphql` received.
    graphql_requests: Arc<std::sync::Mutex<Vec<String>>>,
    /// The request target (path and query) of the last request.
    last_target: Arc<std::sync::Mutex<Option<String>>>,
}

impl Mock {
    async fn spawn() -> Mock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let answer = Arc::new(std::sync::Mutex::new((200u16, "[]".to_string())));
        let shared = Arc::clone(&answer);
        let last_target: Arc<std::sync::Mutex<Option<String>>> = Default::default();
        let seen = Arc::clone(&last_target);
        let graphql: Arc<std::sync::Mutex<Option<String>>> = Default::default();
        let graphql_shared = Arc::clone(&graphql);
        let graphql_requests: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
        let requests_shared = Arc::clone(&graphql_requests);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let shared = Arc::clone(&shared);
                let seen = Arc::clone(&seen);
                let graphql_shared = Arc::clone(&graphql_shared);
                let requests_shared = Arc::clone(&requests_shared);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let header_end = loop {
                        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break i + 4;
                        }
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    };
                    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                    let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let length: usize = head
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse().ok())?
                        })
                        .unwrap_or(0);
                    while buf.len() < header_end + length {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    if target == "/graphql" {
                        requests_shared.lock().unwrap().push(
                            String::from_utf8_lossy(&buf[header_end..header_end + length])
                                .to_string(),
                        );
                    }
                    let graphql_body = graphql_shared.lock().unwrap().clone();
                    let (status, body) = match graphql_body {
                        Some(body) if target == "/graphql" => (200, body),
                        _ => {
                            // The Checks read is not what these tests inspect.
                            if target != "/graphql" {
                                seen.lock().unwrap().replace(target);
                            }
                            shared.lock().unwrap().clone()
                        }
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
        Mock {
            url,
            answer,
            graphql,
            graphql_requests,
            last_target,
        }
    }

    fn answer_graphql(&self, body: Value) {
        *self.graphql.lock().unwrap() = Some(body.to_string());
    }

    fn answer(&self, status: u16, body: Value) {
        *self.answer.lock().unwrap() = (status, body.to_string());
    }
}

fn pull(number: u64, state: &str, merged_at: Value, draft: bool) -> Value {
    let sha = "a".repeat(40);
    json!({
        "number": number, "title": format!("PR {number}"), "state": state,
        "draft": draft, "merged_at": merged_at,
        "head": { "sha": sha, "ref": "feature",
                  "repo": { "full_name": "o/r", "private": false } },
        "base": { "sha": sha, "ref": "main",
                  "repo": { "full_name": "o/r", "private": false } },
    })
}

async fn post(router: &Router, uri: &str) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn stored(ctx: &Ctx, id: SessionId) -> Value {
    serde_json::to_value(
        ctx.service
            .store()
            .get_session(id)
            .unwrap()
            .unwrap()
            .branch_pr,
    )
    .unwrap()
}

#[tokio::test]
async fn an_unknown_session_is_not_found_and_a_pr_session_is_a_conflict() {
    let ctx = build_ctx().await;
    let (status, _) = post(&ctx.router, "/api/sessions/999/branch-pr").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let id = insert(&ctx, SessionKind::PullRequest { number: 1 });
    let (status, body) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
}

#[tokio::test]
async fn it_stores_and_returns_the_branch_pr_and_broadcasts_only_a_change() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    let mut events = ctx.events.subscribe();

    // An open #3 and a draft #5: the highest open one is shown.
    ctx.mock.answer(
        200,
        json!([
            pull(3, "open", Value::Null, false),
            pull(5, "open", Value::Null, true),
            pull(9, "closed", json!("2026-11-01T00:00:00Z"), false)
        ]),
    );
    let (status, body) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let expected = json!({
        "number": 5, "title": "PR 5", "state": "draft", "head_sha": "a".repeat(40)
    });
    assert_eq!(
        body,
        json!({ "branch_pr": expected , "branch_pr_branch": "feature" })
    );
    assert_eq!(stored(&ctx, id), expected);
    let target = ctx.mock.last_target.lock().unwrap().clone().unwrap();
    assert!(target.contains("head=o:feature"), "{target}");
    assert!(target.contains("state=all"), "{target}");
    assert!(matches!(
        events.try_recv(),
        Ok(serpiff_server::Event::SessionUpdated { session_id }) if session_id == id
    ));
    // The open PR is also the promotion candidate.
    assert_eq!(
        ctx.service
            .store()
            .get_pr_candidate(id)
            .unwrap()
            .candidate
            .map(|c| c.number),
        Some(5)
    );

    // Same answer again: no event.
    let (_, body) = post(&ctx.router, &uri).await;
    assert_eq!(
        body,
        json!({ "branch_pr": expected , "branch_pr_branch": "feature" })
    );
    assert!(events.try_recv().is_err());

    // Only a merged PR is left: it is shown, but is no candidate.
    ctx.mock.answer(
        200,
        json!([pull(5, "closed", json!("2026-11-02T00:00:00Z"), false)]),
    );
    let (_, body) = post(&ctx.router, &uri).await;
    assert_eq!(
        body,
        json!({ "branch_pr": {
            "number": 5, "title": "PR 5", "state": "merged", "head_sha": "a".repeat(40)
        }, "branch_pr_branch": "feature" })
    );
    assert_eq!(
        ctx.service.store().get_pr_candidate(id).unwrap().candidate,
        None
    );

    // No PR at all: back to null.
    ctx.mock.answer(200, json!([]));
    let (_, body) = post(&ctx.router, &uri).await;
    assert_eq!(
        body,
        json!({ "branch_pr": null, "branch_pr_branch": "feature" })
    );
    assert_eq!(stored(&ctx, id), Value::Null);
}

fn checks_of(ctx: &Ctx, id: SessionId) -> (Option<String>, Option<String>) {
    let s = ctx.service.store().get_session(id).unwrap().unwrap();
    (s.checks_state.map(|c| c.as_str().to_string()), s.checks_sha)
}

/// Issue #1152: the PR head's Checks are read and stored once the PR is found.
#[tokio::test]
async fn it_reads_the_checks_of_an_open_pr_head_and_broadcasts_a_change() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    ctx.mock.answer_graphql(json!({"data": {"r0": {"c0": {
        "statusCheckRollup": {"contexts": {
            "checkRunCountsByState": [{"state": "FAILURE", "count": 1}],
            "statusContextCountsByState": []}}
    }}}}));
    let mut events = ctx.events.subscribe();
    let (status, body) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        checks_of(&ctx, id),
        (Some("failing".to_string()), Some("a".repeat(40)))
    );
    // The detection and the Checks each announce their change.
    let mut updates = 0;
    while let Ok(serpiff_server::Event::SessionUpdated { session_id }) = events.try_recv() {
        assert_eq!(session_id, id);
        updates += 1;
    }
    assert_eq!(updates, 2);

    // A merged PR is no target: the stored mark stays, nothing is read.
    ctx.mock
        .answer_graphql(json!({"data": {"r0": {"c0": {"statusCheckRollup": null}}}}));
    ctx.mock.answer(
        200,
        json!([pull(3, "closed", json!("2026-11-02T00:00:00Z"), false)]),
    );
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(checks_of(&ctx, id).0.as_deref(), Some("failing"));
}

fn conflict_of(ctx: &Ctx, id: SessionId) -> (Option<String>, Option<String>) {
    let s = ctx.service.store().get_session(id).unwrap().unwrap();
    (
        s.conflict_state.map(|c| c.as_str().to_string()),
        s.conflict_sha,
    )
}

fn checks_and_pull_answer(mergeable: &str) -> Value {
    json!({"data": {"r0": {
        "c0": {"statusCheckRollup": {"contexts": {
            "checkRunCountsByState": [{"state": "FAILURE", "count": 1}],
            "statusContextCountsByState": []}}},
        "p0": {"mergeable": mergeable, "headRefOid": "a".repeat(40)},
    }}})
}

/// Issue #1202: a Develop session's open PR is read for conflicts together
/// with its Checks; `UNKNOWN` keeps the old value; the one announcement
/// covers both.
#[tokio::test]
async fn it_reads_the_conflict_state_of_a_develop_sessions_open_pr() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    ctx.service
        .store()
        .set_session_develop(id, true)
        .expect("mark develop");
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    ctx.mock
        .answer_graphql(checks_and_pull_answer("CONFLICTING"));
    let mut events = ctx.events.subscribe();
    let (status, body) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        conflict_of(&ctx, id),
        (Some("conflicting".to_string()), Some("a".repeat(40)))
    );
    assert_eq!(checks_of(&ctx, id).0.as_deref(), Some("failing"));
    // The detection, then one announcement for Checks and conflict together.
    let mut updates = 0;
    while let Ok(serpiff_server::Event::SessionUpdated { .. }) = events.try_recv() {
        updates += 1;
    }
    assert_eq!(updates, 2);

    // UNKNOWN keeps the stored value and announces nothing.
    ctx.mock.answer_graphql(checks_and_pull_answer("UNKNOWN"));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(conflict_of(&ctx, id).0.as_deref(), Some("conflicting"));
    assert!(events.try_recv().is_err());

    // A new value is written and announced once.
    ctx.mock.answer_graphql(checks_and_pull_answer("MERGEABLE"));
    post(&ctx.router, &uri).await;
    assert_eq!(conflict_of(&ctx, id).0.as_deref(), Some("mergeable"));
    assert!(matches!(
        events.try_recv(),
        Ok(serpiff_server::Event::SessionUpdated { .. })
    ));
    assert!(events.try_recv().is_err());
}

/// A session that is not a Develop one gets its Checks but no conflict state.
#[tokio::test]
async fn it_does_not_read_the_conflict_state_of_a_non_develop_session() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    ctx.mock
        .answer_graphql(checks_and_pull_answer("CONFLICTING"));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(checks_of(&ctx, id).0.as_deref(), Some("failing"));
    assert_eq!(conflict_of(&ctx, id), (None, None));
}

/// A failing Checks read never fails the response.
#[tokio::test]
async fn a_failed_checks_read_does_not_fail_the_response() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    ctx.mock
        .answer_graphql(json!({"errors": [{"message": "boom"}]}));
    let (status, body) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(checks_of(&ctx, id), (None, None));
}

#[tokio::test]
async fn the_default_branch_gets_no_branch_pr() {
    let ctx = build_ctx().await;
    // The clone does not exist, so the default base falls back to origin/main.
    let id = insert(
        &ctx,
        SessionKind::LocalBranch {
            name: "main".to_string(),
        },
    );
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    let (status, body) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({ "branch_pr": null , "branch_pr_branch": "main" })
    );
    // The candidate is still detected there.
    assert_eq!(
        ctx.service
            .store()
            .get_pr_candidate(id)
            .unwrap()
            .candidate
            .map(|c| c.number),
        Some(3)
    );
}

#[tokio::test]
async fn a_github_failure_is_a_bad_gateway_and_keeps_the_stored_value() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    post(&ctx.router, &uri).await;
    let mut events = ctx.events.subscribe();
    ctx.mock.answer(500, json!({ "message": "boom" }));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(events.try_recv().is_err());
    assert_eq!(stored(&ctx, id)["number"], json!(3));
}

#[tokio::test]
async fn a_missing_clone_leaves_branch_pr_alone_but_still_detects_the_candidate() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    post(&ctx.router, &uri).await;
    let before = stored(&ctx, id);
    assert_eq!(before["number"], json!(3));

    // The drive is unplugged: the default branch cannot be told, so the badge
    // is neither cleared nor changed, while the candidate follows GitHub.
    std::fs::remove_dir_all(ctx._dir.path().join("repo/.git")).unwrap();
    ctx.mock
        .answer(200, json!([pull(8, "open", Value::Null, false)]));
    let (status, body) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(
        body,
        json!({ "branch_pr": before , "branch_pr_branch": "feature" })
    );
    assert_eq!(stored(&ctx, id), before);
    assert_eq!(
        ctx.service
            .store()
            .get_pr_candidate(id)
            .unwrap()
            .candidate
            .map(|c| c.number),
        Some(8)
    );
}

#[tokio::test]
async fn a_promotion_that_wins_the_race_is_a_conflict() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    // Rewrite the row into a PR session behind the route's back.
    ctx.service
        .store()
        .set_pr_candidate(id, Some((4, "t")))
        .unwrap();
    ctx.service
        .store()
        .promote_session_to_pull_request(id, 4, "t", "feature", None)
        .unwrap();
    let (status, _) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn it_is_unauthorized_without_a_token() {
    // Same skip condition as `branch_pull_is_unauthorized_without_a_token`.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let ctx = build_ctx_with(false).await;
    let id = branch(&ctx);
    let (status, body) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body:?}");
}

/// Issue #1202: a PR whose head is not stored (a row from before v25, and the
/// clone is missing so detection leaves `branch_pr` alone) is not read for
/// conflicts either: the web could not show the mark against a head.
#[tokio::test]
async fn it_does_not_read_a_pr_without_a_stored_head() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    ctx.service
        .store()
        .set_session_develop(id, true)
        .expect("mark develop");
    ctx.service
        .store()
        .set_branch_detection(
            id,
            None,
            Some(Some(&serpiff_core::store::BranchPr {
                number: 3,
                title: "PR 3".to_string(),
                state: serpiff_core::github::BranchPrState::Open,
                head_sha: None,
            })),
            None,
        )
        .unwrap();
    // No clone: the default branch is unknown, so the stored `branch_pr` is kept.
    std::fs::remove_dir_all(ctx._dir.path().join("repo/.git")).expect("remove .git");
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    ctx.mock.answer_graphql(json!({"data": {"r0": {
        "p0": {"mergeable": "CONFLICTING", "headRefOid": "f".repeat(40)},
    }}}));
    let (status, body) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(conflict_of(&ctx, id), (None, None));
    assert_eq!(checks_of(&ctx, id), (None, None));
    assert!(ctx.mock.graphql_requests.lock().unwrap().is_empty());
}

/// Issue #1423: a PR whose head GitHub rewrote before the merge stays shown
/// while the worktree head has not moved, and goes once it has.
#[tokio::test]
async fn a_merged_pr_with_a_rewritten_head_stays_until_the_worktree_head_moves() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    let local_head = || {
        ctx.service
            .store()
            .get_session(id)
            .unwrap()
            .unwrap()
            .branch_pr_local_head
    };

    // Open #3 (head 'a' = the session's head): the binding is recorded.
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(local_head(), Some(sha('a')));

    // Merged after GitHub rewrote its head: the shas no longer match, the
    // stored number and the unmoved head keep the mark (t1, t5).
    let mut merged = pull(3, "closed", json!("2026-12-01T00:00:00Z"), false);
    merged["head"]["sha"] = json!("f".repeat(40));
    ctx.mock.answer(200, json!([merged.clone()]));
    let (status, body) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(stored(&ctx, id)["state"], "merged");
    assert_eq!(stored(&ctx, id)["number"], 3);
    assert_eq!(local_head(), Some(sha('a')));

    // The worktree head moved: only the match decides, so the mark goes (t2).
    ctx.service
        .store()
        .update_session_head(id, &sha('c'), &sha('b'))
        .unwrap();
    ctx.mock.answer(200, json!([merged]));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stored(&ctx, id), Value::Null);
    assert_eq!(local_head(), None);
}

/// A row stored before v39 has no `branch_pr_local_head`: only the sha match
/// decides, so a merged PR with a rewritten head does not stay.
#[tokio::test]
async fn a_row_without_a_local_head_is_decided_by_the_match_alone() {
    let ctx = build_ctx().await;
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stored(&ctx, id)["number"], 3);
    ctx.service
        .store()
        .exec_raw("UPDATE sessions SET branch_pr_local_head = NULL")
        .unwrap();

    let mut merged = pull(3, "closed", json!("2026-12-01T00:00:00Z"), false);
    merged["head"]["sha"] = json!("f".repeat(40));
    ctx.mock.answer(200, json!([merged]));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stored(&ctx, id), Value::Null);
}

/// Issue #1512: a Develop clone's session (the one whose worktree is the clone
/// itself) with the clone's `HEAD` on `checked_out` (`None`: detached).
fn clone_session(ctx: &Ctx, session_branch: &str, checked_out: Option<&str>) -> SessionId {
    let clone = ctx._dir.path().join("repo");
    let id = ctx
        .service
        .store()
        .insert_session(&NewSession {
            repo_id: ctx.repo_id,
            kind: SessionKind::LocalBranch {
                name: session_branch.to_string(),
            },
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha('a'),
            merge_base_sha: sha('b'),
            worktree_path: clone,
            worktree_mode: WorktreeMode::Managed,
        })
        .expect("insert session");
    ctx.service.store().set_session_develop(id, true).unwrap();
    set_clone_head(ctx, checked_out);
    id
}

fn set_clone_head(ctx: &Ctx, checked_out: Option<&str>) {
    let text = match checked_out {
        Some(b) => format!("ref: refs/heads/{b}\n"),
        None => format!("{}\n", "a".repeat(40)),
    };
    std::fs::write(ctx._dir.path().join("repo/.git/HEAD"), text).expect("write HEAD");
}

fn drawn_of(ctx: &Ctx, id: SessionId) -> Option<String> {
    ctx.service
        .store()
        .get_session(id)
        .unwrap()
        .unwrap()
        .branch_pr_branch
}

fn candidate_of(ctx: &Ctx, id: SessionId) -> Option<u64> {
    ctx.service
        .store()
        .get_pr_candidate(id)
        .unwrap()
        .candidate
        .map(|c| c.number)
}

#[tokio::test]
async fn a_clone_session_is_looked_up_by_the_checked_out_branch() {
    let ctx = build_ctx().await;
    let id = clone_session(&ctx, "main", Some("noi/x"));
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    let (status, body) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let target = ctx.mock.last_target.lock().unwrap().clone().unwrap();
    assert!(
        target.contains("head=o:noi%2Fx") || target.contains("head=o:noi/x"),
        "{target}"
    );
    assert_eq!(body["branch_pr"]["number"], 3);
    assert_eq!(body["branch_pr_branch"], "noi/x");
    assert_eq!(drawn_of(&ctx, id).as_deref(), Some("noi/x"));
    // The session's branch is unchanged, and another branch's PR is no promotion candidate.
    let kind = ctx.service.store().get_session(id).unwrap().unwrap().kind;
    assert_eq!(
        kind,
        SessionKind::LocalBranch {
            name: "main".to_string()
        }
    );
    assert_eq!(candidate_of(&ctx, id), None);
}

#[tokio::test]
async fn a_clone_session_back_on_the_default_branch_has_no_branch_pr() {
    let ctx = build_ctx().await;
    let id = clone_session(&ctx, "main", Some("noi/x"));
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    let (_, body) = post(&ctx.router, &uri).await;
    assert_eq!(body["branch_pr"]["number"], 3);
    set_clone_head(&ctx, Some("main"));
    let (status, body) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({ "branch_pr": null, "branch_pr_branch": "main" })
    );
    assert_eq!(stored(&ctx, id), Value::Null);
    assert_eq!(drawn_of(&ctx, id).as_deref(), Some("main"));
    // On the session's own branch the candidate is detected again.
    assert_eq!(candidate_of(&ctx, id), Some(3));
}

#[tokio::test]
async fn a_detached_clone_session_is_looked_up_by_its_own_branch() {
    let ctx = build_ctx().await;
    let id = clone_session(&ctx, "feature", None);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    let (status, body) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let target = ctx.mock.last_target.lock().unwrap().clone().unwrap();
    assert!(target.contains("head=o:feature"), "{target}");
    assert_eq!(drawn_of(&ctx, id).as_deref(), Some("feature"));
    assert_eq!(candidate_of(&ctx, id), Some(3));
}

#[tokio::test]
async fn a_worktree_session_ignores_the_clones_checked_out_branch() {
    let ctx = build_ctx().await;
    // The clone is on another branch, but this session is a worktree, not the clone's.
    set_clone_head(&ctx, Some("noi/x"));
    let id = branch(&ctx);
    ctx.service.store().set_session_develop(id, true).unwrap();
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    let (status, _) = post(&ctx.router, &format!("/api/sessions/{}/branch-pr", id.0)).await;
    assert_eq!(status, StatusCode::OK);
    let target = ctx.mock.last_target.lock().unwrap().clone().unwrap();
    assert!(target.contains("head=o:feature"), "{target}");
    assert_eq!(drawn_of(&ctx, id).as_deref(), Some("feature"));
    assert_eq!(candidate_of(&ctx, id), Some(3));
}

/// Writes the tip of local branch `branch` in the test clone (a loose ref).
fn set_branch_tip(ctx: &Ctx, branch: &str, tip: char) {
    let path = ctx._dir.path().join("repo/.git/refs/heads").join(branch);
    std::fs::create_dir_all(path.parent().unwrap()).expect("refs dir");
    std::fs::write(path, format!("{}\n", sha(tip))).expect("write ref");
}

fn pull_with_head(number: u64, merged: bool, head: char) -> Value {
    let mut p = if merged {
        pull(number, "closed", json!("2026-12-01T00:00:00Z"), false)
    } else {
        pull(number, "open", Value::Null, false)
    };
    p["head"]["sha"] = json!(sha(head).to_string());
    p
}

/// Issue #1512: on the clone's other branch a merged PR is matched against that branch's tip,
/// not the session's own `head_sha` (which follows the session's branch).
#[tokio::test]
async fn a_merged_pr_of_the_clones_branch_is_matched_against_that_branchs_tip() {
    let ctx = build_ctx().await;
    // The session's head is 'a' (the session's branch tip); the clone's branch is at 'c'.
    let id = clone_session(&ctx, "main", Some("noi/x"));
    set_branch_tip(&ctx, "noi/x", 'c');
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    // Merged with head 'a': matches the session's head but not the clone's tip.
    ctx.mock.answer(200, json!([pull_with_head(3, true, 'a')]));
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id), Value::Null);
    // Merged with head 'c': matches the tip.
    ctx.mock.answer(200, json!([pull_with_head(3, true, 'c')]));
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id)["state"], "merged");
    assert_eq!(
        ctx.service
            .store()
            .get_session(id)
            .unwrap()
            .unwrap()
            .branch_pr_local_head,
        Some(sha('c'))
    );
    // The tip moved on: the mark goes.
    set_branch_tip(&ctx, "noi/x", 'd');
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id), Value::Null);
}

/// Issue #1423 on the clone's other branch: kept while the tip has not moved, dropped once it has.
#[tokio::test]
async fn a_kept_pr_of_the_clones_branch_goes_when_that_branchs_tip_moves() {
    let ctx = build_ctx().await;
    let id = clone_session(&ctx, "main", Some("noi/x"));
    set_branch_tip(&ctx, "noi/x", 'c');
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock.answer(200, json!([pull_with_head(3, false, 'c')]));
    post(&ctx.router, &uri).await;
    // GitHub rewrote the head before the merge: kept by the stored number.
    ctx.mock.answer(200, json!([pull_with_head(3, true, 'f')]));
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id)["state"], "merged");
    set_branch_tip(&ctx, "noi/x", 'd');
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id), Value::Null);
}

/// An unreadable tip matches nothing: only an open or draft PR is shown.
#[tokio::test]
async fn without_a_readable_tip_only_an_open_pr_of_the_clones_branch_is_shown() {
    let ctx = build_ctx().await;
    let id = clone_session(&ctx, "main", Some("noi/x"));
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock.answer(200, json!([pull_with_head(3, true, 'a')]));
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id), Value::Null);
    ctx.mock.answer(200, json!([pull_with_head(4, false, 'a')]));
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id)["number"], 4);
}

/// Issue #1512 with #1423: a merged PR kept for the branch it was found on is
/// not kept once the clone looks up another branch (the tips are the same here, so only
/// the branch tells them apart).
#[tokio::test]
async fn a_kept_pr_is_not_carried_over_to_another_branch() {
    let ctx = build_ctx().await;
    let id = clone_session(&ctx, "main", Some("noi/x"));
    set_branch_tip(&ctx, "noi/x", 'c');
    set_branch_tip(&ctx, "noi/y", 'c');
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock.answer(200, json!([pull_with_head(3, false, 'c')]));
    post(&ctx.router, &uri).await;
    ctx.mock.answer(200, json!([pull_with_head(3, true, 'f')]));
    // Same branch: kept although the shas differ.
    post(&ctx.router, &uri).await;
    assert_eq!(stored(&ctx, id)["state"], "merged");
    // Another branch (answering the same PR): the stored number is not kept, and the shas decide.
    set_clone_head(&ctx, Some("noi/y"));
    let (status, _) = post(&ctx.router, &uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stored(&ctx, id), Value::Null);
    assert_eq!(drawn_of(&ctx, id).as_deref(), Some("noi/y"));
}

/// A candidate found on the session's own branch goes when the clone switches to another branch,
/// and the change is announced.
#[tokio::test]
async fn switching_the_clone_to_another_branch_clears_the_candidate() {
    let ctx = build_ctx().await;
    let id = clone_session(&ctx, "feature", None);
    let uri = format!("/api/sessions/{}/branch-pr", id.0);
    ctx.mock
        .answer(200, json!([pull(3, "open", Value::Null, false)]));
    post(&ctx.router, &uri).await;
    assert_eq!(candidate_of(&ctx, id), Some(3));
    // Already drawn for `noi/x` (as a lookup after a switch would have left it), so only the
    // cleared candidate can be what is announced.
    ctx.service
        .store()
        .exec_raw("UPDATE sessions SET branch_pr_branch = 'noi/x'")
        .unwrap();
    let mut events = ctx.events.subscribe();
    set_clone_head(&ctx, Some("noi/x"));
    post(&ctx.router, &uri).await;
    assert_eq!(candidate_of(&ctx, id), None);
    assert!(matches!(
        events.try_recv(),
        Ok(serpiff_server::Event::SessionUpdated { session_id }) if session_id == id
    ));
}
