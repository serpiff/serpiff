//! `serpiffd` binary (package `serpiff`): the CLI entry point wrapping `serpiff-server`.

use std::future::Future;
use std::time::Duration;

use clap::{Parser, Subcommand};
use tokio_util::sync::CancellationToken;

/// Local code-review tool.
#[derive(Debug, Parser)]
#[command(name = "serpiffd")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Start the serpiff server (REST API, SSE, and the web UI).
    Serve {
        /// TCP port to listen on. Defaults to `config.toml`'s `port` (3939).
        #[arg(long)]
        port: Option<u16>,
        /// Open the UI in the default browser once the server is listening.
        #[arg(long)]
        open: bool,
        /// Require this token (hex string) on every `/api/*` request — the
        /// same startup-token check `crates/app` uses for its embedded
        /// server (docs/design.md §17 "起動トークン"). Not needed for
        /// ordinary CLI use; this exists so the app's protection can be
        /// tested against a plain browser tab (`?token=<value>`, or a
        /// header — see `crates/server/src/auth.rs`) rather than only
        /// through the app itself. Omitted (the default): no check, as
        /// today. Must not be empty — `serve_with` itself would reject an
        /// empty string too (it's indistinguishable from "no token" to a
        /// request that sends none), but rejecting it here gives a clearer
        /// error before any server startup work happens.
        #[arg(long, value_parser = clap::builder::NonEmptyStringValueParser::new())]
        token: Option<String>,
    },
}

/// How long the CLI waits for leftover `spawn_blocking` work after
/// `serve_with` returns before dropping the runtime anyway. The Storybook
/// worker's cleanup (draining a killed build's output, removing the temp
/// worktree with its `node_modules`) can run for a long time, and a plain
/// runtime drop waits for it without limit. The process exits right after,
/// so abandoned threads end with it; a half-removed temp worktree is swept
/// by the next startup's cleanup (`wipe_tmp_root` and friends).
/// docs/design.md §21 "CLI の終了" (Issue #217).
const RUNTIME_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(1);

/// How long `serve` may take to finish after the first Ctrl+C before it stops
/// waiting and exits anyway (docs/design.md §21 "CLI の終了", Issue #601).
/// One deadline at the exit covers every unbounded wait in `serve_with`
/// (graceful shutdown of in-flight requests, the Storybook wait, the language
/// servers). It also covers the startup steps: usually `serve` finishes the
/// current step and leaves (Issue #600), but a single step that runs past the
/// deadline (the store's migration, `wipe_tmp_root`'s `spawn_blocking`) ends
/// the process here; what it left half-done is rolled back by SQLite's
/// transactions or swept by the next startup. 10 seconds so that the usual stop of the language
/// servers fits: they are stopped concurrently, and each is a `shutdown`
/// request plus up to a 5 second exit wait before it is killed. The worst
/// single stop does not fit: `request_timeout` (10 seconds) + `EXIT_WRITE_WAIT`
/// (3 seconds) + 5 seconds, or 10 + 3 + 3 + 3 seconds on the
/// `kill_process_tree` path. A stop cut off by the deadline is killed
/// (`kill_on_drop`) at one of two moments: when `serve` is dropped here, if
/// `stop_all` was under way (`stop()` has taken the `Session` out of the
/// server, so the future holds it); or when the runtime's shutdown drops the
/// tasks, if `stop_all` had not started. Either way only the language
/// server's own process dies: descendants of a `kill_descendants` language
/// (rust-analyzer's `cargo` / `rustc`) are stopped only by `shutdown_session`,
/// not by a drop, and can be left behind — the ledger written from the first
/// Ctrl+C on lets the next start kill them (docs/design.md §8 "止めるときの
/// 子プロセス", Issue #622). The app's `EXIT_TIMEOUT` is the same idea.
const EXIT_DEADLINE: Duration = Duration::from_secs(10);

fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    // A bot's id (docs/design.md §80) is for the bot's own `claude`, which the chat hub gives it.
    // One that serpiffd has in its own environment (started from a bot's terminal) must not
    // reach any child (shells, suggestions, setup scripts).
    //
    // SAFETY: no thread exists yet (the runtime below is the first).
    unsafe { std::env::remove_var("SERPIFF_BOT_ID") };
    // Windows dev builds only (docs/design.md §109 「開発用ビルドの PATH」, Issue
    // #1657): before the runtime below spawns any thread, drop cargo's
    // build-script directories from this process's own `PATH`. `None` on
    // every other platform, where this never ran at all (not even as a 0);
    // the count, when there is one, is logged once tracing is up, inside
    // `run_serve`.
    let removed_build_dirs: Option<usize> = {
        #[cfg(windows)]
        {
            // SAFETY: still the only thread in the process.
            Some(unsafe { serpiff_server::cargo_path::apply() })
        }
        #[cfg(not(windows))]
        {
            None
        }
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(async {
        match cli.command {
            Command::Serve { port, open, token } => {
                run_serve(port, open, token, removed_build_dirs).await
            }
        }
    });
    runtime.shutdown_timeout(RUNTIME_SHUTDOWN_TIMEOUT);
    result
}

