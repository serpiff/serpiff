//! The embedded terminal (docs/design.md §27, Issue #415): the PTY hub
//! (`serpiff_server::terminal`) with a real `/bin/sh`, and the WebSocket
//! route's checks and lifecycle over a real TCP listener.

#![cfg(unix)]

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use futures_util::{SinkExt, StreamExt};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{NewRepo, SessionId, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};
use serpiff_server::terminal::{Connection, Out, ShellSpec, TerminalHub};

const TIMEOUT: Duration = Duration::from_secs(20);

fn sh_hub() -> Arc<TerminalHub> {
    Arc::new(TerminalHub::with_shell(ShellSpec::new("/bin/sh", &[])))
}

/// Attaches to the session's first shell (`s1`, the one its initial layout
/// has), making the layout when the session has none yet.
async fn attach(
    hub: &TerminalHub,
    session: SessionId,
    cwd: &Path,
) -> Result<serpiff_server::terminal::Connection, serpiff_server::terminal::AttachError> {
    let _ = hub.layout(session).await;
    hub.attach(session, "s1", cwd).await
}

/// Reads from `rx` until the accumulated output contains `needle`.
async fn read_until(rx: &mut Connection, needle: &str) -> String {
    read_until_with(rx, needle, |text| text.contains(needle)).await
}

/// Reads from `rx` until `done` accepts the accumulated output.
async fn read_until_with(rx: &mut Connection, needle: &str, done: impl Fn(&str) -> bool) -> String {
    let mut seen = Vec::new();
    let result = tokio::time::timeout(TIMEOUT, async {
        loop {
            match rx.recv().await {
                Some(Out::Data(bytes)) => {
                    seen.extend(bytes);
                    if done(&String::from_utf8_lossy(
                        &seen[seen.len().saturating_sub(65536)..],
                    )) {
                        return;
                    }
                }
                Some(Out::Replayed) => {}
                Some(other) => panic!("unexpected {other:?} while waiting for {needle:?}"),
                None => panic!("channel closed while waiting for {needle:?}"),
            }
        }
    })
    .await;
    assert!(
        result.is_ok(),
        "timed out waiting for {needle:?}; saw {:?}",
        String::from_utf8_lossy(&seen)
    );
    String::from_utf8_lossy(&seen).into_owned()
}

/// The digits between the first `<marker><digits><marker>` in `text` (what
/// `echo P$$P` prints; the typed command itself shows `P$$P`, which has none).
fn marked_number(text: &str, marker: char) -> Option<u32> {
    let mut rest = text;
    while let Some(i) = rest.find(marker) {
        rest = &rest[i + 1..];
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if !digits.is_empty() && rest[digits.len()..].starts_with(marker) {
            return digits.parse().ok();
        }
    }
    None
}

fn pid_between_p(text: &str) -> u32 {
    marked_number(text, 'P').unwrap_or_else(|| panic!("no P<pid>P in {text:?}"))
}

/// Reads until a `<marker><pid><marker>` shows up for every marker, and
/// returns the pids in the markers' order.
async fn read_marked(rx: &mut Connection, markers: &[char]) -> Vec<u32> {
    let seen = read_until_with(rx, "marked pids", |t| {
        markers.iter().all(|&m| marked_number(t, m).is_some())
    })
    .await;
    markers
        .iter()
        .map(|&m| marked_number(&seen, m).unwrap())
        .collect()
}

async fn read_marked_pid(rx: &mut Connection, marker: char) -> u32 {
    read_marked(rx, &[marker]).await[0]
}

fn process_alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc_kill(pid as i32, 0) == 0 }
}

unsafe extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

