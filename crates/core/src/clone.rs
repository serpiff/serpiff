//! Cloning a GitHub repository from a URL (docs/design.md §78, Issue #1372):
//! reading what the user typed, building the URL git is given, and running
//! `git clone` with its progress and a way to cancel it.

use std::future::Future;
use std::path::Path;
use std::process::Stdio;

use tokio::io::AsyncReadExt;

use crate::error::{Error, Result};
use crate::git::{
    GithubRemote, is_ssh_prompt_failure, parse_github_remote, prepare_git_command, valid_segment,
};

/// What a clone input was read as.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloneTarget {
    /// The repository.
    pub remote: GithubRemote,
    /// The URL git is given (never the input as typed): `https://github.com/o/n.git`,
    /// or `git@github.com:o/n.git` when the input was an ssh form.
    pub url: String,
}

/// Reads `input` (`https://github.com/o/n(.git)`, `git@github.com:o/n(.git)`,
/// `ssh://git@github.com/o/n(.git)` or `o/n`) and builds the URL to clone.
///
/// The owner and name must be [`valid_segment`]s; the URL is rebuilt from
/// them, so nothing else of the input reaches git. Anything that is not
/// GitHub is [`Error::NotGithubRemote`].
pub fn parse_clone_input(input: &str) -> Result<CloneTarget> {
    let trimmed = input.trim();
    let not_github = || Error::NotGithubRemote(trimmed.to_string());
    let lower = trimmed.to_ascii_lowercase();
    let ssh = lower.starts_with("git@") || lower.starts_with("ssh://");
    let remote = match parse_github_remote(trimmed) {
        Some(remote) => remote,
        None => parse_shorthand(trimmed).ok_or_else(not_github)?,
    };
    if !valid_segment(&remote.owner) || !valid_segment(&remote.name) {
        return Err(not_github());
    }
    let url = if ssh {
        format!("git@github.com:{}/{}.git", remote.owner, remote.name)
    } else {
        format!("https://github.com/{}/{}.git", remote.owner, remote.name)
    };
    Ok(CloneTarget { remote, url })
}

/// `owner/name` (an optional `.git` and trailing `/` are tolerated).
fn parse_shorthand(input: &str) -> Option<GithubRemote> {
    // A scheme or an scp-style host is a URL that was not GitHub's, not a
    // shorthand.
    if input.contains(':') || input.contains('@') {
        return None;
    }
    let rest = input.strip_suffix('/').unwrap_or(input);
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let (owner, name) = rest.split_once('/')?;
    if owner.is_empty() || name.is_empty() || name.contains('/') {
        return None;
    }
    Some(GithubRemote {
        owner: owner.to_string(),
        name: name.to_string(),
    })
}

/// How [`clone_repo`] ended when it did not fail.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloneEnd {
    /// `<parent>/<name>` is the clone.
    Done,
    /// The cancel future completed: git was killed. What it left in
    /// `<parent>/<name>` is the caller's to remove.
    Cancelled,
}

/// How many of the last stderr lines a failure keeps.
const KEEP_LINES: usize = 20;

