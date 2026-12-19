//! Integration test for `serve_with` binding on an OS-assigned port and
//! shutting down when its `on_listening` [`CancellationToken`] is cancelled
//! from outside — the exact contract `crates/app` relies on (docs/design.md
//! §17): create the window only once `on_listening` fires (so it always has
//! a real port to load), and end the server by cancelling that same token
//! when the window closes.

use std::net::SocketAddr;
use std::time::Duration;

use tempfile::TempDir;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use serpiff_core::config::Config;
use serpiff_core::server_file::{self, ServerFile, ServerKind};
use serpiff_server::ServeOptions;

#[tokio::test]
async fn serve_with_reports_a_real_port_and_shuts_down_on_external_cancel() {
    let tmp = TempDir::new().expect("tempdir");
    let store_path = tmp.path().join("store.sqlite3");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        // A real tempdir, not `default_config`'s own relative placeholder
        // (review "n11"): this test runs `serve_with` all the way through
        // its real startup sequence, which now does actual filesystem work
        // under `storybook_root` (`wipe_tmp_root`/cleanup) — a relative
        // path there would resolve against `cargo test`'s own working
        // directory (this crate's source tree) instead of somewhere
        // throwaway.
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };

    let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, SocketAddr, CancellationToken)>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        store_path,
        ServeOptions {
            port: 0,
            open: false,
            auth_token: None,
            kind: ServerKind::Serve,
            server_file: None,
            open_session: None,
            cli_errors: None,
            whats_new: None,
            language: None,
            language_control: None,
            zoom_control: None,
            local_storage_control: None,
            app_prefs_control: None,
            app_windows_control: None,
            chat_resume_control: None,
            keep_terminals: None,
            shutdown: None,
            external_opens: None,
            pty_host_dir: None,
        },
        move |addr, storybook_addr, shutdown| {
            let _ = addr_tx.send((addr, storybook_addr, shutdown));
        },
    ));

    let (addr, storybook_addr, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");
    assert_ne!(
        addr.port(),
        0,
        "serve_with must report the OS-assigned port"
    );
    assert_ne!(
        storybook_addr.port(),
        0,
        "serve_with must report the storybook listener's own OS-assigned port"
    );
    // Review "s9": two genuinely separate listeners, not the same socket
    // reported twice — docs/design.md §21 "別オリジン" depends on these
    // being different ports (so the storybook build output never shares an
    // origin with the main API/UI listener, which holds the startup token).
    assert_ne!(
        addr.port(),
        storybook_addr.port(),
        "the main listener and the storybook build listener must bind different ports"
    );

    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned after shutdown was cancelled")
        .expect("serve_with task did not panic");
    assert!(result.is_ok(), "serve_with should end cleanly: {result:?}");
}

/// The values earlier versions left under `exempt_check`, `license` and `free_plan_sessions` are
/// deleted at startup (docs/design.md §22 「無償化」); other settings stay.
#[tokio::test]
async fn startup_deletes_the_values_earlier_versions_left() {
    use serpiff_core::store::Store;
    let tmp = TempDir::new().expect("tempdir");
    let store_path = tmp.path().join("store.sqlite3");
    {
        let store = Store::open(&store_path).expect("open store");
        // Written as a string, not with the constant, to pin the key an earlier version used.
        store.set_setting("exempt_check", "{}").unwrap();
        store
            .set_setting("license", r#"{"key":"k","activation_id":"a"}"#)
            .unwrap();
        store
            .set_setting("free_plan_sessions", r#"{"month":"2026-12","count":3}"#)
            .unwrap();
        store.set_setting("ui_language", "en").unwrap();
    }
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let (addr_tx, addr_rx) = oneshot::channel::<CancellationToken>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        store_path.clone(),
        ServeOptions {
            port: 0,
            open: false,
            auth_token: None,
            kind: ServerKind::Serve,
            server_file: None,
            open_session: None,
            cli_errors: None,
            whats_new: None,
            language: None,
            language_control: None,
            zoom_control: None,
            local_storage_control: None,
            app_prefs_control: None,
            app_windows_control: None,
            chat_resume_control: None,
            keep_terminals: None,
            shutdown: None,
            external_opens: None,
            pty_host_dir: None,
        },
        move |_, _, shutdown| {
            let _ = addr_tx.send(shutdown);
        },
    ));
    let shutdown = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("sender not dropped");
    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("serve_with task did not panic");
    assert!(result.is_ok(), "{result:?}");
    let store = Store::open(&store_path).expect("reopen store");
    assert_eq!(store.get_setting("exempt_check").unwrap(), None);
    assert_eq!(store.get_setting("license").unwrap(), None);
    assert_eq!(store.get_setting("free_plan_sessions").unwrap(), None);
    assert_eq!(
        store.get_setting("ui_language").unwrap().as_deref(),
        Some("en")
    );
}

