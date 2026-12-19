//! Integration tests for the Develop changes API (docs/design.md §69): the
//! worktree snapshot, its diff routes and the answers of the refusals,
//! driven through `tower::ServiceExt::oneshot`.

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, TokenSource};
use serpiff_core::session::{SessionKind, SessionService, WorktreeMode};
use serpiff_core::store::{NewSession, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

struct Ctx {
    router: Router,
    session_id: i64,
    service: Arc<SessionService>,
    main: String,
    wt: PathBuf,
    _repo: TempDir,
    _tmp: TempDir,
}

fn setup() -> Ctx {
    let tmp = TempDir::new().expect("tempdir");
    let repo = init_repo().0;
    write_file(repo.path(), "a.txt", "a\n");
    write_file(repo.path(), "README.md", "# one\n");
    write_file(repo.path(), "logo.png", "png-old");
    commit_all(repo.path(), "base");
    run(
        repo.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );
    let main = serpiff_core::git::Repo::open(repo.path())
        .expect("open")
        .rev_parse("HEAD")
        .expect("head");
    let wt = tmp.path().join("wt");
    run(
        repo.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feature",
            wt.to_str().unwrap(),
            "main",
        ],
    );
    let root = tmp.path();
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: root.join("worktrees"),
        github_token: TokenSource::Gh,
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
        lsp: LspConfigToml::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: root.join("develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().expect("store"),
        config,
    ));
    let record = service.register_repo(repo.path(), None).expect("register");
    let id = service
        .store()
        .insert_session(&NewSession {
            repo_id: record.id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: "main".to_string(),
            merge_base_sha: main.clone(),
            head_sha: main.clone(),
            worktree_path: wt.clone(),
            worktree_mode: WorktreeMode::Develop,
        })
        .expect("insert session");
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) =
        serpiff_server::app_with(service.clone(), None);
    Ctx {
        router,
        session_id: id.0,
        service,
        main: main.to_string(),
        wt,
        _repo: repo,
        _tmp: tmp,
    }
}

async fn call(router: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = router.clone().oneshot(request).await.expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("body");
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn get_json(router: &Router, uri: &str) -> (StatusCode, Value) {
    call(
        router,
        Request::builder().uri(uri).body(Body::empty()).unwrap(),
    )
    .await
}

async fn post_changes(ctx: &Ctx, body: Value) -> (StatusCode, Value) {
    call(
        &ctx.router,
        Request::builder()
            .method("POST")
            .uri(format!("/api/sessions/{}/worktree-changes", ctx.session_id))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(serde_json::to_vec(&body).unwrap()))
            .unwrap(),
    )
    .await
}

