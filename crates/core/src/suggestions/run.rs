//! Starts the local `claude` CLI (docs/design.md §24 "呼び方", §41 "呼び方").
//!
//! The argument list is fixed (no shell is involved) and never includes a
//! tool: `--tools ""` leaves only StructuredOutput (with `--json-schema`;
//! without a schema, as for Question, no tool is left at all), `--setting-sources ""`
//! and `--strict-mcp-config` keep every settings file, hook and MCP server
//! out, and the process runs in an empty temporary directory of its own so a
//! `CLAUDE.md` or `.claude/` from the pull request can never be read
//! (docs/design.md §24 "実測" has the canary test of this).
//!
//! The launch itself ([`run_claude_json`]: spawn, stdin, timeout,
//! `kill_on_drop`, the one-line errors, `is_error` / non-zero exit) is shared
//! by Suggestions ([`run_claude`], which reads `structured_output`) and by
//! Question ([`crate::questions::run`], which reads `result`).
//!
//! Both are cancelled by dropping their future: the child is spawned
//! with `kill_on_drop`, so a cancel, a timeout or a session deletion
//! reliably stops the process.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;

use super::Model;
use super::output::{ModelOutput, one_line, parse_claude_result, parse_claude_stdout};

/// What [`run_claude_json`] needs.
pub struct ClaudeCall<'a> {
    /// The executable (`[suggestions].command`, default `claude`).
    pub command: &'a str,
    /// The config key named in the "claude not found" message
    /// (e.g. `[suggestions].command`).
    pub command_setting: &'a str,
    /// The prefix of the empty temporary working directory.
    pub workdir_prefix: &'a str,
    pub model: Model,
    /// The whole system prompt.
    pub system_prompt: &'a str,
    /// The JSON Schema text for `--json-schema`; `None` leaves the flag out
    /// (Question reads plain text).
    pub schema: Option<&'a str>,
    /// Written to stdin, which is then closed.
    pub input: &'a str,
    pub timeout: Duration,
}

/// What [`run_claude`] needs (Suggestions).
pub struct ClaudeRequest<'a> {
    /// The executable (`[suggestions].command`, default `claude`).
    pub command: &'a str,
    pub model: Model,
    /// The whole system prompt ([`super::prompt::system_prompt`]).
    pub system_prompt: &'a str,
    /// The JSON Schema text for `--json-schema`.
    pub schema: &'a str,
    /// Written to stdin, which is then closed.
    pub input: &'a str,
    pub timeout: Duration,
}

impl<'a> ClaudeRequest<'a> {
    fn call(&self) -> ClaudeCall<'a> {
        ClaudeCall {
            command: self.command,
            command_setting: "[suggestions].command",
            workdir_prefix: "serpiff-suggestions-",
            model: self.model,
            system_prompt: self.system_prompt,
            schema: Some(self.schema),
            input: self.input,
            timeout: self.timeout,
        }
    }
}

/// The argument list (everything after the executable), in the order
/// docs/design.md §24 lists it (`--json-schema` only when there is a schema).
fn claude_args(call: &ClaudeCall<'_>) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--tools",
        "",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--output-format",
        "json",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if let Some(schema) = call.schema {
        args.push("--json-schema".to_string());
        args.push(schema.to_string());
    }
    args.push("--system-prompt".to_string());
    args.push(call.system_prompt.to_string());
    args.push("--model".to_string());
    args.push(call.model.as_str().to_string());
    args
}

/// Runs `claude` once and returns the model's answer, or the one-line
/// reason it failed (`Err` goes to the run's `error`): `claude` missing,
/// failing to start, non-zero exit, `is_error`, invalid JSON, output that
/// does not match the schema, or the timeout.
///
/// Dropping the returned future kills the process.
pub async fn run_claude(req: ClaudeRequest<'_>) -> Result<ModelOutput, String> {
    let stdout = run_claude_stdout(&req.call()).await?;
    parse_claude_stdout(&stdout)
}

/// Runs `claude` once and returns its response object (the `result`
/// message of `--output-format json`), or the one-line reason it failed:
/// `claude` missing, failing to start, non-zero exit, `is_error`, invalid
/// JSON, or the timeout. What is inside the object is for the caller to read.
///
/// Dropping the returned future kills the process.
pub async fn run_claude_json(call: ClaudeCall<'_>) -> Result<serde_json::Value, String> {
    let stdout = run_claude_stdout(&call).await?;
    parse_claude_result(&stdout)
}