/// An empty `auth_token` is rejected up front (before ever binding) rather
/// than silently accepting every request as authorized — see `serve_with`'s
/// own `anyhow::ensure!`.
#[tokio::test]
async fn empty_auth_token_is_rejected() {
    let tmp = TempDir::new().expect("tempdir");
    let store_path = tmp.path().join("store.sqlite3");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        ..default_config()
    };

    let result = serpiff_server::serve_with(
        config,
        store_path,
        ServeOptions {
            port: 0,
            open: false,
            auth_token: Some(String::new()),
            kind: ServerKind::Serve,
            server_file: None,
            open_session: None,
            cli_errors: None,
            whats_new: None,
            language: None,
            language_control: None,
            zoom_control: None,
            local_storage_control: None,
            app_prefs_control: None,
            app_windows_control: None,
            chat_resume_control: None,
            keep_terminals: None,
            shutdown: None,
            external_opens: None,
            pty_host_dir: None,
        },
        |_addr, _storybook_addr, _shutdown| {
            panic!("on_listening must not run for a rejected empty token")
        },
    )
    .await;

    assert!(result.is_err(), "an empty auth_token must be rejected");
}

/// `server.json` (docs/design.md §30): written once listening, owner-only on
/// Unix, and removed on shutdown.
#[tokio::test]
async fn server_file_is_written_while_listening_and_removed_on_shutdown() {
    let tmp = TempDir::new().expect("tempdir");
    // A state directory that does not exist yet: `serve_with` creates it.
    let server_file_path = tmp.path().join("state").join("server.json");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };

    let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, SocketAddr, CancellationToken)>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        tmp.path().join("store.sqlite3"),
        ServeOptions {
            port: 0,
            open: false,
            auth_token: Some("tok".to_string()),
            kind: ServerKind::App,
            server_file: Some(server_file_path.clone()),
            open_session: None,
            cli_errors: None,
            whats_new: None,
            language: None,
            language_control: None,
            zoom_control: None,
            local_storage_control: None,
            app_prefs_control: None,
            app_windows_control: None,
            chat_resume_control: None,
            keep_terminals: None,
            shutdown: None,
            external_opens: None,
            pty_host_dir: None,
        },
        move |addr, storybook_addr, shutdown| {
            let _ = addr_tx.send((addr, storybook_addr, shutdown));
        },
    ));
    let (addr, _, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");

    let written = server_file::read(&server_file_path)
        .expect("read server.json")
        .expect("server.json exists while listening");
    assert_eq!(
        written,
        ServerFile {
            pid: std::process::id(),
            kind: ServerKind::App,
            port: addr.port(),
            token: Some("tok".to_string()),
            version: env!("CARGO_PKG_VERSION").to_string(),
            api: Some(serpiff_core::server_file::SERP_API),
            // `ui_language` is `auto` in a fresh store.
            language: serpiff_i18n::Lang::from_os(),
        }
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&server_file_path)
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic")
        .expect("clean exit");
    assert!(!server_file_path.exists(), "removed on shutdown");
}

/// `server.json` carries the display language and is rewritten when it changes, also for
/// `serpiffd serve` (no language hook) (docs/design.md §44 "`serp` の文言").
#[tokio::test]
async fn server_file_language_follows_ui_language_without_a_hook() {
    let tmp = TempDir::new().expect("tempdir");
    let server_file_path = tmp.path().join("state").join("server.json");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let store_path = tmp.path().join("store.sqlite3");
    {
        // The consent is given and the language chosen before the server starts, so the first
        // write of `server.json` already has it.
        let db = serpiff_core::store::Store::open(&store_path).unwrap();
        let versions = serpiff_core::consent::current_versions();
        serpiff_core::consent::accept(&db, versions, versions, 0)
            .unwrap()
            .unwrap();
        db.set_ui_language(serpiff_i18n::UiLanguage::En).unwrap();
    }

    let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, SocketAddr, CancellationToken)>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        store_path,
        ServeOptions {
            port: 0,
            open: false,
            auth_token: None,
            kind: ServerKind::Serve,
            server_file: Some(server_file_path.clone()),
            open_session: None,
            cli_errors: None,
            whats_new: None,
            language: None,
            language_control: None,
            zoom_control: None,
            local_storage_control: None,
            app_prefs_control: None,
            app_windows_control: None,
            chat_resume_control: None,
            keep_terminals: None,
            shutdown: None,
            external_opens: None,
            pty_host_dir: None,
        },
        move |addr, storybook_addr, shutdown| {
            let _ = addr_tx.send((addr, storybook_addr, shutdown));
        },
    ));
    let (addr, _, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");
    let language = || {
        server_file::read(&server_file_path)
            .unwrap()
            .map(|f| f.language)
    };
    assert_eq!(language(), Some(serpiff_i18n::Lang::En));

    let client = reqwest::Client::new();
    for (value, want) in [
        ("ja", serpiff_i18n::Lang::Ja),
        ("en", serpiff_i18n::Lang::En),
    ] {
        let res = client
            .put(format!("http://{addr}/api/settings"))
            .json(&serde_json::json!({ "ui_language": value }))
            .send()
            .await
            .expect("PUT /api/settings");
        assert!(res.status().is_success(), "{}", res.status());
        let mut seen = None;
        for _ in 0..100 {
            seen = language();
            if seen == Some(want) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(seen, Some(want), "server.json after ui_language={value}");
    }

    // A later instance owns the file now (docs/design.md §30): a language change is not
    // written over it.
    let other = ServerFile {
        pid: std::process::id().wrapping_add(1),
        kind: ServerKind::App,
        port: 1,
        token: None,
        version: "other".to_string(),
        api: None,
        language: serpiff_i18n::Lang::En,
    };
    server_file::write(&server_file_path, &other).unwrap();
    let res = client
        .put(format!("http://{addr}/api/settings"))
        .json(&serde_json::json!({ "ui_language": "ja" }))
        .send()
        .await
        .expect("PUT /api/settings");
    assert!(res.status().is_success(), "{}", res.status());
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(server_file::read(&server_file_path).unwrap(), Some(other));

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic")
        .expect("clean exit");
}

/// A `server.json` another process has since overwritten (the instance
/// started last wins) is not ours to delete.
#[tokio::test]
async fn server_file_of_another_pid_is_left_alone_on_shutdown() {
    let tmp = TempDir::new().expect("tempdir");
    let server_file_path = tmp.path().join("server.json");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };

    let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, SocketAddr, CancellationToken)>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        tmp.path().join("store.sqlite3"),
        ServeOptions {
            port: 0,
            open: false,
            auth_token: None,
            kind: ServerKind::Serve,
            server_file: Some(server_file_path.clone()),
            open_session: None,
            cli_errors: None,
            whats_new: None,
            language: None,
            language_control: None,
            zoom_control: None,
            local_storage_control: None,
            app_prefs_control: None,
            app_windows_control: None,
            chat_resume_control: None,
            keep_terminals: None,
            shutdown: None,
            external_opens: None,
            pty_host_dir: None,
        },
        move |addr, storybook_addr, shutdown| {
            let _ = addr_tx.send((addr, storybook_addr, shutdown));
        },
    ));
    let (_, _, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");

    let other = ServerFile {
        pid: std::process::id().wrapping_add(1),
        kind: ServerKind::App,
        port: 1,
        token: None,
        version: "other".to_string(),
        api: None,
        language: serpiff_i18n::Lang::En,
    };
    server_file::write(&server_file_path, &other).unwrap();

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic")
        .expect("clean exit");
    assert_eq!(server_file::read(&server_file_path).unwrap(), Some(other));
}

