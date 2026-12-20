//! Integration test for the GitHub Viewed-sync syncer
//! (`crates/server/src/github_sync.rs`): spawns it directly (not through
//! `serve`) against a real `AppState` and a throwaway git repo, exercising
//! the actual `tokio::spawn` task and its `spawn_blocking` calls into
//! `SessionService`/`Store` — not just the pure `plan_session_sync` logic
//! already unit-tested in `github_sync.rs` itself.
//!
//! Uses `TokenSource::Env` with `GITHUB_TOKEN` deliberately unset, so the
//! syncer fails at the token step deterministically and without any
//! network call (docs/design.md §1: "テストは...ネットワーク不要なテストのみ").
//! This exercises the whole wiring — session creation seeding
//! `github_sync = 'import'`, the syncer picking it up, a failure recording
//! `github_sync_error` and leaving `state` unchanged, and
//! `Event::SessionUpdated` being broadcast — without ever reaching the real
//! GitHub API.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Notify, broadcast};
use tokio_util::sync::CancellationToken;

use serpiff_core::config::{Config, LspServerConfig, TokenSource};
use serpiff_core::lsp::{LspManager, LspManagerConfig};
use serpiff_core::session::{CreateSession, SessionKind, SessionService};
use serpiff_core::store::{GithubSyncState, NewRepo, Store};
use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

use serpiff_server::github_sync::{SyncerConfig, spawn_github_syncer};
use serpiff_server::{AppState, Event};

/// Builds an upstream bare repo exposing `refs/pull/1/head` (mirroring a
/// GitHub PR ref) and a local clone with `main` tracking it — the offline
/// setup a `pull_request` session's `create_session` needs (it fetches the
/// PR ref directly via `git`, never touches the GitHub API itself).
fn setup_pr_repo() -> (tempfile::TempDir, tempfile::TempDir) {
    let (upstream, _repo) = init_repo();
    write_file(upstream.path(), "base.txt", "base\n");
    commit_all(upstream.path(), "base commit");

    run(upstream.path(), &["checkout", "-q", "-b", "pr-branch"]);
    write_file(upstream.path(), "pr.txt", "pr content\n");
    commit_all(upstream.path(), "pr commit");
    run(upstream.path(), &["checkout", "-q", "main"]);

    let bare_dir = tempfile::TempDir::new().expect("bare tempdir");
    let bare_path = bare_dir.path().join("upstream.git");
    run(
        bare_dir.path(),
        &[
            "clone",
            "-q",
            "--bare",
            upstream.path().to_str().unwrap(),
            bare_path.to_str().unwrap(),
        ],
    );
    run(&bare_path, &["update-ref", "refs/pull/1/head", "pr-branch"]);

    let (local, _repo) = init_repo();
    run(
        local.path(),
        &["remote", "add", "origin", bare_path.to_str().unwrap()],
    );
    run(local.path(), &["fetch", "-q", "origin"]);
    run(local.path(), &["branch", "main", "origin/main"]);

    (local, bare_dir)
}

#[tokio::test]
async fn syncer_records_a_token_failure_and_broadcasts_session_updated() {
    // `TokenSource::Env` fails at the token step itself when `GITHUB_TOKEN`
    // is unset, with no network call — deterministic on any machine, unlike
    // `TokenSource::Gh`'s real `gh auth token`. But this test doesn't own
    // that env var (mutating it would race with any other test in this
    // binary that reads/writes it, and doing so safely needs `unsafe` in
    // this edition), so it only runs when the ambient environment already
    // has it unset, rather than forcing that itself — same convention as
    // `tests/api.rs`'s `create_pull_request_session_without_base_ref_is_unauthorized_without_a_token`.
    if std::env::var_os("GITHUB_TOKEN").is_some() {
        eprintln!("skipped: GITHUB_TOKEN set");
        return;
    }
    let (local, _bare_dir) = setup_pr_repo();
    let worktrees_dir = tempfile::TempDir::new().expect("worktrees tempdir");

    let store = Store::open_in_memory().expect("open in-memory store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: local.path().to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");

    let config = Config {
        port: 3939,
        // Irrelevant here: this test builds its own `SyncerConfig` and
        // calls `spawn_github_syncer` directly rather than through
        // `serpiff_server::serve`, which is what actually reads this.
        poll_interval_secs: 60,
        worktree_root: worktrees_dir.path().to_path_buf(),
        github_token: TokenSource::Env,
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
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    };
    let service = Arc::new(SessionService::new(store, config));

    let session = service
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::PullRequest { number: 1 },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: None,
        })
        .expect("create pr session");
    assert_eq!(
        service
            .store()
            .get_github_sync(session.id)
            .expect("get_github_sync")
            .state,
        GithubSyncState::Import,
        "a fresh pull_request session starts as import"
    );

    let (events, mut subscriber) = broadcast::channel(16);
    let shutdown = CancellationToken::new();
    let state = AppState {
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
        github_sync: Arc::new(Notify::new()),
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
    };

    let syncer_config = SyncerConfig {
        token_source: TokenSource::Env,
        interval: Duration::from_millis(50),
        enabled: true,
        debounce: Duration::ZERO,
    };
    let handle = spawn_github_syncer(state, syncer_config);

    // With `GITHUB_TOKEN` unset, the very first tick fails at the token
    // step, deterministically and without any network call.
    let event = tokio::time::timeout(Duration::from_secs(2), subscriber.recv())
        .await
        .expect("timed out waiting for a SessionUpdated event")
        .expect("event channel closed unexpectedly");
    match event {
        Event::SessionUpdated { session_id } => assert_eq!(session_id, session.id),
        other => panic!("expected SessionUpdated, got {other:?}"),
    }

    let status = service
        .store()
        .get_github_sync(session.id)
        .expect("get_github_sync");
    assert_eq!(
        status.state,
        GithubSyncState::Import,
        "a token failure leaves the sync state unchanged"
    );
    assert!(
        status.error.is_some(),
        "a token failure records an error message"
    );

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(2), handle)
        .await
        .expect("syncer task did not stop after cancellation")
        .expect("syncer task panicked");
}
