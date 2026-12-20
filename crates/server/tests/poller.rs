//! Integration test for the push-follow poller (`crates/server/src/poller.rs`):
//! spawns it directly (not through `serve`) against a real `AppState` and a
//! throwaway git repo, so it exercises the actual `tokio::spawn` task, its
//! `spawn_blocking` calls into `SessionService`, and the `Event::HeadUpdated`
//! broadcast — not just the pure `plan_tick` logic already unit-tested in
//! `poller.rs` itself.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use serpiff_core::config::{Config, LspServerConfig, TokenSource};
use serpiff_core::lsp::{LspManager, LspManagerConfig};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::Store;
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

use serpiff_server::poller::{PollerConfig, spawn_poller};
use serpiff_server::{AppState, Event, GithubApiOverride};

/// Builds a repo with `origin` pointing at a fake GitHub URL, `main` at one
/// commit, and a `feature` branch one commit ahead — enough for a
/// `LocalBranch` session with a non-empty diff that can later be advanced.
fn setup_repo() -> tempfile::TempDir {
    let (dir, _repo) = init_repo();
    write_file(dir.path(), "a.txt", "hello\n");
    commit_all(dir.path(), "init");
    run(
        dir.path(),
        &["remote", "add", "origin", "git@github.com:o/r.git"],
    );

    run(dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(dir.path(), "a.txt", "hello changed\n");
    commit_all(dir.path(), "feature work");
    run(dir.path(), &["checkout", "-q", "main"]);

    dir
}

/// An `AppState` over a fresh in-memory store, with its worktrees under
/// `worktrees_dir`, publishing on `events`.
fn build_state(
    worktrees_dir: &std::path::Path,
    events: broadcast::Sender<Event>,
    shutdown: CancellationToken,
) -> AppState {
    let store = Store::open_in_memory().expect("open in-memory store");
    let config = Config {
        port: 3939,
        // Irrelevant here: this test builds its own `PollerConfig` and
        // calls `spawn_poller` directly rather than going through
        // `serpiff_server::serve`, which is what actually reads this.
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.to_path_buf(),
        github_token: TokenSource::Gh,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees_dir.join("lfs-cache"),
        cargo_target_root: worktrees_dir.join("cargo-target"),
        kotlin_lsp_root: worktrees_dir.join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees_dir.join("swiftpm-scratch"),
        jdtls_data_root: worktrees_dir.join("jdtls"),
        roslyn_artifacts_root: worktrees_dir.join("csharp"),
        clangd_data_root: worktrees_dir.join("cpp"),
        xcode_data_root: worktrees_dir.join("xcode"),
        lsp_orphans_root: worktrees_dir.join("lsp-orphans"),
        setup_logs_root: worktrees_dir.join("setup-logs"),
        storybook_root: worktrees_dir.join("storybook"),
        bot_avatars_root: worktrees_dir.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));

    AppState {
        service: Arc::clone(&service),
        lsp: Arc::new(LspManager::new(LspManagerConfig {
            enabled: true,
            go: LspServerConfig {
                command: "gopls".to_string(),
                args: Vec::new(),
                max_servers: 2,
                enabled: true,
            },
            typescript: LspServerConfig {
                command: "tsc".to_string(),
                args: vec!["--lsp".to_string(), "--stdio".to_string()],
                max_servers: 2,
                enabled: true,
            },
            rust: LspServerConfig {
                command: "rust-analyzer".to_string(),
                args: Vec::new(),
                max_servers: 1,
                enabled: true,
            },
            kotlin: LspServerConfig {
                command: "kotlin-lsp".to_string(),
                args: vec!["--stdio".to_string()],
                max_servers: 1,
                enabled: true,
            },
            cpp: LspServerConfig {
                command: "clangd".to_string(),
                args: Vec::new(),
                max_servers: 1,
                enabled: true,
            },
            perl: LspServerConfig {
                command: "perl-lsp".to_string(),
                args: Vec::new(),
                max_servers: 1,
                enabled: true,
            },
            swift: LspServerConfig {
                command: "sourcekit-lsp".to_string(),
                args: Vec::new(),
                max_servers: 1,
                enabled: true,
            },
            java: LspServerConfig {
                command: "jdtls".to_string(),
                args: Vec::new(),
                max_servers: 1,
                enabled: true,
            },
            csharp: LspServerConfig {
                command: "roslyn-language-server".to_string(),
                args: vec!["--stdio".to_string()],
                max_servers: 1,
                enabled: true,
            },
            python: LspServerConfig {
                command: "ty".to_string(),
                args: vec!["server".to_string()],
                max_servers: 2,
                enabled: true,
            },
            cargo_target_root: PathBuf::from("/cargo-target"),
            kotlin_system_path_root: PathBuf::from("/kotlin-lsp"),
            swiftpm_scratch_root: PathBuf::from("/swiftpm-scratch"),
            jdtls_data_root: PathBuf::from("/jdtls"),
            roslyn_artifacts_root: PathBuf::from("/csharp"),
            clangd_data_root: PathBuf::from("/cpp"),
            xcode_data_root: PathBuf::from("/xcode"),
            lsp_orphans_root: PathBuf::from("/lsp-orphans"),
        })),
        events,
        shutdown: shutdown.clone(),
        github_sync: Arc::new(tokio::sync::Notify::new()),
        auth_token: None,
        open_session: None,
        cli_errors: None,
        whats_new: None,
        chat_resume: None,
        lfs_batch_base_url: None,
        lfs_github_token_override: None,
        lsp_trust_cache: Default::default(),
        call_marks: Default::default(),
        polled_at: Default::default(),
        recent_reviews: Default::default(),
        review_requests: Default::default(),
        removing_sessions: Default::default(),
        github_api_override: None,
        consent: None,
        lsp_updates: Default::default(),
        voice: Default::default(),
        keep_awake: Default::default(),
        remote: Default::default(),
        tailscale: Default::default(),
        storybook: serpiff_server::test_storybook_registry(Arc::clone(&service)),
        suggestions: Default::default(),
        questions: Default::default(),
        terminal: Default::default(),
        claude_chat: Default::default(),
        commit_worktrees: Default::default(),
        setup: Default::default(),
        clones: Default::default(),
    }
}