fn default_config() -> Config {
    Config {
        port: 0,
        poll_interval_secs: 60,
        worktree_root: std::path::PathBuf::from("unused-worktree-root"),
        github_token: serpiff_core::config::TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: std::path::PathBuf::from("unused-lfs-cache"),
        cargo_target_root: std::path::PathBuf::from("unused-cargo-target"),
        kotlin_lsp_root: std::path::PathBuf::from("unused-kotlin-lsp"),
        swiftpm_scratch_root: std::path::PathBuf::from("unused-swiftpm-scratch"),
        jdtls_data_root: std::path::PathBuf::from("unused-jdtls"),
        roslyn_artifacts_root: std::path::PathBuf::from("unused-csharp"),
        clangd_data_root: std::path::PathBuf::from("unused-cpp"),
        xcode_data_root: std::path::PathBuf::from("unused-xcode"),
        lsp_orphans_root: std::path::PathBuf::from("unused-lsp-orphans"),
        setup_logs_root: std::path::PathBuf::from("unused-setup-logs"),
        storybook_root: std::path::PathBuf::from("unused-storybook"),
        bot_avatars_root: std::path::PathBuf::from("unused-bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

fn options_with(
    shutdown: CancellationToken,
    server_file: Option<std::path::PathBuf>,
) -> ServeOptions {
    ServeOptions {
        port: 0,
        open: false,
        auth_token: None,
        kind: ServerKind::Serve,
        server_file,
        open_session: None,
        cli_errors: None,
        whats_new: None,
        language: None,
        language_control: None,
        zoom_control: None,
        local_storage_control: None,
        app_prefs_control: None,
        app_windows_control: None,
        chat_resume_control: None,
        keep_terminals: None,
        shutdown: Some(shutdown),
        external_opens: None,
        pty_host_dir: None,
    }
}

/// docs/design.md §21 「CLI の終了」 (Issue #600): a token cancelled before
/// `serve_with` starts ends it at the first step boundary — nothing is
/// bound, `on_listening` never runs, no `server.json` is written.
#[tokio::test]
async fn serve_with_returns_early_when_the_supplied_token_is_cancelled_before_listening() {
    let tmp = TempDir::new().expect("tempdir");
    let server_file_path = tmp.path().join("server.json");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let store_path = tmp.path().join("store.sqlite3");
    let shutdown = CancellationToken::new();
    shutdown.cancel();

    let result = tokio::time::timeout(
        Duration::from_secs(5),
        serpiff_server::serve_with(
            config,
            store_path.clone(),
            options_with(shutdown, Some(server_file_path.clone())),
            |_addr, _storybook_addr, _shutdown| {
                panic!("on_listening must not run after a startup cancel")
            },
        ),
    )
    .await
    .expect("serve_with returned promptly");
    assert!(
        result.is_ok(),
        "an early cancel is a clean exit: {result:?}"
    );
    assert!(
        !server_file_path.exists(),
        "server.json must not be written"
    );
    assert!(!store_path.exists(), "the store must not even be opened");
}

/// The supplied token IS the server's shutdown token: cancelling it after
/// `on_listening` ends the server gracefully.
#[tokio::test]
async fn serve_with_shuts_down_when_the_supplied_token_is_cancelled_after_listening() {
    let tmp = TempDir::new().expect("tempdir");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let shutdown = CancellationToken::new();

    let (addr_tx, addr_rx) = oneshot::channel::<CancellationToken>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        tmp.path().join("store.sqlite3"),
        options_with(shutdown.clone(), None),
        move |_addr, _storybook_addr, received| {
            let _ = addr_tx.send(received);
        },
    ));
    let received = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");

    received.cancel();
    assert!(
        shutdown.is_cancelled(),
        "on_listening must hand out the supplied token itself"
    );
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned after the token was cancelled")
        .expect("serve_with task did not panic");
    assert!(result.is_ok(), "serve_with should end cleanly: {result:?}");
}

/// docs/design.md §8 "止めるときの子プロセス" (Issue #622): the startup sweep
/// kills what the ledger file of a serpiff that is gone lists, before the
/// server is listening, and deletes the file.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn serve_with_sweeps_the_leftovers_a_dead_serpiff_listed_before_listening() {
    use serpiff_lsp::orphans::{ProcId, write_ledger_file_for_test};

    let tmp = TempDir::new().expect("tempdir");
    let orphans = tmp.path().join("lsp-orphans");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        lsp_orphans_root: orphans.clone(),
        ..default_config()
    };
    // A stand-in for a language server and its build children.
    let mut leftover = std::process::Command::new("sh")
        .args(["-c", "sleep 60 & sleep 60 & wait"])
        .stdin(std::process::Stdio::null())
        .spawn()
        .expect("spawn sh");
    let root = ProcId::of(leftover.id()).expect("read the stand-in");
    let mut sleepers = Vec::new();
    let appear = std::time::Instant::now() + Duration::from_secs(30);
    while sleepers.len() < 2 && std::time::Instant::now() < appear {
        sleepers = ProcId::descendants_of(leftover.id());
        std::thread::sleep(Duration::from_millis(20));
    }
    // Kills the stand-in and its sleepers (matched by start time) whatever
    // the outcome, so a failure never leaves 60 second sleepers behind.
    let cleanup = |leftover: &mut std::process::Child| {
        for p in sleepers.iter().chain(std::iter::once(&root)) {
            if ProcId::of(p.pid) == Some(*p) {
                // SAFETY: a plain SIGKILL to a process just matched by start time.
                unsafe { libc::kill(p.pid as i32, libc::SIGKILL) };
            }
        }
        let _ = leftover.wait();
    };
    if sleepers.len() < 2 {
        cleanup(&mut leftover);
        panic!("the sleepers never appeared");
    }
    // An owner that is not running: this process's pid with another start.
    let owner = ProcId {
        pid: std::process::id(),
        start: 1,
    };
    write_ledger_file_for_test(&orphans, owner, root).expect("write ledger");

    let shutdown = CancellationToken::new();
    let (addr_tx, addr_rx) = oneshot::channel::<()>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        tmp.path().join("store.sqlite3"),
        options_with(shutdown.clone(), None),
        move |_addr, _storybook_addr, _received| {
            let _ = addr_tx.send(());
        },
    ));
    let listening = tokio::time::timeout(Duration::from_secs(5), addr_rx).await;
    // The sweep ran before listening; the kill itself is a signal away, so
    // give the processes a few seconds to be gone.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut root_gone = false;
    let mut sleepers_gone = false;
    while std::time::Instant::now() < deadline {
        // The stand-in is our child: gone once it can be reaped.
        root_gone = root_gone || leftover.try_wait().is_ok_and(|s| s.is_some());
        sleepers_gone = sleepers.iter().all(|p| ProcId::of(p.pid) != Some(*p));
        if root_gone && sleepers_gone {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    cleanup(&mut leftover);
    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(5), handle).await;
    listening.expect("on_listening fired").expect("not dropped");
    assert!(root_gone, "the leftover was still running");
    assert!(sleepers_gone, "its sleepers were still running");
    assert_eq!(
        std::fs::read_dir(&orphans).unwrap().count(),
        0,
        "the ledger file must be deleted"
    );
}

