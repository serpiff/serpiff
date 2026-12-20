//! Imports the login shell's `PATH` into this process, once, at startup
//! (Unix only) — Issue #115.
//!
//! Launched from Finder/Dock/Spotlight, a macOS app is started by `launchd`,
//! which hands it a bare `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) with none
//! of the entries a user's shell startup files add — notably Homebrew
//! (`/opt/homebrew/bin`) and `go install`'s `~/go/bin`. `git` still works
//! (it's in `/usr/bin`), but `gh` and `gopls` — both spawned by name, not by
//! absolute path (docs/design.md §17 「子プロセス」, §8 「プロセス」) — are
//! silently not found, and Setup's dependency probes (§18) report them
//! missing even though they're installed. Launching the binary from a
//! terminal (`cargo run`, or running it directly) doesn't have this problem
//! — the process already inherits the interactive shell's `PATH` — so
//! [`import`] detects that case and does nothing.
//!
//! Called first thing in `main`, before `tauri::Builder` and before any
//! other thread exists — see `main`'s own `// SAFETY:` comment on why that
//! matters (`std::env::set_var` is `unsafe` in edition 2024, and is only
//! sound while the process is single-threaded).

use std::ffi::{OsStr, OsString};
use std::io::{IsTerminal, Read};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Printed immediately before and after the shell's `PATH`, so this code
/// can find it in the child's stdout even if the shell's rc files print
/// banners, MOTDs, or other noise first (`-i` below deliberately asks for
/// exactly that, since many users' `PATH` additions live in `.zshrc` /
/// `.bashrc`, which only an interactive shell reads).
const BEGIN_MARKER: &str = "__SERPIFF_PATH_BEGIN__";
const END_MARKER: &str = "__SERPIFF_PATH_END__";

/// How long [`import`] waits for the login shell to print `PATH` before
/// giving up. A shell hung on a slow rc file (a network mount, a stuck
/// `ssh-agent` prompt, …) must not delay the app's window from ever
/// appearing — better to start with today's (possibly incomplete) `PATH`
/// than to hang.
const TIMEOUT: Duration = Duration::from_secs(5);

/// What [`import`] did — logged once by `setup`, right after the
/// hidden-console line, so `app.log` records what was imported (or why
/// not).
#[derive(Debug, Clone)]
pub enum Outcome {
    /// stdin is a terminal — this process was launched from a shell
    /// (`cargo run`, or running the binary directly), which already has
    /// the interactive shell's `PATH`. Importing again would be redundant
    /// (and `-i -c` from inside a shell that's already running a command
    /// is itself a little unusual).
    Skipped,
    /// The login shell's `PATH` differed from this process's own; merged
    /// and applied. Carries the resulting `PATH`.
    Imported { path: String },
    /// The login shell's `PATH`, once merged with the current one, was
    /// identical to what this process already had — nothing to change.
    Unchanged,
    /// Couldn't determine the login shell's `PATH`; the reason is
    /// free-form (spawn error, non-zero exit, timeout, missing markers,
    /// …). This process's own `PATH` is left untouched.
    Failed(String),
}

/// Imports the login shell's `PATH` into this process's environment, unless
/// stdin is a terminal (see [`Outcome::Skipped`]).
///
/// # Safety
///
/// Must be called before any other thread exists in this process (and
/// before anything else reads `std::env::var("PATH")` expecting a stable
/// value across the call). This function spawns a helper thread internally
/// (in [`run_login_shell`], to read the child's stdout), but `set_var` is
/// only ever reached after that thread has been joined — every path that
/// could not join it in time (a `try_wait` timeout, a non-zero exit, or a
/// timeout waiting for the reader thread itself to finish) returns `Err`
/// well before `set_var`, so by the time `set_var` runs, this process is
/// still single-threaded from the environment's point of view. The caller
/// (`main`, before `tauri::Builder`) is responsible for not having spawned
/// any other thread first.
pub unsafe fn import() -> Outcome {
    if std::io::stdin().is_terminal() {
        return Outcome::Skipped;
    }

    let shell_path = match run_login_shell() {
        Ok(output) => output,
        Err(reason) => return Outcome::Failed(reason),
    };

    let shell_path = match extract_path(&shell_path) {
        Some(path) if !path.is_empty() => path,
        Some(_) => return Outcome::Failed("login shell printed an empty PATH".to_string()),
        None => return Outcome::Failed("login shell output had no PATH markers".to_string()),
    };

    let current_path = std::env::var_os("PATH").unwrap_or_default();
    let merged = merge_paths(OsStr::new(&shell_path), &current_path);

    if merged == current_path {
        return Outcome::Unchanged;
    }

    // SAFETY: per this function's own `# Safety` doc, the caller guarantees
    // no other thread exists yet, and the helper thread `run_login_shell`
    // spawned has already been joined by this point — it only returns `Ok`
    // after joining the reader thread; every path that couldn't join it in
    // time returns `Err` instead, and this line is never reached for those.
    unsafe {
        std::env::set_var("PATH", &merged);
    }
    Outcome::Imported {
        path: merged.to_string_lossy().into_owned(),
    }
}