#[tokio::test]
async fn poller_publishes_head_updated_for_a_local_branch_session_and_stops_on_cancel() {
    let repo_dir = setup_repo();
    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");

    let (events, mut subscriber) = broadcast::channel(16);
    let shutdown = CancellationToken::new();
    let state = build_state(worktrees_dir.path(), events, shutdown.clone());
    let service = Arc::clone(&state.service);

    let repo = service
        .register_repo(repo_dir.path(), None)
        .expect("register repo");
    let session = service
        .create_session(CreateSession {
            repo_id: repo.id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create session");
    let old_head = session.head_sha.clone();

    let poller_config = PollerConfig {
        interval: Duration::from_millis(100),
        token_source: TokenSource::Gh,
    };
    let handle = spawn_poller(state, poller_config);

    // Advance `feature` past the session's current head; the poller should
    // notice on its next 100ms tick and call `refresh`, which moves the
    // head and broadcasts `Event::HeadUpdated`.
    run(repo_dir.path(), &["checkout", "-q", "feature"]);
    write_file(repo_dir.path(), "a.txt", "hello changed again\n");
    commit_all(repo_dir.path(), "more feature work");
    run(repo_dir.path(), &["checkout", "-q", "main"]);
    let new_head = serpiff_core::git::Repo::open(repo_dir.path())
        .expect("open repo")
        .rev_parse("feature")
        .expect("rev-parse feature");

    let event = tokio::time::timeout(Duration::from_secs(2), subscriber.recv())
        .await
        .expect("timed out waiting for a HeadUpdated event")
        .expect("event channel closed unexpectedly");

    match event {
        Event::HeadUpdated {
            session_id,
            old_head: got_old_head,
            new_head: got_new_head,
        } => {
            assert_eq!(session_id, session.id);
            assert_eq!(got_old_head, old_head);
            assert_eq!(got_new_head, new_head);
        }
        other => panic!("expected HeadUpdated, got {other:?}"),
    }

    // Cancelling the shared shutdown token should end the poller's loop
    // promptly (well within its own 100ms tick interval).
    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("poller task did not stop after cancellation")
        .expect("poller task panicked");
}

/// Waits for the next event, panicking if none arrives in time.
async fn next_event(rx: &mut broadcast::Receiver<Event>) -> Event {
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("timed out waiting for an event")
        .expect("event channel closed unexpectedly")
}

/// A poll that cannot follow a branch session's head stores its error in
/// `poll_error` and broadcasts `SessionUpdated`; once the branch is back, the
/// next poll clears it and broadcasts again (docs/design.md §1 "巡回の失敗の
/// 通知").
#[tokio::test]
async fn poller_records_and_clears_poll_error_for_a_local_branch_session() {
    let repo_dir = setup_repo();
    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");
    let (events, mut subscriber) = broadcast::channel(64);
    let shutdown = CancellationToken::new();
    let state = build_state(worktrees_dir.path(), events, shutdown.clone());
    let service = Arc::clone(&state.service);
    let repo = service
        .register_repo(repo_dir.path(), None)
        .expect("register repo");
    let session = service
        .create_session(CreateSession {
            repo_id: repo.id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create session");
    let poll_error = || {
        service
            .store()
            .get_session(session.id)
            .expect("get session")
            .expect("session exists")
            .poll_error
    };

    // The branch disappears before the poller starts.
    run(repo_dir.path(), &["branch", "-q", "-m", "feature", "gone"]);
    let handle = spawn_poller(
        state,
        PollerConfig {
            interval: Duration::from_millis(100),
            token_source: TokenSource::Gh,
        },
    );
    match next_event(&mut subscriber).await {
        Event::SessionUpdated { session_id } => assert_eq!(session_id, session.id),
        other => panic!("expected SessionUpdated, got {other:?}"),
    }
    assert!(poll_error().is_some_and(|e| !e.is_empty()));

    // Back again: the next tick clears it.
    run(repo_dir.path(), &["branch", "-q", "-m", "gone", "feature"]);
    loop {
        match next_event(&mut subscriber).await {
            Event::SessionUpdated { session_id } if session_id == session.id => break,
            _ => {}
        }
    }
    assert_eq!(poll_error(), None);

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("poller task did not stop after cancellation")
        .expect("poller task panicked");
}

/// A poll that finishes without a failure sets the session's `polled_at` and
/// broadcasts `Polled`; one that fails leaves the last value and broadcasts
/// nothing of the kind (docs/design.md §38 "同期した時刻").
#[tokio::test]
async fn poller_sets_polled_at_on_success_and_keeps_it_on_failure() {
    let repo_dir = setup_repo();
    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");
    let (events, mut subscriber) = broadcast::channel(256);
    let shutdown = CancellationToken::new();
    let state = build_state(worktrees_dir.path(), events, shutdown.clone());
    let polled_at = Arc::clone(&state.polled_at);
    let service = Arc::clone(&state.service);
    let repo = service
        .register_repo(repo_dir.path(), None)
        .expect("register repo");
    let session = service
        .create_session(CreateSession {
            repo_id: repo.id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create session");
    assert!(polled_at.lock().unwrap().get(&session.id).is_none());

    let handle = spawn_poller(
        state,
        PollerConfig {
            interval: Duration::from_millis(100),
            token_source: TokenSource::Gh,
        },
    );
    let at = loop {
        if let Event::Polled { session_ids, at } = next_event(&mut subscriber).await
            && session_ids.contains(&session.id)
        {
            break at;
        }
    };
    assert!(at.ends_with('Z'), "{at}");
    let stored = *polled_at
        .lock()
        .unwrap()
        .get(&session.id)
        .expect("polled_at");

    // The branch disappears: the failure is recorded, and no `Polled` follows.
    run(repo_dir.path(), &["branch", "-q", "-m", "feature", "gone"]);
    loop {
        if let Event::SessionUpdated { session_id } = next_event(&mut subscriber).await
            && session_id == session.id
        {
            break;
        }
    }
    // Let a few failing ticks go by.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut polled_after_failure = false;
    while let Ok(event) = subscriber.try_recv() {
        polled_after_failure |= matches!(event, Event::Polled { .. });
    }
    // A `Polled` queued between the success and the failure is possible only
    // before the `SessionUpdated` we waited for; none may come after it.
    assert!(
        !polled_after_failure,
        "a failing poll must not set polled_at"
    );
    let last = *polled_at
        .lock()
        .unwrap()
        .get(&session.id)
        .expect("polled_at");
    assert!(last >= stored);
    // Nothing moves it any more.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(*polled_at.lock().unwrap().get(&session.id).unwrap(), last);

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("poller task did not stop after cancellation")
        .expect("poller task panicked");
}

/// A GitHub mock for the Checks tests: `GET /repos/o/r/pulls` lists one open PR
/// of `feature` (head `a` * 40), `POST /graphql` answers a failing rollup and is
/// counted.
async fn spawn_github_mock() -> (String, Arc<std::sync::atomic::AtomicUsize>) {
    let (url, calls, _) = spawn_github_mock_with(Default::default()).await;
    (url, calls)
}

/// [`spawn_github_mock`] whose answer also carries `p0: pullRequest { mergeable
/// headRefOid }` (head `a` * 40) with the current text of `mergeable`
/// (Issue #1202), which a test may change meanwhile.
async fn spawn_github_mock_with(
    mergeable: Arc<std::sync::Mutex<String>>,
) -> (
    String,
    Arc<std::sync::atomic::AtomicUsize>,
    Arc<std::sync::Mutex<String>>,
) {
    use std::sync::atomic::Ordering;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let graphql_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&graphql_calls);
    let sha = "a".repeat(40);
    let pulls = serde_json::json!([{
        "number": 3, "title": "PR 3", "state": "open", "draft": false, "merged_at": null,
        "head": { "sha": sha, "ref": "feature", "repo": { "full_name": "o/r", "private": false } },
        "base": { "sha": sha, "ref": "main", "repo": { "full_name": "o/r", "private": false } },
    }])
    .to_string();
    let shared_mergeable = Arc::clone(&mergeable);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let (counter, pulls) = (Arc::clone(&counter), pulls.clone());
            let graphql = serde_json::json!({"data": {"r0": {
                "c0": {"statusCheckRollup": {"contexts": {
                    "checkRunCountsByState": [{"state": "FAILURE", "count": 1}],
                    "statusContextCountsByState": []}}},
                "p0": {"mergeable": shared_mergeable.lock().unwrap().clone(),
                       "headRefOid": "a".repeat(40)},
            }}})
            .to_string();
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
                let body = if target == "/graphql" {
                    counter.fetch_add(1, Ordering::SeqCst);
                    graphql
                } else {
                    pulls
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    (url, graphql_calls, mergeable)
}

/// Runs the poller against the mock with one `feature` branch session
/// (`develop` as given) and returns the session's stored Checks mark and the
/// number of GraphQL reads once the PR has been detected and a few more ticks
/// passed.
async fn run_checks_case(develop: bool) -> (Option<String>, Option<String>, usize) {
    let repo_dir = setup_repo();
    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");
    let (events, _subscriber) = broadcast::channel(64);
    let shutdown = CancellationToken::new();
    let (url, graphql_calls) = spawn_github_mock().await;
    let mut state = build_state(worktrees_dir.path(), events, shutdown.clone());
    state.github_api_override = Some(Arc::new(GithubApiOverride {
        graphql_url: format!("{url}/graphql"),
        base_url: url,
        token: "tok".to_string(),
        merge_wait: Default::default(),
    }));
    let service = Arc::clone(&state.service);
    let repo = service
        .register_repo(repo_dir.path(), None)
        .expect("register repo");
    let session = service
        .create_session(CreateSession {
            repo_id: repo.id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create session");
    if develop {
        service
            .store()
            .set_session_develop(session.id, true)
            .expect("mark develop");
    }
    let handle = spawn_poller(
        state,
        PollerConfig {
            interval: Duration::from_millis(100),
            token_source: TokenSource::Gh,
        },
    );
    let get = || {
        service
            .store()
            .get_session(session.id)
            .unwrap()
            .expect("session exists")
    };
    // The PR is detected, and its Checks are read in the same tick.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while get().branch_pr.is_none() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the PR was not detected"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(600)).await;
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
    let s = get();
    assert_eq!(
        s.branch_pr.as_ref().and_then(|p| p.head_sha.clone()),
        Some("a".repeat(40))
    );
    (
        s.checks_state.map(|c| c.as_str().to_string()),
        s.checks_sha,
        graphql_calls.load(std::sync::atomic::Ordering::SeqCst),
    )
}

/// Issue #1152, docs/design.md §29 "Develop の一覧": the tick that detects a
/// Develop branch session's PR also reads and stores the PR head's Checks.
#[tokio::test]
async fn poller_reads_the_checks_of_a_develop_branch_sessions_pr_head() {
    let (state, sha, calls) = run_checks_case(true).await;
    assert_eq!(state.as_deref(), Some("failing"));
    assert_eq!(sha, Some("a".repeat(40)));
    assert!(calls >= 1);
}

/// A branch session that is not a Develop one has no mark anywhere, so its PR
/// head is never read.
#[tokio::test]
async fn poller_does_not_read_the_checks_of_a_non_develop_branch_session() {
    let (state, sha, calls) = run_checks_case(false).await;
    assert_eq!((state, sha, calls), (None, None, 0));
}

/// Starts the poller on a Develop `feature` branch session against the mock
/// whose `mergeable` starts as given; returns what a test needs to watch.
async fn start_conflict_case(
    mergeable: &str,
) -> (
    Arc<SessionService>,
    serpiff_core::store::SessionId,
    Arc<std::sync::Mutex<String>>,
    broadcast::Receiver<Event>,
    CancellationToken,
    tokio::task::JoinHandle<()>,
    tempfile::TempDir,
    tempfile::TempDir,
) {
    let repo_dir = setup_repo();
    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");
    let (events, subscriber) = broadcast::channel(256);
    let shutdown = CancellationToken::new();
    let mergeable = Arc::new(std::sync::Mutex::new(mergeable.to_string()));
    let (url, _, mergeable) = spawn_github_mock_with(mergeable).await;
    let mut state = build_state(worktrees_dir.path(), events, shutdown.clone());
    state.github_api_override = Some(Arc::new(GithubApiOverride {
        graphql_url: format!("{url}/graphql"),
        base_url: url,
        token: "tok".to_string(),
        merge_wait: Default::default(),
    }));
    let service = Arc::clone(&state.service);
    let repo = service
        .register_repo(repo_dir.path(), None)
        .expect("register repo");
    let session = service
        .create_session(CreateSession {
            repo_id: repo.id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create session");
    service
        .store()
        .set_session_develop(session.id, true)
        .expect("mark develop");
    let handle = spawn_poller(
        state,
        PollerConfig {
            interval: Duration::from_millis(100),
            token_source: TokenSource::Gh,
        },
    );
    (
        service,
        session.id,
        mergeable,
        subscriber,
        shutdown,
        handle,
        repo_dir,
        worktrees_dir,
    )
}

fn drain_session_updates(
    rx: &mut broadcast::Receiver<Event>,
    id: serpiff_core::store::SessionId,
) -> usize {
    let mut n = 0;
    while let Ok(event) = rx.try_recv() {
        if matches!(event, Event::SessionUpdated { session_id } if session_id == id) {
            n += 1;
        }
    }
    n
}

/// Issue #1202, docs/design.md §59 "コンフリクトの印": the poller reads a Develop
/// branch session's PR together with its Checks, writes the conflict state and
/// head, keeps the old value on `UNKNOWN`, and announces only a change.
#[tokio::test]
async fn poller_reads_the_conflict_state_and_keeps_it_on_unknown() {
    let (service, id, mergeable, mut rx, shutdown, handle, _r, _w) =
        start_conflict_case("CONFLICTING").await;
    let get = || {
        let s = service.store().get_session(id).unwrap().unwrap();
        (
            s.conflict_state.map(|c| c.as_str().to_string()),
            s.conflict_sha,
        )
    };
    let wait_for = |want: &'static str| {
        let get = &get;
        async move {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            while get().0.as_deref() != Some(want) {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "never became {want}"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    };
    wait_for("conflicting").await;
    assert_eq!(get().1, Some("a".repeat(40)));

    // Unchanged reads announce nothing; UNKNOWN keeps the stored value.
    tokio::time::sleep(Duration::from_millis(300)).await;
    drain_session_updates(&mut rx, id);
    *mergeable.lock().unwrap() = "UNKNOWN".to_string();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(get().0.as_deref(), Some("conflicting"));
    assert_eq!(drain_session_updates(&mut rx, id), 0);

    // A new value is written and announced once.
    *mergeable.lock().unwrap() = "MERGEABLE".to_string();
    wait_for("mergeable").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(drain_session_updates(&mut rx, id), 1);

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
}

/// A GitHub mock for the mixed-sessions test: every REST request is a 404,
/// and `POST /graphql` answers from the request's own variables (repository
/// `r0`): commit `s{i}` is a failing rollup for a SHA starting with `b` and a
/// passing one otherwise; pull request `m{j}` is `CONFLICTING` at head `c` * 40
/// for #7 and `MERGEABLE` at head `d` * 40 for any other number. Every GraphQL
/// request's variables are collected.
async fn spawn_dynamic_github_mock() -> (String, Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen: Arc<std::sync::Mutex<Vec<serde_json::Value>>> = Default::default();
    let shared = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let shared = Arc::clone(&shared);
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
                let (status, body) = if target == "/graphql" {
                    let request: serde_json::Value =
                        serde_json::from_slice(&buf[header_end..header_end + length])
                            .unwrap_or_default();
                    let variables = request["variables"]
                        .as_object()
                        .cloned()
                        .unwrap_or_default();
                    shared
                        .lock()
                        .unwrap()
                        .push(serde_json::Value::Object(variables.clone()));
                    let mut repo = serde_json::Map::new();
                    for (key, value) in &variables {
                        if let Some(i) = key.strip_prefix('s') {
                            let state = if value.as_str().is_some_and(|s| s.starts_with('b')) {
                                "FAILURE"
                            } else {
                                "SUCCESS"
                            };
                            repo.insert(
                                format!("c{i}"),
                                serde_json::json!({"statusCheckRollup": {"contexts": {
                                    "checkRunCountsByState": [{"state": state, "count": 1}],
                                    "statusContextCountsByState": []}}}),
                            );
                        } else if let Some(j) = key.strip_prefix('m') {
                            let (mergeable, head) = if value == 7 {
                                ("CONFLICTING", "c")
                            } else {
                                ("MERGEABLE", "d")
                            };
                            repo.insert(
                                format!("p{j}"),
                                serde_json::json!({"mergeable": mergeable,
                                                   "headRefOid": head.repeat(40)}),
                            );
                        }
                    }
                    (200, serde_json::json!({"data": {"r0": repo}}).to_string())
                } else {
                    (404, "{}".to_string())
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
    (url, seen)
}

/// Issue #1202: in one tick a Review `pull_request` (Checks only), a Develop
/// `pull_request` (both) and a Develop branch session whose PR has no head
/// stored (not read at all) each get their own marks, and the Review one's
/// number is never asked about.
#[tokio::test]
async fn poller_routes_checks_and_conflicts_to_the_right_sessions() {
    use serpiff_core::git::Sha;
    use serpiff_core::github::BranchPrState;
    use serpiff_core::store::{BranchPr, NewRepo, NewSession, WorktreeMode};

    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");
    // No `.git`: the default branch is unknown, so the stored `branch_pr` is
    // left as it is by the branch detection.
    let clone_dir = tempfile::TempDir::new().expect("clone tempdir");
    let (events, _subscriber) = broadcast::channel(64);
    let shutdown = CancellationToken::new();
    let (url, requests) = spawn_dynamic_github_mock().await;
    let mut state = build_state(worktrees_dir.path(), events, shutdown.clone());
    state.github_api_override = Some(Arc::new(GithubApiOverride {
        graphql_url: format!("{url}/graphql"),
        base_url: url,
        token: "tok".to_string(),
        merge_wait: Default::default(),
    }));
    let service = Arc::clone(&state.service);
    let store = service.store();
    let repo_id = store
        .insert_repo(&NewRepo {
            path: clone_dir.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("repo");
    let sha = |c: char| -> Sha { c.to_string().repeat(40).parse().unwrap() };
    let insert = |kind: SessionKind, head: char| {
        store
            .insert_session(&NewSession {
                repo_id,
                kind,
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha(head),
                merge_base_sha: sha('0'),
                worktree_path: PathBuf::from("/nonexistent/worktree"),
                worktree_mode: WorktreeMode::Managed,
            })
            .expect("insert session")
    };
    let review_pr = insert(SessionKind::PullRequest { number: 5 }, 'b');
    let develop_pr = insert(SessionKind::PullRequest { number: 7 }, 'c');
    let branch = insert(
        SessionKind::LocalBranch {
            name: "feature".to_string(),
        },
        'e',
    );
    store.set_session_develop(develop_pr, true).unwrap();
    store.set_session_develop(branch, true).unwrap();
    store
        .set_branch_detection(
            branch,
            None,
            Some(Some(&BranchPr {
                number: 9,
                title: "PR 9".to_string(),
                state: BranchPrState::Open,
                head_sha: None,
            })),
            None,
        )
        .unwrap();

    let handle = spawn_poller(
        state,
        PollerConfig {
            interval: Duration::from_millis(100),
            token_source: TokenSource::Gh,
        },
    );
    let marks = |id| {
        let s = store.get_session(id).unwrap().unwrap();
        (
            s.checks_state.map(|c| c.as_str()),
            s.checks_sha,
            s.conflict_state.map(|c| c.as_str()),
            s.conflict_sha,
        )
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while marks(develop_pr).2.is_none() || marks(review_pr).0.is_none() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "marks were not written"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;

    assert_eq!(
        marks(review_pr),
        (Some("failing"), Some("b".repeat(40)), None, None)
    );
    assert_eq!(
        marks(develop_pr),
        (
            Some("success"),
            Some("c".repeat(40)),
            Some("conflicting"),
            Some("c".repeat(40))
        )
    );
    assert_eq!(marks(branch), (None, None, None, None));
    // #5 (the Review session) and #9 (no stored head) are never read.
    let requests = requests.lock().unwrap();
    assert!(!requests.is_empty());
    for variables in requests.iter() {
        let numbers: Vec<u64> = variables
            .as_object()
            .unwrap()
            .iter()
            .filter(|(k, _)| k.starts_with('m'))
            .map(|(_, v)| v.as_u64().unwrap())
            .collect();
        assert!(
            !numbers.contains(&5) && !numbers.contains(&9),
            "{variables}"
        );
    }
}

// -- Issue #1416: following a base branch's tip ------------------------------

/// A GitHub mock for a PR #1 of `o/r` (head `head`, base `A`) whose base
/// branch's tip is the current text of `tip` (`GET git/ref/heads/A`); anything
/// else is a 404.
async fn spawn_base_tip_mock(
    head: Arc<std::sync::Mutex<String>>,
    tip: Arc<std::sync::Mutex<String>>,
) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let (head, tip) = (Arc::clone(&head), Arc::clone(&tip));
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
                let request_head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                let target = request_head
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .to_string();
                let length: usize = request_head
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
                let request_body = String::from_utf8_lossy(&buf[header_end..]).to_string();
                let (status, body) = match target.as_str() {
                    "/repos/o/r/pulls/1" => (
                        200,
                        serde_json::json!({
                            "number": 1, "title": "PR 1", "state": "open", "draft": false,
                            "merged_at": null,
                            "head": { "sha": head.lock().unwrap().clone(), "ref": "B",
                                      "repo": { "full_name": "o/r", "private": false } },
                            "base": { "sha": "0".repeat(40), "ref": "A",
                                      "repo": { "full_name": "o/r", "private": false } },
                        })
                        .to_string(),
                    ),
                    "/repos/o/r/git/ref/heads/A" => (
                        200,
                        serde_json::json!({"ref": "refs/heads/A",
                            "object": {"sha": tip.lock().unwrap().clone(), "type": "commit"}})
                        .to_string(),
                    ),
                    // The review state (always one pending line comment).
                    "/graphql" if request_body.contains("reviews(states") => (
                        200,
                        serde_json::json!({"data": {
                        "viewer": {"login": "reviewer"},
                        "repository": {"pullRequest": {
                            "id": "PR_x",
                            "headRefOid": head.lock().unwrap().clone(),
                            "author": {"login": "author"},
                            "viewerLatestReview": null,
                            "latestOpinionatedReviews": {"nodes": []},
                            "reviews": {"nodes": [
                                {"id": "PRR_1", "comments": {"totalCount": 1}}]},
                        }}}})
                        .to_string(),
                    ),
                    _ => (404, "{}".to_string()),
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
    url
}

struct StackCase {
    service: Arc<SessionService>,
    session_id: serpiff_core::store::SessionId,
    events: broadcast::Receiver<Event>,
    shutdown: CancellationToken,
    handle: tokio::task::JoinHandle<()>,
    upstream: tempfile::TempDir,
    local: tempfile::TempDir,
    tip: Arc<std::sync::Mutex<String>>,
    /// The PR's head as GitHub says.
    head: Arc<std::sync::Mutex<String>>,
    /// The merge-base the session had at the start (the root).
    old_merge_base: serpiff_core::git::Sha,
    /// `main`'s tip: what the merge-base becomes once `A` takes `main` in.
    main_tip: serpiff_core::git::Sha,
    _keep: Vec<tempfile::TempDir>,
}

/// `A` forks off the root, `main` then gets `main.txt`, and PR #1 is `B` off
/// that `main` against `origin/A` as the clone still has it (so the PR session's
/// merge-base is the root). The poller runs against a mock that says `A`'s tip
/// is the clone's one.
async fn start_stack_case() -> StackCase {
    use serpiff_core::git::Repo;
    use serpiff_core::store::NewRepo;

    let (upstream, _) = init_repo();
    write_file(upstream.path(), "base.txt", "base\n");
    commit_all(upstream.path(), "root");
    run(upstream.path(), &["checkout", "-q", "-b", "A"]);
    write_file(upstream.path(), "a.txt", "on A\n");
    commit_all(upstream.path(), "A work");
    run(upstream.path(), &["checkout", "-q", "main"]);
    write_file(upstream.path(), "main.txt", "on main\n");
    commit_all(upstream.path(), "main work");
    run(upstream.path(), &["checkout", "-q", "-b", "B"]);
    write_file(upstream.path(), "b.txt", "on B\n");
    commit_all(upstream.path(), "B work");
    run(upstream.path(), &["checkout", "-q", "main"]);

    let bare_dir = tempfile::TempDir::new().unwrap();
    let bare = bare_dir.path().join("origin.git");
    run(
        bare_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            upstream.path().to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );
    run(
        upstream.path(),
        &["remote", "add", "bare", bare.to_str().unwrap()],
    );
    let (local, _) = init_repo();
    run(
        local.path(),
        &["remote", "add", "origin", bare.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);
    let at = |dir: &std::path::Path, rev: &str| Repo::open(dir).unwrap().rev_parse(rev).unwrap();
    let b_tip = at(local.path(), "origin/B");
    let a_tip = at(local.path(), "origin/A");
    let main_tip = at(local.path(), "origin/main");
    run(&bare, &["update-ref", "refs/pull/1/head", b_tip.as_ref()]);

    let worktrees_dir = tempfile::TempDir::new().unwrap();
    let (events, subscriber) = broadcast::channel(256);
    let shutdown = CancellationToken::new();
    let tip = Arc::new(std::sync::Mutex::new(a_tip.to_string()));
    let head = Arc::new(std::sync::Mutex::new(b_tip.to_string()));
    let url = spawn_base_tip_mock(Arc::clone(&head), Arc::clone(&tip)).await;
    let mut state = build_state(worktrees_dir.path(), events, shutdown.clone());
    state.github_api_override = Some(Arc::new(GithubApiOverride {
        graphql_url: format!("{url}/graphql"),
        base_url: url,
        token: "tok".to_string(),
        merge_wait: Default::default(),
    }));
    let service = Arc::clone(&state.service);
    let repo_id = service
        .store()
        .insert_repo(&NewRepo {
            path: local.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("repo");
    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: Some("origin/A".to_string()),
            external_worktree: None,
        })
        .expect("create session");
    assert_ne!(session.merge_base_sha, main_tip, "the base is stale");
    let handle = spawn_poller(
        state,
        PollerConfig {
            interval: Duration::from_millis(100),
            token_source: TokenSource::Gh,
        },
    );
    // A few quiet ticks: the first one checks the session once.
    tokio::time::sleep(Duration::from_millis(600)).await;
    StackCase {
        service,
        session_id: session.id,
        events: subscriber,
        shutdown,
        handle,
        upstream,
        local,
        tip,
        head,
        old_merge_base: session.merge_base_sha,
        main_tip,
        _keep: vec![worktrees_dir, bare_dir],
    }
}

impl StackCase {
    /// `A` on the remote takes in `main`; returns its new tip.
    fn advance_a(&self) -> String {
        let d = self.upstream.path();
        run(d, &["checkout", "-q", "A"]);
        run(d, &["merge", "-q", "--no-edit", "main"]);
        run(d, &["push", "-q", "bare", "A"]);
        run(d, &["checkout", "-q", "main"]);
        serpiff_core::git::Repo::open(d)
            .unwrap()
            .rev_parse("A")
            .unwrap()
            .to_string()
    }

    fn merge_base(&self) -> serpiff_core::git::Sha {
        self.service
            .store()
            .get_session(self.session_id)
            .unwrap()
            .unwrap()
            .merge_base_sha
    }

    async fn expect_head_updated(&mut self) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, self.events.recv()).await {
                Ok(Ok(Event::HeadUpdated {
                    session_id,
                    old_head,
                    new_head,
                })) if session_id == self.session_id => {
                    assert_eq!(old_head, new_head, "only the merge-base moved");
                    return;
                }
                Ok(Ok(_)) => {}
                other => panic!("no HeadUpdated for the session: {other:?}"),
            }
        }
    }

    async fn stop(self) {
        self.shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(2), self.handle).await;
    }
}

/// The base branch moves on GitHub: one tick fetches it and computes the
/// merge-base again, announced as a `HeadUpdated` with an unchanged head.
#[tokio::test]
async fn poller_follows_the_base_branchs_tip() {
    let mut c = start_stack_case().await;
    assert_eq!(c.merge_base(), c.old_merge_base, "nothing moved yet");
    let new_tip = c.advance_a();
    *c.tip.lock().unwrap() = new_tip;
    c.expect_head_updated().await;
    assert_eq!(c.merge_base(), c.main_tip);
    c.stop().await;
}

/// The clone's `origin/A` was already moved by something else (a push from the
/// same clone, another session's fetch): the local ref equals GitHub's tip, yet
/// the session's merge-base is still computed against the old one.
#[tokio::test]
async fn poller_recomputes_a_session_whose_local_base_is_already_at_the_tip() {
    let mut c = start_stack_case().await;
    let new_tip = c.advance_a();
    run(c.local.path(), &["fetch", "-q", "origin", "A"]);
    assert_eq!(c.merge_base(), c.old_merge_base);
    *c.tip.lock().unwrap() = new_tip;
    c.expect_head_updated().await;
    assert_eq!(c.merge_base(), c.main_tip);
    c.stop().await;
}

/// A pending line comment holds the new head back (`remote_head`), but the base
/// moving is not held: the merge-base is computed again, announced, and the
/// hold stays.
#[tokio::test]
async fn poller_follows_the_base_of_a_held_session() {
    let mut c = start_stack_case().await;
    let held_head = "c".repeat(40);
    let new_tip = c.advance_a();
    *c.head.lock().unwrap() = held_head.clone();
    // The hold lands first; only then does the base move (otherwise the base
    // check could run before the head is seen, which is not the case under test).
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while c
        .service
        .store()
        .get_session(c.session_id)
        .unwrap()
        .unwrap()
        .remote_head
        .is_none()
    {
        assert!(tokio::time::Instant::now() < deadline, "never held");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        c.merge_base(),
        c.old_merge_base,
        "the base has not moved yet"
    );
    *c.tip.lock().unwrap() = new_tip;
    c.expect_head_updated().await;
    assert_eq!(c.merge_base(), c.main_tip);
    let record = c
        .service
        .store()
        .get_session(c.session_id)
        .unwrap()
        .unwrap();
    assert_eq!(record.remote_head.map(|h| h.to_string()), Some(held_head));
    c.stop().await;
}

// -- Issue #1507: pausing REST when the allowance runs low -------------------

/// Counters of the calls a rate-limit mock saw.
struct RateLimitCalls {
    pull: std::sync::atomic::AtomicUsize,
    branch_pulls: std::sync::atomic::AtomicUsize,
}

/// A GitHub mock whose `GET .../repos/o/r/pulls/5` answers PR #5 (head `b`*40,
/// base `main`) and `GET .../repos/o/r/pulls?head=...` answers `[]`, both with
/// the given `X-RateLimit-*` headers; anything else is a 404. The base URL
/// carries a path unique to this mock (`/rl-N`): core keeps the rate-limit
/// record per base URL in a static, and a reused port must not make another
/// test's poller pause.
async fn spawn_rate_limited_mock(remaining: u64, reset: i64) -> (String, Arc<RateLimitCalls>) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, Ordering::SeqCst);
    let prefix = format!("/rl-{n}");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}{prefix}", listener.local_addr().unwrap());
    let calls = Arc::new(RateLimitCalls {
        pull: AtomicUsize::new(0),
        branch_pulls: AtomicUsize::new(0),
    });
    let shared = Arc::clone(&calls);
    let sha = "b".repeat(40);
    let pr = serde_json::json!({
        "number": 5, "title": "PR 5", "state": "open", "draft": false, "merged_at": null,
        "head": { "sha": sha, "ref": "feature", "repo": { "full_name": "o/r", "private": false } },
        "base": { "sha": sha, "ref": "main", "repo": { "full_name": "o/r", "private": false } },
    })
    .to_string();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let (calls, pr, prefix) = (Arc::clone(&shared), pr.clone(), prefix.clone());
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
                let target = head.split_whitespace().nth(1).unwrap_or("/");
                let target = target.strip_prefix(prefix.as_str()).unwrap_or("/unknown");
                let (status, body) = if target == "/repos/o/r/pulls/5" {
                    calls.pull.fetch_add(1, Ordering::SeqCst);
                    (200, pr)
                } else if target.starts_with("/repos/o/r/pulls?head=") {
                    calls.branch_pulls.fetch_add(1, Ordering::SeqCst);
                    (200, "[]".to_string())
                } else {
                    (404, "{}".to_string())
                };
                let response = format!(
                    "HTTP/1.1 {status} status\r\nContent-Type: application/json\r\nX-RateLimit-Remaining: {remaining}\r\nX-RateLimit-Reset: {reset}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    (url, calls)
}

/// A running poller against a rate-limit mock with a Review session of PR #5
/// and a `feature` branch session.
struct RestPauseCase {
    service: Arc<SessionService>,
    pr_session: serpiff_core::store::SessionId,
    calls: Arc<RateLimitCalls>,
    shutdown: CancellationToken,
    handle: tokio::task::JoinHandle<()>,
    _dirs: (tempfile::TempDir, tempfile::TempDir, tempfile::TempDir),
}

impl RestPauseCase {
    async fn start(remaining: u64, reset: i64, with_branch_session: bool) -> Self {
        use serpiff_core::git::Sha;
        use serpiff_core::store::{NewRepo, NewSession, WorktreeMode};

        let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");
        let clone_dir = tempfile::TempDir::new().expect("clone tempdir");
        let branch_repo = setup_repo();
        let (events, _subscriber) = broadcast::channel(64);
        let shutdown = CancellationToken::new();
        let (url, calls) = spawn_rate_limited_mock(remaining, reset).await;
        let mut state = build_state(worktrees_dir.path(), events, shutdown.clone());
        state.github_api_override = Some(Arc::new(GithubApiOverride {
            graphql_url: format!("{url}/graphql"),
            base_url: url,
            token: "tok".to_string(),
            merge_wait: Default::default(),
        }));
        let service = Arc::clone(&state.service);
        let store = service.store();
        let sha = |c: char| -> Sha { c.to_string().repeat(40).parse().unwrap() };
        let mut pr_session = None;
        if !with_branch_session {
            let repo_id = store
                .insert_repo(&NewRepo {
                    path: clone_dir.path().to_path_buf(),
                    owner: "o".to_string(),
                    name: "r".to_string(),
                    worktree_root: None,
                })
                .expect("repo");
            pr_session = Some(
                store
                    .insert_session(&NewSession {
                        repo_id,
                        kind: SessionKind::PullRequest { number: 5 },
                        title: None,
                        base_ref: "origin/main".to_string(),
                        head_sha: sha('b'),
                        merge_base_sha: sha('0'),
                        worktree_path: PathBuf::from("/nonexistent/worktree"),
                        worktree_mode: WorktreeMode::Managed,
                    })
                    .expect("insert session"),
            );
        } else {
            let repo = service
                .register_repo(branch_repo.path(), None)
                .expect("register repo");
            service
                .create_session(CreateSession {
                    repo_id: repo.id,
                    kind: SessionKind::LocalBranch {
                        name: "feature".to_string(),
                    },
                    title: None,
                    base_ref: Some("main".to_string()),
                    external_worktree: None,
                })
                .expect("create session");
        }
        let handle = spawn_poller(
            state,
            PollerConfig {
                interval: Duration::from_millis(100),
                token_source: TokenSource::Gh,
            },
        );
        RestPauseCase {
            service,
            pr_session: pr_session.unwrap_or(serpiff_core::store::SessionId(0)),
            calls,
            shutdown,
            handle,
            _dirs: (worktrees_dir, clone_dir, branch_repo),
        }
    }

    fn poll_error(&self) -> Option<String> {
        self.service
            .store()
            .get_session(self.pr_session)
            .unwrap()
            .unwrap()
            .poll_error
    }

    async fn stop(self) {
        self.shutdown.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(2), self.handle).await;
    }
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

const PAUSED_PREFIX: &str =
    "GitHub REST API rate limit is low or exceeded; polling is paused until ";

/// docs/design.md §100: once a response shows fewer than 500 calls left, the
/// poller stops calling `pulls/{n}` until the reset and the PR session's
/// `poll_error` says so. The first tick has no record yet, so it reads once.
#[tokio::test]
async fn poller_pauses_pull_request_reads_when_the_rest_allowance_is_low() {
    let case = RestPauseCase::start(499, unix_now() + 3600, false).await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    let poll_error = case.poll_error().expect("poll_error");
    assert!(poll_error.starts_with(PAUSED_PREFIX), "{poll_error}");
    assert_eq!(case.calls.pull.load(std::sync::atomic::Ordering::SeqCst), 1);
    case.stop().await;
}

/// 500 left is not low, and a reset already past ends the pause: the poller
/// keeps reading every tick and records no error.
#[tokio::test]
async fn poller_keeps_reading_when_the_allowance_is_enough_or_already_reset() {
    for (remaining, reset) in [(500, unix_now() + 3600), (10, unix_now() - 10)] {
        let case = RestPauseCase::start(remaining, reset, false).await;
        tokio::time::sleep(Duration::from_millis(900)).await;
        let calls = case.calls.pull.load(std::sync::atomic::Ordering::SeqCst);
        assert!(calls >= 3, "{calls} calls for remaining {remaining}");
        assert_eq!(case.poll_error(), None);
        case.stop().await;
    }
}

/// The pause ends by itself at the reset: reads resume and `poll_error`
/// goes back to `None`.
#[tokio::test]
async fn poller_resumes_after_the_reset_and_clears_the_poll_error() {
    use std::sync::atomic::Ordering;
    let case = RestPauseCase::start(499, unix_now() + 3, false).await;
    let wait = |want_error: bool| {
        let case = &case;
        async move {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            while case.poll_error().is_some() != want_error {
                assert!(tokio::time::Instant::now() < deadline, "want {want_error}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    };
    wait(true).await;
    let paused_calls = case.calls.pull.load(Ordering::SeqCst);
    assert_eq!(paused_calls, 1);
    wait(false).await;
    assert!(case.calls.pull.load(Ordering::SeqCst) > paused_calls);
    case.stop().await;
}

/// While paused, a branch session's `pulls?head=` detection is not called
/// either (only the very first one, before any record exists, was).
#[tokio::test]
async fn poller_does_not_detect_branch_prs_while_paused() {
    let case = RestPauseCase::start(499, unix_now() + 3600, true).await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(
        case.calls
            .branch_pulls
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    case.stop().await;
}

/// Issue #1512: the poller looks the clone's Develop session up by the branch the clone has
/// checked out, and every other session by its own branch. (One repository here: the per-repository
/// caching of the clone's branch is not distinguishable from a per-session read by this test.)
#[tokio::test]
async fn poller_looks_up_only_the_clones_session_by_the_checked_out_branch() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let repo_dir = setup_repo();
    run(repo_dir.path(), &["branch", "other", "main"]);
    // The clone has `feature` checked out; its Develop session is on `main`.
    run(repo_dir.path(), &["checkout", "-q", "feature"]);
    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");
    let (events, _subscriber) = broadcast::channel(64);
    let shutdown = CancellationToken::new();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let targets: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let seen = Arc::clone(&targets);
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let seen = Arc::clone(&seen);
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
                seen.lock().unwrap().push(target);
                let body = "[]";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    let mut state = build_state(worktrees_dir.path(), events, shutdown.clone());
    state.github_api_override = Some(Arc::new(GithubApiOverride {
        graphql_url: format!("{url}/graphql"),
        base_url: url,
        token: "tok".to_string(),
        merge_wait: Default::default(),
    }));
    let service = Arc::clone(&state.service);
    let repo = service
        .register_repo(repo_dir.path(), None)
        .expect("register repo");
    let clone_session = service
        .create_session(CreateSession {
            repo_id: repo.id,
            kind: SessionKind::LocalBranch {
                name: "main".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: Some(repo_dir.path().to_path_buf()),
        })
        .expect("create the clone's session");
    service
        .store()
        .set_session_develop(clone_session.id, true)
        .expect("mark develop");
    service
        .create_session(CreateSession {
            repo_id: repo.id,
            kind: SessionKind::LocalBranch {
                name: "other".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create a worktree session");

    let handle = spawn_poller(
        state,
        PollerConfig {
            interval: Duration::from_millis(100),
            token_source: TokenSource::Gh,
        },
    );
    let has = |needle: &str| {
        targets
            .lock()
            .unwrap()
            .iter()
            .any(|t| t.contains(&format!("head=o:{needle}")))
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !(has("feature") && has("other")) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "not looked up: {:?}",
            targets.lock().unwrap()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
    // The clone's session was never looked up by its own branch.
    assert!(!has("main"), "{:?}", targets.lock().unwrap());
    let drawn = service
        .store()
        .get_session(clone_session.id)
        .unwrap()
        .unwrap()
        .branch_pr_branch;
    assert_eq!(drawn.as_deref(), Some("feature"));
}