/// Runs `git -C <parent> clone --progress --end-of-options <url> <name>`
/// (no submodules), calling `on_progress` with each line git writes to
/// stderr (progress is redrawn with `\r`, so a line ends at `\r` or `\n`).
/// When `cancel` completes, git is killed and [`CloneEnd::Cancelled`]
/// returned.
///
/// The child runs under the same environment as every other git call here
/// ([`prepare_git_command`]: no prompts, ssh `BatchMode=yes`). `envs` adds to
/// it (tests point `url.<base>.insteadOf` at a local repository).
pub async fn clone_repo<C, P>(
    url: &str,
    parent: &Path,
    name: &str,
    envs: &[(&str, &str)],
    mut on_progress: P,
    cancel: C,
) -> Result<CloneEnd>
where
    C: Future<Output = ()>,
    P: FnMut(&str),
{
    if parent.as_os_str().is_empty() {
        return Err(Error::RelativeWorktreePath(parent.to_path_buf()));
    }
    let args = [
        "clone",
        "--progress",
        "--origin",
        "origin",
        "--end-of-options",
        url,
        name,
    ];
    let mut std_cmd = serpiff_lsp::process::command("git");
    let env_pairs: Vec<(&str, Option<&std::ffi::OsStr>)> = envs
        .iter()
        .map(|(k, v)| (*k, Some(std::ffi::OsStr::new(*v))))
        .collect();
    let batch_mode = prepare_git_command(&mut std_cmd, parent, Some(args[0]), &env_pairs, true);
    // Its own process group, so a cancel takes git's helpers (the transport,
    // ssh, index-pack) down with it.
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut std_cmd, 0);
    std_cmd.args(args);
    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = GroupChild::new(cmd.spawn()?);
    let mut stderr = child.0.stderr.take().expect("stderr is piped");

    let mut lines: Vec<String> = Vec::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut buf = [0u8; 4096];
    let mut emit = |bytes: &mut Vec<u8>, lines: &mut Vec<String>| {
        if bytes.is_empty() {
            return;
        }
        let line = String::from_utf8_lossy(bytes).trim().to_string();
        bytes.clear();
        if line.is_empty() {
            return;
        }
        on_progress(&line);
        lines.push(line);
        if lines.len() > KEEP_LINES {
            lines.remove(0);
        }
    };
    tokio::pin!(cancel);
    loop {
        tokio::select! {
            biased;
            () = &mut cancel => {
                child.kill().await;
                return Ok(CloneEnd::Cancelled);
            }
            read = stderr.read(&mut buf) => {
                let n = read?;
                if n == 0 {
                    break;
                }
                for &b in &buf[..n] {
                    if b == b'\r' || b == b'\n' {
                        emit(&mut pending, &mut lines);
                    } else {
                        pending.push(b);
                    }
                }
            }
        }
    }
    emit(&mut pending, &mut lines);
    let status = tokio::select! {
        biased;
        () = &mut cancel => {
            child.kill().await;
            return Ok(CloneEnd::Cancelled);
        }
        status = child.0.wait() => status?,
    };
    if status.success() {
        return Ok(CloneEnd::Done);
    }
    let mut text = lines
        .iter()
        .filter(|l| !is_progress_line(l) && !is_remote_boilerplate(l))
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    if text.is_empty() {
        // Nothing but progress: say how git ended, so the last line is never empty.
        text = format!("git clone failed ({status})");
    }
    if batch_mode && is_ssh_prompt_failure(&text) {
        text.push('\n');
        text.push_str(CLONE_SSH_HINT);
    } else if text.contains("could not read Username")
        || text.contains("could not read Password")
        || text.contains("terminal prompts disabled")
    {
        text.push('\n');
        text.push_str(HTTPS_AUTH_HINT);
    } else if text.contains("Repository not found")
        || (text.contains("repository '") && text.contains("not found"))
    {
        text.push('\n');
        text.push_str(NOT_FOUND_HINT);
    } else if text.lines().any(|l| l.starts_with("ssh:")) {
        // `fatal: Could not read from remote repository.` follows an ssh that
        // never connected (`ssh: Could not resolve hostname`, `ssh: connect to
        // host ... Operation timed out`); the cause goes last.
        let (ssh, rest): (Vec<&str>, Vec<&str>) = text.lines().partition(|l| l.starts_with("ssh:"));
        text = rest.into_iter().chain(ssh).collect::<Vec<_>>().join("\n");
    }
    Err(Error::Git {
        args: args.join(" "),
        stderr: text,
    })
}

/// Appended to the failure of an https clone that wanted credentials.
const HTTPS_AUTH_HINT: &str = "hint: the repository does not exist, or it needs authentication that serpiff cannot ask for. Set up a credential helper (`gh auth setup-git` makes git use gh's login), then try again.";

/// Appended to the failure of a clone whose ssh could not ask a question
/// (the clone's counterpart of `SSH_BATCH_MODE_HINT`, which tells a fetch to
/// be run once in a terminal).
const CLONE_SSH_HINT: &str = "hint: serpiff runs ssh non-interactively (BatchMode=yes), so ssh could not ask a question. If the host is new to you, run `ssh -T git@github.com` once in a terminal to accept its host key; if your key has a passphrase, add it to ssh-agent (`ssh-add`).";

/// Appended when GitHub (or git) says the repository is not there for this
/// account.
const NOT_FOUND_HINT: &str = "hint: the repository was not found, or you have no access to it.";

/// git's closing lines after `fatal: Could not read from remote repository.`,
/// which would otherwise end the message on a sentence that means little alone.
fn is_remote_boilerplate(line: &str) -> bool {
    line.starts_with("Please make sure you have the correct access rights")
        || line.starts_with("and the repository exists")
}

/// The git child, in a process group of its own (Windows: in a Job Object,
/// docs/design.md §109). Dropping it (a cancelled task, a server going down)
/// kills the whole group, not only git (`kill_on_drop` alone would leave the
/// transport and ssh running).
struct GroupChild(
    tokio::process::Child,
    #[cfg(windows)] serpiff_lsp::process_tree::ProcessTreeGuard,
);

