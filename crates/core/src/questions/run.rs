//! Starts `claude` for a Question and reads its answer (docs/design.md §41
//! "呼び方"). The launch is [`crate::suggestions::run::run_claude_json`]
//! without `--json-schema`; the answer is the response's `result`.
//!
//! Dropping the future returned by [`run_question`] kills the process.

use std::time::Duration;

use crate::suggestions::Model;
use crate::suggestions::run::{ClaudeCall, run_claude_json};

/// What [`run_question`] needs.
pub struct QuestionRequest<'a> {
    /// The executable (`[suggestions].command`, default `claude`).
    pub command: &'a str,
    pub model: Model,
    /// The whole system prompt ([`super::prompt::system_prompt`]).
    pub system_prompt: &'a str,
    /// Written to stdin ([`super::input::build_input`]).
    pub input: &'a str,
    pub timeout: Duration,
    /// `[suggestions].max_body_chars`: a longer answer is cut.
    pub max_body_chars: usize,
}

/// The mark put after an answer that was cut to `max_body_chars`.
pub const TRUNCATED_MARK: &str = " [truncated]";

/// Takes the answer out of the response object's `result`: a string with
/// some text in it, trimmed, and cut at `max_chars` characters with
/// [`TRUNCATED_MARK`] after it (not dropped: a question has one answer, and
/// dropping it would leave nothing — docs/design.md §41 "プロンプト").
pub fn extract_answer(response: &serde_json::Value, max_chars: usize) -> Result<String, String> {
    let text = response
        .get("result")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if text.is_empty() {
        return Err("claude returned an empty answer".to_string());
    }
    if text.chars().count() > max_chars {
        let cut: String = text.chars().take(max_chars).collect();
        let cut = cut.trim_end();
        // Nothing left to cut at (max_chars = 0): just the mark, no leading space.
        return Ok(if cut.is_empty() {
            TRUNCATED_MARK.trim_start().to_string()
        } else {
            format!("{cut}{TRUNCATED_MARK}")
        });
    }
    Ok(text.to_string())
}

