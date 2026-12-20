//! Starting `claude` (and the other processes the server spawns with tools of
//! their own) so that stopping it takes everything it started along
//! (docs/design.md §109 "Claude（チャット・bot）"): a process group of its own
//! on Unix, a Job Object on Windows. Also how a bare `claude` is resolved on
//! Windows (`claude.exe`, or the npm shim `claude.cmd`).

pub use serpiff_lsp::process_tree::pid_alive;

/// What stops a spawned child and everything below it. Unix: the child's own process group (set
/// up by [`Tree::spawn`]). Windows: a Job Object the child is in from its first instruction
/// ([`Tree::spawn`] creates it suspended and resumes it once assigned); if no job could be made,
/// the one process, through a handle this holds. Never a bare pid on Windows: a pid nobody holds
/// a handle to may already be another program's.
pub(crate) struct Tree {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    guard: serpiff_lsp::process_tree::ProcessTreeGuard,
}

impl Tree {
    /// Starts `cmd` so that [`Tree::kill`] reaches what it starts.
    pub(crate) fn spawn(
        cmd: &mut tokio::process::Command,
    ) -> std::io::Result<(tokio::process::Child, Tree)> {
        #[cfg(unix)]
        {
            serpiff_lsp::process_tree::isolate_process_tree(cmd);
            let child = cmd.spawn()?;
            let pid = child.id().unwrap_or(0);
            Ok((child, Tree { pid }))
        }
        #[cfg(windows)]
        {
            let (child, guard) = serpiff_lsp::process_tree::spawn_windows_job(cmd)?;
            Ok((child, Tree { guard }))
        }
    }

    /// Kills the whole tree now. Idempotent.
    pub(crate) fn kill(&self) {
        #[cfg(unix)]
        serpiff_lsp::process_tree::kill_group_of(self.pid);
        #[cfg(windows)]
        self.guard.kill();
    }
}

/// Kills the tree of a process that was started elsewhere (the pty host's), from its pid alone:
/// its process group on Unix. Does nothing on Windows (the host's own job takes the processes
/// down with the host).
pub(crate) fn kill_group(pid: u32) {
    serpiff_lsp::process_tree::kill_group_of(pid);
}

/// The program and arguments to run for the configured `claude` with `args` (Windows: see
/// [`serpiff_lsp::resolve_claude_command`]; elsewhere the command as it is).
pub(crate) fn claude_command(command: &str, args: &[String]) -> (String, Vec<String>) {
    let resolved = serpiff_lsp::resolve_claude_command(command);
    let mut all = resolved.leading_args;
    all.extend_from_slice(args);
    (resolved.program.to_string_lossy().into_owned(), all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_that_is_a_path_is_kept_and_arguments_follow() {
        let (program, args) =
            claude_command("/x/claude", &["-p".to_string(), "{\"a\": 1}".to_string()]);
        assert_eq!(program, "/x/claude");
        assert_eq!(args, ["-p", "{\"a\": 1}"]);
    }

    #[test]
    fn this_process_is_alive_and_pid_zero_is_not() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0));
    }

    /// The Windows way of stopping a tree: `cmd` starts a `ping` that keeps the inherited stdout
    /// open; killing the tree takes the grandchild too, which shows as the pipe reaching EOF.
    ///
    /// `ping` by its full `%SystemRoot%\System32` path, not by name: `cmd.exe`'s OWN external-
    /// command search (distinct from the OS's `CreateProcess` search that found `cmd.exe`
    /// itself) walks `%PATH%` on every call and — confirmed empirically on this machine, 2026-12-19
    /// — silently fails to resolve ANY bare external command once `%PATH%` is unusually long. A
    /// `serpiff-server` test run happens to hit exactly that: `whisper-rs-sys`'s CMake build
    /// script (§82 "音声入力") feeds a `cargo:rustc-env=PATH=…` thousands of characters long (every
    /// per-config CMake output directory) into this very test binary's own environment. Nothing
    /// to do with the Job Object or `NtResumeProcess` below — a plain, un-suspended `cmd /c ping`
    /// fails identically — so a full path sidesteps the flaky lookup instead of masking it.
    #[cfg(windows)]
    #[tokio::test]
    async fn killing_the_tree_takes_the_grandchild() {
        use tokio::io::AsyncReadExt;
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        let ping = format!("{system_root}\\System32\\ping.exe");
        let mut cmd = serpiff_lsp::process::tokio_command("cmd");
        cmd.args(["/c", &ping, "-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (mut child, tree) = Tree::spawn(&mut cmd).expect("cmd starts");
        let mut stdout = child.stdout.take().unwrap();
        let pid = child.id().unwrap();
        assert!(pid_alive(pid));
        // `ping`'s first line (the address is in it in any language) shows the grandchild
        // runs and holds the pipe.
        let mut seen = String::new();
        let mut buf = [0u8; 256];
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
        while !seen.contains("127.0.0.1") {
            let n = tokio::time::timeout_at(deadline, stdout.read(&mut buf))
                .await
                .expect("ping prints")
                .unwrap();
            assert!(n > 0, "the pipe closed before ping printed");
            seen.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        tree.kill();
        let mut rest = Vec::new();
        let eof = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            stdout.read_to_end(&mut rest),
        )
        .await;
        assert!(
            eof.is_ok(),
            "the pipe closes only when the grandchild is dead too"
        );
        let waited = tokio::time::timeout(std::time::Duration::from_secs(10), child.wait()).await;
        assert!(waited.is_ok(), "the child ends with its tree");
        assert!(!pid_alive(pid));
    }
}