/// docs/design.md §37: a link that arrives before the server listens waits in
/// the channel and is handled once it does (here a rejected one, which queues
/// the §32 dialog).
#[tokio::test]
async fn external_opens_sent_before_listening_are_handled_after() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let tmp = TempDir::new().expect("tempdir");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    tx.send("serpiff://open?url=https%3A%2F%2Fexample.com%2F".to_string())
        .unwrap();
    let errors = std::sync::Arc::new(AtomicUsize::new(0));
    let counter = std::sync::Arc::clone(&errors);
    let shutdown = CancellationToken::new();
    let mut options = options_with(shutdown.clone(), None);
    options.open_session = Some(std::sync::Arc::new(|| {}));
    options.cli_errors = Some(std::sync::Arc::new(move || {
        counter.fetch_add(1, Ordering::SeqCst);
    }));
    options.external_opens = Some(rx);
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        tmp.path().join("store.sqlite3"),
        options,
        |_addr, _storybook_addr, _shutdown| {},
    ));
    for _ in 0..250 {
        if errors.load(Ordering::SeqCst) == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(errors.load(Ordering::SeqCst), 1);
    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic");
    assert!(result.is_ok(), "{result:?}");
}

/// docs/design.md §39 "状態とログ": a setup run left `running` by a server that
/// stopped is `failed` (`interrupted`) once the next one has started.
#[tokio::test]
async fn serve_with_closes_a_setup_run_left_running_as_interrupted() {
    use serpiff_core::git::Sha;
    use serpiff_core::store::{
        NewRepo, NewSession, SessionKind, SetupReason, SetupStatus, Store, WorktreeMode,
    };

    let tmp = TempDir::new().expect("tempdir");
    let db = tmp.path().join("store.sqlite3");
    let sha: Sha = "a".repeat(40).parse().unwrap();
    let id = {
        let store = Store::open(&db).expect("store");
        let repo = store
            .insert_repo(&NewRepo {
                path: tmp.path().join("repo"),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .unwrap();
        let id = store
            .insert_session(&NewSession {
                repo_id: repo,
                kind: SessionKind::LocalBranch {
                    name: "feature".to_string(),
                },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha.clone(),
                merge_base_sha: sha,
                worktree_path: tmp.path().join("wt"),
                worktree_mode: WorktreeMode::Managed,
            })
            .unwrap();
        store.begin_session_setup(id).unwrap();
        id
    };
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let shutdown = CancellationToken::new();
    let (tx, rx) = oneshot::channel::<CancellationToken>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        db.clone(),
        options_with(shutdown.clone(), None),
        move |_addr, _storybook_addr, received| {
            let _ = tx.send(received);
        },
    ));
    let received = tokio::time::timeout(Duration::from_secs(10), rx)
        .await
        .expect("listening")
        .expect("sender");

    let store = Store::open(&db).expect("store");
    let setup = store
        .get_session(id)
        .unwrap()
        .unwrap()
        .setup
        .expect("setup");
    assert_eq!(setup.status, SetupStatus::Failed);
    assert_eq!(setup.reason, Some(SetupReason::Interrupted));
    assert_eq!(setup.exit_code, None);
    assert!(setup.finished_at.is_some());

    received.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(10), handle).await;
}

