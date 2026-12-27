//! Integration tests for `GET /api/sessions/{id}/call-marks?path=`
//! (docs/design.md §72): the 404s, the `unavailable` gates, and — where
//! gopls is installed — the whole path from a first `pending` to `ready`
//! marks, a Viewed toggle showing at once, and a moved head dropping the
//! cache.

#[cfg(unix)]
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

use serpiff_core::config::{Config, LspConfigToml, TokenSource};
use serpiff_core::lsp::LspManager;
use serpiff_core::session::SessionService;
use serpiff_core::store::Store;
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

struct Ctx {
    router: Router,
    repo_dir: TempDir,
    _worktrees_dir: TempDir,
}

fn build_ctx(repo_dir: TempDir, lsp: LspConfigToml) -> Ctx {
    build_ctx_with_manager(repo_dir, lsp).0
}

fn build_ctx_with_manager(repo_dir: TempDir, lsp: LspConfigToml) -> (Ctx, Arc<LspManager>) {
    let store = Store::open_in_memory().expect("open in-memory store");
    build_ctx_with_store_and_manager(repo_dir, lsp, store, TokenSource::Gh)
}

#[cfg(unix)]
fn build_ctx_with_store(
    repo_dir: TempDir,
    lsp: LspConfigToml,
    store: Store,
    github_token: TokenSource,
) -> Ctx {
    build_ctx_with_store_and_manager(repo_dir, lsp, store, github_token).0
}

fn build_ctx_with_store_and_manager(
    repo_dir: TempDir,
    lsp: LspConfigToml,
    store: Store,
    github_token: TokenSource,
) -> (Ctx, Arc<LspManager>) {
    let (ctx, manager, _shutdown) = build_ctx_parts(repo_dir, lsp, store, github_token);
    (ctx, manager)
}

/// [`build_ctx_with_store_and_manager`], with the app's shutdown token.
fn build_ctx_parts(
    repo_dir: TempDir,
    lsp: LspConfigToml,
    store: Store,
    github_token: TokenSource,
) -> (Ctx, Arc<LspManager>, CancellationToken) {
    let worktrees_dir = TempDir::new().expect("worktrees tempdir");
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
        lsp,
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));
    let (router, _events, shutdown, lsp, _github_sync, _storybook) = serpiff_server::app(service);
    (
        Ctx {
            router,
            repo_dir,
            _worktrees_dir: worktrees_dir,
        },
        lsp,
        shutdown,
    )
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

const LIB_BASE: &str = "package fixture\n\n\
    func Unchanged() int {\n\treturn 1\n}\n\n\
    func Modified() int {\n\treturn 1\n}\n";
const LIB_FEATURE: &str = "package fixture\n\n\
    func Unchanged() int {\n\treturn 1\n}\n\n\
    func Modified() int {\n\treturn 2\n}\n\n\
    func Added() int {\n\treturn 3\n}\n";
const CALLER: &str = "package fixture\n\n\
    func Caller() int {\n\
    \ta := Added()\n\
    \tb := Modified()\n\
    \tc := Unchanged()\n\
    \treturn a + b + c\n\
    }\n\n\
    func Recur(n int) int {\n\
    \tif n == 0 {\n\
    \t\treturn 0\n\
    \t}\n\
    \treturn Recur(n - 1)\n\
    }\n";

const OLD_BASE: &str = "package fixture\n\nfunc Old() int {\n\treturn Outside() + 1\n}\n";
const OLD_FEATURE: &str = "package fixture\n\nfunc Old() int {\n\treturn Outside() + Added()\n}\n";
const OUTSIDE: &str = "package fixture\n\nfunc Outside() int {\n\treturn 7\n}\n";

/// main: `go.mod`, `lib.go` (`Unchanged`, `Modified`), `outside.go` (never
/// touched) and `old.go` (calls `Outside`). feature (and a copy, `feature2`):
/// `Modified` changed, `Added` added, `old.go`'s line changed to call `Added`
/// too, `caller.go` (all new: calls all three, and itself), and a `notes.txt`.
fn setup_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "go.mod", "module example.com/fixture\n\ngo 1.21\n");
    write_file(d, "lib.go", LIB_BASE);
    write_file(d, "outside.go", OUTSIDE);
    write_file(d, "old.go", OLD_BASE);
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(d, "lib.go", LIB_FEATURE);
    write_file(d, "old.go", OLD_FEATURE);
    write_file(d, "caller.go", CALLER);
    write_file(d, "notes.txt", "notes\n");
    commit_all(d, "feature work");
    run(d, &["branch", "feature2", "feature"]);
    run(d, &["checkout", "-q", "main"]);
    dir
}

async fn open_session(ctx: &Ctx) -> i64 {
    open_session_on(ctx, "feature").await
}

async fn open_session_on(ctx: &Ctx, branch: &str) -> i64 {
    // Registering the repository twice answers the same row.
    let (status, repo) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().expect("utf8") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{repo:?}");
    open_session_registered(ctx, &repo, branch).await
}