/// Counts Ctrl+C from the very start of `serve` (docs/design.md §21 「CLI の
/// 終了」, Issue #600, #611): the first cancels the returned token (the server
/// finishes the current startup step, or shuts down gracefully, and exits),
/// the second exits the process at once with 130.
///
/// The count is kept inside a signal handler, not in tokio: tokio delivers
/// signals through a `watch` channel, so signals arriving before the receiver
/// is back at its next `recv()` collapse into one, and two quick presses
/// would count as one (Issue #611). The handler is registered after tokio's
/// listener is created (the order matters only on Windows, where handlers run
/// newest first; on unix the registry calls every action). The tokio listener
/// only turns the first press into the cancel (nothing from tokio can be
/// called inside a handler). Must be called inside the runtime.
fn count_ctrl_c() -> anyhow::Result<CancellationToken> {
    #[cfg(unix)]
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    #[cfg(windows)]
    let mut sigint = tokio::signal::windows::ctrl_c()?;
    // Windows: handlers run newest first and TRUE stops the chain, so ours
    // must be registered after tokio's (created just above).
    register_exit_on_second_ctrl_c()?;
    let token = CancellationToken::new();
    let task_token = token.clone();
    tokio::spawn(async move {
        // `None`: the signal driver is gone; nothing more to count.
        if sigint.recv().await.is_none() {
            return;
        }
        tracing::info!("shutting down; press Ctrl+C again to exit immediately");
        task_token.cancel();
        // The second press exits from the handler, not here.
    });
    Ok(token)
}

/// Ctrl+C presses seen by the handler registered in
/// [`register_exit_on_second_ctrl_c`].
#[cfg(any(unix, windows))]
static CTRL_C_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(unix)]
fn register_exit_on_second_ctrl_c() -> anyhow::Result<()> {
    // SAFETY: the action only does an atomic add and `_exit`, both
    // async-signal-safe (no locks, allocation, or logging). signal-hook-registry
    // runs every registered action, so tokio's own SIGINT registration keeps
    // working beside this one.
    unsafe {
        signal_hook_registry::register(libc::SIGINT, || {
            if CTRL_C_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 1 {
                libc::_exit(130);
            }
        })?;
    }
    Ok(())
}