/// docs/design.md §42 "既存のワークツリーの移行": a managed worktree made in
/// the one-per-session days (`<root>/<name>/<session id>`) is moved into the
/// pool before the server listens.
#[tokio::test]
async fn serve_with_moves_a_legacy_managed_worktree_into_a_slot_before_listening() {
    use serpiff_core::session::{CreateSession, SessionKind, SessionService};
    use serpiff_core::store::{NewRepo, Store};
    use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

    let tmp = TempDir::new().expect("tempdir");
    let store_path = tmp.path().join("store.sqlite3");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let (repo_dir, _repo) = init_repo();
    write_file(repo_dir.path(), "a.txt", "hello\n");
    commit_all(repo_dir.path(), "init");
    run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
    write_file(repo_dir.path(), "a.txt", "changed\n");
    commit_all(repo_dir.path(), "feature work");
    run(repo_dir.path(), &["checkout", "-q", "main"]);

    // A session whose worktree is at the legacy path, as an older serpiff
    // left it.
    let (id, legacy) = {
        let service = SessionService::new(Store::open(&store_path).expect("store"), config.clone());
        let repo_id = service
            .store()
            .insert_repo(&NewRepo {
                path: repo_dir.path().to_path_buf(),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .expect("repo");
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
            .expect("session");
        let legacy = tmp
            .path()
            .join("worktrees/r")
            .join(session.id.0.to_string());
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        run(
            repo_dir.path(),
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                legacy.to_str().unwrap(),
                "feature",
            ],
        );
        service
            .store()
            .set_session_worktree_path(session.id, &legacy)
            .expect("legacy path");
        (session.id, legacy)
    };

    let shutdown = CancellationToken::new();
    let (addr_tx, addr_rx) = oneshot::channel::<()>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        store_path.clone(),
        options_with(shutdown.clone(), None),
        move |_addr, _storybook_addr, _received| {
            let _ = addr_tx.send(());
        },
    ));
    tokio::time::timeout(Duration::from_secs(20), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("listening");

    let moved = Store::open(&store_path)
        .expect("store")
        .get_session(id)
        .expect("get")
        .expect("session")
        .worktree_path;
    assert_eq!(
        moved,
        tmp.path().join("worktrees/r/slot-1"),
        "moved into the pool before listening"
    );
    assert!(moved.join("a.txt").exists());
    assert!(!legacy.exists());

    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("returned")
        .expect("no panic");
    assert!(result.is_ok(), "{result:?}");
}

