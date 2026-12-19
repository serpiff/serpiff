//! HTTP tests for `POST /api/sessions/{id}/promote` and `.../promote/dismiss`
//! (Issue #47, docs/design.md §1 "ブランチセッションの PR への昇格").
//!
//! GitHub is not mockable here (the API base is fixed), so these cover the
//! answers the routes give before any GitHub call: the 409s for a wrong kind,
//! a number that is not the current candidate and a PR that already has a
//! session, plus dismiss and the `pr_candidate` field of `GET`. The rewrite
//! itself (Viewed kept, head moved to the PR's, ...) is tested in
//! `serpiff_core::session` against a fake remote.

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::git::Sha;
use serpiff_core::session::SessionService;
use serpiff_core::store::{
    NewRepo, NewSession, RepoId, SessionId, SessionKind, Store, WorktreeMode,
};

struct Ctx {
    router: Router,
    service: Arc<SessionService>,
    repo_id: RepoId,
    _dir: tempfile::TempDir,
}

fn sha(c: char) -> Sha {
    c.to_string().repeat(40).parse().expect("sha")
}

fn build_ctx() -> Ctx {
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
    let (router, ..) = serpiff_server::app(Arc::clone(&service));
    Ctx {
        router,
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

async fn post(router: &Router, uri: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap();
    respond(router, request).await
}

async fn get(router: &Router, uri: &str) -> (StatusCode, Value) {
    let request = Request::builder().uri(uri).body(Body::empty()).unwrap();
    respond(router, request).await
}

async fn respond(router: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).expect("json body")
    };
    (status, value)
}

#[tokio::test]
async fn session_info_shows_the_candidate_until_that_number_is_dismissed() {
    let ctx = build_ctx();
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}", id.0);

    let (_, info) = get(&ctx.router, &uri).await;
    assert_eq!(info["pr_candidate"], Value::Null);

    ctx.service
        .store()
        .set_pr_candidate(id, Some((7, "Add x")))
        .unwrap();
    let (_, info) = get(&ctx.router, &uri).await;
    assert_eq!(
        info["pr_candidate"],
        json!({ "number": 7, "title": "Add x", "existing_session_id": null })
    );

    let (status, _) = post(
        &ctx.router,
        &format!("{uri}/promote/dismiss"),
        json!({ "number": 7 }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, info) = get(&ctx.router, &uri).await;
    assert_eq!(info["pr_candidate"], Value::Null);

    // Another PR for the branch asks again.
    ctx.service
        .store()
        .set_pr_candidate(id, Some((8, "Another")))
        .unwrap();
    let (_, info) = get(&ctx.router, &uri).await;
    assert_eq!(info["pr_candidate"]["number"], json!(8));
}

#[tokio::test]
async fn session_info_carries_the_head_branch_name_of_a_pr_session_only() {
    let ctx = build_ctx();
    let branch_id = branch(&ctx);
    let pr_id = insert(&ctx, SessionKind::PullRequest { number: 1 });

    let (_, info) = get(&ctx.router, &format!("/api/sessions/{}", pr_id.0)).await;
    assert_eq!(info["head_label"], Value::Null);
    ctx.service
        .set_head_label(pr_id, Some("mika/restore-tabs"))
        .unwrap();
    let (_, info) = get(&ctx.router, &format!("/api/sessions/{}", pr_id.0)).await;
    assert_eq!(info["head_label"], json!("mika/restore-tabs"));

    let (_, info) = get(&ctx.router, &format!("/api/sessions/{}", branch_id.0)).await;
    assert_eq!(info["head_label"], Value::Null);
}

#[tokio::test]
async fn dismiss_is_stored_even_for_a_number_that_is_not_the_candidate() {
    let ctx = build_ctx();
    let id = branch(&ctx);
    let (status, _) = post(
        &ctx.router,
        &format!("/api/sessions/{}/promote/dismiss", id.0),
        json!({ "number": 3 }),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        ctx.service.store().get_pr_candidate(id).unwrap().dismissed,
        Some(3)
    );
}

#[tokio::test]
async fn dismiss_on_a_pull_request_session_is_a_conflict() {
    let ctx = build_ctx();
    let id = insert(&ctx, SessionKind::PullRequest { number: 1 });
    let (status, body) = post(
        &ctx.router,
        &format!("/api/sessions/{}/promote/dismiss", id.0),
        json!({ "number": 1 }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
}

#[tokio::test]
async fn promote_and_dismiss_on_an_unknown_session_are_not_found() {
    let ctx = build_ctx();
    for suffix in ["promote", "promote/dismiss"] {
        let (status, _) = post(
            &ctx.router,
            &format!("/api/sessions/999/{suffix}"),
            json!({ "number": 1 }),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{suffix}");
    }
}

#[tokio::test]
async fn promote_a_pull_request_session_is_a_conflict() {
    let ctx = build_ctx();
    let id = insert(&ctx, SessionKind::PullRequest { number: 1 });
    let (status, body) = post(
        &ctx.router,
        &format!("/api/sessions/{}/promote", id.0),
        json!({ "number": 1 }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn promote_with_a_number_that_is_not_the_current_candidate_is_a_conflict() {
    let ctx = build_ctx();
    let id = branch(&ctx);
    let uri = format!("/api/sessions/{}/promote", id.0);

    // No candidate at all.
    let (status, _) = post(&ctx.router, &uri, json!({ "number": 7 })).await;
    assert_eq!(status, StatusCode::CONFLICT);

    // A different one (the candidate changed after the notice was shown).
    ctx.service
        .store()
        .set_pr_candidate(id, Some((8, "t")))
        .unwrap();
    let (status, _) = post(&ctx.router, &uri, json!({ "number": 7 })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    // Still a branch session.
    let (_, info) = get(&ctx.router, &format!("/api/sessions/{}", id.0)).await;
    assert_eq!(info["kind"]["type"], json!("local_branch"));
}

#[tokio::test]
async fn promote_when_the_pull_request_already_has_a_session_is_a_conflict_with_its_id() {
    let ctx = build_ctx();
    let id = branch(&ctx);
    let existing = insert(&ctx, SessionKind::PullRequest { number: 7 });
    ctx.service
        .store()
        .set_pr_candidate(id, Some((7, "t")))
        .unwrap();

    let (_, info) = get(&ctx.router, &format!("/api/sessions/{}", id.0)).await;
    assert_eq!(
        info["pr_candidate"]["existing_session_id"],
        json!(existing.0)
    );

    let (status, body) = post(
        &ctx.router,
        &format!("/api/sessions/{}/promote", id.0),
        json!({ "number": 7 }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body:?}");
    assert_eq!(body["existing_session_id"], json!(existing.0));
}
