//! Child-process constructors every spawn site in the workspace goes
//! through — here, in the leaf crate, because `serpiff-core` and
//! `serpiff-server` both depend on this one and all of them spawn
//! something (`git`, `gh`, `gopls`, the `/api/setup` probes).
//!
//! What they add over `Command::new` is Windows console handling. A parent
//! built without a console (the Tauri app's release build,
//! `windows_subsystem = "windows"`) that spawns a console executable
//! otherwise gets a fresh console window popped up for every child — a
//! black window flashing on each `git`/`gh`/`gopls` call, four of them
//! before the app has even finished starting (2026-09-22, seen on the real
//! release build; Issue #67). A debug build never shows it because the
//! parent's own console is inherited.
//!
//! Two layers, because `CREATE_NO_WINDOW` alone was not enough in
//! practice:
//!
//! - When the process **has** a console — the CLI always does, and the app
//!   gives itself a windowless one at startup on Windows 11 24H2+ (see
//!   `crates/app`'s `hidden_console`) — the child simply inherits it, and
//!   so does everything the child spawns (`git fetch` → `git-remote-https`
//!   and the `gh` credential helper, gopls → `go`). No new console is
//!   created anywhere, so nothing can flash — and no `conhost.exe` is
//!   started per call either.
//! - When the process has **no** console (the app on older Windows, or any
//!   other windowless host), `CREATE_NO_WINDOW` keeps the child's console
//!   headless. That alone got rid of *most* of the flashes on the real
//!   machine but not all of them (which descendant still opened a window
//!   wasn't pinned down — in a controlled test, a `CREATE_NO_WINDOW`
//!   child's own children did inherit its headless console); the hidden
//!   console above got rid of the rest. So this branch is the fallback,
//!   not the design.
//!
//! On Unix these are plain `Command::new`.

use std::ffi::OsStr;

/// `CREATE_NO_WINDOW` — see this module's doc.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Whether this process is attached to a console (possibly a hidden one).
/// `GetConsoleCP` returns 0 (and sets `ERROR_INVALID_HANDLE`) exactly when
/// there is none — the cheapest console-presence probe Win32 offers.
#[cfg(windows)]
fn has_console() -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetConsoleCP() -> u32;
    }
    // SAFETY: no arguments, no pointers; a plain query of process state.
    unsafe { GetConsoleCP() != 0 }
}

/// `CREATE_NO_WINDOW` when this process has no console to hand down, `0`
/// (inherit) when it does — see this module's doc for why inheriting is
/// the better of the two whenever it's possible.
#[cfg(windows)]
pub(crate) fn creation_flags() -> u32 {
    if has_console() { 0 } else { CREATE_NO_WINDOW }
}

/// A `std::process::Command` for `program` that never opens a console
/// window on Windows (see this module's doc for the limits of that).
pub fn command(program: impl AsRef<OsStr>) -> std::process::Command {
    #[allow(unused_mut)]
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(creation_flags());
    }
    command
}

/// The `tokio::process::Command` twin of [`command`].
pub fn tokio_command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    #[allow(unused_mut)]
    let mut command = tokio::process::Command::new(program);
    #[cfg(windows)]
    command.creation_flags(creation_flags());
    command
}