/// docs/design.md §44 「メニュー」: the language hook is called once at startup with the
/// setting and the language in use, then only when a settings change moves that pair.
#[tokio::test]
async fn the_language_hook_runs_at_startup_and_when_the_resolved_language_changes() {
    use serpiff_i18n::{Lang, UiLanguage};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn send(addr: SocketAddr, method: &str, path: &str, body: &str) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.expect("connect");
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.expect("write");
        let mut response = String::new();
        stream.read_to_string(&mut response).await.expect("read");
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    }

    async fn put_settings(addr: SocketAddr, body: &str) {
        send(addr, "PUT", "/api/settings", body).await;
    }

    async fn wait_for(seen: &Arc<Mutex<Vec<(UiLanguage, Lang)>>>, expected: &[(UiLanguage, Lang)]) {
        for _ in 0..250 {
            if seen.lock().unwrap().as_slice() == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(seen.lock().unwrap().as_slice(), expected);
    }

    let tmp = TempDir::new().expect("tempdir");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorder = Arc::clone(&seen);
    let mut options = options_with(CancellationToken::new(), None);
    options.language = Some(Arc::new(move |setting, lang| {
        recorder.lock().unwrap().push((setting, lang))
    }));
    let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, CancellationToken)>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        tmp.path().join("store.sqlite3"),
        options,
        move |addr, _storybook_addr, shutdown| {
            let _ = addr_tx.send((addr, shutdown));
        },
    ));
    let (addr, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");
    // Called before `on_listening`, so it is already there.
    // The default is `auto`, so the first call is whatever the OS resolves to.
    let start = serpiff_i18n::UiLanguage::Auto.resolve();
    assert_eq!(seen.lock().unwrap().as_slice(), [(UiLanguage::Auto, start)]);

    // The consent gate (docs/design.md §22) answers 403 to everything else until agreed.
    let v = serpiff_core::consent::current_versions();
    let agreed = format!(
        r#"{{"eula_version":{},"privacy_version":{}}}"#,
        v.eula, v.privacy
    );
    send(addr, "POST", "/api/consent", &agreed).await;

    let other = if start == Lang::Ja {
        Lang::En
    } else {
        Lang::Ja
    };
    let body = |l: Lang| format!(r#"{{"ui_language":"{}"}}"#, l.code());
    let explicit = |l: Lang| match l {
        Lang::En => UiLanguage::En,
        Lang::Ja => UiLanguage::Ja,
    };
    let auto = (UiLanguage::Auto, start);
    put_settings(addr, &body(other)).await;
    wait_for(&seen, &[auto, (explicit(other), other)]).await;
    // Neither an unchanged language nor another setting calls it.
    put_settings(addr, &body(other)).await;
    put_settings(addr, r#"{"suggestion_ai_heading":true}"#).await;
    put_settings(addr, &body(start)).await;
    wait_for(
        &seen,
        &[auto, (explicit(other), other), (explicit(start), start)],
    )
    .await;

    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic");
    assert!(result.is_ok(), "{result:?}");
}

/// docs/design.md §44 「メニュー」: the app's `LanguageControl` writes `ui_language` without
/// HTTP (so before the consent too); the hook gets the setting along with the language, and is
/// called when only the setting moves (`auto` to the OS's own language).
#[tokio::test]
async fn the_language_control_sets_ui_language_and_the_hook_follows_the_pair() {
    use serpiff_i18n::{Lang, UiLanguage};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn request(addr: SocketAddr, method: &str, path: &str, body: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(addr).await.expect("connect");
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.expect("write");
        let mut response = String::new();
        stream.read_to_string(&mut response).await.expect("read");
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        response
    }

    async fn wait_for(seen: &Arc<Mutex<Vec<(UiLanguage, Lang)>>>, expected: &[(UiLanguage, Lang)]) {
        for _ in 0..250 {
            if seen.lock().unwrap().as_slice() == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(seen.lock().unwrap().as_slice(), expected);
    }

    // Not started yet: nothing is bound.
    assert!(
        serpiff_server::LanguageControl::new()
            .set(UiLanguage::Ja)
            .await
            .is_err()
    );

    let tmp = TempDir::new().expect("tempdir");
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        ..default_config()
    };
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorder = Arc::clone(&seen);
    let control = Arc::new(serpiff_server::LanguageControl::new());
    let mut options = options_with(CancellationToken::new(), None);
    options.language = Some(Arc::new(move |setting, lang| {
        recorder.lock().unwrap().push((setting, lang))
    }));
    options.language_control = Some(Arc::clone(&control));
    let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, CancellationToken)>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        tmp.path().join("store.sqlite3"),
        options,
        move |addr, _storybook_addr, shutdown| {
            let _ = addr_tx.send((addr, shutdown));
        },
    ));
    let (addr, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");
    let start = UiLanguage::Auto.resolve();
    let auto = (UiLanguage::Auto, start);
    wait_for(&seen, &[auto]).await;

    // Before the consent: the HTTP API is closed, the control is not.
    let (other_setting, other) = if start == Lang::Ja {
        (UiLanguage::En, Lang::En)
    } else {
        (UiLanguage::Ja, Lang::Ja)
    };
    control
        .set(other_setting)
        .await
        .expect("set before consent");
    wait_for(&seen, &[auto, (other_setting, other)]).await;

    let v = serpiff_core::consent::current_versions();
    let agreed = format!(
        r#"{{"eula_version":{},"privacy_version":{}}}"#,
        v.eula, v.privacy
    );
    request(addr, "POST", "/api/consent", &agreed).await;
    let settings = request(addr, "GET", "/api/settings", "").await;
    assert!(
        settings.contains(&format!(r#""ui_language":"{}""#, other_setting.as_str())),
        "{settings}"
    );

    // Setting the same value again is fine (the hook's own dedup is covered by the first test).
    control.set(other_setting).await.expect("set again");
    // `auto` and then the OS's own language, as an explicit setting: the language is the same
    // but the pair is not, so the hook is called both times.
    let own = match start {
        Lang::En => UiLanguage::En,
        Lang::Ja => UiLanguage::Ja,
    };
    control.set(UiLanguage::Auto).await.expect("set auto");
    wait_for(&seen, &[auto, (other_setting, other), auto]).await;
    control.set(own).await.expect("set the OS language");
    wait_for(&seen, &[auto, (other_setting, other), auto, (own, start)]).await;

    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic");
    assert!(result.is_ok(), "{result:?}");
}

/// docs/design.md §57 「保存」: the app's `ZoomControl` reads and writes `ui_zoom` without HTTP;
/// the value survives a restart on the same store, and of quick writes the last one wins.
#[tokio::test]
async fn the_zoom_control_reads_and_writes_ui_zoom() {
    use std::sync::Arc;

    // Not started yet: nothing is bound.
    let unbound = serpiff_server::ZoomControl::new();
    assert!(unbound.get().is_err());
    assert!(unbound.set(125).await.is_err());

    let tmp = TempDir::new().expect("tempdir");
    let store_path = tmp.path().join("store.sqlite3");
    let run = |control: Arc<serpiff_server::ZoomControl>| {
        let config = Config {
            worktree_root: tmp.path().join("worktrees"),
            poll_interval_secs: 0,
            storybook_root: tmp.path().join("storybook"),
            bot_avatars_root: tmp.path().join("bot-avatars"),
            ..default_config()
        };
        let mut options = options_with(CancellationToken::new(), None);
        options.zoom_control = Some(control);
        let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, CancellationToken)>();
        let handle = tokio::spawn(serpiff_server::serve_with(
            config,
            store_path.clone(),
            options,
            move |addr, _storybook_addr, shutdown| {
                let _ = addr_tx.send((addr, shutdown));
            },
        ));
        (handle, addr_rx)
    };

    let control = Arc::new(serpiff_server::ZoomControl::new());
    let (handle, addr_rx) = run(Arc::clone(&control));
    let (_addr, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");
    // Bound before `on_listening`, so it can be read right away.
    assert_eq!(control.get().expect("get"), 100);
    control.set(150).await.expect("set 150");
    assert_eq!(control.get().expect("get"), 150);
    // Two quick calls, polled in the opposite order: the last call wins.
    let first = control.set(75);
    let second = control.set(200);
    second.await.expect("second");
    first.await.expect("first (skipped)");
    assert_eq!(control.get().expect("get"), 200);
    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic")
        .expect("serve_with ok");

    // A new server on the same store reads the saved zoom.
    let control = Arc::new(serpiff_server::ZoomControl::new());
    let (handle, addr_rx) = run(Arc::clone(&control));
    let (_addr, shutdown) = tokio::time::timeout(Duration::from_secs(5), addr_rx)
        .await
        .expect("on_listening fired")
        .expect("addr_tx not dropped");
    assert_eq!(control.get().expect("get"), 200);
    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("serve_with returned")
        .expect("no panic")
        .expect("serve_with ok");
}

/// docs/design.md §67: a server started with a `ChatResumeControl` (the app) takes the marks
/// the previous run left, whether or not it can resume them; one without it (`serpiffd serve`)
/// leaves them alone.
#[tokio::test]
async fn startup_takes_the_chat_resume_marks_only_with_the_control() {
    use std::sync::Arc;

    use serpiff_core::store::{
        ChatResume, ChatResumeKind, ChatResumeState, NewRepo, NewSession, SessionKind, Store,
        WorktreeMode,
    };

    let tmp = TempDir::new().expect("tempdir");
    let store_path = tmp.path().join("store.sqlite3");
    let sha: serpiff_core::git::Sha = "a".repeat(40).parse().unwrap();
    {
        let store = Store::open(&store_path).expect("store");
        let repo = store
            .insert_repo(&NewRepo {
                path: tmp.path().join("repo"),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .unwrap();
        let session = store
            .insert_session(&NewSession {
                repo_id: repo,
                kind: SessionKind::LocalBranch {
                    name: "feature".to_string(),
                },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha.clone(),
                merge_base_sha: sha,
                // Missing: the resume is skipped, which the log tells.
                worktree_path: tmp.path().join("missing"),
                worktree_mode: WorktreeMode::Managed,
            })
            .unwrap();
        let chat = store.default_claude_chat(session).unwrap().id;
        store
            .set_claude_chat_session_id(chat, Some("22222222-2222-2222-2222-222222222222"))
            .unwrap();
        store
            .put_chat_resumes(&[ChatResume {
                chat_id: chat,
                claude_session_id: "22222222-2222-2222-2222-222222222222".to_string(),
                model: "opus".to_string(),
                mode: "default".to_string(),
                prompt: "go on".to_string(),
                kind: ChatResumeKind::Update,
                state: ChatResumeState::Answering,
                effort: "medium".to_string(),
            }])
            .unwrap();
    }
    let run = |control: Option<Arc<serpiff_server::ChatResumeControl>>| {
        let config = Config {
            worktree_root: tmp.path().join("worktrees"),
            poll_interval_secs: 0,
            storybook_root: tmp.path().join("storybook"),
            bot_avatars_root: tmp.path().join("bot-avatars"),
            ..default_config()
        };
        let mut options = options_with(CancellationToken::new(), None);
        options.chat_resume_control = control;
        let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, CancellationToken)>();
        let handle = tokio::spawn(serpiff_server::serve_with(
            config,
            store_path.clone(),
            options,
            move |addr, _storybook_addr, shutdown| {
                let _ = addr_tx.send((addr, shutdown));
            },
        ));
        (handle, addr_rx)
    };
    let marks_left = || {
        Store::open(&store_path)
            .expect("store")
            .count_chat_resumes()
            .unwrap()
    };
    let stop = |handle: tokio::task::JoinHandle<anyhow::Result<()>>,
                shutdown: CancellationToken| async move {
        shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(5), handle)
            .await
            .expect("serve_with returned")
            .expect("no panic")
            .expect("ok");
    };

    // Without the control: nothing is taken.
    let (handle, addr_rx) = run(None);
    let (_addr, shutdown) = addr_rx.await.expect("on_listening fired");
    assert_eq!(marks_left(), 1);
    stop(handle, shutdown).await;

    // With it: the mark is taken (and skipped, for the worktree is missing).
    let control = Arc::new(serpiff_server::ChatResumeControl::new());
    let (handle, addr_rx) = run(Some(Arc::clone(&control)));
    let (_addr, shutdown) = addr_rx.await.expect("on_listening fired");
    for _ in 0..100 {
        if marks_left() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(marks_left(), 0);
    stop(handle, shutdown).await;
}

/// docs/design.md §47 「止める」, §67: the chats' processes are stopped (and killed after the
/// grace) as soon as shutdown is signalled, while a chat's WebSocket is still open and the
/// process ignores the end of its stdin (as `claude -p` does with a background task), and
/// `serve_with` returns only after that.
#[cfg(unix)]
#[tokio::test]
async fn shutdown_kills_a_chat_process_that_ignores_stdin_eof_within_the_grace() {
    use futures_util::{SinkExt, StreamExt};
    use std::os::unix::fs::PermissionsExt;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    use serpiff_core::store::{NewRepo, NewSession, SessionKind, Store, WorktreeMode};
    use serpiff_core::test_util::{commit_all, init_repo, write_file};

    let tmp = TempDir::new().expect("tempdir");
    let (repo_dir, _repo) = init_repo();
    write_file(repo_dir.path(), "a.txt", "hello\n");
    commit_all(repo_dir.path(), "init");
    let head = String::from_utf8(
        std::process::Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(repo_dir.path())
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    let sha: serpiff_core::git::Sha = head.trim().parse().unwrap();

    // A `claude` that says `init`, then ignores the end of its stdin and just sleeps.
    let script = tmp.path().join("claude");
    std::fs::write(
        &script,
        format!(
            "#!/bin/sh\necho $$ > '{}/pid'\nprintf '%s\\n' '{{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"stub\",\"model\":\"m\",\"permissionMode\":\"default\",\"cwd\":\"/x\"}}'\nwhile :; do sleep 1; done\n",
            tmp.path().display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let store_path = tmp.path().join("store.sqlite3");
    {
        let store = Store::open(&store_path).expect("store");
        let versions = serpiff_core::consent::current_versions();
        serpiff_core::consent::accept(&store, versions, versions, 0)
            .expect("consent")
            .expect("accepted");
        let repo = store
            .insert_repo(&NewRepo {
                path: repo_dir.path().to_path_buf(),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .unwrap();
        store
            .insert_session(&NewSession {
                repo_id: repo,
                kind: SessionKind::LocalBranch {
                    name: "main".to_string(),
                },
                title: None,
                base_ref: "main".to_string(),
                head_sha: sha.clone(),
                merge_base_sha: sha,
                worktree_path: repo_dir.path().to_path_buf(),
                worktree_mode: WorktreeMode::External,
            })
            .unwrap();
    }
    let config = Config {
        worktree_root: tmp.path().join("worktrees"),
        poll_interval_secs: 0,
        storybook_root: tmp.path().join("storybook"),
        bot_avatars_root: tmp.path().join("bot-avatars"),
        suggestions: serpiff_core::config::SuggestionsConfig {
            command: script.display().to_string(),
            ..Default::default()
        },
        ..default_config()
    };
    let mut options = options_with(CancellationToken::new(), None);
    options.auth_token = Some("tok".to_string());
    let (addr_tx, addr_rx) = oneshot::channel::<(SocketAddr, CancellationToken)>();
    let handle = tokio::spawn(serpiff_server::serve_with(
        config,
        store_path,
        options,
        move |addr, _storybook_addr, shutdown| {
            let _ = addr_tx.send((addr, shutdown));
        },
    ));
    let (addr, shutdown) = addr_rx.await.expect("on_listening fired");

    let url = format!("ws://{addr}/api/sessions/1/claude?token=tok");
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Origin", format!("http://{addr}").parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request)
        .await
        .expect("connect");
    ws.send(Message::Text(
        r#"{"type":"start","model":"opus","mode":"default"}"#.into(),
    ))
    .await
    .unwrap();
    // Until `init`: the process runs.
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("an event")
            .expect("open")
            .expect("frame");
        if let Message::Text(text) = frame
            && text.contains("\"init\"")
        {
            break;
        }
    }
    let pid: i32 = std::fs::read_to_string(tmp.path().join("pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: signal 0 only checks that the process exists.
    let alive = |pid: i32| unsafe { kill(pid, 0) == 0 };
    assert!(alive(pid));

    let signalled = std::time::Instant::now();
    shutdown.cancel();
    // `STOP_GRACE` (3 s) plus a margin, with the WebSocket still open on this side.
    let result = tokio::time::timeout(
        serpiff_server::claude_chat::STOP_GRACE + Duration::from_secs(3),
        handle,
    )
    .await
    .expect("serve_with returned within the grace and a margin")
    .expect("no panic");
    assert!(result.is_ok(), "{result:?}");
    assert!(
        !alive(pid),
        "the process was killed before serve_with returned"
    );
    assert!(
        signalled.elapsed() >= Duration::from_secs(2),
        "it waited out the grace"
    );
    drop(ws);
}
