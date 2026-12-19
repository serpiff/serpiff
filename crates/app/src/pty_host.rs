//! The `--pty-host` mode of this executable (docs/design.md §99 "起動"): the
//! app starts itself this way to get a process that keeps the terminal's shells
//! across the app's restarts. It never initializes Tauri.

use std::ffi::OsString;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tracing_subscriber::EnvFilter;

/// The log is cut to nothing at startup when it is larger than this (the host
/// is started now and then, so it cannot grow for ever; `app.log` is not
/// rotated either).
const MAX_LOG_BYTES: u64 = 4 * 1024 * 1024;

/// If this process was started as the pty host (`serpiff --pty-host <socket>
/// <log>`), runs the host and returns the exit code. `None` for a normal start.
/// The host takes everything from its arguments, not from `SERPIFF_HOME` or
/// the like.
pub fn run_if_requested(args: impl IntoIterator<Item = OsString>) -> Option<i32> {
    let mut args = args.into_iter().skip(1);
    if args.next()? != "--pty-host" {
        return None;
    }
    let (Some(socket), Some(log)) = (args.next(), args.next()) else {
        eprintln!("usage: serpiff --pty-host <socket> <log>");
        return Some(2);
    };
    init_logging(Path::new(&log));
    tracing::info!(pid = std::process::id(), "the pty host process starts");
    Some(serpiff_server::pty_host::daemon::run_pty_host(
        PathBuf::from(socket),
    ))
}

fn init_logging(log: &Path) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let opened = (|| {
        if let Some(dir) = log.parent() {
            fs::create_dir_all(dir)?;
        }
        if fs::metadata(log).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
            File::create(log)?;
        }
        File::options().create(true).append(true).open(log)
    })();
    match opened {
        Ok(file) => tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_ansi(false)
            .with_writer(Arc::new(file))
            .init(),
        // Without a place to write there is nothing to log to (no stdio).
        Err(_) => tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::io::sink)
            .init(),
    }
}