impl GroupChild {
    fn new(child: tokio::process::Child) -> Self {
        #[cfg(windows)]
        {
            let guard = serpiff_lsp::process_tree::ProcessTreeGuard::new(&child);
            GroupChild(child, guard)
        }
        #[cfg(not(windows))]
        GroupChild(child)
    }

    /// Kills git and everything it started, and reaps it.
    async fn kill(&mut self) {
        self.kill_group();
        let _ = self.0.kill().await;
    }

    fn kill_group(&self) {
        // `git-remote-https` and friends: everything in the job.
        #[cfg(windows)]
        self.1.kill();
        #[cfg(unix)]
        if let Some(pid) = self.0.id()
            && pid > 1
        {
            // SAFETY: a plain signal to the process group this call created.
            // `id()` is `Some` only while git has not been reaped, so its pid
            // (the group's id) cannot have been reused by another process.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
}

impl Drop for GroupChild {
    fn drop(&mut self) {
        self.kill_group();
    }
}

/// Whether `line` is git's progress rather than a message.
fn is_progress_line(line: &str) -> bool {
    const PREFIXES: [&str; 8] = [
        "Cloning into",
        "Receiving objects",
        "Resolving deltas",
        "Updating files",
        "remote: Enumerating",
        "remote: Counting",
        "remote: Compressing",
        "remote: Total",
    ];
    PREFIXES.iter().any(|p| line.starts_with(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(input: &str) -> Option<String> {
        parse_clone_input(input).ok().map(|t| t.url)
    }

    #[test]
    fn https_and_shorthand_become_https_urls() {
        for input in [
            "https://github.com/o/n",
            "https://github.com/o/n.git",
            "https://github.com/o/n/",
            "https://github.com/o/n.git/",
            "HTTPS://GitHub.com/o/n",
            "  https://github.com/o/n.git \n",
            "o/n",
            "o/n.git",
            "o/n/",
            "  o/n  ",
        ] {
            assert_eq!(
                url(input).as_deref(),
                Some("https://github.com/o/n.git"),
                "{input:?}"
            );
        }
        let target = parse_clone_input("o/n").unwrap();
        assert_eq!(target.remote.owner, "o");
        assert_eq!(target.remote.name, "n");
    }

    #[test]
    fn ssh_forms_stay_ssh() {
        for input in [
            "git@github.com:o/n",
            "git@github.com:o/n.git",
            "ssh://git@github.com/o/n.git",
            "ssh://git@github.com/o/n/",
        ] {
            assert_eq!(
                url(input).as_deref(),
                Some("git@github.com:o/n.git"),
                "{input:?}"
            );
        }
    }

    #[test]
    fn dots_underscores_and_dashes_are_kept() {
        assert_eq!(
            url("my-org/some_repo.js").as_deref(),
            Some("https://github.com/my-org/some_repo.js.git")
        );
        // The same rule as `valid_segment`: a leading `-` is allowed. Git is
        // given `--end-of-options`, so it cannot read it as a flag.
        assert_eq!(url("o/-n").as_deref(), Some("https://github.com/o/-n.git"));
    }

    #[test]
    fn bad_input_is_rejected_as_not_github() {
        for input in [
            "",
            "   ",
            "o",
            "/n",
            "o/",
            "o/n/x",
            "o//n",
            "../n",
            "o/..",
            "./n",
            "o/.",
            "o/n?x=1",
            "o/n#frag",
            "o/n n",
            "o/n;rm",
            "o/$(x)",
            "o/n\nfoo",
            "--upload-pack=x/y",
            "https://gitlab.com/o/n",
            "https://github.com.evil.com/o/n",
            "git@gitlab.com:o/n.git",
            "https://github.com/o",
            "https://github.com/o/n/pull/1",
            "https://github.com/../n",
            "https://github.com/o/..",
            "git@github.com:../n.git",
            "ext::sh -c x",
            "file:///tmp/x/y",
            "http://github.com/o/n",
            "github.com/o/n",
            "user@host:o/n",
        ] {
            assert!(
                matches!(parse_clone_input(input), Err(Error::NotGithubRemote(_))),
                "{input:?} should be rejected, got {:?}",
                parse_clone_input(input)
            );
        }
    }

    #[test]
    fn segment_rule() {
        assert!(valid_segment("a-b_c.d9"));
        for bad in ["", ".", "..", "a b", "a/b", "a:b", "a\u{e9}", "a?b"] {
            assert!(!valid_segment(bad), "{bad:?}");
        }
    }

    #[test]
    fn progress_lines_are_told_from_messages() {
        assert!(is_progress_line("Receiving objects:  45% (1/2)"));
        assert!(is_progress_line("remote: Counting objects: 3, done."));
        assert!(!is_progress_line("fatal: repository 'x' not found"));
    }
}