/// Runs the login shell and returns its raw stdout (the marker lines and
/// everything printed around them), or a reason it couldn't.
fn run_login_shell() -> Result<String, String> {
    let shell = login_shell();

    let script = format!("echo {BEGIN_MARKER}; /usr/bin/printenv PATH; echo {END_MARKER}");
    // `-l -i`: a login *and* interactive shell, so both `.zprofile`/
    // `.zshenv`/`.profile` (login) and `.zshrc`/`.bashrc` (interactive) run
    // — `PATH` is commonly set in either, depending on the user's dotfiles.
    // `/usr/bin/printenv PATH` rather than the shell's own `echo $PATH`:
    // fish represents `$PATH` as a list and `echo`s it space-joined, which
    // would be indistinguishable from a `PATH` that legitimately contains a
    // space-containing entry; `printenv` always prints the real
    // colon-joined environment string regardless of shell.
    //
    // `std::process::Command` directly, not `serpiff_lsp::process` (which
    // docs/design.md §17 「子プロセス」 requires for `git`/`gh`/`gopls`/Setup
    // probes): this runs before `tauri`'s async runtime exists, is Unix-only
    // (that module's console-hiding is a Windows concern), and is a one-off
    // at startup rather than a process the rest of the app manages.
    let mut child = Command::new(&shell)
        .arg("-l")
        .arg("-i")
        .arg("-c")
        .arg(&script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            format!(
                "failed to spawn login shell {}: {e}",
                shell.to_string_lossy()
            )
        })?;

    let mut stdout = child.stdout.take().expect("stdout was piped");
    let deadline = Instant::now() + TIMEOUT;
    // Reads on a helper thread so the loop below can poll `try_wait`
    // without blocking on a `read_to_end` that might never return (a
    // grandchild the shell spawned could keep the pipe open past the
    // shell's own exit). The thread's return value (the bytes it read) is
    // picked up via `JoinHandle::join`, bounded below by the same
    // `deadline` — never joined unboundedly, and only ever joined (not
    // abandoned) on the path that can reach `set_var`.
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        buf
    });

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    break None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(format!("failed to wait on login shell: {e}")),
        }
    };

    let Some(status) = status else {
        // Timed out waiting for the shell itself: kill and wait on the
        // child so it's not left as a zombie, then give up — `import`
        // never calls `set_var` for this run (it returns `Err` below), so
        // the reader thread is simply abandoned (dropped, still running):
        // it can never race a `set_var` call it will never cause.
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!(
            "login shell timed out after {}s",
            TIMEOUT.as_secs()
        ));
    };

    if !status.success() {
        // The shell exited (its stdout end is closed), so the reader
        // thread will finish momentarily on its own — but there's no
        // `set_var` on this path either way, so there's nothing to gain by
        // waiting for it here.
        return Err(format!("login shell exited with {status}"));
    }

    // Success: this is the only path that can reach `set_var`, so the
    // reader thread must actually be joined (not just abandoned) before
    // returning `Ok` — see this module's `# Safety` doc on `import`. Bound
    // it by the same `deadline` in case a grandchild kept the pipe open
    // past the shell's own (successful) exit: poll `is_finished` rather
    // than call `join` outright, so a still-blocked read doesn't hang
    // startup past `TIMEOUT`.
    while !reader.is_finished() {
        if Instant::now() >= deadline {
            return Err(format!(
                "login shell exited but its output pipe is still open after {}s",
                TIMEOUT.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let buf = reader
        .join()
        .map_err(|_| "login shell output reader thread panicked".to_string())?;
    String::from_utf8(buf).map_err(|e| format!("login shell output was not UTF-8: {e}"))
}

/// `$SHELL` if set and non-empty, else a platform default.
fn login_shell() -> OsString {
    if let Some(shell) = std::env::var_os("SHELL")
        && !shell.is_empty()
    {
        return shell;
    }
    if cfg!(target_os = "macos") {
        OsString::from("/bin/zsh")
    } else {
        OsString::from("/bin/sh")
    }
}

/// Pulls the text printed between [`BEGIN_MARKER`] and [`END_MARKER`] out of
/// the shell's raw output, trimmed. `None` if either marker is missing.
fn extract_path(output: &str) -> Option<String> {
    let after_begin = output.split(BEGIN_MARKER).nth(1)?;
    let before_end = after_begin.split_once(END_MARKER)?.0;
    Some(before_end.trim().to_string())
}

/// Merges the login shell's `PATH` with the process's current `PATH`: the
/// shell's entries first (in order), then any entries from `current` not
/// already present — so nothing the process already had (however it got
/// there) is lost, but the shell's own ordering wins for anything in both.
/// Empty entries are dropped; duplicates are only kept once.
fn merge_paths(shell_path: &OsStr, current: &OsStr) -> OsString {
    let mut merged: Vec<std::path::PathBuf> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for entry in std::env::split_paths(shell_path).chain(std::env::split_paths(current)) {
        if entry.as_os_str().is_empty() {
            continue;
        }
        if seen.insert(entry.clone()) {
            merged.push(entry);
        }
    }

    std::env::join_paths(merged).unwrap_or_else(|_| current.to_os_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_path_finds_text_between_markers() {
        let output =
            format!("some login banner\n{BEGIN_MARKER}\n/usr/bin:/bin\n{END_MARKER}\nmore noise\n");
        assert_eq!(extract_path(&output).as_deref(), Some("/usr/bin:/bin"));
    }

    #[test]
    fn extract_path_trims_whitespace() {
        let output = format!("{BEGIN_MARKER}\n   /usr/bin:/bin   \n{END_MARKER}");
        assert_eq!(extract_path(&output).as_deref(), Some("/usr/bin:/bin"));
    }

    #[test]
    fn extract_path_missing_begin_marker_is_none() {
        let output = format!("/usr/bin:/bin\n{END_MARKER}");
        assert_eq!(extract_path(&output), None);
    }

    #[test]
    fn extract_path_missing_end_marker_is_none() {
        let output = format!("{BEGIN_MARKER}\n/usr/bin:/bin");
        assert_eq!(extract_path(&output), None);
    }

    #[test]
    fn extract_path_empty_between_markers_is_empty_string() {
        let output = format!("{BEGIN_MARKER}\n{END_MARKER}");
        assert_eq!(extract_path(&output).as_deref(), Some(""));
    }

    #[test]
    fn merge_paths_puts_shell_entries_first() {
        let shell = OsStr::new("/opt/homebrew/bin:/usr/bin");
        let current = OsStr::new("/usr/bin:/bin");
        let merged = merge_paths(shell, current);
        assert_eq!(merged, OsString::from("/opt/homebrew/bin:/usr/bin:/bin"));
    }

    #[test]
    fn merge_paths_dedupes_keeping_first_occurrence() {
        let shell = OsStr::new("/usr/bin:/opt/homebrew/bin:/usr/bin");
        let current = OsStr::new("/opt/homebrew/bin:/bin");
        let merged = merge_paths(shell, current);
        assert_eq!(merged, OsString::from("/usr/bin:/opt/homebrew/bin:/bin"));
    }

    #[test]
    fn merge_paths_drops_empty_entries() {
        let shell = OsStr::new("/usr/bin::/bin");
        let current = OsStr::new("");
        let merged = merge_paths(shell, current);
        assert_eq!(merged, OsString::from("/usr/bin:/bin"));
    }

    #[test]
    fn merge_paths_identical_inputs_round_trip() {
        let shell = OsStr::new("/usr/bin:/bin");
        let current = OsStr::new("/usr/bin:/bin");
        let merged = merge_paths(shell, current);
        assert_eq!(merged, OsString::from(current));
    }
}
