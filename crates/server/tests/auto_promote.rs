//! Automatic promotion of a branch session to its PR session (Issue #1168,
//! docs/design.md §1 "自動の昇格"), end to end: a manual refresh detects the
//! branch's open PR through a local GitHub mock, and promotes when the
//! session's head is the PR's head. The git side is a real clone with a local
//! bare `origin` that has `refs/pull/1/head`.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::{CreateSession, SessionService};
use serpiff_core::store::{FileStatePatch, NewRepo, SessionId, SessionKind, Store};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .expect("git");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn write(dir: &Path, name: &str, content: &str) {
    std::fs::write(dir.join(name), content).unwrap();
}

struct Ctx {
    router: Router,
    service: Arc<SessionService>,
    session: SessionId,
    /// The branch's head commit.
    head: String,
    mock: Mock,
    _dir: tempfile::TempDir,
}

/// A clone whose `feature` branch is one commit ahead of `main`, tracked by a
/// branch session; the mock reports an open PR #1 of `feature` heading at
/// `pr_head` (`None`: at the branch's head; `Some("main")`: at `main`'s).
async fn build_ctx(pr_head: Option<&str>, branch_name: &str) -> Ctx {
    let dir = tempfile::TempDir::new().expect("tempdir");
    let root = dir.path();
    let bare = root.join("up.git");
    std::fs::create_dir_all(&bare).unwrap();
    git(&bare, &["init", "-q", "--bare", "-b", "main"]);
    let work = root.join("work");
    std::fs::create_dir_all(&work).unwrap();
    git(&work, &["init", "-q", "-b", "main"]);
    write(&work, "base.txt", "base\n");
    git(&work, &["add", "base.txt"]);
    git(&work, &["commit", "-q", "-m", "base"]);
    git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&work, &["push", "-q", "origin", "main"]);

    let local = root.join("repo");
    git(
        root,
        &[
            "clone",
            "-q",
            bare.to_str().unwrap(),
            local.to_str().unwrap(),
        ],
    );
    git(&local, &["checkout", "-q", "-b", "feature"]);
    write(&local, "pr.txt", "pr content\n");
    git(&local, &["add", "pr.txt"]);
    git(&local, &["commit", "-q", "-m", "pr"]);
    let head = git(&local, &["rev-parse", "HEAD"]);
    git(&local, &["push", "-q", "origin", "feature"]);
    git(&local, &["checkout", "-q", "main"]);
    // `Some("advance")`: the PR's head is a newer commit of `feature` that the
    // session only learns of when the refresh moves its head (set after the
    // session is created below).
    let advanced = (pr_head == Some("advance")).then(|| {
        git(
            &local,
            &[
                "commit-tree",
                &format!("{head}^{{tree}}"),
                "-p",
                &head,
                "-m",
                "next",
            ],
        )
    });
    let pr_head = match pr_head {
        Some("advance") => advanced.clone().unwrap(),
        Some("main") => git(&local, &["rev-parse", "main"]),
        Some(sha) => sha.to_string(),
        None => head.clone(),
    };
    git(&bare, &["update-ref", "refs/pull/1/head", &head]);

    let mock = Mock::spawn(pull(1, &pr_head, "feature")).await;
    let store = Store::open_in_memory().expect("store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: local.clone(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("repo");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: root.join("worktrees"),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: root.join("develop"),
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
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: branch_name.to_string(),
            },
            title: None,
            base_ref: Some("origin/main".to_string()),
            external_worktree: None,
        })
        .expect("create branch session");
    let mut head = head;
    if let Some(next) = advanced {
        git(&local, &["update-ref", "refs/heads/feature", &next]);
        head = next;
    }
    let (router, ..) = serpiff_server::app_with_hooks_and_github_api(
        Arc::clone(&service),
        None,
        None,
        None,
        (mock.url.clone(), "tok".to_string()),
    );
    Ctx {
        router,
        service,
        session: session.id,
        head,
        mock,
        _dir: dir,
    }
}

fn pull(number: u64, head: &str, branch: &str) -> Value {
    json!({
        "number": number, "title": format!("PR {number}"), "state": "open",
        "draft": false, "merged_at": null,
        "head": { "sha": head, "ref": branch,
                  "repo": { "full_name": "o/r", "private": false } },
        "base": { "sha": head, "ref": "main",
                  "repo": { "full_name": "o/r", "private": false } },
    })
}

/// Answers `GET /repos/o/r/pulls?head=...` with `[pull]`, `GET
/// /repos/o/r/pulls/1` with `pull`, and everything else (GraphQL) with 500.
struct Mock {
    url: String,
    /// How many `GET /repos/o/r/pulls/1` came in: the promotion fetches the
    /// PR, the detection does not.
    pull_fetches: Arc<AtomicUsize>,
}

impl Mock {
    async fn spawn(pull: Value) -> Mock {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let pull_fetches = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&pull_fetches);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let pull = pull.clone();
                let counter = Arc::clone(&counter);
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
                    let (status, body) = if target.starts_with("/repos/o/r/pulls?") {
                        (200, json!([pull]).to_string())
                    } else if target == "/repos/o/r/pulls/1" {
                        counter.fetch_add(1, Ordering::SeqCst);
                        (200, pull.to_string())
                    } else {
                        (500, "{}".to_string())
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
        Mock { url, pull_fetches }
    }
}

async fn refresh(ctx: &Ctx) {
    let request = Request::builder()
        .method("POST")
        .uri(format!("/api/sessions/{}/refresh", ctx.session.0))
        .body(Body::empty())
        .unwrap();
    let response = ctx.router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let _ = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(status, StatusCode::OK);
}

