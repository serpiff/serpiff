//! Integration tests for the Commits view's `lsp/*` and `source` requests
//! (`commit=<sha>`, docs/design.md §28 "LSP", §3): the sha check, the commit
//! worktree (created by the first request that reads code, removed with the
//! session), and — where gopls is installed — a hover at an old commit.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, TokenSource};
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

struct Ctx {
    router: Router,
    repo_dir: TempDir,
    worktrees_dir: TempDir,
}

fn build_ctx(repo_dir: TempDir) -> Ctx {
    build_ctx_with_lsp(repo_dir, LspConfigToml::default())
}

fn build_ctx_with_lsp(repo_dir: TempDir, lsp: LspConfigToml) -> Ctx {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Gh,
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
        lsp,
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, _events, _shutdown, _lsp, _github_sync, _storybook) = serpiff_server::app(service);
    Ctx {
        router,
        repo_dir,
        worktrees_dir,
    }
}

async fn send(
    router: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    let body = match body {
        Some(body) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(body.to_string())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(builder.body(body).expect("request"))
        .await
        .expect("call router");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("body");
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn head_sha(dir: &Path) -> String {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "HEAD"])
        .output()
        .expect("rev-parse");
    String::from_utf8(out.stdout)
        .expect("utf8")
        .trim()
        .to_string()
}

/// main: go.mod. feature: c1 adds `main.go` with `Greet(name string)`, c2
/// changes it to `Greet(name string, loud bool)`. Returns (dir, c1, c2).
fn setup_repo() -> (TempDir, String, String) {
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "go.mod", "module example.com/fixture\n\ngo 1.21\n");
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(
        d,
        "main.go",
        "package fixture\n\n// Greet greets.\nfunc Greet(name string) string {\n\treturn name\n}\n",
    );
    commit_all(d, "c1");
    let c1 = head_sha(d);
    write_file(
        d,
        "main.go",
        "package fixture\n\n// Greet greets.\nfunc Greet(name string, loud bool) string {\n\treturn name\n}\n",
    );
    commit_all(d, "c2");
    let c2 = head_sha(d);
    run(d, &["checkout", "-q", "main"]);
    (dir, c1, c2)
}

/// Registers the repo, creates a session on `feature`; returns the session id.
async fn session(ctx: &Ctx) -> i64 {
    let (status, repo) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().expect("utf8") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{repo:?}");
    let (status, session) = send(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo["id"],
            "kind": { "type": "local_branch", "name": "feature" },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{session:?}");
    let id = session["id"].as_i64().expect("session id");
    // The session gets its worktree when it is opened (docs/design.md §42).
    for _ in 0..400 {
        let (_, info) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{id}?open=1"),
            None,
        )
        .await;
        if info["worktree_status"] != "preparing" && info["worktree_status"] != "unassigned" {
            return id;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("the worktree was not assigned in time");
}

/// `<worktree root>/<repo name>/<id>-commit`, where the repo name is the
/// `r` of the fixture's `git@github.com:o/r.git`.
fn commit_worktree_dir(ctx: &Ctx, id: i64) -> PathBuf {
    ctx.worktrees_dir
        .path()
        .join("r")
        .join(format!("{id}-commit"))
}

#[tokio::test]
async fn source_with_commit_reads_that_commits_content() {
    let (dir, c1, c2) = setup_repo();
    let ctx = build_ctx(dir);
    let id = session(&ctx).await;

    let (status, old) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/source/main.go?commit={c1}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{old:?}");
    assert!(
        old["text"]
            .as_str()
            .unwrap()
            .contains("Greet(name string) string")
    );
    assert!(!old["text"].as_str().unwrap().contains("loud"));

    // The session's own worktree is at the head, which is the second commit.
    let (_, head) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/source/main.go"),
        None,
    )
    .await;
    assert!(head["text"].as_str().unwrap().contains("loud bool"));

    // Another commit of the list moves the same worktree.
    let (status, new) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/source/main.go?commit={c2}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{new:?}");
    assert!(new["text"].as_str().unwrap().contains("loud bool"));
}

/// `token-kind` reads the commit's own content like `source` does, with no
/// language server involved.
#[tokio::test]
async fn token_kind_with_commit_reads_that_commits_content() {
    let (dir, c1, _c2) = setup_repo();
    let ctx = build_ctx(dir);
    let id = session(&ctx).await;

    for (line, character, kind) in [(3, 3, "comment"), (4, 0, "keyword"), (4, 5, "identifier")] {
        let (status, body) = send(
            &ctx.router,
            "GET",
            &format!(
                "/api/sessions/{id}/token-kind?path=main.go&line={line}&character={character}&commit={c1}"
            ),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["kind"], kind, "line {line} character {character}");
    }
    assert!(
        !commit_worktree_dir(&ctx, id).exists(),
        "token-kind makes no commit worktree"
    );
}

/// `[lsp].enabled = false` does not matter to `token-kind`, and it still makes
/// no commit worktree.
#[tokio::test]
async fn token_kind_with_commit_works_with_lsp_disabled() {
    let (dir, c1, _c2) = setup_repo();
    let ctx = build_ctx_with_lsp(
        dir,
        LspConfigToml {
            enabled: false,
            ..LspConfigToml::default()
        },
    );
    let id = session(&ctx).await;
    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/token-kind?path=main.go&line=4&character=0&commit={c1}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["kind"], "keyword");
    assert!(!commit_worktree_dir(&ctx, id).exists());
}