async fn wait_until_dead(pid: u32) {
    tokio::time::timeout(TIMEOUT, async {
        while process_alive(pid) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("process {pid} is still alive"));
}

#[tokio::test]
async fn shell_output_reaches_the_connection() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.input(SessionId(1), "s1", conn.id, b"echo $((20+22))\n".to_vec());
    let out = read_until(&mut conn, "\n42").await;
    assert!(out.contains("42"));
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn the_shell_starts_in_the_given_directory_with_the_terminal_environment() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let canonical = cwd.path().canonicalize().unwrap();
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.input(
        SessionId(1),
        "s1",
        conn.id,
        b"echo \"CWD=$(pwd -P) T=$TERM C=$COLORTERM.\"\n".to_vec(),
    );
    let want = format!("CWD={} T=xterm-256color C=truecolor.", canonical.display());
    read_until(&mut conn, &want).await;
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn resize_changes_the_pty_size() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.resize(SessionId(1), "s1", conn.id, 100, 30);
    hub.input(SessionId(1), "s1", conn.id, b"stty size\n".to_vec());
    read_until(&mut conn, "30 100").await;
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn a_new_connection_gets_the_kept_output_and_the_same_shell() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut first = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.input(
        SessionId(1),
        "s1",
        first.id,
        b"echo P$$P; echo $((20+22))\n".to_vec(),
    );
    let seen = read_until(&mut first, "\n42").await;
    let pid = pid_between_p(&seen);
    hub.detach(&first);

    // The shell outlives the connection and the output is replayed first.
    let mut second = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    let replay = read_until(&mut second, "\n42").await;
    assert_eq!(pid_between_p(&replay), pid);
    hub.input(SessionId(1), "s1", second.id, b"echo Q$$Q\n".to_vec());
    assert_eq!(read_marked_pid(&mut second, 'Q').await, pid);
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn replayed_follows_the_kept_output_and_precedes_new_output() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut first = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    // Even with nothing (or only a prompt) to replay, `Replayed` comes once,
    // before anything the shell prints after the attach.
    hub.input(
        SessionId(1),
        "s1",
        first.id,
        b"echo OLD$((20+22))\n".to_vec(),
    );
    let mut replayed = 0;
    let mut seen = String::new();
    tokio::time::timeout(TIMEOUT, async {
        while !seen.contains("OLD42") {
            match first.recv().await.expect("open") {
                Out::Data(bytes) => {
                    assert_eq!(replayed, 1, "output before Replayed");
                    seen.push_str(&String::from_utf8_lossy(&bytes));
                }
                Out::Replayed => replayed += 1,
                other => panic!("{other:?}"),
            }
        }
    })
    .await
    .unwrap();
    hub.detach(&first);

    // The kept output (non-empty now), then `Replayed`, then live output.
    let mut second = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    let mut before = String::new();
    loop {
        match second.recv().await.expect("open") {
            Out::Data(bytes) => before.push_str(&String::from_utf8_lossy(&bytes)),
            Out::Replayed => break,
            other => panic!("{other:?}"),
        }
    }
    assert!(before.contains("OLD42"), "{before:?}");
    hub.input(
        SessionId(1),
        "s1",
        second.id,
        b"echo NEW$((20+22))\n".to_vec(),
    );
    let after = read_until(&mut second, "NEW42").await;
    assert!(
        !after.contains("OLD42"),
        "replayed output repeated: {after:?}"
    );
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn reconnecting_to_an_exited_shell_gets_replay_then_replayed_then_exited() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut first = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.input(
        SessionId(1),
        "s1",
        first.id,
        b"echo OLD$((20+22)); exit 3\n".to_vec(),
    );
    tokio::time::timeout(TIMEOUT, async {
        while !matches!(first.recv().await, Some(Out::Exited { .. })) {}
    })
    .await
    .unwrap();
    hub.detach(&first);

    let mut second = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    let mut order = Vec::new();
    let mut text = String::new();
    while order.last() != Some(&"exited") {
        match tokio::time::timeout(TIMEOUT, second.recv())
            .await
            .unwrap()
            .expect("open")
        {
            Out::Data(bytes) => {
                text.push_str(&String::from_utf8_lossy(&bytes));
                if order.last() != Some(&"data") {
                    order.push("data");
                }
            }
            Out::Replayed => order.push("replayed"),
            Out::Exited { code } => {
                assert_eq!(code, Some(3));
                order.push("exited");
            }
        }
    }
    assert_eq!(order, ["data", "replayed", "exited"]);
    assert!(text.contains("OLD42"), "{text:?}");
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn a_second_connection_replaces_the_first() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut first = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    let mut second = attach(&hub, SessionId(1), cwd.path()).await.unwrap();

    // The old connection's queue ends, and it knows why.
    tokio::time::timeout(TIMEOUT, async { while first.recv().await.is_some() {} })
        .await
        .unwrap();
    assert!(first.was_replaced());

    // Its input is ignored; the new one's is not.
    hub.input(SessionId(1), "s1", first.id, b"echo STALE\n".to_vec());
    hub.input(SessionId(1), "s1", second.id, b"echo $((6*7))\n".to_vec());
    let seen = read_until(&mut second, "\n42").await;
    assert!(!seen.contains("STALE"));
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn an_exited_shell_reports_its_code_and_restarts_on_request() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.input(SessionId(1), "s1", conn.id, b"echo P$$P\n".to_vec());
    let first_pid = read_marked_pid(&mut conn, 'P').await;
    hub.input(SessionId(1), "s1", conn.id, b"exit 3\n".to_vec());
    let code = tokio::time::timeout(TIMEOUT, async {
        loop {
            match conn.recv().await {
                Some(Out::Exited { code }) => return code,
                Some(_) => {}
                None => panic!("closed before the exit"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(code, Some(3));

    // A connection after the exit sees it again; restart starts a new shell.
    let mut late = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    let mut saw_exit = false;
    while let Ok(Some(out)) = tokio::time::timeout(Duration::from_millis(500), late.recv()).await {
        saw_exit |= out == Out::Exited { code: Some(3) };
    }
    assert!(saw_exit);
    hub.restart(SessionId(1), "s1", late.id).await.unwrap();
    hub.input(SessionId(1), "s1", late.id, b"echo Q$$Q\n".to_vec());
    let new_pid = read_marked_pid(&mut late, 'Q').await;
    assert_ne!(new_pid, first_pid);
    hub.stop_session(SessionId(1)).await;
}

#[tokio::test]
async fn stop_session_kills_the_shell_and_its_background_jobs() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    // A background job of an interactive shell gets a process group of its
    // own, which a plain group kill would miss. The child shell prints its pid
    // and `exec`s into `sleep`, so the pid is the sleeper's.
    hub.input(
        SessionId(1),
        "s1",
        conn.id,
        b"sh -c 'echo S$$S; exec sleep 1000' & echo P$$P\n".to_vec(),
    );
    let pids = read_marked(&mut conn, &['P', 'S']).await;
    let (shell_pid, sleep_pid) = (pids[0], pids[1]);
    assert!(process_alive(sleep_pid) && process_alive(shell_pid));

    hub.stop_session(SessionId(1)).await;
    wait_until_dead(shell_pid).await;
    wait_until_dead(sleep_pid).await;
    // The old connection is closed, as a stop and not a replacement.
    tokio::time::timeout(TIMEOUT, async {
        while let Some(out) = conn.recv().await {
            assert!(matches!(out, Out::Data(_) | Out::Replayed), "{out:?}");
        }
    })
    .await
    .unwrap();
    assert!(!conn.was_replaced());

    // A stopped (deleted) session gets no new shell, even from an upgrade that
    // was already under way.
    assert!(attach(&hub, SessionId(1), cwd.path()).await.is_err());
}

#[tokio::test]
async fn nothing_attaches_after_stop_all() {
    // `stop_all` is the server's shutdown: a connection that was still
    // upgrading must not start a shell nobody will stop.
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.stop_all().await;
    drop(conn);
    assert!(attach(&hub, SessionId(1), cwd.path()).await.is_err());
    assert!(attach(&hub, SessionId(2), cwd.path()).await.is_err());
}

#[tokio::test]
async fn a_session_allowed_again_after_a_failed_deletion_can_attach() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    hub.stop_session(SessionId(1)).await;
    assert!(attach(&hub, SessionId(1), cwd.path()).await.is_err());
    hub.allow_session(SessionId(1));
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.input(SessionId(1), "s1", conn.id, b"echo $((6*7))\n".to_vec());
    read_until(&mut conn, "\n42").await;
    hub.stop_all().await;
}

#[tokio::test]
async fn attaching_to_a_session_stopped_before_any_connection_is_refused() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    hub.stop_session(SessionId(7)).await;
    assert!(attach(&hub, SessionId(7), cwd.path()).await.is_err());
}

#[tokio::test]
async fn a_replaced_connection_with_a_full_queue_still_knows_it_was_replaced() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut first = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    // Far more output than the queue holds (1024 messages of at most 8 KiB),
    // which `first` never reads.
    hub.input(
        SessionId(1),
        "s1",
        first.id,
        b"head -c 6000000 /dev/zero | tr '\\0' a; echo; echo DONE$((1+1))\n".to_vec(),
    );
    tokio::time::timeout(TIMEOUT, async {
        while first.queued() < 1024 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the queue never filled");

    let mut second = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    // Output reaches the new connection while the old one still holds a full,
    // unread queue.
    read_until(&mut second, "DONE2").await;
    assert!(first.queued() >= 1024);
    tokio::time::timeout(TIMEOUT, async { while first.recv().await.is_some() {} })
        .await
        .unwrap();
    assert!(first.was_replaced());
    hub.stop_all().await;
}

#[tokio::test]
async fn exited_comes_after_the_last_output() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    hub.input(
        SessionId(1),
        "s1",
        conn.id,
        b"yes abcdefghij | head -n 20000; echo LAST$((1+1)); exit 0\n".to_vec(),
    );
    let mut seen = String::new();
    tokio::time::timeout(TIMEOUT, async {
        loop {
            match conn.recv().await {
                Some(Out::Data(bytes)) => seen.push_str(&String::from_utf8_lossy(&bytes)),
                Some(Out::Replayed) => {}
                Some(Out::Exited { .. }) => return,
                None => panic!("closed before the exit"),
            }
        }
    })
    .await
    .unwrap();
    assert!(
        seen.contains("LAST2"),
        "the exit arrived before the last output"
    );
    hub.stop_all().await;
}

#[tokio::test]
async fn a_shell_that_does_not_read_its_input_does_not_stall_anything() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let mut conn = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    // Raw mode (no line editing): the line discipline keeps unread input
    // instead of discarding an over-long line, so the queue really fills up
    // and a write blocks. A background ticker keeps producing output; the
    // foreground `sleep` never reads stdin.
    hub.input(
        SessionId(1),
        "s1",
        conn.id,
        b"stty raw -echo; echo RDY$((1+1))\n".to_vec(),
    );
    read_until(&mut conn, "RDY2").await;
    hub.input(
        SessionId(1),
        "s1",
        conn.id,
        b"(while :; do echo TICK; sleep 0.1; done) & sleep 60\n".to_vec(),
    );
    read_until(&mut conn, "TICK").await;

    let started = std::time::Instant::now();
    for _ in 0..200 {
        hub.input(SessionId(1), "s1", conn.id, vec![b'x'; 32 * 1024]);
    }
    hub.resize(SessionId(1), "s1", conn.id, 90, 25);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "input must only be queued"
    );

    // Output keeps arriving (counting only ticks after the flood started).
    let mut ticks = 0;
    tokio::time::timeout(TIMEOUT, async {
        while ticks < 3 {
            if let Some(Out::Data(bytes)) = conn.recv().await {
                ticks += String::from_utf8_lossy(&bytes).matches("TICK").count();
            }
        }
    })
    .await
    .expect("output stopped flowing while the input was blocked");

    // The blocked write does not hold the stop up, nor a fresh attach.
    let late = attach(&hub, SessionId(1), cwd.path()).await.unwrap();
    drop(late);
    tokio::time::timeout(TIMEOUT, hub.stop_session(SessionId(1)))
        .await
        .expect("stop_session hung on a blocked write");
}

// -- the WebSocket route ---------------------------------------------------

struct Server {
    port: u16,
    hub: Arc<TerminalHub>,
    shutdown: CancellationToken,
    router: Router,
    session_id: i64,
    /// A second session of the repository (on `feature2`), never opened;
    /// 0 when the server was made without one.
    other_id: i64,
    events: tokio::sync::broadcast::Sender<serpiff_server::Event>,
    lsp: Arc<serpiff_core::lsp::LspManager>,
    service: Arc<SessionService>,
    worktree: std::path::PathBuf,
    repo: std::path::PathBuf,
    _dirs: Vec<TempDir>,
}