fn kind(ctx: &Ctx) -> SessionKind {
    ctx.service
        .store()
        .get_session(ctx.session)
        .unwrap()
        .unwrap()
        .kind
}

fn candidate(ctx: &Ctx) -> Option<u64> {
    ctx.service
        .store()
        .get_pr_candidate(ctx.session)
        .unwrap()
        .candidate
        .map(|c| c.number)
}

fn github_sync_seq(ctx: &Ctx) -> i64 {
    ctx.service
        .store()
        .get_github_sync(ctx.session)
        .unwrap()
        .seq as i64
}

/// The last thing the refresh's background task does after the rewrite is the
/// sync request (a second bump of the sync sequence): wait for it, so the
/// temp dir does not go while the task is still running. This holds for these
/// fixtures, where the promotion's refresh moves neither the head nor the
/// merge-base (`Unchanged`); otherwise the wait only ends a little early.
async fn wait_for_promotion_to_settle(ctx: &Ctx, seq_before: i64) {
    wait_for("the sync request", || {
        github_sync_seq(ctx) >= seq_before + 2
    })
    .await;
}

fn pull_fetches(ctx: &Ctx) -> usize {
    ctx.mock.pull_fetches.load(Ordering::SeqCst)
}

/// Waits until `f` holds (the detection runs behind the refresh response).
async fn wait_for(what: &str, f: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn a_branch_at_the_pr_head_is_promoted_and_keeps_its_viewed_marks() {
    let ctx = build_ctx(None, "feature").await;
    ctx.service
        .store()
        .upsert_file_state(
            ctx.session,
            "pr.txt",
            FileStatePatch {
                viewed: Some(true),
                collapsed: None,
                viewed_hash: Some(Some(serpiff_core::hash::content_hash(b"pr content\n"))),
                ..Default::default()
            },
        )
        .unwrap();
    let seq_before = github_sync_seq(&ctx);
    refresh(&ctx).await;
    wait_for("the promotion", || {
        kind(&ctx) == SessionKind::PullRequest { number: 1 }
    })
    .await;
    let row = ctx
        .service
        .store()
        .get_session(ctx.session)
        .unwrap()
        .unwrap();
    assert_eq!(row.head_sha.to_string(), ctx.head);
    assert_eq!(row.title.as_deref(), Some("PR 1"));
    let states = ctx.service.store().list_file_states(ctx.session).unwrap();
    assert!(states.iter().any(|s| s.path == "pr.txt" && s.viewed));
    assert_eq!(candidate(&ctx), None, "the candidate is consumed");
    assert_eq!(pull_fetches(&ctx), 1);
    wait_for_promotion_to_settle(&ctx, seq_before).await;
}

#[tokio::test]
async fn a_branch_whose_head_differs_from_the_pr_head_is_not_promoted() {
    let ctx = build_ctx(Some(&"c".repeat(40)), "feature").await;
    refresh(&ctx).await;
    wait_for("the candidate", || candidate(&ctx) == Some(1)).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(matches!(kind(&ctx), SessionKind::LocalBranch { .. }));
    assert_eq!(pull_fetches(&ctx), 0, "no promotion was attempted");
    assert_eq!(candidate(&ctx), Some(1), "the manual notice stays");
}

#[tokio::test]
async fn a_dismissed_pr_is_not_promoted() {
    let ctx = build_ctx(None, "feature").await;
    ctx.service
        .store()
        .set_pr_candidate_dismissed(ctx.session, 1)
        .unwrap();
    refresh(&ctx).await;
    wait_for("the candidate", || candidate(&ctx) == Some(1)).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(matches!(kind(&ctx), SessionKind::LocalBranch { .. }));
    assert_eq!(pull_fetches(&ctx), 0, "no promotion was attempted");
}

#[tokio::test]
async fn the_default_branch_is_not_promoted() {
    // A session on `main` (the repository's default branch) whose head is the
    // PR's head.
    let ctx = build_ctx(Some("main"), "main").await;
    refresh(&ctx).await;
    wait_for("the candidate", || candidate(&ctx) == Some(1)).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(matches!(kind(&ctx), SessionKind::LocalBranch { .. }));
    assert_eq!(pull_fetches(&ctx), 0, "no promotion was attempted");
}

#[tokio::test]
async fn a_develop_session_is_not_promoted() {
    let ctx = build_ctx(None, "feature").await;
    ctx.service
        .store()
        .set_session_develop(ctx.session, true)
        .unwrap();
    refresh(&ctx).await;
    wait_for("the candidate", || candidate(&ctx) == Some(1)).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(matches!(kind(&ctx), SessionKind::LocalBranch { .. }));
    assert_eq!(pull_fetches(&ctx), 0, "no promotion was attempted");
}

#[tokio::test]
async fn the_refresh_that_brings_the_head_to_the_pr_head_promotes_in_that_refresh() {
    // The row the refresh route read first is at the old head; the refresh
    // moves it to the PR's head, so the same refresh promotes.
    let ctx = build_ctx(Some("advance"), "feature").await;
    let seq_before = github_sync_seq(&ctx);
    refresh(&ctx).await;
    wait_for("the promotion", || {
        kind(&ctx) == SessionKind::PullRequest { number: 1 }
    })
    .await;
    let row = ctx
        .service
        .store()
        .get_session(ctx.session)
        .unwrap()
        .unwrap();
    // The refresh moved the head to the PR's (the promotion itself is told
    // apart by the wait above: the route read the row at the old head).
    assert_eq!(row.head_sha.to_string(), ctx.head);
    assert_eq!(pull_fetches(&ctx), 1);
    wait_for_promotion_to_settle(&ctx, seq_before).await;
}