/// Starts the process and returns its stdout once it has exited successfully.
async fn run_claude_stdout(req: &ClaudeCall<'_>) -> Result<String, String> {
    // Deleted (with whatever `claude` wrote into it) when this function
    // returns or is dropped.
    let workdir = tempfile::Builder::new()
        .prefix(req.workdir_prefix)
        .tempdir()
        .map_err(|e| format!("could not create a working directory: {e}"))?;

    // Windows: `claude.cmd` is run as the node script it starts (not through cmd.exe), and the
    // process is in a Job Object from its first instruction, so a timeout or a cancel takes the
    // tools it started along (docs/design.md §109).
    let resolved = serpiff_lsp::resolve_claude_command(req.command);
    let mut command = serpiff_lsp::process::tokio_command(&resolved.program);
    command
        .args(&resolved.leading_args)
        .args(claude_args(req))
        .current_dir(workdir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    let spawned = serpiff_lsp::process_tree::spawn_windows_job(&mut command);
    #[cfg(not(windows))]
    let spawned = command.spawn();
    let spawned = spawned.map_err(|e| {
        if let Some(why) = serpiff_lsp::explain_batch_spawn_error(&resolved.program, &e) {
            one_line(&why)
        } else if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "claude not found: `{}` is not on PATH (install Claude Code, or set \
                 {} in config.toml)",
                req.command, req.command_setting
            )
        } else {
            one_line(&format!("failed to start `{}`: {e}", req.command))
        }
    })?;
    #[cfg(windows)]
    let (mut child, _job) = spawned;
    #[cfg(not(windows))]
    let mut child = spawned;

    // The input can be hundreds of KB; write it from its own task so a
    // child that prints before it has read everything cannot deadlock us.
    let mut stdin = child.stdin.take().expect("stdin was piped");
    let input = req.input.to_string();
    let writer = tokio::spawn(async move {
        // A child that exits early closes the pipe; its exit status tells the story.
        let _ = stdin.write_all(input.as_bytes()).await;
        let _ = stdin.shutdown().await;
    });

    let timeout = req.timeout;
    let output = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(e)) => return Err(one_line(&format!("failed to read from claude: {e}"))),
        // The future (and with it the child) is dropped here: killed.
        Err(_) => {
            writer.abort();
            return Err(format!("claude timed out after {}s", timeout.as_secs()));
        }
    };
    let _ = writer.await;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if !output.status.success() {
        // `claude` reports most failures (not logged in, ...) as a JSON result
        // with `is_error` — and a non-zero exit. Prefer that message.
        if let Err(reason) = parse_claude_result(&stdout)
            && reason.starts_with("claude failed:")
        {
            return Err(reason);
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let code = output
            .status
            .code()
            .map_or("a signal".to_string(), |c| format!("code {c}"));
        let detail = one_line(&stderr);
        return Err(if detail.is_empty() {
            format!("claude exited with {code}")
        } else {
            format!("claude exited with {code}: {detail}")
        });
    }
    Ok(stdout)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    /// Writes an executable `sh` script and returns its path.
    fn script(dir: &Path, name: &str, body: &str) -> String {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_str().unwrap().to_string()
    }

    fn req<'a>(command: &'a str, input: &'a str) -> ClaudeRequest<'a> {
        ClaudeRequest {
            command,
            model: Model::Sonnet,
            system_prompt: "SYSTEM PROMPT",
            schema: "{\"type\":\"object\"}",
            input,
            timeout: Duration::from_secs(20),
        }
    }

    const OK_JSON: &str = r#"{"type":"result","is_error":false,"result":"","structured_output":{"summary":"S","comments":[{"path":"a.go","side":"RIGHT","line":2,"body":"b"}]}}"#;

    #[test]
    fn the_argument_list_is_the_documented_one() {
        let r = req("claude", "");
        assert_eq!(
            claude_args(&r.call()),
            vec![
                "-p",
                "--tools",
                "",
                "--setting-sources",
                "",
                "--strict-mcp-config",
                "--disable-slash-commands",
                "--no-session-persistence",
                "--output-format",
                "json",
                "--json-schema",
                "{\"type\":\"object\"}",
                "--system-prompt",
                "SYSTEM PROMPT",
                "--model",
                "sonnet",
            ]
        );
    }

    #[tokio::test]
    async fn success_reads_the_structured_output_and_passes_argv_stdin_and_an_empty_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let seen = dir.path().join("seen");
        let cmd = script(
            dir.path(),
            "claude",
            &format!(
                "printf '%s\\n' \"$@\" > '{seen}.argv'\ncat > '{seen}.stdin'\npwd > '{seen}.cwd'\nls -A > '{seen}.ls'\necho '{OK_JSON}'",
                seen = seen.display()
            ),
        );
        let out = run_claude(req(&cmd, "the input text\n")).await.expect("ok");
        assert_eq!(out.summary, "S");
        assert_eq!(out.comments.len(), 1);

        let argv = std::fs::read_to_string(format!("{}.argv", seen.display())).unwrap();
        assert!(argv.starts_with("-p\n--tools\n\n--setting-sources\n\n--strict-mcp-config\n"));
        assert!(argv.contains("--system-prompt\nSYSTEM PROMPT\n--model\nsonnet\n"));
        assert_eq!(
            std::fs::read_to_string(format!("{}.stdin", seen.display())).unwrap(),
            "the input text\n"
        );
        // An empty directory of its own, not ours, and gone afterwards.
        let cwd = std::fs::read_to_string(format!("{}.cwd", seen.display())).unwrap();
        let cwd = Path::new(cwd.trim());
        assert!(cwd.to_string_lossy().contains("serpiff-suggestions-"));
        assert!(!cwd.exists(), "working directory is removed after the run");
        // `ls -A` ran before anything was created there (the seen.* files are elsewhere).
        assert_eq!(
            std::fs::read_to_string(format!("{}.ls", seen.display())).unwrap(),
            ""
        );
    }

    #[tokio::test]
    async fn a_big_input_does_not_deadlock() {
        let dir = tempfile::tempdir().unwrap();
        // Prints first, reads later.
        let cmd = script(
            dir.path(),
            "claude",
            &format!("echo '{OK_JSON}'\ncat > /dev/null"),
        );
        let big = "x".repeat(2 * 1024 * 1024);
        run_claude(req(&cmd, &big)).await.expect("ok");
    }

    #[tokio::test]
    async fn is_error_becomes_the_reason_even_with_a_non_zero_exit() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = script(
            dir.path(),
            "claude",
            "echo '{\"type\":\"result\",\"is_error\":true,\"result\":\"Not logged in · Please run /login\"}'\nexit 1",
        );
        let e = run_claude(req(&cmd, "")).await.unwrap_err();
        assert_eq!(e, "claude failed: Not logged in · Please run /login");
        // The same with a zero exit.
        let cmd = script(
            dir.path(),
            "claude2",
            "echo '{\"type\":\"result\",\"is_error\":true,\"result\":\"boom\"}'",
        );
        assert_eq!(
            run_claude(req(&cmd, "")).await.unwrap_err(),
            "claude failed: boom"
        );
    }

    #[tokio::test]
    async fn a_non_zero_exit_reports_the_code_and_a_trimmed_stderr() {
        let dir = tempfile::tempdir().unwrap();
        let long = "e".repeat(1000);
        let cmd = script(
            dir.path(),
            "claude",
            &format!("echo 'line one' >&2\necho '{long}' >&2\nexit 3"),
        );
        let e = run_claude(req(&cmd, "")).await.unwrap_err();
        assert!(
            e.starts_with("claude exited with code 3: line one eeee"),
            "{e}"
        );
        assert!(!e.contains('\n'));
        assert!(e.chars().count() < 360, "{}", e.chars().count());
        let cmd = script(dir.path(), "quiet", "exit 4");
        assert_eq!(
            run_claude(req(&cmd, "")).await.unwrap_err(),
            "claude exited with code 4"
        );
    }

    #[tokio::test]
    async fn broken_json_and_schema_mismatches_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = script(dir.path(), "claude", "echo 'not json at all'");
        assert!(
            run_claude(req(&cmd, ""))
                .await
                .unwrap_err()
                .starts_with("claude printed invalid JSON")
        );
        let cmd = script(
            dir.path(),
            "claude2",
            "echo '{\"type\":\"result\",\"is_error\":false,\"structured_output\":{\"summary\":\"x\"}}'",
        );
        assert!(
            run_claude(req(&cmd, ""))
                .await
                .unwrap_err()
                .contains("did not match the schema")
        );
    }

    #[tokio::test]
    async fn a_missing_command_says_claude_was_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope").to_str().unwrap().to_string();
        let e = run_claude(req(&missing, "")).await.unwrap_err();
        assert!(e.starts_with("claude not found:"), "{e}");
        assert!(e.contains("[suggestions].command"));
    }

    #[tokio::test]
    async fn a_timeout_kills_the_process() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join("pid");
        let cmd = script(
            dir.path(),
            "claude",
            &format!("echo $$ > '{}'\nexec sleep 30", pidfile.display()),
        );
        let mut r = req(&cmd, "");
        // The timeout starts counting when the process is spawned, so it can't
        // wait for the script to start. The first run of a freshly written
        // script takes ~180ms on macOS (over 500ms with several starting at
        // once), so leave about 4x that.
        r.timeout = Duration::from_secs(2);
        let e = run_claude(r).await.unwrap_err();
        assert_eq!(e, "claude timed out after 2s");
        let pid = wait_for_pid(&pidfile).await;
        assert_process_gone(pid).await;
    }

    #[tokio::test]
    async fn dropping_the_future_kills_the_process() {
        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join("pid");
        let cmd = script(
            dir.path(),
            "claude",
            &format!("echo $$ > '{}'\nexec sleep 30", pidfile.display()),
        );
        let fut = run_claude(req(&cmd, ""));
        // Cancel like the server does: drop the run once the script has started.
        let pid = tokio::select! {
            _ = fut => panic!("should not finish"),
            pid = wait_for_pid(&pidfile) => pid,
        };
        assert_process_gone(pid).await;
    }

    /// Wait until the fake claude has written its pid. Judged by a number written
    /// up to the newline, not by the file existing: it can be empty or half
    /// written for a moment.
    async fn wait_for_pid(pidfile: &Path) -> i32 {
        for _ in 0..200 {
            if let Ok(text) = std::fs::read_to_string(pidfile)
                && text.ends_with('\n')
                && let Ok(pid) = text.trim().parse()
            {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the fake claude never started");
    }

    async fn assert_process_gone(pid: i32) {
        for _ in 0..50 {
            let alive = std::process::Command::new("kill")
                .args(["-0", &pid.to_string()])
                .stderr(Stdio::null())
                .status()
                .unwrap()
                .success();
            if !alive {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("process {pid} is still running");
    }
}