fn config(worktrees: &Path) -> Config {
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees.to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees.join("lfs-cache"),
        cargo_target_root: worktrees.join("cargo-target"),
        kotlin_lsp_root: worktrees.join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees.join("swiftpm-scratch"),
        jdtls_data_root: worktrees.join("jdtls"),
        roslyn_artifacts_root: worktrees.join("csharp"),
        clangd_data_root: worktrees.join("cpp"),
        xcode_data_root: worktrees.join("xcode"),
        lsp_orphans_root: worktrees.join("lsp-orphans"),
        setup_logs_root: worktrees.join("setup-logs"),
        storybook_root: worktrees.join("storybook"),
        bot_avatars_root: worktrees.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

/// A server with a real managed session over a local repo, listening on a
/// loopback port.
async fn serve(token: Option<&str>) -> Server {
    serve_with_hub(token, sh_hub()).await
}

async fn serve_with_hub(token: Option<&str>, hub: Arc<TerminalHub>) -> Server {
    build_server(token, hub, 3, true, false).await
}

/// A server whose repository keeps `max` slots and has a second session
/// (`feature2`) when `two`; the first session (`feature`) is assigned its
/// worktree when `assign_first`.
async fn build_server(
    token: Option<&str>,
    hub: Arc<TerminalHub>,
    max: usize,
    assign_first: bool,
    two: bool,
) -> Server {
    let (repo_dir, _repo) = init_repo();
    write_file(repo_dir.path(), "a.txt", "hello\n");
    commit_all(repo_dir.path(), "init");
    run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(repo_dir.path(), "a.txt", "hello changed\n");
    commit_all(repo_dir.path(), "feature work");
    run(repo_dir.path(), &["checkout", "-q", "main"]);
    run(repo_dir.path(), &["checkout", "-q", "-b", "feature2"]);
    write_file(repo_dir.path(), "a.txt", "hello second\n");
    commit_all(repo_dir.path(), "feature2 work");
    run(repo_dir.path(), &["checkout", "-q", "main"]);

    let worktrees = TempDir::new().unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        Config {
            max_managed_worktrees: max,
            ..config(worktrees.path())
        },
    ));
    let repo_id = service
        .store()
        .insert_repo(&NewRepo {
            path: repo_dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .unwrap();
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .unwrap();
    if assign_first {
        // On a blocking thread, like the server runs it (the pool's hook blocks).
        let for_assign = Arc::clone(&service);
        let id = session.id;
        tokio::task::spawn_blocking(move || for_assign.assign_managed_worktree(id))
            .await
            .unwrap()
            .unwrap();
    }
    let session = service.store().get_session(session.id).unwrap().unwrap();
    let other_id = if two {
        service
            .create_session(CreateSession {
                repo_id,
                kind: SessionKind::LocalBranch {
                    name: "feature2".to_string(),
                },
                title: None,
                base_ref: Some("main".to_string()),
                external_worktree: None,
            })
            .unwrap()
            .id
            .0
    } else {
        0
    };

    // Each session starts with its initial layout (one shell, `s1`), as after
    // the web's first `GET .../terminals`.
    for id in [session.id.0, other_id].into_iter().filter(|&id| id != 0) {
        let _ = hub.layout(SessionId(id)).await;
    }
    let (router, events, shutdown, lsp, ..) = serpiff_server::app_with_terminal(
        Arc::clone(&service),
        token.map(str::to_string),
        Arc::clone(&hub),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = router.clone();
    let stop = shutdown.clone();
    tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(stop.cancelled_owned())
            .await
            .unwrap();
    });
    Server {
        port,
        hub,
        shutdown,
        router,
        session_id: session.id.0,
        other_id,
        events,
        lsp,
        service,
        worktree: session.worktree_path,
        repo: repo_dir.path().to_path_buf(),
        _dirs: vec![repo_dir, worktrees],
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

impl Server {
    fn url(&self, session: i64, token: Option<&str>) -> String {
        self.url_shell(session, token, "s1")
    }

    fn url_shell(&self, session: i64, token: Option<&str>, shell: &str) -> String {
        // The user's own connect (`open=1`): touches and starts an assignment.
        let query = token
            .map(|t| format!("?token={t}&shell={shell}&open=1"))
            .unwrap_or_default();
        format!(
            "ws://127.0.0.1:{}/api/sessions/{session}/terminal{query}",
            self.port
        )
    }

    /// Connects with `Host` and `Origin` as given (`None` omits `Origin`;
    /// `Some("")` is not used).
    async fn connect_with(
        &self,
        session: i64,
        token: Option<&str>,
        host: Option<&str>,
        origin: Option<&str>,
    ) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
        let mut request = self.url(session, token).into_client_request().unwrap();
        if let Some(host) = host {
            request.headers_mut().insert("Host", host.parse().unwrap());
        }
        if let Some(origin) = origin {
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
        }
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(ws, _)| ws)
    }

    async fn connect(&self) -> Ws {
        self.connect_session(self.session_id).await
    }

    async fn connect_session(&self, session: i64) -> Ws {
        // The web reads the layout (`GET .../terminals`) before it connects;
        // a stop drops it, so this makes it again.
        let _ = self.hub.layout(SessionId(session)).await;
        let origin = format!("http://127.0.0.1:{}", self.port);
        self.connect_with(session, Some("tok"), None, Some(&origin))
            .await
            .expect("connect")
    }

    /// Connects to `shell` (a refusal is the error).
    async fn connect_shell(
        &self,
        shell: &str,
    ) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
        let mut request = self
            .url_shell(self.session_id, Some("tok"), shell)
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            "Origin",
            format!("http://127.0.0.1:{}", self.port).parse().unwrap(),
        );
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(ws, _)| ws)
    }

    /// `method uri` with a JSON `body` through the router, with the token:
    /// the status and the JSON body (`Null` when there is none).
    async fn http_json(
        &self,
        method: &str,
        uri: &str,
        body: Option<serde_json::Value>,
    ) -> (u16, serde_json::Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(uri)
            .header("x-serpiff-token", "tok");
        let body = match body {
            Some(body) => {
                request = request.header("content-type", "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let response = self
            .router
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    /// `GET uri` through the router, with the token.
    async fn http_get(&self, uri: &str) -> serde_json::Value {
        let request = Request::builder()
            .uri(uri)
            .header("x-serpiff-token", "tok")
            .body(Body::empty())
            .unwrap();
        let response = self.router.clone().oneshot(request).await.unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap_or_default()
    }

    /// Opens session `id` (which starts the assignment of its worktree) until
    /// it has one; returns its worktree path.
    async fn open_until_assigned(&self, id: i64) -> std::path::PathBuf {
        let started = std::time::Instant::now();
        loop {
            let info = self.http_get(&format!("/api/sessions/{id}?open=1")).await;
            let status = info["worktree_status"].as_str().unwrap_or_default();
            if status != "preparing" && status != "unassigned" {
                return info["worktree_path"].as_str().unwrap().into();
            }
            assert!(started.elapsed() < TIMEOUT, "not assigned: {info:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn refused(
        &self,
        session: i64,
        token: Option<&str>,
        host: Option<&str>,
        origin: Option<&str>,
    ) -> (u16, serde_json::Value) {
        match self.connect_with(session, token, host, origin).await {
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                let body = response
                    .body()
                    .as_deref()
                    .map(|b| serde_json::from_slice(b).unwrap_or_default())
                    .unwrap_or_default();
                (response.status().as_u16(), body)
            }
            other => panic!("expected an HTTP refusal, got {:?}", other.map(|_| ())),
        }
    }
}

/// Reads frames until the binary output contains `needle`.
async fn ws_read_until(ws: &mut Ws, needle: &str) -> String {
    ws_read_until_with(ws, needle, |text| text.contains(needle)).await
}

/// Reads frames until `done` accepts the binary output seen so far.
async fn ws_read_until_with(ws: &mut Ws, needle: &str, done: impl Fn(&str) -> bool) -> String {
    let mut seen = Vec::new();
    tokio::time::timeout(TIMEOUT, async {
        while let Some(message) = ws.next().await {
            if let Message::Binary(bytes) = message.expect("frame") {
                seen.extend_from_slice(&bytes);
                if done(&String::from_utf8_lossy(
                    &seen[seen.len().saturating_sub(65536)..],
                )) {
                    return;
                }
            }
        }
        panic!("socket closed while waiting for {needle:?}");
    })
    .await
    .unwrap_or_else(|_| {
        panic!(
            "timed out waiting for {needle:?}; saw {:?}",
            String::from_utf8_lossy(&seen)
        )
    });
    String::from_utf8_lossy(&seen).into_owned()
}

/// The next close frame's code, skipping other frames.
async fn ws_close_code(ws: &mut Ws) -> Option<u16> {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(frame))) => return frame.map(|f| u16::from(f.code)),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return None,
            }
        }
    })
    .await
    .expect("timed out waiting for a close")
}

#[tokio::test]
async fn without_a_startup_token_the_route_is_forbidden() {
    let server = serve(None).await;
    let origin = format!("http://127.0.0.1:{}", server.port);
    let (status, body) = server
        .refused(server.session_id, None, None, Some(&origin))
        .await;
    assert_eq!(status, 403);
    assert_eq!(body["code"], "token_required");
    assert!(body["error"].is_string());
}

#[tokio::test]
async fn a_wrong_or_missing_token_is_unauthorized() {
    let server = serve(Some("tok")).await;
    let origin = format!("http://127.0.0.1:{}", server.port);
    for token in [None, Some("nope")] {
        let (status, _) = server
            .refused(server.session_id, token, None, Some(&origin))
            .await;
        assert_eq!(status, 401);
    }
}

#[tokio::test]
async fn host_and_origin_are_checked() {
    let server = serve(Some("tok")).await;
    let port = server.port;
    let good = format!("http://127.0.0.1:{port}");
    let cases: [(Option<&str>, Option<&str>); 5] = [
        // Host that is not loopback (DNS rebinding), Origin matching it.
        (Some("evil.example"), Some("http://evil.example")),
        // No Origin at all.
        (None, None),
        // Another site's Origin.
        (None, Some("http://evil.example")),
        // Origin with another port, or https.
        (None, Some("http://127.0.0.1:1")),
        (None, Some(&format!("https://127.0.0.1:{port}"))),
    ];
    for (host, origin) in cases {
        let (status, _) = server
            .refused(server.session_id, Some("tok"), host, origin)
            .await;
        assert_eq!(status, 403, "host {host:?} origin {origin:?}");
    }
    // `localhost` with a matching Origin is fine.
    let host = format!("localhost:{port}");
    let origin = format!("http://localhost:{port}");
    server
        .connect_with(server.session_id, Some("tok"), Some(&host), Some(&origin))
        .await
        .expect("localhost is allowed");
    let _ = good;
}

#[tokio::test]
async fn an_unknown_session_is_404_and_a_missing_worktree_409() {
    let server = serve(Some("tok")).await;
    let origin = format!("http://127.0.0.1:{}", server.port);
    let (status, _) = server.refused(9999, Some("tok"), None, Some(&origin)).await;
    assert_eq!(status, 404);

    std::fs::remove_dir_all(&server.worktree).unwrap();
    let (status, _) = server
        .refused(server.session_id, Some("tok"), None, Some(&origin))
        .await;
    assert_eq!(status, 409);
}