#[tokio::test]
async fn a_sha_outside_the_commit_list_is_404_everywhere() {
    let (dir, c1, _c2) = setup_repo();
    let ctx = build_ctx(dir);
    let id = session(&ctx).await;
    let upper = c1.to_uppercase();
    let short = c1[..10].to_string();
    let unknown = "0".repeat(40);
    // The merge-base is not a commit of the list either.
    let (_, list) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/commits"),
        None,
    )
    .await;
    let merge_base = list["merge_base"].as_str().unwrap().to_string();

    for sha in [&upper, &short, &unknown, &merge_base] {
        for uri in [
            format!("/api/sessions/{id}/source/main.go?commit={sha}"),
            format!("/api/sessions/{id}/lsp/status?commit={sha}"),
            format!("/api/sessions/{id}/token-kind?path=main.go&line=4&character=5&commit={sha}"),
            format!("/api/sessions/{id}/lsp/hover?path=main.go&line=4&character=5&commit={sha}"),
            format!(
                "/api/sessions/{id}/lsp/definition?path=main.go&line=4&character=5&commit={sha}"
            ),
            format!("/api/sessions/{id}/lsp/calls?path=main.go&line=4&character=5&commit={sha}"),
            format!("/api/sessions/{id}/lsp/callers?path=main.go&line=4&character=5&commit={sha}"),
        ] {
            let (status, body) = send(&ctx.router, "GET", &uri, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {body:?}");
        }
    }
    assert!(
        !commit_worktree_dir(&ctx, id).exists(),
        "a 404 makes no worktree"
    );
}

#[tokio::test]
async fn status_with_commit_reports_preparing_and_makes_no_worktree() {
    let (dir, c1, _c2) = setup_repo();
    let ctx = build_ctx(dir);
    let id = session(&ctx).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/status?commit={c1}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["preparing"], false);
    assert_eq!(body["languages"]["go"]["state"], "off");
    assert!(!commit_worktree_dir(&ctx, id).exists());

    // Without `commit` the key is left out altogether.
    let (_, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/status"),
        None,
    )
    .await;
    assert!(body.get("preparing").is_none(), "{body:?}");
}

/// `[lsp].enabled = false`: the `lsp/*` requests answer 503 without making a
/// worktree, while `source` (which asks no language server) still works.
#[tokio::test]
async fn with_lsp_disabled_hover_makes_no_worktree_but_source_works() {
    let (dir, c1, _c2) = setup_repo();
    let ctx = build_ctx_with_lsp(
        dir,
        LspConfigToml {
            enabled: false,
            ..LspConfigToml::default()
        },
    );
    let id = session(&ctx).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/hover?path=main.go&line=4&character=5&commit={c1}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["state"], "off", "{body:?}");
    assert!(body.get("preparing").is_none(), "{body:?}");
    assert!(!commit_worktree_dir(&ctx, id).exists());

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/source/main.go?commit={c1}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert!(commit_worktree_dir(&ctx, id).join("main.go").exists());
}