#[cfg(windows)]
fn register_exit_on_second_ctrl_c() -> anyhow::Result<()> {
    use windows_sys::Win32::System::Console::{CTRL_C_EVENT, SetConsoleCtrlHandler};

    // Called on a thread the system creates, an ordinary thread with no
    // async-signal-safety limits (like the tokio worker that used to call
    // `exit`).
    // FALSE passes the event on to tokio's handler.
    unsafe extern "system" fn handler(ctrl_type: u32) -> i32 {
        if ctrl_type == CTRL_C_EVENT
            && CTRL_C_COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst) >= 1
        {
            std::process::exit(130);
        }
        0
    }
    // SAFETY: `handler` has the `PHANDLER_ROUTINE` signature and lives forever.
    if unsafe { SetConsoleCtrlHandler(Some(handler), 1) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

async fn run_serve(
    port: Option<u16>,
    open: bool,
    token: Option<String>,
    removed_build_dirs: Option<usize>,
) -> anyhow::Result<()> {
    // Tracing first (synchronous, instant) so the "shutting down" line is
    // never lost; then the counter, before anything slow, so a Ctrl+C during
    // startup is counted too.
    init_tracing();
    // Logged here, not where `cargo_path::apply` ran in `main`: tracing
    // isn't initialized yet at that point. docs/design.md §109 「開発用ビルドの
    // PATH」, Issue #1657. Logged every time on Windows, even when nothing
    // was removed (a 0 is how a drift in the comparison would surface,
    // instead of silence); `None` on every other platform, where this never
    // ran at all, logs nothing.
    if let Some(removed_build_dirs) = removed_build_dirs {
        tracing::info!(
            removed_build_dirs,
            "dropped cargo build-script directories from PATH (Issue #1657)"
        );
    }
    let shutdown = count_ctrl_c()?;

    let dirs = serpiff_core::config::dirs();
    // Before anything opens the database (docs/design.md §25). A failed
    // database move stops startup rather than starting on an empty one.
    serpiff_core::migrate::migrate_legacy_data(&dirs)?.log();
    let config = serpiff_core::config::load()?;
    let db_path = serpiff_core::config::db_path(&dirs);
    let port = port.unwrap_or(config.port);
    // Covers the time spent in `migrate_legacy_data` and the config load.
    if shutdown.is_cancelled() {
        tracing::info!("shutdown requested during startup; exiting");
        return Ok(());
    }

    // Always `serve_with`, even when `token` is `None` — `ServeOptions {
    // auth_token: None, .. }` behaves exactly like `serve` (no check), so
    // branching between the two entry points here would only exist to
    // avoid a struct literal. `serve` itself stays in `serpiff-server` as
    // a stable, narrower entry point for its own tests and any other
    // caller that has no use for `ServeOptions`/`on_listening`.
    let serve = serpiff_server::serve_with(
        config,
        db_path,
        serpiff_server::ServeOptions {
            port,
            open,
            auth_token: token,
            kind: serpiff_core::server_file::ServerKind::Serve,
            server_file: Some(serpiff_core::server_file::server_file_path(&dirs)),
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
            shutdown: Some(shutdown.clone()),
            external_opens: None,
            pty_host_dir: None,
        },
        |_addr, _storybook_addr, _shutdown| {},
    );
    with_exit_deadline(serve, shutdown, EXIT_DEADLINE).await
}

/// Runs `serve` to completion, but once `shutdown` has been cancelled (the
/// first Ctrl+C) gives it only `deadline` more to return. On expiry `serve`
/// is dropped (its cleanup guards run, child processes are `kill_on_drop`),
/// a warning is logged, and `Ok(())` is returned so the exit code is the
/// same as a clean shutdown. The clock starts at the cancel, not at the
/// call: a server that is simply running never times out. docs/design.md §21
/// "CLI の終了" (Issue #601).
async fn with_exit_deadline<F>(
    serve: F,
    shutdown: CancellationToken,
    deadline: Duration,
) -> anyhow::Result<()>
where
    F: Future<Output = anyhow::Result<()>>,
{
    tokio::pin!(serve);
    let expired = async {
        shutdown.cancelled().await;
        tokio::time::sleep(deadline).await;
    };
    tokio::select! {
        result = &mut serve => result,
        () = expired => {
            tracing::warn!(
                "shutdown did not finish within {}s; exiting anyway",
                deadline.as_secs()
            );
            Ok(())
        }
    }
}

/// Initializes `tracing`, honoring `RUST_LOG` and otherwise defaulting to
/// `info`.
fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    const SHORT: Duration = Duration::from_millis(100);

    #[tokio::test]
    async fn returns_ok_once_the_deadline_passes_after_cancel() {
        let shutdown = CancellationToken::new();
        shutdown.cancel();
        let started = std::time::Instant::now();
        let result = with_exit_deadline(std::future::pending(), shutdown, SHORT).await;
        assert!(result.is_ok());
        assert!(started.elapsed() >= SHORT);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn the_clock_does_not_run_before_cancel() {
        let shutdown = CancellationToken::new();
        let waited = tokio::time::timeout(
            SHORT * 5,
            with_exit_deadline(std::future::pending(), shutdown.clone(), SHORT),
        )
        .await;
        assert!(waited.is_err(), "returned without a cancel");

        // Cancelling later starts the clock then.
        let late = shutdown.clone();
        tokio::spawn(async move {
            tokio::time::sleep(SHORT * 3).await;
            late.cancel();
        });
        let started = std::time::Instant::now();
        let result = with_exit_deadline(std::future::pending(), shutdown, SHORT).await;
        assert!(result.is_ok());
        assert!(started.elapsed() >= SHORT * 3 + SHORT);
    }

    #[tokio::test]
    async fn the_serve_future_is_dropped_at_the_deadline() {
        struct SetOnDrop(Arc<AtomicBool>);
        impl Drop for SetOnDrop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let dropped = Arc::new(AtomicBool::new(false));
        let guard = SetOnDrop(Arc::clone(&dropped));
        let shutdown = CancellationToken::new();
        shutdown.cancel();
        let serve = async move {
            let _guard = guard;
            std::future::pending::<anyhow::Result<()>>().await
        };
        with_exit_deadline(serve, shutdown, SHORT).await.unwrap();
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_serve_that_finishes_first_gives_its_result() {
        let shutdown = CancellationToken::new();
        shutdown.cancel();
        let ok = with_exit_deadline(async { Ok(()) }, shutdown.clone(), Duration::from_secs(30));
        assert!(ok.await.is_ok());

        let err = with_exit_deadline(
            async { Err(anyhow::anyhow!("boom")) },
            shutdown,
            Duration::from_secs(30),
        )
        .await
        .unwrap_err();
        assert_eq!(err.to_string(), "boom");
    }
}