#[tokio::test]
async fn a_valid_connection_runs_a_shell_in_the_worktree() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    ws.send(Message::Text(
        r#"{"type":"resize","cols":100,"rows":30}"#.into(),
    ))
    .await
    .unwrap();
    // A malformed control message is ignored, not fatal.
    ws.send(Message::Text(r#"{"type":"nonsense"}"#.into()))
        .await
        .unwrap();
    ws.send(Message::Text("not json".into())).await.unwrap();
    ws.send(Message::Binary(
        b"stty size; cat a.txt; echo $((20+22))\n".to_vec().into(),
    ))
    .await
    .unwrap();
    let seen = ws_read_until(&mut ws, "\n42").await;
    assert!(seen.contains("30 100"), "{seen:?}");
    assert!(
        seen.contains("hello changed"),
        "cwd is the worktree: {seen:?}"
    );

    // `exited` arrives as a text frame; restart brings a new shell.
    ws.send(Message::Binary(b"exit 7\n".to_vec().into()))
        .await
        .unwrap();
    let exited = tokio::time::timeout(TIMEOUT, async {
        loop {
            if let Message::Text(text) = ws.next().await.unwrap().unwrap() {
                return text.to_string();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&exited).unwrap(),
        serde_json::json!({ "type": "exited", "code": 7 })
    );
    ws.send(Message::Text(r#"{"type":"restart"}"#.into()))
        .await
        .unwrap();
    ws.send(Message::Binary(b"echo $((6*7))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut ws, "\n42").await;
    server.hub.stop_all().await;
}

#[tokio::test]
async fn replayed_text_frame_comes_after_the_replayed_output() {
    let server = serve(Some("tok")).await;
    let mut first = server.connect().await;
    first
        .send(Message::Binary(b"echo OLD$((20+22))\n".to_vec().into()))
        .await
        .unwrap();
    // The first connection gets `replayed` too (an empty or prompt-only
    // replay), before the output of the command sent just now.
    let mut first_frames = Vec::new();
    tokio::time::timeout(TIMEOUT, async {
        let mut out = String::new();
        while !out.contains("OLD42") {
            match first.next().await.unwrap().unwrap() {
                Message::Binary(bytes) => {
                    out.push_str(&String::from_utf8_lossy(&bytes));
                    first_frames.push("data".to_string());
                }
                Message::Text(t) => first_frames.push(t.to_string()),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let replayed_at = first_frames
        .iter()
        .position(|f| f.contains("replayed"))
        .expect("the first connection gets replayed");
    assert_eq!(
        first_frames
            .iter()
            .filter(|f| f.contains("replayed"))
            .count(),
        1
    );
    assert!(
        first_frames[..replayed_at].iter().all(|f| f != "data"),
        "output before replayed: {first_frames:?}"
    );
    // Reconnecting replaces the first connection.
    drop(first);
    let mut second = server.connect().await;
    let mut seen = String::new();
    let text = tokio::time::timeout(TIMEOUT, async {
        loop {
            match second.next().await.unwrap().unwrap() {
                Message::Binary(bytes) => {
                    seen.push_str(&String::from_utf8_lossy(&bytes));
                }
                Message::Text(t) => return t.to_string(),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(seen.contains("OLD42"), "{seen:?}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&text).unwrap(),
        serde_json::json!({ "type": "replayed" })
    );
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_failed_restart_closes_with_1011() {
    use std::os::unix::fs::PermissionsExt;
    // A "shell" that exits at once; once the program is gone a restart cannot
    // spawn it.
    let program_dir = TempDir::new().unwrap();
    let program = program_dir.path().join("shell.sh");
    std::fs::write(&program, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let hub = Arc::new(TerminalHub::with_shell(ShellSpec::new(&program, &[])));
    let server = serve_with_hub(Some("tok"), hub).await;
    let mut ws = server.connect().await;
    loop {
        if let Message::Text(t) = ws.next().await.unwrap().unwrap()
            && t.contains("exited")
        {
            break;
        }
    }
    std::fs::remove_file(&program).unwrap();
    ws.send(Message::Text(r#"{"type":"restart"}"#.into()))
        .await
        .unwrap();
    assert_eq!(ws_close_code(&mut ws).await, Some(1011));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_second_websocket_closes_the_first() {
    let server = serve(Some("tok")).await;
    let mut first = server.connect().await;
    first
        .send(Message::Binary(b"echo $((20+22))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut first, "\n42").await;

    let mut second = server.connect().await;
    assert_eq!(ws_close_code(&mut first).await, Some(4001));
    // The kept output is replayed to the new connection.
    ws_read_until(&mut second, "\n42").await;
    server.hub.stop_all().await;
}

#[tokio::test]
async fn shutdown_closes_the_websocket() {
    let server = serve(Some("tok")).await;
    let mut ws = server.connect().await;
    ws.send(Message::Binary(b"echo $((20+22))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut ws, "\n42").await;
    server.shutdown.cancel();
    assert_eq!(ws_close_code(&mut ws).await, Some(1001));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn deleting_the_session_stops_its_shell_before_the_worktree_goes() {
    let server = serve(Some("tok")).await;
    // What exists the moment `stop_session` finishes: the worktree must still
    // be there (it is the shell's cwd; Windows cannot delete it under it).
    let worktree = server.worktree.clone();
    let existed = Arc::new(std::sync::Mutex::new(None));
    let record = Arc::clone(&existed);
    server
        .hub
        .set_stop_hook(move |_| *record.lock().unwrap() = Some(worktree.exists()));
    let mut ws = server.connect().await;
    ws.send(Message::Binary(b"echo P$$P\n".to_vec().into()))
        .await
        .unwrap();
    let seen = ws_read_until_with(&mut ws, "P<pid>P", |t| marked_number(t, 'P').is_some()).await;
    let shell_pid = marked_number(&seen, 'P').unwrap();
    assert!(process_alive(shell_pid));

    let request = Request::builder()
        .method("DELETE")
        .uri(format!("/api/sessions/{}", server.session_id))
        .header("x-serpiff-token", "tok")
        .body(Body::empty())
        .unwrap();
    let response = server.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), 204);
    wait_until_dead(shell_pid).await;
    assert_eq!(
        *existed.lock().unwrap(),
        Some(true),
        "stopped after the worktree was removed"
    );
    // The slot goes back to the pool with its directory (docs/design.md §42).
    assert!(server.worktree.exists());
    assert_eq!(ws_close_code(&mut ws).await, Some(1001));
    let _ = &server.service;
}

#[tokio::test]
async fn a_failed_deletion_leaves_the_terminal_usable() {
    let server = serve(Some("tok")).await;
    // A worktree of the shape made before the pool (docs/design.md §42): the
    // deletion of a slot's holder does not touch git, but removing this one does.
    let session = SessionId(server.session_id);
    let worktree = server
        .worktree
        .with_file_name(server.session_id.to_string());
    let repo_id = server
        .service
        .store()
        .get_session(session)
        .unwrap()
        .unwrap()
        .repo_id;
    serpiff_core::git::Repo::open(&server.repo)
        .unwrap()
        .worktree_move(&server.worktree, &worktree)
        .unwrap();
    let store = server.service.store();
    store.release_managed_slot(session).unwrap();
    store.delete_managed_slot(repo_id, 1).unwrap();
    store.set_session_worktree_path(session, &worktree).unwrap();
    // Breaking the clone makes `delete_session` fail (git cannot open it) while
    // the session row and its worktree stay.
    let head = server.repo.join(".git/HEAD");
    let saved = std::fs::read(&head).unwrap();
    std::fs::remove_file(&head).unwrap();

    let request = || {
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/sessions/{}", server.session_id))
            .header("x-serpiff-token", "tok")
            .body(Body::empty())
            .unwrap()
    };
    let response = server.router.clone().oneshot(request()).await.unwrap();
    assert!(!response.status().is_success(), "{}", response.status());
    std::fs::write(&head, saved).unwrap();
    assert!(worktree.exists());

    let mut ws = server.connect().await;
    ws.send(Message::Binary(b"echo $((20+22))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut ws, "\n42").await;
    drop(ws);

    // Once it does succeed, the terminal stays refused.
    let response = server.router.clone().oneshot(request()).await.unwrap();
    assert_eq!(response.status(), 204);
    assert!(
        server
            .hub
            .attach(SessionId(server.session_id), "s1", &worktree)
            .await
            .is_err()
    );
}

/// Moving a session to the Develop mode (docs/design.md §59) stops its terminal, and the session
/// stays: the terminal attaches again afterwards.
#[tokio::test]
async fn moving_to_develop_leaves_the_terminal_usable() {
    let server = serve(Some("tok")).await;
    let session = SessionId(server.session_id);
    // `feature` is checked out in a worktree of its own: the session uses it.
    let dir = TempDir::new().unwrap();
    let wt = dir.path().join("feature-wt");
    run(
        &server.repo,
        &["worktree", "add", "-q", wt.to_str().unwrap(), "feature"],
    );
    let request = Request::builder()
        .method("POST")
        .uri(format!("/api/sessions/{}/develop", server.session_id))
        .header("x-serpiff-token", "tok")
        .header("content-type", "application/json")
        .body(Body::from("{}"))
        .unwrap();
    let response = server.router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), 200);
    let record = server
        .service
        .store()
        .get_session(session)
        .unwrap()
        .unwrap();
    assert!(record.develop);
    // Not refused as after a deletion (the layout starts over, as for a new session).
    let _ = server.hub.layout(session).await;
    assert!(
        server
            .hub
            .attach(session, "s1", &record.worktree_path)
            .await
            .is_ok()
    );
    server.hub.stop_all().await;
}

/// Relocating to a fresh clone stops the session's terminal while its
/// worktree is removed, and lets it attach again afterwards (the session
/// stays).
#[tokio::test]
async fn relocating_to_a_fresh_clone_leaves_the_terminal_usable() {
    let server = serve(Some("tok")).await;
    let repo = &server.repo;
    let mut ws = server.connect().await;
    ws.send(Message::Binary(b"echo $((20+22))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut ws, "\n42").await;
    drop(ws);

    let parent = TempDir::new().unwrap();
    run(
        parent.path(),
        &["clone", "-q", repo.to_str().unwrap(), "fresh"],
    );
    let fresh = parent.path().join("fresh");
    run(&fresh, &["branch", "feature", "origin/feature"]);
    run(
        &fresh,
        &["remote", "set-url", "origin", "git@github.com:o/r.git"],
    );
    std::fs::remove_dir_all(repo).unwrap();

    let response = server
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/repos/{}/relocate", 1))
                .header("x-serpiff-token", "tok")
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({ "path": fresh.to_str().unwrap() }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    // The background refresh puts the worktree back.
    tokio::time::timeout(TIMEOUT, async {
        while !server.worktree.join("a.txt").exists() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the worktree is recreated");

    let mut ws = server.connect().await;
    ws.send(Message::Binary(b"echo $((20+22))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut ws, "\n42").await;
    server.hub.stop_all().await;
}

#[tokio::test]
async fn worktree_dirty_reports_changes_without_touching_the_session() {
    let server = serve(Some("tok")).await;
    let get = |uri: String| {
        let router = server.router.clone();
        async move {
            let request = Request::builder()
                .uri(uri)
                .header("x-serpiff-token", "tok")
                .body(Body::empty())
                .unwrap();
            let response = router.oneshot(request).await.unwrap();
            let status = response.status().as_u16();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (
                status,
                serde_json::from_slice::<serde_json::Value>(&bytes).ok(),
            )
        }
    };
    let uri = format!("/api/sessions/{}/worktree-dirty", server.session_id);
    let before = server
        .service
        .store()
        .get_session(SessionId(server.session_id))
        .unwrap()
        .unwrap();

    // `last_opened_at` has millisecond resolution: let a touch show.
    tokio::time::sleep(Duration::from_millis(20)).await;
    let (status, body) = get(uri.clone()).await;
    assert_eq!(status, 200);
    assert_eq!(body.unwrap(), serde_json::json!({ "dirty": false }));
    write_file(&server.worktree, "scratch.txt", "untracked\n");
    let (_, body) = get(uri).await;
    assert_eq!(body.unwrap(), serde_json::json!({ "dirty": true }));

    let after = server
        .service
        .store()
        .get_session(SessionId(server.session_id))
        .unwrap()
        .unwrap();
    assert_eq!(before.last_opened_at, after.last_opened_at);
    // Control: `GET /api/sessions/{id}` does touch.
    let (status, _) = get(format!("/api/sessions/{}?open=1", server.session_id)).await;
    assert_eq!(status, 200);
    let touched = server
        .service
        .store()
        .get_session(SessionId(server.session_id))
        .unwrap()
        .unwrap();
    assert_ne!(before.last_opened_at, touched.last_opened_at);
    let (status, _) = get("/api/sessions/99999/worktree-dirty".to_string()).await;
    assert_eq!(status, 404);
    server.hub.stop_all().await;
}

// -- the worktree pool (docs/design.md §42) ------------------------------------

/// The next text frame, skipping binary output.
async fn ws_next_text(ws: &mut Ws) -> serde_json::Value {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            if let Message::Text(text) = ws.next().await.expect("open").expect("frame") {
                return serde_json::from_str(&text).unwrap();
            }
        }
    })
    .await
    .expect("timed out waiting for a text frame")
}

/// Reads until the kept output has been replayed (`{"type":"replayed"}`): the
/// connection is attached then, and input is no longer dropped.
async fn ws_wait_replayed(ws: &mut Ws) {
    loop {
        if ws_next_text(ws).await == serde_json::json!({ "type": "replayed" }) {
            return;
        }
    }
}

/// The next close frame's reason, skipping other frames.
async fn ws_close_reason(ws: &mut Ws) -> String {
    tokio::time::timeout(TIMEOUT, async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(frame))) => {
                    return frame.map(|f| f.reason.to_string()).unwrap_or_default();
                }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return String::new(),
            }
        }
    })
    .await
    .expect("timed out waiting for a close")
}

#[tokio::test]
async fn a_connection_for_a_session_without_a_worktree_waits_for_the_assignment() {
    let server = build_server(Some("tok"), sh_hub(), 3, false, false).await;
    assert_eq!(server.worktree, std::path::PathBuf::new());
    let mut ws = server.connect().await;
    // Told that it is waiting; the shell then starts in the slot.
    assert_eq!(
        ws_next_text(&mut ws).await,
        serde_json::json!({ "type": "preparing" })
    );
    ws_wait_replayed(&mut ws).await;
    ws.send(Message::Binary(b"echo CWD=$(pwd -P)=\n".to_vec().into()))
        .await
        .unwrap();
    let seen = ws_read_until_with(&mut ws, "CWD=<dir>=", |t| {
        t.lines()
            .any(|l| l.starts_with("CWD=/") && l.ends_with('='))
    })
    .await;
    let line = seen
        .lines()
        .find(|l| l.starts_with("CWD=/") && l.ends_with('='))
        .unwrap();
    assert!(line.ends_with("/r/slot-1="), "{line}");
    let session = server
        .service
        .store()
        .get_session(SessionId(server.session_id))
        .unwrap()
        .unwrap();
    assert!(session.worktree_path.ends_with("r/slot-1"));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_failed_assignment_closes_the_connection_with_the_reason() {
    let server = build_server(Some("tok"), sh_hub(), 3, false, false).await;
    // The clone is gone: no worktree can be made.
    std::fs::remove_dir_all(server.repo.join(".git")).unwrap();
    let mut ws = server.connect().await;
    assert_eq!(ws_close_code(&mut ws).await, Some(1011));
    // The failure is kept for the session's read (until a new assignment).
    let info = server
        .http_get(&format!("/api/sessions/{}", server.session_id))
        .await;
    assert!(info["worktree_error"].is_string(), "{info:?}");
    server.hub.stop_all().await;
}

/// Waits until `hub` reports `session`'s terminal as running a command (or
/// not).
async fn wait_for_command_running(hub: &TerminalHub, session: i64, want: bool) {
    let started = std::time::Instant::now();
    while hub.command_running(SessionId(session)).await != want {
        assert!(
            started.elapsed() < TIMEOUT,
            "command_running never became {want}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn the_foreground_check_tells_a_running_command_from_an_idle_shell() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let session = SessionId(1);
    // No terminal: nothing is running.
    assert!(!hub.command_running(session).await);
    let mut conn = attach(&hub, session, cwd.path()).await.unwrap();
    hub.input(session, "s1", conn.id, b"echo READY$((1+1))\n".to_vec());
    read_until(&mut conn, "READY2").await;
    wait_for_command_running(&hub, 1, false).await;

    hub.input(session, "s1", conn.id, b"sleep 30\n".to_vec());
    wait_for_command_running(&hub, 1, true).await;
    // Ctrl-C ends it; the shell is idle again.
    hub.input(session, "s1", conn.id, vec![3]);
    wait_for_command_running(&hub, 1, false).await;

    // A shell that exited has nothing running.
    hub.input(session, "s1", conn.id, b"exit\n".to_vec());
    wait_for_command_running(&hub, 1, false).await;
    hub.stop_session(session).await;
}

#[tokio::test]
async fn a_running_command_keeps_its_slot_and_the_pool_grows_over_the_limit() {
    let server = build_server(Some("tok"), sh_hub(), 1, true, true).await;
    let mut ws = server.connect().await;
    ws.send(Message::Binary(b"sleep 30\n".to_vec().into()))
        .await
        .unwrap();
    wait_for_command_running(&server.hub, server.session_id, true).await;

    // The second session cannot have the first one's slot: it gets another.
    let second = server.open_until_assigned(server.other_id).await;
    assert!(second.ends_with("r/slot-2"), "{second:?}");
    let first = server
        .service
        .store()
        .get_session(SessionId(server.session_id))
        .unwrap()
        .unwrap();
    assert_eq!(first.worktree_path, server.worktree);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn taking_a_slot_stops_the_idle_terminal_and_discards_its_output() {
    let server = build_server(Some("tok"), sh_hub(), 1, true, true).await;
    let mut events = server.events.subscribe();
    let mut ws = server.connect().await;
    ws.send(Message::Binary(b"echo OLD$((20+22))OUT\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut ws, "OLD42OUT").await;
    wait_for_command_running(&server.hub, server.session_id, false).await;

    // Opening the second session takes the first one's slot.
    let second = server.open_until_assigned(server.other_id).await;
    assert_eq!(second, server.worktree);
    // The first one's connection ends with a reason the web can show, not
    // with "terminal stopped" (which it would reconnect after by itself).
    assert_eq!(
        ws_close_reason(&mut ws).await,
        "The worktree was given to another session"
    );
    // Both sessions were announced as changed.
    let mut seen = std::collections::HashSet::new();
    while !(seen.contains(&server.session_id) && seen.contains(&server.other_id)) {
        if let Ok(serpiff_server::Event::SessionUpdated { session_id }) =
            tokio::time::timeout(TIMEOUT, events.recv())
                .await
                .expect("SessionUpdated")
        {
            if session_id.0 == server.session_id {
                // Announced after the record was written: no path any more.
                let victim = server
                    .service
                    .store()
                    .get_session(SessionId(server.session_id))
                    .unwrap()
                    .unwrap();
                assert_eq!(victim.worktree_path, std::path::PathBuf::new());
            }
            seen.insert(session_id.0);
        }
    }
    let info = server
        .http_get(&format!("/api/sessions/{}?open=1", server.session_id))
        .await;
    // (That open started the first session's assignment again; either state
    // is a session that lost its slot.)
    assert!(
        info["worktree_status"] == "unassigned" || info["worktree_status"] == "preparing",
        "{info:?}"
    );

    // Reconnecting waits for a slot (the second session's, idle, is taken
    // back) and starts a fresh shell: the old output is not replayed.
    let mut again = server.connect().await;
    ws_wait_replayed(&mut again).await;
    again
        .send(Message::Binary(b"echo NEW$((20+22))OUT\n".to_vec().into()))
        .await
        .unwrap();
    let seen = ws_read_until(&mut again, "NEW42OUT").await;
    assert!(!seen.contains("OLD42OUT"), "{seen:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_client_that_leaves_while_waiting_does_not_take_over_the_next_connection() {
    let server = build_server(Some("tok"), sh_hub(), 3, false, false).await;
    let id = SessionId(server.session_id);
    // An assignment that is under way and ends when the test says so.
    assert!(server.service.begin_managed_assignment(id).unwrap());

    let mut gone = server.connect().await;
    assert_eq!(
        ws_next_text(&mut gone).await,
        serde_json::json!({ "type": "preparing" })
    );
    drop(gone);
    let mut live = server.connect().await;
    assert_eq!(
        ws_next_text(&mut live).await,
        serde_json::json!({ "type": "preparing" })
    );
    // Resize while waiting: applied after the attach.
    live.send(Message::Text(
        r#"{"type":"resize","cols":90,"rows":20}"#.into(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;

    let service = Arc::clone(&server.service);
    tokio::task::spawn_blocking(move || service.assign_managed_worktree(id))
        .await
        .unwrap()
        .unwrap();
    // The live connection got the shell; the one that left did not replace it.
    ws_wait_replayed(&mut live).await;
    live.send(Message::Binary(
        b"stty size; echo OK$((20+22))\n".to_vec().into(),
    ))
    .await
    .unwrap();
    let seen = ws_read_until(&mut live, "OK42").await;
    assert!(seen.contains("20 90"), "{seen:?}");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_connection_that_did_not_open_the_session_starts_no_assignment() {
    let server = build_server(Some("tok"), sh_hub(), 3, false, false).await;
    let origin = format!("http://127.0.0.1:{}", server.port);
    let mut request = format!(
        "ws://127.0.0.1:{}/api/sessions/{}/terminal?token=tok&shell=s1",
        server.port, server.session_id
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(
        ws_close_reason(&mut ws).await,
        "The session has no worktree"
    );
    let info = server
        .http_get(&format!("/api/sessions/{}", server.session_id))
        .await;
    assert_eq!(info["worktree_status"], "unassigned", "{info:?}");
}

/// A connection without `open=1` waits a few seconds for the opening `GET`
/// that may land just after the socket, then waits for that assignment.
#[tokio::test]
async fn a_connection_that_did_not_open_the_session_waits_for_the_opening_get() {
    let server = build_server(Some("tok"), sh_hub(), 3, false, false).await;
    let origin = format!("http://127.0.0.1:{}", server.port);
    let mut request = format!(
        "ws://127.0.0.1:{}/api/sessions/{}/terminal?token=tok&shell=s1",
        server.port, server.session_id
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    server.open_until_assigned(server.session_id).await;
    ws_wait_replayed(&mut ws).await;
    ws.send(Message::Binary(b"echo OK$((20+22))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut ws, "OK42").await;
    server.hub.stop_all().await;
}

/// `open=1` is the user opening the session: it counts as using it.
#[tokio::test]
async fn a_connection_with_open_touches_the_session() {
    let server = build_server(Some("tok"), sh_hub(), 3, true, false).await;
    let id = SessionId(server.session_id);
    let before = server.service.store().get_session(id).unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let mut ws = server.connect().await;
    ws_wait_replayed(&mut ws).await;
    let after = server.service.store().get_session(id).unwrap().unwrap();
    assert_ne!(before.last_opened_at, after.last_opened_at);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn attaching_with_another_directory_replaces_a_terminal_started_elsewhere() {
    let hub = sh_hub();
    let (old, new) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let session = SessionId(1);
    let mut first = attach(&hub, session, old.path()).await.unwrap();
    hub.input(session, "s1", first.id, b"echo OLD$((20+22))OUT\n".to_vec());
    read_until(&mut first, "OLD42OUT").await;

    let mut second = attach(&hub, session, new.path()).await.unwrap();
    hub.input(
        session,
        "s1",
        second.id,
        b"echo \"D=$(pwd -P)=\"\n".to_vec(),
    );
    let want = format!("D={}=", new.path().canonicalize().unwrap().display());
    let seen = read_until(&mut second, &want).await;
    assert!(!seen.contains("OLD42OUT"), "the old output is not replayed");
    // The first connection ended as released, not as replaced.
    while first.recv().await.is_some() {}
    assert!(first.was_released() && !first.was_replaced());
    hub.stop_session(session).await;
}

#[tokio::test]
async fn taking_a_slot_stops_the_victims_head_language_servers() {
    use serpiff_core::lsp::{LspLanguage, LspScope};
    let server = build_server(Some("tok"), sh_hub(), 1, true, true).await;
    let id = SessionId(server.session_id);
    let repo_id = server
        .service
        .store()
        .get_session(id)
        .unwrap()
        .unwrap()
        .repo_id;
    let before = server
        .lsp
        .get(
            id,
            LspScope::Head,
            &server.worktree,
            LspLanguage::Go,
            repo_id,
        )
        .await;
    let same = server
        .lsp
        .get(
            id,
            LspScope::Head,
            &server.worktree,
            LspLanguage::Go,
            repo_id,
        )
        .await;
    assert!(Arc::ptr_eq(&before, &same));

    server.open_until_assigned(server.other_id).await;

    // The entry was dropped: asking again builds another server.
    let after = server
        .lsp
        .get(
            id,
            LspScope::Head,
            &server.worktree,
            LspLanguage::Go,
            repo_id,
        )
        .await;
    assert!(!Arc::ptr_eq(&before, &after));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_language_server_entry_for_another_root_is_replaced() {
    use serpiff_core::lsp::{LspLanguage, LspScope};
    let server = build_server(Some("tok"), sh_hub(), 3, true, false).await;
    let id = SessionId(server.session_id);
    let repo_id = server
        .service
        .store()
        .get_session(id)
        .unwrap()
        .unwrap()
        .repo_id;
    let (a, b) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let one = server
        .lsp
        .get(id, LspScope::Head, a.path(), LspLanguage::Go, repo_id)
        .await;
    let same = server
        .lsp
        .get(id, LspScope::Head, a.path(), LspLanguage::Go, repo_id)
        .await;
    assert!(Arc::ptr_eq(&one, &same));
    let other = server
        .lsp
        .get(id, LspScope::Head, b.path(), LspLanguage::Go, repo_id)
        .await;
    assert!(!Arc::ptr_eq(&one, &other));
    server.hub.stop_all().await;
}

/// A connection without `open=1` that arrives before the opening `GET` is told
/// `preparing` when the assignment begins during its grace period, not only if
/// it was under way when the socket came.
#[tokio::test]
async fn the_preparing_frame_is_sent_when_the_assignment_begins_during_the_grace() {
    let server = build_server(Some("tok"), sh_hub(), 3, false, false).await;
    let id = SessionId(server.session_id);
    let origin = format!("http://127.0.0.1:{}", server.port);
    let mut request = format!(
        "ws://127.0.0.1:{}/api/sessions/{}/terminal?token=tok&shell=s1",
        server.port, server.session_id
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;

    // The opening GET lands now; its assignment is held under way.
    assert!(server.service.begin_managed_assignment(id).unwrap());
    assert_eq!(
        ws_next_text(&mut ws).await,
        serde_json::json!({ "type": "preparing" })
    );
    let service = Arc::clone(&server.service);
    tokio::task::spawn_blocking(move || service.assign_managed_worktree(id))
        .await
        .unwrap()
        .unwrap();
    ws_wait_replayed(&mut ws).await;
    server.hub.stop_all().await;
}

// ---- Tabs and split panes (docs/design.md §27 "タブと分割", Issue #959) ----

/// One tab (`t1`) with `panes` side by side, sizes equal.
fn layout_of(panes: &[&str]) -> serde_json::Value {
    let share = 1.0 / panes.len() as f64;
    serde_json::json!({
        "tabs": [{ "id": "t1", "panes": panes, "sizes": vec![share; panes.len()] }],
        "active_tab": "t1",
        "focused": {},
    })
}

async fn put_layout(hub: &TerminalHub, session: i64, panes: &[&str]) {
    let layout = serde_json::from_value(layout_of(panes)).unwrap();
    hub.put_layout(SessionId(session), layout).await.unwrap();
}

/// The HTTP status of a refused WebSocket handshake.
fn refusal(result: Result<Ws, tokio_tungstenite::tungstenite::Error>) -> u16 {
    match result {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => response.status().as_u16(),
        other => panic!("expected an HTTP refusal, got {:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn two_shells_of_a_session_run_independently() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let session = SessionId(1);
    put_layout(&hub, 1, &["a", "b"]).await;
    let mut a = hub.attach(session, "a", cwd.path()).await.unwrap();
    let mut b = hub.attach(session, "b", cwd.path()).await.unwrap();
    hub.input(
        session,
        "a",
        a.id,
        b"echo xP$$Px; echo AAA$((1+1))\n".to_vec(),
    );
    hub.input(
        session,
        "b",
        b.id,
        b"echo xQ$$Qx; echo BBB$((1+1))\n".to_vec(),
    );
    let from_a = read_until(&mut a, "AAA2").await;
    let from_b = read_until(&mut b, "BBB2").await;
    assert!(
        !from_a.contains("BBB") && !from_a.contains("xQ"),
        "{from_a:?}"
    );
    assert!(
        !from_b.contains("AAA") && !from_b.contains("xP"),
        "{from_b:?}"
    );
    assert_ne!(pid_between_p(&from_a), marked_number(&from_b, 'Q').unwrap());
    hub.stop_session(session).await;
}

#[tokio::test]
async fn a_second_connection_to_a_shell_replaces_only_that_shells_first() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let session = SessionId(1);
    put_layout(&hub, 1, &["a", "b"]).await;
    let mut first_a = hub.attach(session, "a", cwd.path()).await.unwrap();
    let mut b = hub.attach(session, "b", cwd.path()).await.unwrap();
    let second_a = hub.attach(session, "a", cwd.path()).await.unwrap();
    // The old connection to `a` ends as replaced; `b` is untouched.
    tokio::time::timeout(TIMEOUT, async { while first_a.recv().await.is_some() {} })
        .await
        .unwrap();
    assert!(first_a.was_replaced());
    assert!(!b.was_replaced());
    hub.input(session, "b", b.id, b"echo $((6*7))\n".to_vec());
    read_until(&mut b, "\n42").await;
    drop(second_a);
    hub.stop_session(session).await;
}

#[tokio::test]
async fn attaching_outside_the_layout_is_refused() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let session = SessionId(1);
    // No layout yet, then a layout without the shell.
    assert!(matches!(
        hub.attach(session, "a", cwd.path()).await,
        Err(serpiff_server::terminal::AttachError::NotInLayout)
    ));
    put_layout(&hub, 1, &["a"]).await;
    assert!(matches!(
        hub.attach(session, "b", cwd.path()).await,
        Err(serpiff_server::terminal::AttachError::NotInLayout)
    ));
    assert!(hub.attach(session, "a", cwd.path()).await.is_ok());
    hub.stop_session(session).await;
}

#[tokio::test]
async fn command_running_is_true_when_any_shell_has_a_command() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let session = SessionId(1);
    put_layout(&hub, 1, &["a", "b"]).await;
    let mut a = hub.attach(session, "a", cwd.path()).await.unwrap();
    let mut b = hub.attach(session, "b", cwd.path()).await.unwrap();
    hub.input(session, "a", a.id, b"echo READY$((1+1))\n".to_vec());
    hub.input(session, "b", b.id, b"echo READY$((1+1))\n".to_vec());
    read_until(&mut a, "READY2").await;
    read_until(&mut b, "READY2").await;
    wait_for_command_running(&hub, 1, false).await;

    hub.input(session, "b", b.id, b"sleep 30\n".to_vec());
    wait_for_command_running(&hub, 1, true).await;
    hub.input(session, "b", b.id, vec![3]);
    wait_for_command_running(&hub, 1, false).await;
    hub.stop_session(session).await;
}

#[tokio::test]
async fn stop_session_stops_every_shell_and_drops_the_layout() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let session = SessionId(1);
    put_layout(&hub, 1, &["a", "b"]).await;
    let mut a = hub.attach(session, "a", cwd.path()).await.unwrap();
    let mut b = hub.attach(session, "b", cwd.path()).await.unwrap();
    hub.input(session, "a", a.id, b"echo P$$P\n".to_vec());
    hub.input(session, "b", b.id, b"echo Q$$Q\n".to_vec());
    let pa = read_marked_pid(&mut a, 'P').await;
    let pb = read_marked_pid(&mut b, 'Q').await;
    hub.stop_session(session).await;
    wait_until_dead(pa).await;
    wait_until_dead(pb).await;
    // Both channels end (after what was queued).
    for rx in [&mut a, &mut b] {
        tokio::time::timeout(TIMEOUT, async { while rx.recv().await.is_some() {} })
            .await
            .unwrap();
    }
    assert!(!hub.has_shell(session, "a").await);
    assert!(hub.layout(session).await.is_err(), "refused after the stop");
    hub.allow_session(session);
    // The old layout does not come back: the next read starts afresh.
    let (layout, _) = hub.layout(session).await.unwrap();
    assert!(!layout.contains_shell("a"));
}

#[tokio::test]
async fn the_layout_starts_as_one_tab_and_reports_each_shells_state() {
    let server = serve(Some("tok")).await;
    let uri = format!("/api/sessions/{}/terminals", server.session_id);
    let (status, body) = server.http_json("GET", &uri, None).await;
    assert_eq!(status, 200, "{body}");
    let tabs = body["layout"]["tabs"].as_array().unwrap();
    assert_eq!(tabs.len(), 1);
    let panes = tabs[0]["panes"].as_array().unwrap();
    assert_eq!(panes.len(), 1);
    assert_eq!(tabs[0]["sizes"], serde_json::json!([1.0]));
    assert_eq!(body["layout"]["active_tab"], tabs[0]["id"]);
    let shell = panes[0].as_str().unwrap().to_string();
    assert_eq!(body["shells"][&shell]["state"], "none");

    // Asking again keeps the same layout.
    let (_, again) = server.http_json("GET", &uri, None).await;
    assert_eq!(again["layout"], body["layout"]);

    let mut ws = server.connect_shell(&shell).await.unwrap();
    ws_wait_replayed(&mut ws).await;
    let (_, running) = server.http_json("GET", &uri, None).await;
    assert_eq!(running["shells"][&shell]["state"], "running");
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_busy_shell_is_reported_busy_and_an_exited_one_exited() {
    let server = serve(Some("tok")).await;
    let uri = format!("/api/sessions/{}/terminals", server.session_id);
    let (status, _) = server
        .http_json("PUT", &uri, Some(layout_of(&["a", "b"])))
        .await;
    assert_eq!(status, 204);
    let mut a = server.connect_shell("a").await.unwrap();
    let mut b = server.connect_shell("b").await.unwrap();
    ws_wait_replayed(&mut a).await;
    ws_wait_replayed(&mut b).await;
    a.send(Message::Binary(b"sleep 30\n".to_vec().into()))
        .await
        .unwrap();
    b.send(Message::Binary(b"exit\n".to_vec().into()))
        .await
        .unwrap();
    let started = std::time::Instant::now();
    loop {
        let (_, body) = server.http_json("GET", &uri, None).await;
        if body["shells"]["a"]["state"] == "busy" && body["shells"]["b"]["state"] == "exited" {
            break;
        }
        assert!(started.elapsed() < TIMEOUT, "{body}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    server.hub.stop_all().await;
}

#[tokio::test]
async fn putting_a_layout_validates_it() {
    let server = serve(Some("tok")).await;
    let uri = format!("/api/sessions/{}/terminals", server.session_id);
    let tab = |id: &str, panes: Vec<&str>, sizes: Vec<f64>| serde_json::json!({ "id": id, "panes": panes, "sizes": sizes });
    let layout = |tabs: Vec<serde_json::Value>| serde_json::json!({ "tabs": tabs, "active_tab": "t1", "focused": {} });
    let bad = [
        // Five panes in a tab.
        layout(vec![tab("t1", vec!["a", "b", "c", "d", "e"], vec![0.2; 5])]),
        // Nine shells over three tabs.
        layout(vec![
            tab("t1", vec!["a", "b", "c", "d"], vec![0.25; 4]),
            tab("t2", vec!["e", "f", "g", "h"], vec![0.25; 4]),
            tab("t3", vec!["i"], vec![1.0]),
        ]),
        // A shell id twice, in two tabs; a tab id twice.
        layout(vec![
            tab("t1", vec!["a"], vec![1.0]),
            tab("t2", vec!["a"], vec![1.0]),
        ]),
        layout(vec![
            tab("t1", vec!["a"], vec![1.0]),
            tab("t1", vec!["b"], vec![1.0]),
        ]),
        // Sizes: wrong count, wrong sum, not positive.
        layout(vec![tab("t1", vec!["a", "b"], vec![1.0])]),
        layout(vec![tab("t1", vec!["a", "b"], vec![0.5, 0.7])]),
        layout(vec![tab("t1", vec!["a", "b"], vec![1.5, -0.5])]),
        // A bad id, an active tab that is not a tab.
        layout(vec![tab("t 1", vec!["a"], vec![1.0])]),
        serde_json::json!({ "tabs": [tab("t1", vec!["a"], vec![1.0])], "active_tab": "x" }),
        // A focused shell that is not in its tab.
        serde_json::json!({
            "tabs": [tab("t1", vec!["a"], vec![1.0]), tab("t2", vec!["b"], vec![1.0])],
            "active_tab": "t1",
            "focused": { "t1": "b" },
        }),
        // Not a layout at all.
        serde_json::json!({ "tabs": "no" }),
    ];
    for body in bad {
        let (status, response) = server.http_json("PUT", &uri, Some(body.clone())).await;
        assert_eq!(status, 400, "{body} -> {response}");
    }
    // None of it changed the layout; a valid one (a tab may have no `focused`
    // entry) is stored.
    let ok = serde_json::json!({
        "tabs": [tab("t1", vec!["a", "b"], vec![0.4, 0.6]), tab("t2", vec!["c"], vec![1.0])],
        "active_tab": "t2",
        "focused": { "t1": "b" },
    });
    let (status, _) = server.http_json("PUT", &uri, Some(ok.clone())).await;
    assert_eq!(status, 204);
    let (_, body) = server.http_json("GET", &uri, None).await;
    assert_eq!(body["layout"], ok);
}

#[tokio::test]
async fn an_unknown_session_is_404_for_the_layout() {
    let server = serve(Some("tok")).await;
    let uri = "/api/sessions/9999/terminals";
    assert_eq!(server.http_json("GET", uri, None).await.0, 404);
    let (status, _) = server.http_json("PUT", uri, Some(layout_of(&["a"]))).await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn a_session_being_stopped_refuses_the_layout() {
    let server = serve(Some("tok")).await;
    let uri = format!("/api/sessions/{}/terminals", server.session_id);
    server.hub.stop_session(SessionId(server.session_id)).await;
    assert_eq!(server.http_json("GET", &uri, None).await.0, 409);
    let (status, _) = server.http_json("PUT", &uri, Some(layout_of(&["a"]))).await;
    assert_eq!(status, 409);
    // Allowed again (a failed deletion): the layout works again.
    server.hub.allow_session(SessionId(server.session_id));
    let (status, _) = server.http_json("PUT", &uri, Some(layout_of(&["a"]))).await;
    assert_eq!(status, 204);
    server.hub.stop_all().await;
    assert_eq!(server.http_json("GET", &uri, None).await.0, 409);
}

#[tokio::test]
async fn the_websocket_needs_a_shell_that_is_in_the_layout() {
    let server = serve(Some("tok")).await;
    let origin = format!("http://127.0.0.1:{}", server.port);
    // No `shell`, or a malformed one: 400.
    let no_shell = format!(
        "ws://127.0.0.1:{}/api/sessions/{}/terminal?token=tok",
        server.port, server.session_id
    );
    for url in [
        no_shell.clone(),
        format!("{no_shell}&shell="),
        format!("{no_shell}&shell=a%20b"),
        format!("{no_shell}&shell={}", "x".repeat(33)),
    ] {
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
        let result = tokio_tungstenite::connect_async(request)
            .await
            .map(|(ws, _)| ws);
        assert_eq!(refusal(result), 400);
    }
    // A shell that is not in the layout: 404 (also before any layout exists).
    assert_eq!(refusal(server.connect_shell("nope").await), 404);
    put_layout(&server.hub, server.session_id, &["a"]).await;
    assert_eq!(refusal(server.connect_shell("nope").await), 404);
    assert!(server.connect_shell("a").await.is_ok());
    server.hub.stop_all().await;
}

#[tokio::test]
async fn a_second_websocket_to_a_shell_closes_the_first_with_4001_and_not_the_other() {
    let server = serve(Some("tok")).await;
    put_layout(&server.hub, server.session_id, &["a", "b"]).await;
    let mut first_a = server.connect_shell("a").await.unwrap();
    let mut b = server.connect_shell("b").await.unwrap();
    ws_wait_replayed(&mut first_a).await;
    ws_wait_replayed(&mut b).await;
    let mut second_a = server.connect_shell("a").await.unwrap();
    assert_eq!(ws_close_code(&mut first_a).await, Some(4001));
    // The second connection and the other shell both work.
    second_a
        .send(Message::Binary(b"echo AAA$((1+1))\n".to_vec().into()))
        .await
        .unwrap();
    b.send(Message::Binary(b"echo BBB$((1+1))\n".to_vec().into()))
        .await
        .unwrap();
    let from_a = ws_read_until(&mut second_a, "AAA2").await;
    let from_b = ws_read_until(&mut b, "BBB2").await;
    assert!(!from_a.contains("BBB2") && !from_b.contains("AAA2"));
    server.hub.stop_all().await;
}

#[tokio::test]
async fn putting_a_layout_without_a_shell_stops_it_and_closes_its_websocket() {
    let server = serve(Some("tok")).await;
    let uri = format!("/api/sessions/{}/terminals", server.session_id);
    let (status, _) = server
        .http_json("PUT", &uri, Some(layout_of(&["a", "b"])))
        .await;
    assert_eq!(status, 204);
    let mut a = server.connect_shell("a").await.unwrap();
    let mut b = server.connect_shell("b").await.unwrap();
    b.send(Message::Binary(b"echo P$$P\n".to_vec().into()))
        .await
        .unwrap();
    let seen = ws_read_until_with(&mut b, "pid", |t| marked_number(t, 'P').is_some()).await;
    let pid = pid_between_p(&seen);
    ws_wait_replayed(&mut a).await;

    let (status, _) = server.http_json("PUT", &uri, Some(layout_of(&["a"]))).await;
    assert_eq!(status, 204);
    assert_eq!(ws_close_code(&mut b).await, Some(1001));
    wait_until_dead(pid).await;
    // `a` keeps working, and `b` can no longer be connected to.
    a.send(Message::Binary(b"echo $((6*7))\n".to_vec().into()))
        .await
        .unwrap();
    ws_read_until(&mut a, "\n42").await;
    assert_eq!(refusal(server.connect_shell("b").await), 404);
    server.hub.stop_all().await;
}

#[tokio::test]
async fn discard_session_stops_every_shell_drops_the_layout_and_releases_the_connections() {
    let hub = sh_hub();
    let cwd = TempDir::new().unwrap();
    let session = SessionId(1);
    put_layout(&hub, 1, &["a", "b"]).await;
    let mut a = hub.attach(session, "a", cwd.path()).await.unwrap();
    let mut b = hub.attach(session, "b", cwd.path()).await.unwrap();
    hub.input(session, "a", a.id, b"echo P$$P\n".to_vec());
    hub.input(session, "b", b.id, b"echo Q$$Q\n".to_vec());
    let pa = read_marked_pid(&mut a, 'P').await;
    let pb = read_marked_pid(&mut b, 'Q').await;
    hub.discard_session(session).await;
    wait_until_dead(pa).await;
    wait_until_dead(pb).await;
    for rx in [&mut a, &mut b] {
        tokio::time::timeout(TIMEOUT, async { while rx.recv().await.is_some() {} })
            .await
            .unwrap();
    }
    assert!(a.was_released() && b.was_released());
    assert!(!hub.has_shell(session, "a").await && !hub.has_shell(session, "b").await);
    // Not refused: the next layout is the initial one.
    let (layout, _) = hub.layout(session).await.unwrap();
    assert!(!layout.contains_shell("a"));
}

#[tokio::test]
async fn a_layout_without_tabs_stops_every_shell_and_the_next_get_starts_afresh() {
    let server = serve(Some("tok")).await;
    let uri = format!("/api/sessions/{}/terminals", server.session_id);
    // The initial layout's shell (`s1`) is running.
    let (_, body) = server.http_json("GET", &uri, None).await;
    assert_eq!(body["layout"]["tabs"][0]["panes"][0], "s1");
    let mut s1 = server.connect_shell("s1").await.unwrap();
    ws_wait_replayed(&mut s1).await;
    let (status, _) = server
        .http_json("PUT", &uri, Some(layout_of(&["s1", "b"])))
        .await;
    assert_eq!(status, 204);
    let mut b = server.connect_shell("b").await.unwrap();
    ws_wait_replayed(&mut b).await;

    // Only `tabs` is looked at.
    let (status, _) = server
        .http_json("PUT", &uri, Some(serde_json::json!({ "tabs": [] })))
        .await;
    assert_eq!(status, 204);
    assert_eq!(ws_close_code(&mut s1).await, Some(1001));
    assert_eq!(ws_close_code(&mut b).await, Some(1001));
    assert_eq!(refusal(server.connect_shell("b").await), 404);

    // Not refused: the next GET is the initial layout again, nothing running.
    let (status, body) = server.http_json("GET", &uri, None).await;
    assert_eq!(status, 200);
    assert_eq!(
        body["layout"]["tabs"][0]["panes"],
        serde_json::json!(["s1"])
    );
    assert_eq!(body["shells"]["s1"]["state"], "none");
    server.hub.stop_all().await;
}