#[tokio::test]
async fn deleting_the_session_removes_the_commit_worktree() {
    let (dir, c1, _c2) = setup_repo();
    let ctx = build_ctx(dir);
    let id = session(&ctx).await;

    let (status, _) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/source/main.go?commit={c1}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(commit_worktree_dir(&ctx, id).join("main.go").exists());

    let (status, _) = send(&ctx.router, "DELETE", &format!("/api/sessions/{id}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!commit_worktree_dir(&ctx, id).exists());
}

#[tokio::test]
async fn the_first_lsp_request_is_503_preparing_the_worktree() {
    let (dir, c1, _c2) = setup_repo();
    let ctx = build_ctx(dir);
    let id = session(&ctx).await;

    let (status, body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/hover?path=main.go&line=4&character=5&commit={c1}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert_eq!(body["state"], "starting", "{body:?}");
    assert_eq!(body["preparing"], "worktree", "{body:?}");
    assert!(body["reason"].is_string(), "{body:?}");

    // While it is being prepared, `status` says so (until it is done).
    let (_, status_body) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/status?commit={c1}"),
        None,
    )
    .await;
    assert!(status_body["preparing"].is_boolean(), "{status_body:?}");

    // The worktree appears without any further request.
    let started = Instant::now();
    while !commit_worktree_dir(&ctx, id).join("main.go").exists() {
        assert!(started.elapsed() < Duration::from_secs(30), "not prepared");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// `lsp/status` carries the language server's own work, at the head and for a
/// commit, without the paths its `message` holds (docs/design.md §8
/// "言語サーバーの進捗").
#[cfg(unix)]
#[tokio::test]
async fn status_carries_the_servers_progress_without_its_message() {
    use std::os::unix::fs::PermissionsExt;
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
    {
        eprintln!("skipping: python3 not runnable");
        return;
    }
    // A gopls that begins a work before answering `initialize` and never ends it.
    let script = r#"#!/usr/bin/env python3
import sys, json

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(msg):
    body = json.dumps(msg).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        write_message({"jsonrpc": "2.0", "method": "$/progress", "params": {"token": 1, "value": {"kind": "begin", "title": "Roots Scanned", "message": "2/5: /secret/path/lib.go", "percentage": 40}}})
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
    elif method == "exit":
        break
    elif "id" in msg:
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
"#;
    let scripts = TempDir::new().expect("scripts tempdir");
    let path = scripts.path().join("fake-gopls.py");
    std::fs::write(&path, script).expect("write fake gopls");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let mut lsp = LspConfigToml::default();
    lsp.servers.go.command = path.to_string_lossy().into_owned();
    lsp.servers.go.args = Vec::new();
    let (dir, c1, c2) = setup_repo();
    let ctx = build_ctx_with_lsp(dir, lsp);
    let id = session(&ctx).await;

    for commit in [String::new(), format!("commit={c1}")] {
        let status_uri = format!("/api/sessions/{id}/lsp/status?{commit}");
        let (_, before) = send(&ctx.router, "GET", &status_uri, None).await;
        assert_eq!(before["languages"]["go"]["state"], "off", "{before:?}");
        assert!(before["languages"]["go"].get("progress").is_none());

        // A hover starts the server (and prepares the commit worktree).
        let hover =
            format!("/api/sessions/{id}/lsp/hover?path=main.go&line=4&character=5&{commit}");
        let started = Instant::now();
        loop {
            let (status, body) = send(&ctx.router, "GET", &hover, None).await;
            if status == StatusCode::OK {
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(30), "{body:?}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let (_, after) = send(&ctx.router, "GET", &status_uri, None).await;
        assert_eq!(
            after["languages"]["go"]["progress"],
            json!({"title": "Roots Scanned", "done": 2, "total": 5, "percentage": 40}),
            "{after:?}"
        );
        assert!(!after.to_string().contains("/secret/path"), "{after:?}");
        assert!(after["languages"]["rust"].get("progress").is_none());
    }

    // The commit scope's server is still the one of `c1`: it says nothing
    // about another commit.
    let status_uri = format!("/api/sessions/{id}/lsp/status?commit={c2}");
    let (_, other) = send(&ctx.router, "GET", &status_uri, None).await;
    assert_eq!(other["languages"]["go"]["state"], "off", "{other:?}");
    assert!(
        other["languages"]["go"].get("progress").is_none(),
        "{other:?}"
    );
}

fn gopls_and_go_available() -> bool {
    for cmd in ["gopls", "go"] {
        match std::process::Command::new(cmd).arg("version").output() {
            Ok(output) if output.status.success() => {}
            _ => {
                eprintln!("skipping gopls integration test: `{cmd}` is not runnable");
                return false;
            }
        }
    }
    true
}

/// Hover at an old commit answers with that commit's signature (gopls runs in
/// the commit worktree), while the plain hover answers with the head's.
#[tokio::test]
async fn hover_at_an_old_commit_returns_the_signature_of_that_time() {
    if !gopls_and_go_available() {
        return;
    }
    let (dir, c1, c2) = setup_repo();
    let ctx = build_ctx(dir);
    let id = session(&ctx).await;
    let uri = format!("/api/sessions/{id}/lsp/hover?path=main.go&line=4&character=5&commit={c1}");

    // 503 while the worktree is prepared and gopls starts; then 200.
    let started = Instant::now();
    let body = loop {
        let (status, body) = send(&ctx.router, "GET", &uri, None).await;
        if status == StatusCode::OK {
            break body;
        }
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
        assert!(started.elapsed() < Duration::from_secs(120), "{body:?}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    // The commit scope's server belongs to `c1`: `status` for `c1` shows it,
    // for another commit of the list the state is `off` (docs/design.md §28).
    let (_, on_c1) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/status?commit={c1}"),
        None,
    )
    .await;
    assert_ne!(on_c1["languages"]["go"]["state"], "off", "{on_c1:?}");
    let (_, on_c2) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/status?commit={c2}"),
        None,
    )
    .await;
    assert_eq!(on_c2["languages"]["go"]["state"], "off", "{on_c2:?}");
    let signature = body["signature"].as_str().expect("signature");
    assert!(
        signature.contains("Greet(name string) string"),
        "{signature}"
    );
    assert!(!signature.contains("loud"), "{signature}");
    assert_eq!(body["suppressed"], "definition_site", "{body:?}");

    let (status, head) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/hover?path=main.go&line=4&character=5"),
        None,
    )
    .await;
    // The head's gopls may still be starting; only an answer is checked.
    if status == StatusCode::OK {
        assert!(
            head["signature"].as_str().unwrap().contains("loud bool"),
            "{head:?}"
        );
    }
}