/// Runs `claude` once and returns the answer (Markdown), or the one-line
/// reason it failed (`Err` goes to the turn's `error`): `claude` missing,
/// non-zero exit, `is_error`, invalid JSON, an empty answer, or the timeout.
pub async fn run_question(req: QuestionRequest<'_>) -> Result<String, String> {
    let response = run_claude_json(ClaudeCall {
        command: req.command,
        command_setting: "[suggestions].command",
        workdir_prefix: "serpiff-questions-",
        model: req.model,
        system_prompt: req.system_prompt,
        schema: None,
        input: req.input,
        timeout: req.timeout,
    })
    .await?;
    extract_answer(&response, req.max_body_chars)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    fn script(dir: &Path, name: &str, body: &str) -> String {
        let path = dir.join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_str().unwrap().to_string()
    }

    fn req<'a>(command: &'a str, input: &'a str) -> QuestionRequest<'a> {
        QuestionRequest {
            command,
            model: Model::Opus,
            system_prompt: "SYSTEM PROMPT",
            input,
            timeout: Duration::from_secs(20),
            max_body_chars: 4000,
        }
    }

    #[test]
    fn the_answer_is_the_trimmed_result() {
        let v = serde_json::json!({ "result": "  Yes.\n\n- because\n" });
        assert_eq!(extract_answer(&v, 100).unwrap(), "Yes.\n\n- because");
    }

    #[test]
    fn an_empty_or_missing_result_is_a_failure() {
        for v in [
            serde_json::json!({ "result": "" }),
            serde_json::json!({ "result": " \n\t" }),
            serde_json::json!({ "result": null }),
            serde_json::json!({}),
            serde_json::json!({ "result": 3 }),
        ] {
            assert_eq!(
                extract_answer(&v, 100).unwrap_err(),
                "claude returned an empty answer",
                "{v}"
            );
        }
    }

    #[test]
    fn an_answer_over_the_limit_is_cut_in_characters_and_marked() {
        let v = serde_json::json!({ "result": "あいうえお" });
        assert_eq!(extract_answer(&v, 5).unwrap(), "あいうえお");
        assert_eq!(extract_answer(&v, 3).unwrap(), "あいう [truncated]");
        // Trailing whitespace at the cut does not stay before the mark.
        let v = serde_json::json!({ "result": "ab cd" });
        assert_eq!(extract_answer(&v, 3).unwrap(), "ab [truncated]");
        assert_eq!(extract_answer(&v, 0).unwrap(), "[truncated]");
    }

    #[tokio::test]
    async fn success_returns_result_and_passes_argv_without_a_schema_stdin_and_an_empty_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let seen = dir.path().join("seen");
        let cmd = script(
            dir.path(),
            "claude",
            &format!(
                "printf '%s\\n' \"$@\" > '{seen}.argv'\ncat > '{seen}.stdin'\npwd > '{seen}.cwd'\nls -A > '{seen}.ls'\necho '{{\"type\":\"result\",\"is_error\":false,\"result\":\"The answer.\"}}'",
                seen = seen.display()
            ),
        );
        let out = run_question(req(&cmd, "the input\n")).await.expect("ok");
        assert_eq!(out, "The answer.");

        let argv = std::fs::read_to_string(format!("{}.argv", seen.display())).unwrap();
        assert!(argv.starts_with("-p\n--tools\n\n--setting-sources\n\n--strict-mcp-config\n"));
        assert!(argv.contains("--output-format\njson\n"));
        assert!(!argv.contains("--json-schema"), "{argv}");
        assert!(argv.contains("--system-prompt\nSYSTEM PROMPT\n--model\nopus\n"));
        assert_eq!(
            std::fs::read_to_string(format!("{}.stdin", seen.display())).unwrap(),
            "the input\n"
        );
        let cwd = std::fs::read_to_string(format!("{}.cwd", seen.display())).unwrap();
        let cwd = Path::new(cwd.trim());
        assert!(cwd.to_string_lossy().contains("serpiff-questions-"));
        assert!(!cwd.exists(), "working directory is removed after the run");
        assert_eq!(
            std::fs::read_to_string(format!("{}.ls", seen.display())).unwrap(),
            ""
        );
    }

    #[tokio::test]
    async fn a_long_answer_is_truncated() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = script(
            dir.path(),
            "claude",
            "echo '{\"type\":\"result\",\"is_error\":false,\"result\":\"abcdefghij\"}'",
        );
        let mut r = req(&cmd, "");
        r.max_body_chars = 4;
        assert_eq!(run_question(r).await.unwrap(), "abcd [truncated]");
    }

    #[tokio::test]
    async fn is_error_an_empty_result_a_bad_exit_and_a_missing_command_are_failures() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = script(
            dir.path(),
            "claude",
            "echo '{\"type\":\"result\",\"is_error\":true,\"result\":\"Not logged in\"}'\nexit 1",
        );
        assert_eq!(
            run_question(req(&cmd, "")).await.unwrap_err(),
            "claude failed: Not logged in"
        );
        let cmd = script(
            dir.path(),
            "claude2",
            "echo '{\"type\":\"result\",\"is_error\":false,\"result\":\"  \"}'",
        );
        assert_eq!(
            run_question(req(&cmd, "")).await.unwrap_err(),
            "claude returned an empty answer"
        );
        let cmd = script(dir.path(), "claude3", "echo oops >&2\nexit 3");
        assert_eq!(
            run_question(req(&cmd, "")).await.unwrap_err(),
            "claude exited with code 3: oops"
        );
        let cmd = script(dir.path(), "claude4", "echo 'not json'");
        assert!(
            run_question(req(&cmd, ""))
                .await
                .unwrap_err()
                .starts_with("claude printed invalid JSON")
        );
        let missing = dir.path().join("nope").to_str().unwrap().to_string();
        let e = run_question(req(&missing, "")).await.unwrap_err();
        assert!(e.starts_with("claude not found:"), "{e}");
        assert!(e.contains("[suggestions].command"));
    }

    #[tokio::test]
    async fn a_timeout_is_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let cmd = script(dir.path(), "claude", "exec sleep 30");
        let mut r = req(&cmd, "");
        r.timeout = Duration::from_secs(2);
        assert_eq!(
            run_question(r).await.unwrap_err(),
            "claude timed out after 2s"
        );
    }
}
