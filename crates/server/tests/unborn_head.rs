//! A repository without commits in the Develop mode (docs/design.md §79): the
//! default branch row is adopted, its session reads as "no commits yet", the
//! changes show the files as new, and a Review session is refused.

use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::git::EMPTY_TREE_SHA;
use serpiff_core::session::SessionService;
use serpiff_core::store::{NewRepo, Store};
use serpiff_core::test_util::{commit_all, run, write_file};

fn config(root: &std::path::Path) -> Config {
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

struct Ctx {
    router: Router,
    repo_id: i64,
    clone: std::path::PathBuf,
    _root: TempDir,
}

/// A clone of an empty bare repository.
fn setup() -> Ctx {
    let root = TempDir::new().unwrap();
    let bare = root.path().join("origin.git");
    std::fs::create_dir_all(&bare).unwrap();
    run(&bare, &["init", "-q", "--bare", "-b", "main"]);
    let clone = root.path().join("clone");
    run(
        root.path(),
        &[
            "clone",
            "-q",
            bare.to_str().unwrap(),
            clone.to_str().unwrap(),
        ],
    );
    let store = Store::open_in_memory().unwrap();
    let repo_id = store
        .insert_repo(&NewRepo {
            path: clone.clone(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let service = Arc::new(SessionService::new(store, config(root.path())));
    Ctx {
        router: serpiff_server::app(service).0,
        repo_id: repo_id.0,
        clone,
        _root: root,
    }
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
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn an_empty_clone_opens_in_develop_and_shows_new_files() {
    let ctx = setup();
    let (status, session) = call(
        &ctx.router,
        "POST",
        &format!("/api/repos/{}/develop", ctx.repo_id),
        Some(json!({ "clone": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    assert_eq!(session["head_sha"], json!(EMPTY_TREE_SHA));
    assert_eq!(session["merge_base_sha"], json!(EMPTY_TREE_SHA));
    assert_eq!(session["head_unborn"], json!(true));
    let id = session["id"].as_i64().unwrap();

    let (status, list) = call(&ctx.router, "GET", "/api/sessions", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list[0]["head_unborn"], json!(true));
    let (status, info) = call(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["head_unborn"], json!(true));
    assert_eq!(info["worktree_status"], json!("ok"));

    // Files written but not committed.
    write_file(&ctx.clone, "README.md", "# hi\n");
    let (status, changes) = call(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/worktree-changes"),
        Some(json!({ "range": "branch" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{changes}");
    assert_eq!(changes["commits_ahead"], json!(0));
    assert_eq!(changes["files"], json!(1));
    let (base, tree) = (
        changes["base_sha"].as_str().unwrap(),
        changes["tree_sha"].as_str().unwrap(),
    );
    let (status, files) = call(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/worktree-changes/{base}/{tree}/files"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{files}");
    assert_eq!(files[0]["path"], json!("README.md"));

    // The first commit: the next refresh leaves the empty tree.
    commit_all(&ctx.clone, "first");
    let (status, refreshed) = call(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{refreshed}");
    let (_, info) = call(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(info["head_unborn"], json!(false));
    assert_ne!(info["head_sha"], json!(EMPTY_TREE_SHA));
}

#[tokio::test]
async fn a_review_session_of_an_unborn_branch_is_409() {
    let ctx = setup();
    let (status, body) = call(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": ctx.repo_id,
            "kind": { "type": "local_branch", "name": "main" },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("unborn_head"));
}

#[tokio::test]
async fn naming_the_default_branch_adopts_the_empty_clone_and_a_new_worktree_is_409() {
    let ctx = setup();
    let url = format!("/api/repos/{}/develop", ctx.repo_id);
    // The clone is listed as a worktree.
    let (status, listed) = call(
        &ctx.router,
        "GET",
        &format!("/api/repos/{}/worktrees", ctx.repo_id),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert!(
        listed
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["branch"] == json!("main") && w["head_sha"] == json!(EMPTY_TREE_SHA)),
        "{listed}"
    );
    // `{branch: "main"}` takes the clone.
    let (status, session) = call(
        &ctx.router,
        "POST",
        &url,
        Some(json!({ "name": "main", "branch": "main" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session}");
    assert_eq!(session["head_unborn"], json!(true));
    assert_eq!(
        std::fs::canonicalize(session["worktree_path"].as_str().unwrap()).unwrap(),
        std::fs::canonicalize(&ctx.clone).unwrap()
    );
    // A new branch has nothing to start from.
    let (status, body) = call(
        &ctx.router,
        "POST",
        &url,
        Some(json!({ "name": "x", "branch": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], json!("unborn_head"));
    assert_eq!(
        body["error"],
        json!(
            "This repository has no commits yet. Make the first commit before creating a worktree from it."
        )
    );
}