async fn open_session_registered(ctx: &Ctx, repo: &Value, branch: &str) -> i64 {
    let (status, body) = send(
        &ctx.router,
        "POST",
        "/api/sessions",
        Some(json!({
            "repo_id": repo["id"],
            "kind": { "type": "local_branch", "name": branch },
            "base_ref": "main",
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let id = body["id"].as_i64().expect("id");
    for _ in 0..400 {
        let (_, body) = send(
            &ctx.router,
            "GET",
            &format!("/api/sessions/{id}?open=1"),
            None,
        )
        .await;
        if body["worktree_status"] != "preparing" && body["worktree_status"] != "unassigned" {
            return id;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the worktree was not assigned in time");
}

async fn marks(ctx: &Ctx, id: i64, path: &str) -> (StatusCode, Value) {
    send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/call-marks?path={path}"),
        None,
    )
    .await
}

/// Asks again until the answer is no longer `pending`.
async fn marks_when_settled(ctx: &Ctx, id: i64, path: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        let (status, body) = marks(ctx, id, path).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        if body["state"] != "pending" {
            return body;
        }
        assert!(Instant::now() < deadline, "still pending: {body:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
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

/// `(line, start, end, target key, status, viewed, changed_since_viewed)`; the
/// last three are `""` / `false` / `false` for a mark that is not `changed`
/// (they are `null` there; see [`kinds`]).
fn summary(body: &Value) -> Vec<(u64, u64, u64, String, String, bool, bool)> {
    body["marks"]
        .as_array()
        .expect("marks")
        .iter()
        .map(|m| {
            (
                m["line"].as_u64().unwrap(),
                m["start"].as_u64().unwrap(),
                m["end"].as_u64().unwrap(),
                m["target"]["key"].as_str().unwrap().to_string(),
                m["status"].as_str().unwrap_or_default().to_string(),
                m["viewed"].as_bool().unwrap_or(false),
                m["changed_since_viewed"].as_bool().unwrap_or(false),
            )
        })
        .collect()
}

/// The `kind` of every mark, with `null` for the three fields of a mark that
/// is not `changed`.
fn kinds(body: &Value) -> Vec<String> {
    body["marks"]
        .as_array()
        .expect("marks")
        .iter()
        .map(|m| {
            let kind = m["kind"].as_str().expect("kind").to_string();
            let changed = kind == "changed";
            for field in ["status", "viewed", "changed_since_viewed"] {
                assert_eq!(m[field].is_null(), !changed, "{field} of {m:?}");
            }
            kind
        })
        .collect()
}

#[cfg(unix)]
const TS_BASE: &str = "export const keep = 1;\n";
#[cfg(unix)]
const TS_FEATURE: &str = "export function target() {\n  return 1;\n}\n\n\
    export function caller() {\n  return target();\n}\n";

/// main: `a.ts` with one constant. feature: `a.ts` also holds `target`
/// (lines 1-3) and `caller` (lines 5-7, calling `target` on line 6).
#[cfg(unix)]
fn setup_ts_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "a.ts", TS_BASE);
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(d, "a.ts", TS_FEATURE);
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);
    dir
}

#[cfg(unix)]
const TS_IFACE_FEATURE: &str = "export interface Shape {\n  area(): number;\n}\n\
    export interface Other {\n  area(): number;\n}\n\
    export class Circle implements Shape {\n  area() { return 1; }\n}\n\
    export function caller(s: Shape) {\n  return s.area();\n}\n";

/// [`setup_ts_repo`] with `TS_IFACE_FEATURE` as feature's `a.ts`: `area` of
/// `Shape` (line 2), of `Other` (5), of `Circle` (8), and the call through a
/// `Shape` on line 11.
#[cfg(unix)]
fn setup_ts_iface_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "a.ts", TS_BASE);
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(d, "a.ts", TS_IFACE_FEATURE);
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);
    dir
}

/// The timeout the manager is given, and how long the fake language server's
/// slow answers take. The fake handles requests one at a time, so when the
/// first `n` requests are slow, the answer to the one asked after the `n`th
/// timeout comes when the `n`th slow one ends. This needs `slow > timeout` (a
/// slow request surely times out; 500ms to spare) and, for `n` slow requests,
/// `(n + 1) * timeout > n * slow` (the answer arrives before that ask times
/// out; 1000ms to spare for n = 1, 500ms for n = 2).
#[cfg(unix)]
const FAKE_REQUEST_TIMEOUT: Duration = Duration::from_millis(1500);
#[cfg(unix)]
const FAKE_SLOW_ANSWER: Duration = Duration::from_millis(2000);

/// A TypeScript language server (python3) that answers `textDocument/definition`
/// with `target` (line 0 of `a.ts`, 0-based) in the requested file. The first
/// `slow` requests are answered after `FAKE_SLOW_ANSWER` (so after the
/// timeout), the rest at once. Each definition request adds a line to `log`.
#[cfg(unix)]
fn write_fake_ts_lsp(path: &Path, log: &Path, slow: u32) {
    write_fake_lsp(path, log, slow, "")
}

/// [`write_fake_ts_lsp`], and with a non-empty `implementation` mode the
/// fake also serves an interface (`TS_IFACE_FEATURE`): `definition` answers
/// `Shape.area` (line 1) and `textDocument/implementation` answers by mode:
/// `ok` (`Circle.area`), `rejected` (a JSON-RPC error), `other` (only
/// `Other.area`, another interface's member), `timeout` (every answer after
/// `FAKE_SLOW_ANSWER`). Each implementation request adds a line to `log`.
#[cfg(unix)]
fn write_fake_lsp(path: &Path, log: &Path, slow: u32, implementation: &str) {
    use std::os::unix::fs::PermissionsExt;
    let script = format!(
        r#"#!/usr/bin/env python3
import sys, json, time

LOG = "{log}"
SLOW = {slow}
DELAY = {delay}
IMPL = "{implementation}"

def span(line):
    return {{"start": {{"line": line, "character": 2}}, "end": {{"line": line, "character": 6}}}}

def read_message():
    headers = {{}}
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

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

seen = 0
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "textDocument/definition":
        with open(LOG, "a") as f:
            f.write("definition\n")
        seen += 1
        if seen <= SLOW:
            time.sleep(DELAY)
        uri = msg["params"]["textDocument"]["uri"]
        if IMPL:
            # A link, like tsc's: the member's full range is what narrows the answer.
            full = {{"start": {{"line": 1, "character": 2}}, "end": {{"line": 1, "character": 17}}}}
            result = [{{"targetUri": uri, "targetRange": full, "targetSelectionRange": span(1)}}]
        else:
            rng = {{"start": {{"line": 0, "character": 16}}, "end": {{"line": 0, "character": 22}}}}
            result = [{{"uri": uri, "range": rng}}]
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": result}})
    elif method == "textDocument/implementation":
        with open(LOG, "a") as f:
            f.write("implementation\n")
        uri = msg["params"]["textDocument"]["uri"]
        if IMPL == "timeout":
            time.sleep(DELAY)
        if IMPL == "rejected":
            write_message({{"jsonrpc": "2.0", "id": msg["id"], "error": {{"code": -32603, "message": "no implementation"}}}})
        else:
            if IMPL == "other":
                # An interface member, a link like the definition's.
                full = {{"start": {{"line": 4, "character": 2}}, "end": {{"line": 4, "character": 17}}}}
                result = [{{"targetUri": uri, "targetRange": full, "targetSelectionRange": span(4)}}]
            else:
                result = [{{"uri": uri, "range": span(7)}}] if IMPL == "ok" else []
            write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": result}})
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#,
        log = log.display(),
        slow = slow,
        delay = FAKE_SLOW_ANSWER.as_secs_f64(),
        implementation = implementation,
    );
    std::fs::write(path, script).expect("write fake lsp");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// A context whose TypeScript server is [`write_fake_ts_lsp`]'s, with a short
/// request timeout; `None` when `python3` cannot run.
#[cfg(unix)]
async fn fake_ts_ctx(slow: u32) -> Option<(Ctx, TempDir, i64, std::path::PathBuf)> {
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
    {
        eprintln!("skipping: python3 not runnable");
        return None;
    }
    let scripts = TempDir::new().expect("scripts tempdir");
    let script = scripts.path().join("fake-tsc.py");
    let log = scripts.path().join("definition.log");
    write_fake_ts_lsp(&script, &log, slow);
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.command = script.to_string_lossy().into_owned();
    lsp.servers.typescript.args = Vec::new();
    let (ctx, manager) = build_ctx_with_manager(setup_ts_repo(), lsp);
    manager.set_request_timeout(FAKE_REQUEST_TIMEOUT);
    let id = open_session(&ctx).await;
    Some((ctx, scripts, id, log))
}

/// A context whose TypeScript server is [`write_fake_lsp`]'s with an
/// interface in `a.ts`.
#[cfg(unix)]
async fn fake_iface_ctx(implementation: &str) -> Option<(Ctx, TempDir, i64, std::path::PathBuf)> {
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
    {
        eprintln!("skipping: python3 not runnable");
        return None;
    }
    let scripts = TempDir::new().expect("scripts tempdir");
    let script = scripts.path().join("fake-tsc.py");
    let log = scripts.path().join("requests.log");
    write_fake_lsp(&script, &log, 0, implementation);
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.command = script.to_string_lossy().into_owned();
    lsp.servers.typescript.args = Vec::new();
    let (ctx, manager) = build_ctx_with_manager(setup_ts_iface_repo(), lsp);
    manager.set_request_timeout(FAKE_REQUEST_TIMEOUT);
    let id = open_session(&ctx).await;
    Some((ctx, scripts, id, log))
}

/// The implementation answer of a call through an interface: the set
/// holds `Circle.area` only; the interface's own member is not counted
/// (design.md §72, Issue #1283).
#[cfg(unix)]
#[tokio::test]
async fn an_implementation_answer_makes_the_mark_sum_up_the_set() {
    let Some((ctx, _scripts, id, log)) = fake_iface_ctx("ok").await else {
        return;
    };
    let ready = marks_when_settled(&ctx, id, "a.ts").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    let marks = ready["marks"].as_array().expect("marks");
    assert_eq!(marks.len(), 1, "{ready:?}");
    assert_eq!(
        marks[0]["implementations"],
        json!({ "changed": 1, "not_viewed": 1, "changed_since_viewed": 0 }),
        "{ready:?}"
    );
    let asked = std::fs::read_to_string(&log).unwrap_or_default();
    assert_eq!(asked.matches("implementation").count(), 1, "{asked:?}");
}

/// An implementation request the language server rejects, and an answer of
/// another interface's member only, both leave the plain mark (no
/// `implementations`).
#[cfg(unix)]
#[tokio::test]
async fn a_rejected_or_member_only_implementation_answer_leaves_the_plain_mark() {
    for mode in ["rejected", "other"] {
        let Some((ctx, _scripts, id, log)) = fake_iface_ctx(mode).await else {
            return;
        };
        let ready = marks_when_settled(&ctx, id, "a.ts").await;
        assert_eq!(ready["state"], "ready", "{mode}: {ready:?}");
        let marks = ready["marks"].as_array().expect("marks");
        assert_eq!(marks.len(), 1, "{mode}: {ready:?}");
        assert_eq!(marks[0]["status"], "added", "{mode}: {ready:?}");
        assert!(
            marks[0].get("implementations").is_none(),
            "{mode}: {ready:?}"
        );
        let asked = std::fs::read_to_string(&log).unwrap_or_default();
        assert_eq!(
            asked.matches("implementation").count(),
            1,
            "{mode}: {asked:?}"
        );
    }
}

/// Three timeouts of `implementation` at one position give the file up, like
/// `definition`'s: never a `ready` without the mark.
#[cfg(unix)]
#[tokio::test]
async fn three_implementation_timeouts_give_the_file_up() {
    let Some((ctx, _scripts, id, log)) = fake_iface_ctx("timeout").await else {
        return;
    };
    let mut seen_ready = false;
    let deadline = Instant::now() + Duration::from_secs(120);
    let last = loop {
        let (status, body) = marks(&ctx, id, "a.ts").await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        seen_ready |= body["state"] == "ready";
        if body["state"] != "pending" {
            break body;
        }
        assert!(Instant::now() < deadline, "still pending: {body:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert!(!seen_ready, "a position skipped made the file ready");
    assert_eq!(last["state"], "unavailable", "{last:?}");
    assert_eq!(last["reason"], "gave_up", "{last:?}");
    let asked = std::fs::read_to_string(&log).unwrap_or_default();
    assert!(asked.matches("implementation").count() >= 3, "{asked:?}");
}

/// A request that timed out is asked again at once, and the answer to that
/// puts the mark in (design.md §72).
#[cfg(unix)]
#[tokio::test]
async fn a_call_whose_first_request_times_out_is_asked_again_and_marked() {
    let Some((ctx, _scripts, id, log)) = fake_ts_ctx(1).await else {
        return;
    };
    let ready = marks_when_settled(&ctx, id, "a.ts").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    assert_eq!(
        summary(&ready),
        vec![(6, 9, 15, "func:target".into(), "added".into(), false, false)],
        "{ready:?}"
    );
    let asked = std::fs::read_to_string(&log).unwrap_or_default();
    assert_eq!(asked.lines().count(), 2, "{asked:?}");
}

/// Two timeouts at one position do not give up: the third ask is answered, the
/// mark is in, and the language server was asked exactly three times.
#[cfg(unix)]
#[tokio::test]
async fn two_timeouts_at_one_call_do_not_give_the_file_up() {
    let Some((ctx, _scripts, id, log)) = fake_ts_ctx(2).await else {
        return;
    };
    let ready = marks_when_settled(&ctx, id, "a.ts").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    assert_eq!(
        summary(&ready),
        vec![(6, 9, 15, "func:target".into(), "added".into(), false, false)],
        "{ready:?}"
    );
    let asked = std::fs::read_to_string(&log).unwrap_or_default();
    assert_eq!(asked.lines().count(), 3, "{asked:?}");
}

/// Three timeouts at one position give the file up rather than skip
/// the position: the work starts again at the next request, and the third
/// give-up makes the file `unavailable`. A `ready` without the mark is never
/// the answer.
#[cfg(unix)]
#[tokio::test]
async fn three_timeouts_at_one_call_give_the_file_up() {
    let Some((ctx, _scripts, id, log)) = fake_ts_ctx(u32::MAX).await else {
        return;
    };
    let mut seen_ready = false;
    let deadline = Instant::now() + Duration::from_secs(60);
    let last = loop {
        let (status, body) = marks(&ctx, id, "a.ts").await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        seen_ready |= body["state"] == "ready";
        if body["state"] != "pending" {
            break body;
        }
        assert!(Instant::now() < deadline, "still pending: {body:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert!(!seen_ready, "a position skipped made the file ready");
    assert_eq!(last["state"], "unavailable", "{last:?}");
    assert_eq!(last["reason"], "gave_up", "{last:?}");
    assert_eq!(last["marks"], json!([]));
    // More than one job's three asks: after the give-up the next request
    // started the work over (the fake reads one request at a time, so the
    // last ones may still be unread, and the exact count is not known).
    let asked = std::fs::read_to_string(&log).unwrap_or_default();
    assert!(asked.lines().count() > 3, "{asked:?}");
}

#[tokio::test]
async fn an_unknown_session_and_a_file_outside_the_diff_are_404() {
    let ctx = build_ctx(setup_repo(), LspConfigToml::default());
    let (status, body) = marks(&ctx, 9999, "caller.go").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    assert_eq!(body["code"], "session_not_found", "{body:?}");

    let id = open_session(&ctx).await;
    // `go.mod` is in the repository, not in the diff. The cache keeps no
    // trace of the miss: the same answer again.
    for _ in 0..2 {
        let (status, body) = marks(&ctx, id, "go.mod").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
        assert_eq!(body["code"], "file_not_in_diff", "{body:?}");
    }
}

#[tokio::test]
async fn a_language_with_no_rule_for_calls_is_unavailable() {
    let ctx = build_ctx(setup_repo(), LspConfigToml::default());
    let id = open_session(&ctx).await;
    for _ in 0..2 {
        let (status, body) = marks(&ctx, id, "notes.txt").await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["state"], "unavailable", "{body:?}");
        assert_eq!(body["reason"], "no_language", "{body:?}");
        assert_eq!(body["marks"], json!([]));
        assert_eq!(body["head_sha"].as_str().map(str::len), Some(40));
    }
}

#[tokio::test]
async fn a_disabled_language_server_is_unavailable_and_is_not_started() {
    let lsp = LspConfigToml {
        enabled: false,
        ..LspConfigToml::default()
    };
    let ctx = build_ctx(setup_repo(), lsp);
    let id = open_session(&ctx).await;
    let (status, body) = marks(&ctx, id, "caller.go").await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "unavailable", "{body:?}");
    assert_eq!(body["reason"], "disabled", "{body:?}");

    let mut lsp = LspConfigToml::default();
    lsp.servers.go.enabled = false;
    let ctx = build_ctx(setup_repo(), lsp);
    let id = open_session(&ctx).await;
    let (_, body) = marks(&ctx, id, "caller.go").await;
    assert_eq!(body["state"], "unavailable", "{body:?}");
}

#[tokio::test]
async fn marks_go_pending_then_ready_follow_viewed_at_once_and_go_with_the_head() {
    if !gopls_and_go_available() {
        return;
    }
    let ctx = build_ctx(setup_repo(), LspConfigToml::default());
    let id = open_session(&ctx).await;

    // The first answer is `pending`; the work runs in the background.
    let (status, first) = marks(&ctx, id, "caller.go").await;
    assert_eq!(status, StatusCode::OK, "{first:?}");
    assert_eq!(first["state"], "pending", "{first:?}");
    assert_eq!(first["marks"], json!([]));

    let ready = marks_when_settled(&ctx, id, "caller.go").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    // `Added()` (line 4) and `Modified()` (line 5) are dots, `Unchanged()`
    // (line 6, an unchanged declaration in the diff's file) is the ring; not
    // the recursion in `Recur`, not `Caller`'s own name.
    assert_eq!(
        summary(&ready),
        vec![
            (4, 6, 11, "func:Added".into(), "added".into(), false, false),
            (
                5,
                6,
                14,
                "func:Modified".into(),
                "modified".into(),
                false,
                false
            ),
            (6, 6, 15, "func:Unchanged".into(), "".into(), false, false),
        ],
        "{ready:?}"
    );
    assert_eq!(
        kinds(&ready),
        vec!["changed", "changed", "unchanged"],
        "{ready:?}"
    );
    assert_eq!(ready["marks"][0]["target"]["path"], "lib.go");
    assert_eq!(ready["marks"][0]["target"]["name"], "Added");

    // Viewed shows at once (no `pending` in between: nothing is resolved again).
    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{id}/state/lib.go"),
        Some(json!({ "viewed": true, "decl": "func:Added" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    let (_, viewed) = marks(&ctx, id, "caller.go").await;
    assert_eq!(viewed["state"], "ready", "{viewed:?}");
    let rows = summary(&viewed);
    assert_eq!(rows[0].3, "func:Added");
    assert!(rows[0].5, "Added is Viewed: {viewed:?}");
    assert!(!rows[1].5);

    // Change `Added` again after viewing it, and add a call, on a new head.
    // The old cache is dropped (`pending` again), and the new answer has
    // `changed_since_viewed` for `Added` (no longer `viewed`).
    let d = ctx.repo_dir.path();
    run(d, &["checkout", "-q", "feature"]);
    write_file(d, "lib.go", &LIB_FEATURE.replace("return 3", "return 33"));
    write_file(
        d,
        "caller.go",
        &CALLER.replace("\treturn a + b + c", "\tAdded()\n\treturn a + b + c"),
    );
    commit_all(d, "feature v2");
    run(d, &["checkout", "-q", "main"]);
    let (status, _) = send(
        &ctx.router,
        "POST",
        &format!("/api/sessions/{id}/refresh"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (_, after) = marks(&ctx, id, "caller.go").await;
    assert_eq!(after["state"], "pending", "{after:?}");
    assert_ne!(after["head_sha"], ready["head_sha"]);
    let after = marks_when_settled(&ctx, id, "caller.go").await;
    assert_eq!(after["state"], "ready", "{after:?}");
    let rows = summary(&after);
    // The two dots on `Added`, `Modified`, and the `Unchanged()` ring.
    assert_eq!(rows.len(), 4, "{after:?}");
    let added: Vec<_> = rows.iter().filter(|r| r.3 == "func:Added").collect();
    assert_eq!(added.len(), 2);
    assert!(added.iter().all(|r| r.6), "changed since viewed: {after:?}");
    // The new call is on the line the new row says (line 7: the inserted one).
    assert!(rows.iter().any(|r| r.0 == 7 && r.3 == "func:Added"));
}

/// The language server reads the worktree, so a file edited there by hand
/// (not the head's bytes) gets no marks rather than marks at the wrong places.
#[tokio::test]
async fn a_worktree_file_that_differs_from_the_head_is_unavailable() {
    if !gopls_and_go_available() {
        return;
    }
    let ctx = build_ctx(setup_repo(), LspConfigToml::default());
    let id = open_session(&ctx).await;
    let (_, session) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    let worktree = session["worktree_path"].as_str().expect("worktree_path");
    let file = std::path::Path::new(worktree).join("caller.go");
    let edited = format!("// edited by hand\n{CALLER}");
    std::fs::write(&file, edited).expect("edit the worktree file");

    let (_, first) = marks(&ctx, id, "caller.go").await;
    assert_eq!(first["state"], "pending", "{first:?}");
    let settled = marks_when_settled(&ctx, id, "caller.go").await;
    assert_eq!(settled["state"], "unavailable", "{settled:?}");
    assert_eq!(settled["reason"], "worktree_differs", "{settled:?}");
    assert_eq!(settled["marks"], json!([]));
}

/// A call on a `Modified` row (the changed line of an existing function) is
/// marked; a call to a declaration in a file outside the diff is a ring (`outside`).
#[tokio::test]
async fn a_modified_row_is_marked_and_a_callee_outside_the_diff_is_a_ring() {
    if !gopls_and_go_available() {
        return;
    }
    let ctx = build_ctx(setup_repo(), LspConfigToml::default());
    let id = open_session(&ctx).await;
    let ready = marks_when_settled(&ctx, id, "old.go").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    // `return Outside() + Added()`: `Outside` is in no changed file (`outside`,
    // nothing read), `Added` is the dot.
    assert_eq!(
        summary(&ready),
        vec![
            (4, 8, 15, "func:Outside".into(), "".into(), false, false),
            (4, 20, 25, "func:Added".into(), "added".into(), false, false),
        ],
        "{ready:?}"
    );
    assert_eq!(kinds(&ready), vec!["outside", "changed"], "{ready:?}");
}

const SHAPE: &str = "package fixture\n\ntype Shape interface {\n\tArea() int\n}\n";
const CIRCLE_BASE: &str =
    "package fixture\n\ntype Circle struct{}\n\nfunc (Circle) Area() int {\n\treturn 1\n}\n";
const SQUARE: &str =
    "package fixture\n\ntype Square struct{}\n\nfunc (Square) Area() int {\n\treturn 2\n}\n";
const USE: &str = "package fixture\n\nfunc Use(s Shape) int {\n\treturn s.Area()\n}\n";

/// main: the interface `Shape` (`shape.go`) with two implementations
/// (`circle.go`, `square.go`). feature: only `Circle.Area`'s body changed, and
/// `use.go` (new) calls `Area` through a `Shape`.
fn setup_interface_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "go.mod", "module example.com/fixture\n\ngo 1.21\n");
    write_file(d, "shape.go", SHAPE);
    write_file(d, "circle.go", CIRCLE_BASE);
    write_file(d, "square.go", SQUARE);
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(
        d,
        "circle.go",
        &CIRCLE_BASE.replace("return 1", "return 11"),
    );
    write_file(d, "use.go", USE);
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);
    dir
}

/// A call through an interface is one mark on the interface's member (whose
/// file is not in the diff) summing up the implementations in the diff
/// (design.md §72, Issue #1283): Viewed on the changed implementation shows at
/// once.
#[tokio::test]
async fn a_call_through_an_interface_sums_up_the_implementations() {
    if !gopls_and_go_available() {
        return;
    }
    let ctx = build_ctx(setup_interface_repo(), LspConfigToml::default());
    let id = open_session(&ctx).await;
    let ready = marks_when_settled(&ctx, id, "use.go").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    let marks_json = ready["marks"].as_array().expect("marks");
    assert_eq!(marks_json.len(), 1, "{ready:?}");
    let mark = &marks_json[0];
    assert_eq!(
        (mark["line"].as_u64(), mark["start"].as_u64()),
        (Some(4), Some(10))
    );
    assert_eq!(mark["target"]["path"], "shape.go", "{ready:?}");
    assert_eq!(mark["target"]["name"], "Area", "{ready:?}");
    assert_eq!(mark["status"], "modified");
    assert_eq!(mark["viewed"], false);
    assert_eq!(
        mark["implementations"],
        json!({ "changed": 1, "not_viewed": 1, "changed_since_viewed": 0 }),
        "{ready:?}"
    );

    let (status, resp) = send(
        &ctx.router,
        "PUT",
        &format!("/api/sessions/{id}/state/circle.go"),
        Some(json!({ "viewed": true, "decl": "method:Circle.Area" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resp:?}");
    let (_, viewed) = marks(&ctx, id, "use.go").await;
    assert_eq!(viewed["state"], "ready", "{viewed:?}");
    assert_eq!(viewed["marks"][0]["viewed"], true, "{viewed:?}");
    assert_eq!(
        viewed["marks"][0]["implementations"],
        json!({ "changed": 1, "not_viewed": 0, "changed_since_viewed": 0 }),
        "{viewed:?}"
    );
}

/// Implementations found but none in the diff: the `unchanged` mark (all
/// counts zero), even though the interface's own declaration changed
/// (design.md §72, Issues #1283 and #1367).
#[tokio::test]
async fn a_changed_interface_with_no_changed_implementation_is_unchanged() {
    if !gopls_and_go_available() {
        return;
    }
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "go.mod", "module example.com/fixture\n\ngo 1.21\n");
    write_file(d, "shape.go", SHAPE);
    write_file(d, "circle.go", CIRCLE_BASE);
    write_file(d, "square.go", SQUARE);
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(
        d,
        "shape.go",
        &SHAPE.replace("\tArea() int", "\t// Area measures.\n\tArea() int"),
    );
    write_file(d, "use.go", USE);
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);
    let ctx = build_ctx(dir, LspConfigToml::default());
    let id = open_session(&ctx).await;
    let ready = marks_when_settled(&ctx, id, "use.go").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    assert_eq!(kinds(&ready), vec!["unchanged"], "{ready:?}");
    assert_eq!(
        ready["marks"][0]["implementations"],
        json!({ "changed": 0, "not_viewed": 0, "changed_since_viewed": 0 }),
        "{ready:?}"
    );
}

/// While the repository's setup script runs, nothing is started: `pending`
/// every time, and no language server comes up.
#[tokio::test]
async fn while_the_setup_script_runs_the_answer_is_pending_and_nothing_starts() {
    let ctx = build_ctx(setup_repo(), LspConfigToml::default());
    let (status, repo) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().expect("utf8") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{repo:?}");
    let (status, body) = send(
        &ctx.router,
        "PATCH",
        &format!("/api/repos/{}", repo["id"]),
        Some(json!({ "setup_script": "sleep 20" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let id = open_session_registered(&ctx, &repo, "feature").await;
    for _ in 0..3 {
        let (status, body) = marks(&ctx, id, "caller.go").await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["state"], "pending", "{body:?}");
        assert_eq!(body["progress"], json!({"phase": "preparing"}), "{body:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (_, status) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{id}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(status["languages"]["go"]["state"], "off", "{status:?}");
}

/// A worktree file that is gone (the head has it) is not the head's file
/// either: `worktree_differs`, not a give-up.
#[tokio::test]
async fn a_worktree_file_that_is_gone_is_unavailable_as_differing() {
    if !gopls_and_go_available() {
        return;
    }
    let ctx = build_ctx(setup_repo(), LspConfigToml::default());
    let id = open_session(&ctx).await;
    let (_, session) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    let worktree = session["worktree_path"].as_str().expect("worktree_path");
    std::fs::remove_file(std::path::Path::new(worktree).join("caller.go")).expect("remove");
    let (_, first) = marks(&ctx, id, "caller.go").await;
    assert_eq!(first["state"], "pending", "{first:?}");
    let settled = marks_when_settled(&ctx, id, "caller.go").await;
    assert_eq!(settled["state"], "unavailable", "{settled:?}");
    assert_eq!(settled["reason"], "worktree_differs", "{settled:?}");
}

/// A declaration in a file the head's tree does not have (here an ignored
/// file in the worktree, like a dependency under `.venv` or `node_modules`)
/// gets no ring: `outside` is for the repository's own files (design.md §72).
#[tokio::test]
async fn a_declaration_in_an_ignored_file_gets_no_ring() {
    if !gopls_and_go_available() {
        return;
    }
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "go.mod", "module example.com/fixture\n\ngo 1.21\n");
    write_file(d, ".gitignore", "vendored.go\n");
    write_file(d, "outside.go", OUTSIDE);
    write_file(
        d,
        "old.go",
        "package fixture\n\nfunc Old() int {\n\treturn Outside() + Vendored() + 1\n}\n",
    );
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(
        d,
        "old.go",
        "package fixture\n\nfunc Old() int {\n\treturn Outside() + Vendored() + 2\n}\n",
    );
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);
    let ctx = build_ctx(dir, LspConfigToml::default());
    let id = open_session(&ctx).await;
    let (_, session) = send(&ctx.router, "GET", &format!("/api/sessions/{id}"), None).await;
    let worktree = session["worktree_path"].as_str().expect("worktree_path");
    std::fs::write(
        std::path::Path::new(worktree).join("vendored.go"),
        "package fixture\n\nfunc Vendored() int {\n\treturn 5\n}\n",
    )
    .expect("write the ignored file");
    let ready = marks_when_settled(&ctx, id, "old.go").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    let keys: Vec<&str> = ready["marks"]
        .as_array()
        .expect("marks")
        .iter()
        .map(|m| m["target"]["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, vec!["func:Outside"], "{ready:?}");
    assert_eq!(kinds(&ready), vec!["outside"], "{ready:?}");
}

/// A language server that cannot start ends as `unavailable` (after the work
/// gave up the same file three times in a row, or the server went `failed`).
#[tokio::test]
async fn a_language_server_that_cannot_start_ends_unavailable() {
    let mut lsp = LspConfigToml::default();
    lsp.servers.go.command = "/nonexistent/serpiff-test-gopls".to_string();
    lsp.servers.go.args = Vec::new();
    let ctx = build_ctx(setup_repo(), lsp);
    let id = open_session(&ctx).await;
    let settled = marks_when_settled(&ctx, id, "caller.go").await;
    assert_eq!(settled["state"], "unavailable", "{settled:?}");
    assert!(
        matches!(settled["reason"].as_str(), Some("failed" | "gave_up")),
        "{settled:?}"
    );
    assert_eq!(settled["marks"], json!([]));
}

/// The work never evicts another session's language server: with the
/// language's only place taken by session A (a hover made its server), B's
/// file is `unavailable`, and A's is unharmed.
#[tokio::test]
async fn without_room_the_work_does_not_evict_and_answers_unavailable() {
    if !gopls_and_go_available() {
        return;
    }
    let mut lsp = LspConfigToml::default();
    lsp.servers.go.max_servers = 1;
    let ctx = build_ctx(setup_repo(), lsp);
    let (status, repo) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().expect("utf8") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{repo:?}");
    let a = open_session_registered(&ctx, &repo, "feature").await;
    let b = open_session_registered(&ctx, &repo, "feature2").await;
    // A's hover makes A's server (the answer itself does not matter).
    let _ = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{a}/lsp/hover?path=caller.go&line=4&character=6"),
        None,
    )
    .await;
    for _ in 0..2 {
        let (status, body) = marks(&ctx, b, "caller.go").await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["state"], "unavailable", "{body:?}");
        assert_eq!(body["reason"], "no_room", "{body:?}");
    }
    let ready = marks_when_settled(&ctx, a, "caller.go").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    assert_eq!(ready["marks"].as_array().map(Vec::len), Some(3));
    // Still no entry for B: it was never asked to evict.
    let (_, status) = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{b}/lsp/status"),
        None,
    )
    .await;
    assert_eq!(status["languages"]["go"]["state"], "off", "{status:?}");
}

/// What was found stays answered when the server is gone: another session's
/// hover evicts A's language server (one place only), and A's cached marks are
/// still served (the room for a server matters only to starting new work).
#[tokio::test]
async fn cached_marks_are_served_after_the_server_was_evicted() {
    if !gopls_and_go_available() {
        return;
    }
    let mut lsp = LspConfigToml::default();
    lsp.servers.go.max_servers = 1;
    let ctx = build_ctx(setup_repo(), lsp);
    let (status, repo) = send(
        &ctx.router,
        "POST",
        "/api/repos",
        Some(json!({ "path": ctx.repo_dir.path().to_str().expect("utf8") })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{repo:?}");
    let a = open_session_registered(&ctx, &repo, "feature").await;
    let b = open_session_registered(&ctx, &repo, "feature2").await;
    let ready = marks_when_settled(&ctx, a, "caller.go").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    // B's hover takes the only place, evicting A's server.
    let _ = send(
        &ctx.router,
        "GET",
        &format!("/api/sessions/{b}/lsp/hover?path=caller.go&line=4&character=6"),
        None,
    )
    .await;
    let (status, again) = marks(&ctx, a, "caller.go").await;
    assert_eq!(status, StatusCode::OK, "{again:?}");
    assert_eq!(again["state"], "ready", "{again:?}");
    assert_eq!(again["marks"], ready["marks"]);
    // A file not found yet cannot be started without a place.
    let (_, other) = marks(&ctx, a, "old.go").await;
    assert_eq!(other["state"], "unavailable", "{other:?}");
}

#[cfg(unix)]
const CPP_HPP: &str = "#pragma once\nint modified(int x);\n";
#[cfg(unix)]
const CPP_LIB_BASE: &str = "#include \"lib.hpp\"\nint modified(int x) {\n    return x + 1;\n}\n";
#[cfg(unix)]
const CPP_LIB_FEATURE: &str = "#include \"lib.hpp\"\nint modified(int x) {\n    return x + 2;\n}\n";
#[cfg(unix)]
const CPP_CALLER_BASE: &str = "#include \"lib.hpp\"\nint other() { return 0; }\n";
#[cfg(unix)]
const CPP_CALLER_FEATURE: &str =
    "#include \"lib.hpp\"\nint other() { return 0; }\nint caller() {\n    return modified(1);\n}\n";

/// main: `lib.hpp` (the declaration), `lib.cpp` (the body), `caller.cpp`.
/// feature: only `lib.cpp`'s body changes, and `caller.cpp` gains a call of
/// `modified` (so the header's declaration is outside the diff and the
/// definition is the only changed unit). A `compile_commands.json` that is not
/// in the repository (the work finds it in the original repository and rewrites
/// its paths) lists `caller.cpp` only, as in the index without the source.
#[cfg(unix)]
fn setup_cpp_repo() -> TempDir {
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "lib.hpp", CPP_HPP);
    write_file(d, "lib.cpp", CPP_LIB_BASE);
    write_file(d, "caller.cpp", CPP_CALLER_BASE);
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    write_file(d, "lib.cpp", CPP_LIB_FEATURE);
    write_file(d, "caller.cpp", CPP_CALLER_FEATURE);
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);
    let root = d.canonicalize().expect("canonicalize");
    let entries = json!([{
        "directory": root.to_string_lossy(),
        "arguments": ["clang++", "-c", root.join("caller.cpp").to_string_lossy()],
        "file": root.join("caller.cpp").to_string_lossy(),
    }]);
    write_file(d, "compile_commands.json", &entries.to_string());
    dir
}

/// A clangd (python3) with an index that ends 0.2s after the first `didOpen`.
/// `definition` answers `lib.hpp`'s declaration until `lib.cpp` has had a
/// `didOpen` and then a `documentSymbol` answered, and `lib.cpp`'s definition
/// after. With `die_marker`, the first `documentSymbol` of `lib.cpp` creates
/// that file and kills the process instead of answering (later ones answer).
/// Every request and `didOpen` adds a line to `log`.
#[cfg(unix)]
fn write_fake_clangd(path: &Path, log: &Path, die_marker: Option<&Path>) {
    use std::os::unix::fs::PermissionsExt;
    let die = die_marker.map_or(String::new(), |p| p.display().to_string());
    let script = format!(
        r#"#!/usr/bin/env python3
import sys, json, os, threading, time

LOG = "{log}"
DIE = "{die}"

def read_message():
    headers = {{}}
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

lock = threading.Lock()

def write_message(obj):
    body = json.dumps(obj).encode()
    with lock:
        sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
        sys.stdout.buffer.flush()

def note(text):
    with open(LOG, "a") as f:
        f.write(text + "\n")

def index():
    time.sleep(0.05)
    write_message({{"jsonrpc": "2.0", "id": 900, "method": "window/workDoneProgress/create", "params": {{"token": "backgroundIndexProgress"}}}})
    write_message({{"jsonrpc": "2.0", "method": "$/progress", "params": {{"token": "backgroundIndexProgress", "value": {{"kind": "begin", "title": "indexing", "percentage": 0}}}}}})
    time.sleep(0.2)
    write_message({{"jsonrpc": "2.0", "method": "$/progress", "params": {{"token": "backgroundIndexProgress", "value": {{"kind": "end"}}}}}})

def rng(line, c0, c1):
    return {{"start": {{"line": line, "character": c0}}, "end": {{"line": line, "character": c1}}}}

started = False
opened_lib = False
settled_lib = False
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "textDocument/didOpen":
        uri = msg["params"]["textDocument"]["uri"]
        note("didOpen " + uri.rsplit("/", 1)[1])
        if uri.endswith("/lib.cpp"):
            opened_lib = True
        if not started:
            started = True
            threading.Thread(target=index, daemon=True).start()
    elif method == "textDocument/documentSymbol":
        uri = msg["params"]["textDocument"]["uri"]
        note("documentSymbol " + uri.rsplit("/", 1)[1])
        if uri.endswith("/lib.cpp") and DIE and not os.path.exists(DIE):
            open(DIE, "w").close()
            os._exit(1)
        if uri.endswith("/lib.cpp") and opened_lib:
            settled_lib = True
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": []}})
    elif method == "textDocument/definition":
        uri = msg["params"]["textDocument"]["uri"]
        note("definition " + uri.rsplit("/", 1)[1])
        target = "lib.cpp" if settled_lib else "lib.hpp"
        dir_uri = uri.rsplit("/", 1)[0]
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": [
            {{"uri": dir_uri + "/" + target, "range": rng(1, 4, 12)}}
        ]}})
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#,
        log = log.display(),
        die = die,
    );
    std::fs::write(path, script).expect("write fake clangd");
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
}

/// A context whose C++ server is [`write_fake_clangd`]'s; `None` when
/// `python3` cannot run.
#[cfg(unix)]
async fn fake_clangd_ctx(
    die_marker: Option<&Path>,
) -> Option<(Ctx, TempDir, i64, std::path::PathBuf)> {
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
    {
        eprintln!("skipping: python3 not runnable");
        return None;
    }
    let scripts = TempDir::new().expect("scripts tempdir");
    let script = scripts.path().join("fake-clangd.py");
    let log = scripts.path().join("requests.log");
    write_fake_clangd(&script, &log, die_marker);
    let mut lsp = LspConfigToml::default();
    lsp.servers.cpp.command = script.to_string_lossy().into_owned();
    lsp.servers.cpp.args = Vec::new();
    let ctx = build_ctx(setup_cpp_repo(), lsp);
    let id = open_session(&ctx).await;
    let (status, _) = send_trust(&ctx, id).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    Some((ctx, scripts, id, log))
}

/// Issue #1302, design.md §72 "ヘッダーを指す答えの聞き直し": the first
/// `definition` answers the header's declaration; `lib.cpp` (in the diff, with
/// a modified `modified`) is opened and settled, and the same position asked
/// again answers its definition, so the call is marked with that unit.
#[cfg(unix)]
#[tokio::test]
async fn a_call_answered_with_the_header_is_asked_again_after_the_source_is_opened() {
    let Some((ctx, _scripts, id, log)) = fake_clangd_ctx(None).await else {
        return;
    };
    let ready = marks_when_settled(&ctx, id, "caller.cpp").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    let marks = ready["marks"].as_array().expect("marks");
    assert_eq!(marks.len(), 1, "{ready:?}");
    assert_eq!(marks[0]["target"]["path"], "lib.cpp", "{ready:?}");
    assert_eq!(marks[0]["status"], "modified", "{ready:?}");
    assert_eq!(
        (marks[0]["line"].as_u64(), marks[0]["start"].as_u64()),
        (Some(4), Some(11))
    );
    let asked: Vec<String> = std::fs::read_to_string(&log)
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect();
    let at = |what: &str| asked.iter().position(|line| line == what);
    let first = at("definition caller.cpp").expect("definition");
    let open = at("didOpen lib.cpp").expect("didOpen lib.cpp");
    let symbols = at("documentSymbol lib.cpp").expect("documentSymbol lib.cpp");
    assert!(first < open && open < symbols, "{asked:?}");
    assert_eq!(
        asked
            .iter()
            .filter(|line| *line == "definition caller.cpp")
            .count(),
        2,
        "{asked:?}"
    );
}

/// The language server dies while the source is being settled: no `ready` that
/// keeps the header's answer is shown (the work gives up, nothing is cached),
/// and the next request, on the restarted server, opens the source again and
/// marks the call.
#[cfg(unix)]
#[tokio::test]
async fn a_server_dying_while_the_source_is_settled_leaves_no_ready_header_answer() {
    let marker_dir = TempDir::new().expect("marker tempdir");
    let marker = marker_dir.path().join("died");
    let Some((ctx, _scripts, id, log)) = fake_clangd_ctx(Some(&marker)).await else {
        return;
    };
    let deadline = Instant::now() + Duration::from_secs(120);
    let last = loop {
        let (status, body) = marks(&ctx, id, "caller.cpp").await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        if body["state"] == "ready" {
            break body;
        }
        assert_ne!(body["state"], "unavailable", "{body:?}");
        assert!(Instant::now() < deadline, "still pending: {body:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    assert!(marker.exists(), "the server never died");
    let marks = last["marks"].as_array().expect("marks");
    assert_eq!(marks.len(), 1, "a ready without the mark: {last:?}");
    assert_eq!(marks[0]["target"]["path"], "lib.cpp", "{last:?}");
    let asked = std::fs::read_to_string(&log).unwrap_or_default();
    assert!(asked.contains("didOpen lib.cpp"), "{asked:?}");
}

/// The trust gate at the door (§72): an untrusted session's Rust file is
/// `unavailable` — no language server is started and nothing is cached — and
/// once the session is trusted the same request is no longer `unavailable`
/// (it is `pending`: the work starts). Rust is the first language that reads
/// calls and requires trust.
#[cfg(unix)]
#[tokio::test]
async fn an_untrusted_session_s_rust_file_is_unavailable_starts_nothing_and_is_not_cached() {
    use serpiff_core::store::{NewRepo, NewSession, SessionKind, WorktreeMode};
    use std::os::unix::fs::PermissionsExt;

    // A pull request session is untrusted until trusted; no token means the
    // author check cannot succeed, so it stays untrusted.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (dir, git_repo) = init_repo();
    write_file(dir.path(), "README.md", "hello\n");
    commit_all(dir.path(), "base");
    let merge_base_sha = git_repo.rev_parse("HEAD").expect("base sha");
    write_file(dir.path(), "main.rs", "fn main() {}\n");
    commit_all(dir.path(), "add main.rs");
    let head_sha = git_repo.rev_parse("HEAD").expect("head sha");

    let store = Store::open_in_memory().expect("open in-memory store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");
    let session_id = store
        .insert_session(&NewSession {
            repo_id,
            kind: SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha,
            merge_base_sha,
            worktree_path: dir.path().to_path_buf(),
            worktree_mode: WorktreeMode::Managed,
        })
        .expect("insert session");

    // rust-analyzer is a script that leaves a marker file if it is ever run,
    // then stays up without answering until its stdin closes: trusting starts
    // it in the background, and a server that exited at once could turn
    // `Failed` (`unavailable`) before the last request below.
    let marker_dir = TempDir::new().expect("marker tempdir");
    let marker = marker_dir.path().join("rust-analyzer.marker");
    let script = marker_dir.path().join("rust-analyzer.sh");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\ntouch '{}'\nexec cat >/dev/null\n",
            marker.display()
        ),
    )
    .expect("write script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let mut lsp = LspConfigToml::default();
    lsp.servers.rust.command = script.to_string_lossy().into_owned();
    lsp.servers.rust.args = Vec::new();
    let ctx = build_ctx_with_store(dir, lsp, store, TokenSource::Env);
    let id = session_id.0;

    // Twice: an untrusted answer is not cached, and starts nothing.
    for _ in 0..2 {
        let (status, body) = marks(&ctx, id, "main.rs").await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["state"], "unavailable", "{body:?}");
        assert_eq!(body["reason"], "untrusted", "{body:?}");
        assert_eq!(body["marks"], json!([]));
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !marker.exists(),
        "rust-analyzer must never have been executed for an untrusted session"
    );

    // Trusted: the same request is no longer `unavailable`.
    let (status, _) = send_trust(&ctx, id).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, body) = marks(&ctx, id, "main.rs").await;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(body["state"], "pending", "{body:?}");
}

#[cfg(unix)]
async fn send_trust(ctx: &Ctx, id: i64) -> (StatusCode, ()) {
    let request = Request::builder()
        .method("POST")
        .uri(format!("/api/sessions/{id}/lsp/trust"))
        .header("x-serpiff-trust", "1")
        .body(Body::empty())
        .expect("request");
    let response = ctx
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("call router");
    (response.status(), ())
}

/// A TypeScript server whose `initialize` waits for the file `{init}`, and
/// every `definition` after the first for `{release}`.
#[cfg(unix)]
const QUEUE_FAKE: &str = r#"#!/usr/bin/env python3
import sys, os, json, time

INIT = "{init}"
RELEASE = "{release}"

open("{starts}", "a").write("start\n")

def wait_for(path):
    for _ in range(2400):
        if os.path.exists(path):
            return
        time.sleep(0.025)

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

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

seen = 0
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        wait_for(INIT)
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
    elif method == "textDocument/definition":
        seen += 1
        # The first answer comes at once, the rest when released.
        if seen > 1:
            wait_for(RELEASE)
        uri = msg["params"]["textDocument"]["uri"]
        rng = {"start": {"line": 0, "character": 16}, "end": {"line": 0, "character": 22}}
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": [{"uri": uri, "range": rng}]})
    elif method == "shutdown":
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#;

/// Asks `uri` until `done` says so.
#[cfg(unix)]
async fn get_until(ctx: &Ctx, uri: &str, done: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let (status, body) = send(&ctx.router, "GET", uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        if done(&body) {
            return body;
        }
        assert!(Instant::now() < deadline, "{uri}: {body:?}");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[cfg(unix)]
struct QueueCtx {
    ctx: Ctx,
    manager: Arc<LspManager>,
    shutdown: CancellationToken,
    id: i64,
    scripts: TempDir,
    init: std::path::PathBuf,
    release: std::path::PathBuf,
}

/// Three TypeScript files with two calls each (and one with none), served by
/// [`QUEUE_FAKE`], which does `hold` before every `definition` but the first.
/// Every start of the fake adds a line to `starts` in `scripts`. `None` when
/// `python3` cannot run.
#[cfg(unix)]
async fn queue_ctx(hold: &str) -> Option<QueueCtx> {
    use std::os::unix::fs::PermissionsExt;
    if !std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|output| output.status.success())
    {
        eprintln!("skipping: python3 not runnable");
        return None;
    }
    let (dir, _repo) = init_repo();
    let d = dir.path();
    write_file(d, "base.txt", "base\n");
    commit_all(d, "init");
    run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
    run(d, &["checkout", "-q", "-b", "feature"]);
    let source = "export function target() {\n  return 1;\n}\n\n\
        export function caller() {\n  target();\n  return target();\n}\n";
    for name in ["one.ts", "two.ts", "three.ts"] {
        write_file(d, name, source);
    }
    write_file(d, "nocalls.ts", "export const x = 1;\n");
    commit_all(d, "feature work");
    run(d, &["checkout", "-q", "main"]);

    let scripts = TempDir::new().expect("scripts tempdir");
    let init = scripts.path().join("init");
    let release = scripts.path().join("release");
    let script = scripts.path().join("fake-tsc.py");
    let text = QUEUE_FAKE
        .replace("wait_for(RELEASE)\n", &format!("{hold}\n"))
        .replace("{init}", &init.display().to_string())
        .replace("{release}", &release.display().to_string())
        .replace(
            "{starts}",
            &scripts.path().join("starts").display().to_string(),
        );
    std::fs::write(&script, text).expect("write fake lsp");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let mut lsp = LspConfigToml::default();
    lsp.servers.typescript.command = script.to_string_lossy().into_owned();
    lsp.servers.typescript.args = Vec::new();
    let store = Store::open_in_memory().expect("open in-memory store");
    let (ctx, manager, shutdown) = build_ctx_parts(dir, lsp, store, TokenSource::Gh);
    manager.set_request_timeout(Duration::from_secs(60));
    let id = open_session(&ctx).await;
    Some(QueueCtx {
        ctx,
        manager,
        shutdown,
        id,
        scripts,
        init,
        release,
    })
}

/// The running and waiting TypeScript files of an `lsp/status` answer.
#[cfg(unix)]
fn queued(status: &Value) -> (usize, usize) {
    let queue = &status["languages"]["typescript"]["call_marks"];
    (
        queue["running"].as_array().map_or(0, Vec::len),
        queue["waiting"].as_array().map_or(0, Vec::len),
    )
}

/// Lets the server start and puts the three files in the queue: two run and
/// `three.ts` waits.
#[cfg(unix)]
async fn fill_the_queue(queue: &QueueCtx) {
    let status_uri = format!("/api/sessions/{}/lsp/status", queue.id);
    std::fs::write(&queue.init, "").expect("let initialize answer");
    for (i, path) in ["one.ts", "two.ts", "three.ts"].iter().enumerate() {
        let (status, body) = marks(&queue.ctx, queue.id, path).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        get_until(&queue.ctx, &status_uri, |body| {
            let (running, waiting) = queued(body);
            running + waiting == i + 1
        })
        .await;
    }
    get_until(&queue.ctx, &status_uri, |body| {
        body["languages"]["typescript"]["state"] == "ready" && queued(body) == (2, 1)
    })
    .await;
}

/// Deleting a session with a file waiting its turn starts no language server
/// again (design.md §72 "キャッシュの形" "捨てる所").
#[cfg(unix)]
#[tokio::test]
async fn deleting_a_session_with_a_waiting_file_leaves_no_server() {
    // Answers slowly (not held): the server can still answer `shutdown`.
    let Some(queue) = queue_ctx("time.sleep(1)").await else {
        return;
    };
    fill_the_queue(&queue).await;
    let starts = || {
        std::fs::read_to_string(queue.scripts.path().join("starts"))
            .expect("starts")
            .lines()
            .count()
    };
    assert_eq!(starts(), 1);

    let (status, body) = send(
        &queue.ctx.router,
        "DELETE",
        &format!("/api/sessions/{}", queue.id),
        None,
    )
    .await;
    assert!(status.is_success(), "{status}: {body:?}");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(starts(), 1);
    assert_eq!(
        queue.manager.state(
            serpiff_core::store::SessionId(queue.id),
            serpiff_core::lsp::LspScope::Head,
            serpiff_core::lsp::LspLanguage::TypeScript,
        ),
        serpiff_core::lsp::LspState::Off
    );
}

/// A file whose worktree copy changed while it waited is not resolved against
/// it (design.md §72 "ファイル単位の順番待ち").
#[cfg(unix)]
#[tokio::test]
async fn a_file_changed_while_it_waited_is_unavailable_as_differing() {
    let Some(queue) = queue_ctx("wait_for(RELEASE)").await else {
        return;
    };
    fill_the_queue(&queue).await;
    let (_, session) = send(
        &queue.ctx.router,
        "GET",
        &format!("/api/sessions/{}", queue.id),
        None,
    )
    .await;
    let worktree = session["worktree_path"].as_str().expect("worktree_path");
    std::fs::write(
        Path::new(worktree).join("three.ts"),
        "export const changed = 1;\n",
    )
    .expect("change the waiting file");
    std::fs::write(&queue.release, "").expect("release the answers");
    let body = marks_when_settled(&queue.ctx, queue.id, "three.ts").await;
    assert_eq!(body["state"], "unavailable", "{body:?}");
    assert_eq!(body["reason"], "worktree_differs", "{body:?}");
}

/// The app's shutdown wakes a waiting job, which leaves the queue.
#[cfg(unix)]
#[tokio::test]
async fn shutting_down_wakes_a_waiting_file() {
    let Some(queue) = queue_ctx("wait_for(RELEASE)").await else {
        return;
    };
    fill_the_queue(&queue).await;
    queue.shutdown.cancel();
    get_until(
        &queue.ctx,
        &format!("/api/sessions/{}/lsp/status", queue.id),
        |body| queued(body) == (2, 0),
    )
    .await;
    std::fs::write(&queue.release, "").expect("release the answers");
}

/// Two files of one language server are resolved at a time and the third
/// waits; `call-marks` says how far each is, and `lsp/status` lists them
/// (design.md §72 "ファイル単位の順番待ち", Issue #1691).
#[cfg(unix)]
#[tokio::test]
async fn a_third_file_waits_for_its_turn_and_both_apis_say_so() {
    let Some(QueueCtx {
        ctx,
        id,
        scripts: _scripts,
        init,
        release,
        ..
    }) = queue_ctx("wait_for(RELEASE)").await
    else {
        return;
    };

    let status_uri = format!("/api/sessions/{id}/lsp/status");
    let marks_uri = |path: &str| format!("/api/sessions/{id}/call-marks?path={path}");
    let queue = |body: &Value| body["languages"]["typescript"]["call_marks"].clone();
    let listed = |body: &Value| {
        let queue = queue(body);
        queue["running"].as_array().map_or(0, Vec::len)
            + queue["waiting"].as_array().map_or(0, Vec::len)
    };

    // One after the other, so that they join the queue in this order. The
    // server is not ready: `preparing`, wherever the file is in the queue.
    let mut head = String::new();
    for (i, path) in ["one.ts", "two.ts", "three.ts"].iter().enumerate() {
        let (status, body) = marks(&ctx, id, path).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(body["state"], "pending", "{body:?}");
        assert_eq!(body["progress"], json!({"phase": "preparing"}), "{body:?}");
        head = body["head_sha"].as_str().expect("head_sha").to_string();
        get_until(&ctx, &status_uri, |body| listed(body) == i + 1).await;
    }
    let (_, body) = marks(&ctx, id, "three.ts").await;
    assert_eq!(body["progress"], json!({"phase": "preparing"}), "{body:?}");
    // A file with no call does not wait.
    let ready = marks_when_settled(&ctx, id, "nocalls.ts").await;
    assert_eq!(ready["state"], "ready", "{ready:?}");
    assert!(ready.get("progress").is_none(), "{ready:?}");

    std::fs::write(&init, "").expect("let initialize answer");
    // One call of one running file is answered; the rest are held.
    let status = get_until(&ctx, &status_uri, |body| {
        body["languages"]["typescript"]["state"] == "ready"
            && queue(body)["running"]
                .as_array()
                .is_some_and(|running| running.iter().any(|file| file["done"] == 1))
    })
    .await;
    let running = queue(&status)["running"]
        .as_array()
        .expect("running")
        .clone();
    assert_eq!(running.len(), 2, "{status:?}");
    assert_eq!(running[0]["path"], "one.ts", "{status:?}");
    assert_eq!(running[1]["path"], "two.ts", "{status:?}");
    let mut done: Vec<u64> = running.iter().filter_map(|f| f["done"].as_u64()).collect();
    done.sort_unstable();
    assert_eq!(done, [0, 1], "{status:?}");
    assert_eq!(queue(&status)["waiting"], json!(["three.ts"]), "{status:?}");
    assert!(
        status["languages"]["go"].get("call_marks").is_none(),
        "{status:?}"
    );
    let (_, commit) = send(
        &ctx.router,
        "GET",
        &format!("{status_uri}?commit={head}"),
        None,
    )
    .await;
    assert!(
        commit["languages"]["typescript"]
            .as_object()
            .is_some_and(|language| !language.contains_key("call_marks")),
        "{commit:?}"
    );

    let (_, body) = marks(&ctx, id, "three.ts").await;
    assert_eq!(
        body["progress"],
        json!({"phase": "waiting", "position": 1}),
        "{body:?}"
    );
    for (i, path) in ["one.ts", "two.ts"].iter().enumerate() {
        let body = get_until(&ctx, &marks_uri(path), |_| true).await;
        assert_eq!(
            body["progress"],
            json!({"phase": "running", "done": running[i]["done"], "total": 2}),
            "{body:?}"
        );
    }

    std::fs::write(&release, "").expect("release the answers");
    for path in ["one.ts", "two.ts", "three.ts"] {
        let ready = marks_when_settled(&ctx, id, path).await;
        assert_eq!(ready["state"], "ready", "{path}: {ready:?}");
    }
    get_until(&ctx, &status_uri, |body| listed(body) == 0).await;
}