#[tokio::test]
async fn a_snapshot_is_made_and_read_through_the_same_shapes_as_commits() {
    let ctx = setup();
    write_file(&ctx.wt, "a.txt", "a\nmore\n");
    write_file(&ctx.wt, "new.txt", "new\n");
    write_file(&ctx.wt, "README.md", "# two\n");

    let (status, info) = post_changes(&ctx, json!({ "range": "branch" })).await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["range"], json!("branch"));
    assert_eq!(info["commits_ahead"], json!(0));
    assert_eq!(info["uncommitted_files"], json!(3));
    assert_eq!(info["files"], json!(3));
    assert_eq!(info["pr_number"], Value::Null);
    assert_eq!(info["pr_has_more"], json!(false));
    assert_eq!(info["head_sha"], info["base_sha"]);
    let (base, tree) = (
        info["base_sha"].as_str().unwrap(),
        info["tree_sha"].as_str().unwrap(),
    );
    let prefix = format!(
        "/api/sessions/{}/worktree-changes/{base}/{tree}",
        ctx.session_id
    );

    let (status, files) = get_json(&ctx.router, &format!("{prefix}/files")).await;
    assert_eq!(status, StatusCode::OK);
    let mut names: Vec<&str> = files
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, vec!["README.md", "a.txt", "new.txt"]);
    assert!(
        files
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["viewed"] == json!(false))
    );

    let (status, diff) = get_json(&ctx.router, &format!("{prefix}/diff/a.txt")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(diff["added"], json!(1));
    assert_eq!(diff["head_sha"], json!(tree));
    let (status, _) = get_json(&ctx.router, &format!("{prefix}/rendered/README.md")).await;
    assert_eq!(status, StatusCode::OK);
    let (status, all) = get_json(&ctx.router, &format!("{prefix}/diffs")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(all["files"].as_array().unwrap().len(), 3);
    let (status, _) = get_json(&ctx.router, &format!("{prefix}/diff/nope.txt")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn refusals_have_status_and_code() {
    let ctx = setup();
    // An unknown snapshot.
    let zero = "0".repeat(40);
    let (status, body) = get_json(
        &ctx.router,
        &format!(
            "/api/sessions/{}/worktree-changes/{zero}/{zero}/files",
            ctx.session_id
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], json!("snapshot_unknown"));

    // `unpushed` with no pull request.
    let (status, body) = post_changes(&ctx, json!({ "range": "unpushed" })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], json!("no_pull_request"));

    // A range that does not exist.
    let (status, _) = post_changes(&ctx, json!({ "range": "all" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // No such session.
    let (status, body) = call(
        &ctx.router,
        Request::builder()
            .method("POST")
            .uri("/api/sessions/9999/worktree-changes")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"range":"branch"}"#))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], json!("session_not_found"));

    // The worktree is gone.
    std::fs::remove_dir_all(&ctx.wt).unwrap();
    let (status, body) = post_changes(&ctx, json!({ "range": "branch" })).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], json!("worktree_missing"));
}

#[tokio::test]
async fn lsp_requests_take_a_snapshot_pair_and_check_it() {
    let ctx = setup();
    let id = ctx.session_id;
    let zero = "0".repeat(40);
    // Only one half, or together with `commit`: 400.
    for extra in [
        format!("&snapshot_base={zero}"),
        format!("&snapshot_base={zero}&snapshot_tree={zero}&commit={zero}"),
    ] {
        let (status, _) = get_json(
            &ctx.router,
            &format!("/api/sessions/{id}/lsp/definition?path=a.go&line=1&character=0{extra}"),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{extra}");
    }
    // A pair the server does not remember: 404 `snapshot_unknown`.
    let (status, body) = get_json(
        &ctx.router,
        &format!(
            "/api/sessions/{id}/lsp/definition?path=a.go&line=1&character=0&snapshot_base={zero}&snapshot_tree={zero}"
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], json!("snapshot_unknown"));
}

#[tokio::test]
async fn unpushed_goes_through_the_route_with_the_branchs_pull_request() {
    let ctx = setup();
    write_file(&ctx.wt, "x.txt", "x\n");
    ctx.service
        .store()
        .set_branch_pr(
            serpiff_core::store::SessionId(ctx.session_id),
            Some(&serpiff_core::store::BranchPr {
                number: 42,
                title: "t".to_string(),
                state: serpiff_core::github::BranchPrState::Open,
                head_sha: Some(ctx.main.clone()),
            }),
        )
        .expect("set branch pr");
    let (status, info) = post_changes(&ctx, json!({ "range": "unpushed" })).await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["range"], json!("unpushed"));
    assert_eq!(info["pr_number"], json!(42));
    assert_eq!(info["base_sha"], json!(ctx.main));
    assert_eq!(info["files"], json!(1));
    assert_eq!(info["pr_has_more"], json!(false));
}

#[tokio::test]
async fn the_blob_route_reads_both_sides_of_the_snapshot() {
    let ctx = setup();
    write_file(&ctx.wt, "logo.png", "png-new");
    let (_, info) = post_changes(&ctx, json!({ "range": "branch" })).await;
    let prefix = format!(
        "/api/sessions/{}/worktree-changes/{}/{}/blob",
        ctx.session_id,
        info["base_sha"].as_str().unwrap(),
        info["tree_sha"].as_str().unwrap()
    );
    for (side, expected) in [("base", "png-old"), ("head", "png-new")] {
        let response = ctx
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("{prefix}/{side}/logo.png"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .expect("call router");
        assert_eq!(response.status(), StatusCode::OK, "{side}");
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&bytes[..], expected.as_bytes(), "{side}");
    }
    let (status, _) = get_json(&ctx.router, &format!("{prefix}/left/logo.png")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn tree_files_lists_the_snapshot_with_submodules_and_without_ignored_files() {
    let ctx = setup();
    write_file(&ctx.wt, ".gitignore", "ignored.txt\n");
    write_file(&ctx.wt, "ignored.txt", "x\n");
    write_file(&ctx.wt, "dir/new.txt", "new\n");
    // A nested repository is a gitlink in the snapshot.
    let sub = ctx.wt.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    run(&sub, &["init", "-q"]);
    write_file(&sub, "f.txt", "f\n");
    commit_all(&sub, "sub");

    let (status, info) = post_changes(&ctx, json!({ "range": "branch" })).await;
    assert_eq!(status, StatusCode::OK, "{info}");
    let (base, tree) = (
        info["base_sha"].as_str().unwrap(),
        info["tree_sha"].as_str().unwrap(),
    );
    let prefix = format!(
        "/api/sessions/{}/worktree-changes/{base}/{tree}",
        ctx.session_id
    );
    let (status, body) = get_json(&ctx.router, &format!("{prefix}/tree-files")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["paths"],
        json!([
            ".gitignore",
            "README.md",
            "a.txt",
            "dir/new.txt",
            "logo.png",
            "sub"
        ])
    );
    assert_eq!(body["submodules"], json!(["sub"]));
    assert_eq!(body["truncated"], json!(false));
}

#[tokio::test]
async fn tree_files_of_an_unknown_snapshot_is_404() {
    let ctx = setup();
    let zero = "0".repeat(40);
    let (status, body) = get_json(
        &ctx.router,
        &format!(
            "/api/sessions/{}/worktree-changes/{zero}/{zero}/tree-files",
            ctx.session_id
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], json!("snapshot_unknown"));
}
