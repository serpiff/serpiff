//! Thin wrapper around the `git` CLI, invoked as a subprocess.
//!
//! We shell out to the user's `git` rather than using `git2`/`gix` so that
//! rename detection, merge-base, worktree management and the user's own
//! `.gitconfig` (credentials, `core.autocrlf`, etc.) all behave exactly as
//! they would on the command line.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use serpiff_lsp::process::command;

use crate::error::{Error, Result};

/// Converts any path/string-like value into an owned [`OsString`], losslessly.
fn os(s: impl AsRef<OsStr>) -> OsString {
    s.as_ref().to_os_string()
}

/// Builds a `[OsString; N]` of git CLI arguments from a mix of `&str` and
/// `&Path`/`Sha`-like expressions, without lossy UTF-8 conversion.
macro_rules! git_args {
    ($($arg:expr),* $(,)?) => {
        [$(os($arg)),*]
    };
}

/// Decodes subprocess stdout as UTF-8 (lossily) and strips a trailing
/// newline, without touching other whitespace — so that paths with leading
/// or trailing spaces still round-trip correctly.
fn stdout_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .trim_end_matches('\n')
        .to_string()
}

/// `for-each-ref` format for [`Repo::local_branches`]: NUL between fields, so
/// nothing a subject can hold breaks the split (`%(contents:subject)` is a
/// single line).
const BRANCH_FORMAT: &str = "--format=%(refname:lstrip=2)%00%(objectname)%00%(committerdate:iso-strict)%00%(contents:subject)";

/// One local branch (see [`Repo::local_branches`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchInfo {
    pub name: String,
    pub head_sha: Sha,
    /// The HEAD commit's committer date, ISO 8601.
    pub committed_at: String,
    pub subject: String,
}

/// Parses [`BRANCH_FORMAT`] output, one branch per line; a malformed line is
/// skipped, and so is a branch whose name is not UTF-8 (it could not
/// round-trip through JSON; the same policy as [`parse_worktree_list`]).
fn parse_local_branches(out: &[u8]) -> Vec<BranchInfo> {
    out.split(|&b| b == b'\n')
        .filter_map(|line| {
            let mut f = line.splitn(4, |&b| b == 0);
            let name = std::str::from_utf8(f.next()?).ok()?.to_string();
            let head_sha = std::str::from_utf8(f.next()?).ok()?.parse().ok()?;
            let committed_at = String::from_utf8_lossy(f.next()?).into_owned();
            let subject = String::from_utf8_lossy(f.next()?).into_owned();
            Some(BranchInfo {
                name,
                head_sha,
                committed_at,
                subject,
            })
        })
        .collect()
}

/// One entry of `git worktree list --porcelain -z` (see [`Repo::worktree_list`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeEntry {
    pub path: PathBuf,
    /// `None` for a bare repository (git prints no `HEAD` line for it) and for
    /// a branch without commits (git prints 40 zeros, which is no commit;
    /// docs/design.md §79).
    pub head: Option<Sha>,
    /// The branch name with `refs/heads/` stripped; `None` when detached
    /// (or bare).
    pub branch: Option<String>,
    pub locked: bool,
    pub prunable: bool,
    pub bare: bool,
}

/// git prints paths with `/` on Windows (`C:/Users/x`); give them the OS's separators, so
/// they compare equal, as strings, to the paths made with `Path::join`.
fn native_separators(path: PathBuf) -> PathBuf {
    if cfg!(windows) {
        // A string replace, not `components()`: that keeps the `//server/share` of a UNC
        // path as it was written.
        PathBuf::from(path.to_string_lossy().replace('/', "\\"))
    } else {
        path
    }
}

/// Parses `git worktree list --porcelain -z` output. With `-z` every
/// attribute is NUL-terminated and a worktree ends with an extra empty
/// field (so paths with newlines survive). Unknown attributes are ignored;
/// a record without a `worktree` line is dropped.
fn parse_worktree_list(out: &[u8]) -> Vec<WorktreeEntry> {
    let mut entries = Vec::new();
    let mut current: Option<WorktreeEntry> = None;
    for field in out.split(|&b| b == 0) {
        if field.is_empty() {
            entries.extend(current.take());
            continue;
        }
        let text = String::from_utf8_lossy(field);
        // A path that is not UTF-8 cannot round-trip through JSON; drop the
        // whole worktree rather than report a mangled path.
        let path_is_utf8 = std::str::from_utf8(field).is_ok();
        let (key, value) = match text.split_once(' ') {
            Some((k, v)) => (k, Some(v)),
            None => (&*text, None),
        };
        if key == "worktree" {
            entries.extend(current.take());
            if !path_is_utf8 {
                continue;
            }
            current = Some(WorktreeEntry {
                path: native_separators(PathBuf::from(value.unwrap_or_default())),
                head: None,
                branch: None,
                locked: false,
                prunable: false,
                bare: false,
            });
            continue;
        }
        let Some(entry) = current.as_mut() else {
            continue;
        };
        match key {
            // An unborn HEAD is listed as 40 zeros, which is no commit (§79).
            "HEAD" => {
                entry.head = value
                    .and_then(|v| v.parse::<Sha>().ok())
                    .filter(|sha| !sha.is_zero());
            }
            "branch" => {
                entry.branch =
                    value.map(|v| v.strip_prefix("refs/heads/").unwrap_or(v).to_string());
            }
            "locked" => entry.locked = true,
            "prunable" => entry.prunable = true,
            "bare" => entry.bare = true,
            _ => {}
        }
    }
    entries.extend(current.take());
    entries
}

/// A validated, full (40 hex character, lowercase) git object id.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Sha(String);

impl Sha {
    /// Validates and wraps a sha string, normalizing uppercase hex to
    /// lowercase first. Rejects anything that is not exactly 40 characters
    /// of `[0-9a-f]` once normalized (e.g. `"g" * 40` is not hex and stays
    /// rejected).
    fn new(s: impl Into<String>) -> Result<Self> {
        let mut s = s.into();
        s.make_ascii_lowercase();
        let is_hex40 = s.len() == 40
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if is_hex40 {
            Ok(Sha(s))
        } else {
            Err(Error::InvalidSha(s))
        }
    }
}

impl Sha {
    /// The empty tree ([`EMPTY_TREE_SHA`]) as a [`Sha`]: what a branch without
    /// commits is tracked as (docs/design.md §79).
    pub fn empty_tree() -> Sha {
        Sha(EMPTY_TREE_SHA.to_string())
    }

    /// Whether this is the empty tree: "no commit yet" (docs/design.md §79),
    /// never to be handed to git as a commit.
    pub fn is_empty_tree(&self) -> bool {
        self.0 == EMPTY_TREE_SHA
    }

    /// Whether this is the all-zero id git prints for an unborn HEAD.
    fn is_zero(&self) -> bool {
        self.0.bytes().all(|b| b == b'0')
    }
}

impl fmt::Display for Sha {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for Sha {
    type Err = Error;

    fn from_str(s: &str) -> Result<Self> {
        Sha::new(s)
    }
}

impl TryFrom<String> for Sha {
    type Error = Error;

    fn try_from(s: String) -> Result<Self> {
        Sha::new(s)
    }
}

impl AsRef<str> for Sha {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl Serialize for Sha {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Sha {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Sha::new(s).map_err(serde::de::Error::custom)
    }
}

/// How a file changed between base and head, from `git diff --name-status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChangeKind {
    /// The file is new on the head side (also used for a detected copy,
    /// since we don't track copy provenance).
    Added,
    /// The file exists on both sides with different content (also used for
    /// a type change, e.g. file <-> symlink).
    Modified,
    /// The file existed on the base side and was removed.
    Deleted,
    /// The file was renamed, optionally with content changes.
    Renamed {
        /// The path on the base side.
        from: String,
        /// Similarity score reported by git, 0-100.
        similarity: u8,
    },
}

/// The id of git's empty tree: what a root commit (no parent) is compared
/// against (docs/design.md §28 "コミットの差分"). git knows this object
/// without it being stored, so `diff` and `cat-file` accept it in any repo.
pub const EMPTY_TREE_SHA: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// One commit of a session's range (`GET /api/sessions/{id}/commits`,
/// docs/design.md §28 "範囲と並び").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitEntry {
    /// The commit's full sha.
    pub sha: String,
    /// Every parent, in order — including parents outside the range.
    pub parents: Vec<String>,
    /// The subject: git's `%s`, the message's first paragraph joined into
    /// one line (a multi-line title becomes one line, spaces between).
    pub subject: String,
    /// The author's name.
    pub author_name: String,
    /// The author's email.
    pub author_email: String,
    /// The author date, ISO 8601 (`%aI`).
    pub authored_at: String,
}

/// One entry of a `git diff --name-status` listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangedFile {
    /// The head-side path, or the base-side path when `kind` is `Deleted`.
    pub path: String,
    /// How the file changed.
    pub kind: ChangeKind,
}

/// A GitHub `owner/repo` pair parsed out of a remote URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubRemote {
    /// The repository owner (user or organization).
    pub owner: String,
    /// The repository name.
    pub name: String,
}

/// Parses a GitHub remote URL into an owner/name pair.
///
/// Recognizes `https://github.com/o/r(.git)`, `git@github.com:o/r(.git)` and
/// `ssh://git@github.com/o/r(.git)`, matching the scheme and host
/// case-insensitively and tolerating a trailing slash. Returns `None` for
/// anything else, including non-GitHub hosts.
pub fn parse_github_remote(url: &str) -> Option<GithubRemote> {
    const PREFIXES: [&str; 3] = [
        "https://github.com/",
        "ssh://git@github.com/",
        "git@github.com:",
    ];
    let lower = url.to_ascii_lowercase();
    let prefix_len = PREFIXES.iter().find(|p| lower.starts_with(*p))?.len();
    owner_and_name(&url[prefix_len..])
}

/// Splits the path part of a remote URL (`o/r`, `o/r.git`, `o/r/`) into a
/// [`GithubRemote`]; `None` if owner or name is empty or the name has a `/`.
fn owner_and_name(rest: &str) -> Option<GithubRemote> {
    let rest = rest.strip_suffix('/').unwrap_or(rest);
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

/// How long `ssh -G` may take before it is given up on.
const SSH_G_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Like [`parse_github_remote`], but also resolves an ssh `Host` alias from
/// `~/.ssh/config` (`git@github-mirr:o/r.git`): for an ssh URL that
/// [`parse_github_remote`] does not accept, runs `ssh -G` and accepts the
/// result if its `hostname` is `github.com` or `ssh.github.com`. Otherwise
/// (not an ssh URL, a host outside ASCII letters, digits, `.`, `-` and `_`,
/// or `ssh` failing or timing out) `None`. See docs/design.md §1 "ssh の
/// Host エイリアス" (Issue #1682).
pub fn resolve_github_remote(url: &str) -> Option<GithubRemote> {
    resolve_github_remote_with(url, |host| ssh_hostname(host, None))
}

/// [`resolve_github_remote`] with the `ssh -G` lookup injected; `lookup` is
/// called only for an ssh URL that [`parse_github_remote`] did not accept.
fn resolve_github_remote_with(
    url: &str,
    lookup: impl FnOnce(&str) -> Option<String>,
) -> Option<GithubRemote> {
    if let Some(remote) = parse_github_remote(url) {
        return Some(remote);
    }
    let (host, path) = ssh_host_and_path(url)?;
    let hostname = lookup(host)?;
    if !(hostname.eq_ignore_ascii_case("github.com")
        || hostname.eq_ignore_ascii_case("ssh.github.com"))
    {
        return None;
    }
    owner_and_name(path)
}

/// The host and path of an ssh remote URL: scp form `[user@]host:path` or
/// `ssh://[user@]host[:port]/path`. `None` for every other URL (https, local
/// paths, `file://`, a Windows drive letter like `C:foo`, IPv6 literals) and
/// for a host `ssh` must not be given (empty, leading `-`, whitespace or
/// control characters).
fn ssh_host_and_path(url: &str) -> Option<(&str, &str)> {
    let is_url =
        url.len() >= 6 && url.is_char_boundary(6) && url[..6].eq_ignore_ascii_case("ssh://");
    let (authority, path) = if is_url {
        url[6..].split_once('/')?
    } else if url.contains("://") {
        return None;
    } else {
        // git's rule: scp form only if no `/` comes before the first `:`.
        // git treats a one-character host as a drive letter only on Windows,
        // but a one-character alias is unrealistic, so every OS rejects it
        // conservatively.
        let (before, path) = url.split_once(':')?;
        if before.contains('/') || before.chars().count() == 1 {
            return None;
        }
        (before, path)
    };
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = if is_url {
        match host_port.rsplit_once(':') {
            Some((h, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => h,
            Some(_) => return None,
            None => host_port,
        }
    } else {
        host_port
    };
    // An allow list: nothing else is ever handed to `ssh`.
    let ok = !host.is_empty()
        && !host.starts_with('-')
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    ok.then_some((host, path))
}

/// The value of the `hostname` line of `ssh -G` output.
fn parse_ssh_g_hostname(output: &str) -> Option<&str> {
    output.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        (words.next()? == "hostname")
            .then(|| words.next())
            .flatten()
    })
}

/// Runs `ssh -G -- <host>` (with `-F <config>` when given) and returns the
/// resolved `hostname`. `None` if `ssh` is missing, fails or exceeds
/// [`SSH_G_TIMEOUT`].
fn ssh_hostname(host: &str, config: Option<&Path>) -> Option<String> {
    let mut args: Vec<OsString> = Vec::new();
    if let Some(config) = config {
        args.push("-F".into());
        args.push(config.into());
    }
    args.extend(["-G", "--", host].map(OsString::from));
    let out = run_with_timeout("ssh", &args, SSH_G_TIMEOUT)?;
    parse_ssh_g_hostname(&String::from_utf8_lossy(&out)).map(str::to_string)
}

/// Runs `program` and returns its stdout if it exits successfully within
/// `timeout`. On timeout the child is killed and reaped. The stdout reader
/// runs in a thread that reports through a channel; after the child has
/// ended the wait for it is bounded (a grandchild may still hold the pipe),
/// and a late reader is left detached, so the whole call stays within
/// `timeout` plus a short grace period.
fn run_with_timeout<S: AsRef<OsStr>>(
    program: &str,
    args: &[S],
    timeout: std::time::Duration,
) -> Option<Vec<u8>> {
    use std::time::{Duration, Instant};
    let mut cmd = command(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let start = Instant::now();
    let deadline = start + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let status = status?;
    let remaining = timeout.saturating_sub(start.elapsed());
    let buf = rx
        .recv_timeout(remaining.max(Duration::from_secs(1)))
        .ok()?;
    status.success().then_some(buf)
}

/// A GitHub owner or repository name: letters, digits, `-`, `_` and `.`.
pub fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// A handle to a local git repository (a plain clone, not a worktree).
#[derive(Debug, Clone)]
pub struct Repo {
    path: PathBuf,
}

impl Repo {
    /// Opens `path` as a git repository, verifying it with
    /// `git rev-parse --show-toplevel`.
    ///
    /// Only a non-zero exit from `git` (i.e. "not a repository") is mapped
    /// to [`Error::NotARepo`]; other failures (e.g. `git` not being
    /// installed) are propagated unchanged.
    pub fn open(path: impl AsRef<Path>) -> Result<Repo> {
        let path = path.as_ref();
        let output = git(path, git_args!["rev-parse", "--show-toplevel"]).map_err(|e| match e {
            Error::Git { .. } => Error::NotARepo(path.to_path_buf()),
            other => other,
        })?;
        let toplevel = stdout_text(&output);
        Ok(Repo {
            path: PathBuf::from(toplevel),
        })
    }

    /// The repository's working directory (top-level, `.git`'s parent).
    pub fn path(&self) -> &Path {
        &self.path
    }

    fn git<I: IntoIterator<Item = OsString>>(&self, args: I) -> Result<Vec<u8>> {
        git(&self.path, args)
    }

    /// Resolves `rev` (a branch, tag, or any other revision expression) to
    /// a full commit sha, peeling annotated tags to the commit they point
    /// at.
    pub fn rev_parse(&self, rev: &str) -> Result<Sha> {
        rev_parse_commit(&self.path, rev)
    }

    /// Whether commit `ancestor` is reachable from (or equal to) `descendant`
    /// (`git merge-base --is-ancestor`). Both are shas, so nothing can be read
    /// as an option. Any failure (an object that is missing, say) is `false`.
    pub fn is_ancestor(&self, ancestor: &Sha, descendant: &Sha) -> bool {
        // The empty tree stands for "no commit" (docs/design.md §79).
        if ancestor.is_empty_tree() || descendant.is_empty_tree() {
            return false;
        }
        self.git(git_args![
            "merge-base",
            "--is-ancestor",
            ancestor.as_ref(),
            descendant.as_ref()
        ])
        .is_ok()
    }

    /// Finds the best common ancestor of `a` and `b`.
    ///
    /// Both revisions are first resolved with [`Repo::rev_parse`], so that
    /// only validated 40-hex shas ever reach the `git merge-base` argument
    /// list.
    pub fn merge_base(&self, a: &str, b: &str) -> Result<Sha> {
        self.merge_base_opt(a, b)?.ok_or_else(|| Error::Git {
            args: "merge-base".to_string(),
            stderr: String::new(),
        })
    }

    /// [`Repo::merge_base`], but `None` when the two share no history (`git merge-base` exits 1
    /// and says nothing). Any other failure, a signal included, is an error.
    pub fn merge_base_opt(&self, a: &str, b: &str) -> Result<Option<Sha>> {
        // "No commit yet" (the empty tree, docs/design.md §79) has no
        // ancestor in common with anything: the answer is the empty tree.
        if a == EMPTY_TREE_SHA || b == EMPTY_TREE_SHA {
            return Ok(Some(Sha::empty_tree()));
        }
        let a = self.rev_parse(a)?;
        let b = self.rev_parse(b)?;
        match git_env_coded(
            &self.path,
            git_args!["merge-base", a.as_ref(), b.as_ref()],
            &[],
        )? {
            Ok(out) => Ok(Some(Sha::new(stdout_text(&out))?)),
            Err((1, Error::Git { stderr, .. })) if stderr.is_empty() => Ok(None),
            Err((_, e)) => Err(e),
        }
    }

    /// Whether the clone has any `refs/remotes/origin/*` ref (docs/design.md §79:
    /// an empty or not-yet-pushed remote has none).
    pub fn has_origin_refs(&self) -> bool {
        self.git(git_args![
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "refs/remotes/origin"
        ])
        .is_ok_and(|out| !stdout_text(&out).is_empty())
    }

    /// Runs `git fetch <remote> <refspec>`.
    pub fn fetch(&self, remote: &str, refspec: &str) -> Result<()> {
        // `--end-of-options` (git 2.24+): a ref that starts with `-` is a ref, never an option.
        self.git(git_args!["fetch", "--end-of-options", remote, refspec])?;
        Ok(())
    }

    /// Runs `git fetch <remote> <refspec>...` with several refspecs in one
    /// call (one connection; docs/design.md §50). `refspecs` must not be
    /// empty, and every entry must be a refspec of ours, never user input
    /// that could be read as an option.
    pub fn fetch_many(&self, remote: &str, refspecs: &[&str]) -> Result<()> {
        let mut args = git_args!["fetch", "--end-of-options", remote].to_vec();
        args.extend(refspecs.iter().map(os));
        self.git(args)?;
        Ok(())
    }

    /// Points `refname` at `sha` (`git update-ref --no-deref <refname> <sha>`),
    /// creating it if needed. `refname` must start with `refs/`, so it can
    /// never be read as an option; `sha` is validated by its type.
    pub fn update_ref(&self, refname: &str, sha: &Sha) -> Result<()> {
        self.git(git_args!["update-ref", "--no-deref", refname, sha.as_ref()])?;
        Ok(())
    }

    /// Lists every ref under `refs/serpiff/pr/` as `(full name, value)`,
    /// e.g. `("refs/serpiff/pr/12", "<sha>")`, where the PR sessions'
    /// fetches land. For a symbolic ref the value is its target's.
    /// A symbolic ref whose target is missing is not listed (so it stays; harmless).
    pub fn serpiff_pr_refs(&self) -> Result<Vec<(String, String)>> {
        let out = self.git(git_args![
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/serpiff/pr/"
        ])?;
        Ok(stdout_text(&out)
            .lines()
            .filter_map(|l| l.split_once(' '))
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect())
    }

    /// Lists every ref under `refs/serpiff/prefetch/` as `(full name, value)`
    /// — where the review-request prefetch lands (docs/design.md §50).
    pub fn serpiff_prefetch_refs(&self) -> Result<Vec<(String, String)>> {
        let out = self.git(git_args![
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/serpiff/prefetch/"
        ])?;
        Ok(stdout_text(&out)
            .lines()
            .filter_map(|l| l.split_once(' '))
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect())
    }

    /// Deletes `refname` only if it still has the value `old`
    /// (`git update-ref --no-deref -d <refname> <old>`), so a concurrent
    /// update is not lost, and a symbolic ref is removed itself, not the
    /// ref it points at. `refname` must start with `refs/` (callers pass
    /// names from `for-each-ref`), so it can never be read as an option.
    pub fn delete_ref(&self, refname: &str, old: &str) -> Result<()> {
        self.git(git_args!["update-ref", "--no-deref", "-d", refname, old])?;
        Ok(())
    }

    /// Returns the configured URL of `remote` (e.g. `origin`).
    pub fn remote_url(&self, remote: &str) -> Result<String> {
        let out = self.git(git_args!["remote", "get-url", remote])?;
        Ok(stdout_text(&out))
    }

    /// Lists the files that changed between `base` and `head`, with rename
    /// detection (`git diff --name-status -M -z base head`).
    pub fn diff_name_status(&self, base: &Sha, head: &Sha) -> Result<Vec<ChangedFile>> {
        let out = self.git(git_args![
            "diff",
            "--name-status",
            "-M",
            "-z",
            base.as_ref(),
            head.as_ref()
        ])?;
        parse_name_status(&out)
    }

    /// Lists the commits reachable from `head` but not from any of
    /// `excludes` (`git log --topo-order head ^e1 ^e2 ...`), newest first, in ONE git
    /// call. Fields are NUL-separated (`-z`), so a subject or name can hold
    /// any character but NUL without breaking the parse.
    pub fn log_range(&self, head: &Sha, excludes: &[Sha]) -> Result<Vec<CommitEntry>> {
        // No commit yet (docs/design.md §79): nothing to list. An exclude that
        // is the empty tree excludes nothing.
        if head.is_empty_tree() {
            return Ok(Vec::new());
        }
        let excludes: Vec<Sha> = excludes
            .iter()
            .filter(|e| !e.is_empty_tree())
            .cloned()
            .collect();
        let excludes = excludes.as_slice();
        let mut args = git_args![
            "log",
            "-z",
            "--topo-order",
            "--no-show-signature",
            "--encoding=UTF-8",
            "--format=%H%x00%P%x00%an%x00%ae%x00%aI%x00%s",
            head.as_ref()
        ]
        .to_vec();
        args.extend(excludes.iter().map(|e| os(format!("^{e}"))));
        let out = self.git(args)?;
        let text = String::from_utf8_lossy(&out);
        let fields: Vec<&str> = text.split('\0').collect();
        // Every record ends with its own terminator, so a clean parse leaves
        // one empty trailing token after whole records of 6.
        let mut commits = Vec::new();
        let (records, trailing) = fields.as_chunks::<6>();
        if trailing != [""] {
            return Err(Error::Git {
                args: "log (commit list)".to_string(),
                stderr: format!("unexpected output: {} fields", fields.len()),
            });
        }
        for rec in records {
            commits.push(CommitEntry {
                sha: rec[0].to_string(),
                parents: rec[1].split_whitespace().map(str::to_string).collect(),
                author_name: rec[2].to_string(),
                author_email: rec[3].to_string(),
                authored_at: rec[4].to_string(),
                subject: rec[5].to_string(),
            });
        }
        Ok(commits)
    }

    /// Reads the content of `path` at `rev`, or `None` if it does not exist
    /// there (including if it is a directory rather than a file).
    pub fn read_blob(&self, rev: &Sha, path: &str) -> Result<Option<Vec<u8>>> {
        let mut results = self.read_blobs(&[(rev.clone(), path.to_string())])?;
        Ok(results.pop().flatten())
    }

    /// Reads the content of several `(rev, path)` pairs in one
    /// `git cat-file --batch` process, preserving request order.
    ///
    /// A `path` containing `\n`, `\r`, or `\0` cannot be represented in the
    /// batch protocol (each request is one line, terminated by `\n`) — one
    /// would otherwise be misparsed as extra request line(s), desyncing
    /// every later result from its request and, worse, letting a crafted
    /// path smuggle in a second, attacker-chosen request whose response
    /// gets attributed to the first (this is what made a blob path like
    /// `secret.txt\n.png` able to read `secret.txt` through the image blob
    /// route — Issue #108 review). Such a request is never sent to `git` at
    /// all; its slot in the returned `Vec` is `None`, same as any other
    /// request `git` reports missing. This is on top of, not instead of,
    /// [`crate::session`]'s own path validation before a request ever
    /// reaches here — a defense here protects every other caller too, not
    /// just the one that validates first.
    pub fn read_blobs(&self, reqs: &[(Sha, String)]) -> Result<Vec<Option<Vec<u8>>>> {
        if reqs.is_empty() {
            return Ok(Vec::new());
        }
        let (indices, filtered) = filter_batch_requests(reqs);
        let mut results = vec![None; reqs.len()];
        if filtered.is_empty() {
            return Ok(results);
        }

        let buf = self.run_cat_file_batch("--batch", &filtered)?;
        let parsed = parse_batch_output(&buf, filtered.len())?;
        for (i, v) in indices.into_iter().zip(parsed) {
            results[i] = v;
        }
        Ok(results)
    }

    /// Checks the byte size of `path` at `rev` without reading its content
    /// (`git cat-file --batch-check`), or `None` if it does not exist there
    /// (including if it is a directory rather than a file) — same
    /// "doesn't/can't exist" cases [`Repo::read_blob`] reports as `None`,
    /// including a `path` containing `\n`/`\r`/`\0` (see [`Repo::read_blobs`]'s
    /// doc for why).
    ///
    /// Used by the blob route ([`crate::session::SessionService::image_blob`])
    /// to reject a blob over `max_image_bytes` before ever reading its bytes
    /// into memory, rather than after.
    pub fn blob_size(&self, rev: &Sha, path: &str) -> Result<Option<u64>> {
        let mut results = self.blob_sizes(&[(rev.clone(), path.to_string())])?;
        Ok(results.pop().flatten())
    }

    /// Batched form of [`Repo::blob_size`], same request/response shape and
    /// same defensive filtering as [`Repo::read_blobs`].
    pub fn blob_sizes(&self, reqs: &[(Sha, String)]) -> Result<Vec<Option<u64>>> {
        if reqs.is_empty() {
            return Ok(Vec::new());
        }
        let (indices, filtered) = filter_batch_requests(reqs);
        let mut results = vec![None; reqs.len()];
        if filtered.is_empty() {
            return Ok(results);
        }

        let buf = self.run_cat_file_batch("--batch-check", &filtered)?;
        let parsed = parse_batch_check_output(&buf, filtered.len())?;
        for (i, v) in indices.into_iter().zip(parsed) {
            results[i] = v;
        }
        Ok(results)
    }

    /// Which of `shas` are commits in this repository, with ONE
    /// `git cat-file --batch-check` (each asked as `<sha>^{commit}`, like
    /// [`Repo::rev_parse`]; a line ending in `missing` is absent).
    pub fn existing_commits(&self, shas: &[Sha]) -> Result<std::collections::HashSet<Sha>> {
        if shas.is_empty() {
            return Ok(std::collections::HashSet::new());
        }
        let mut input = Vec::new();
        for sha in shas {
            input.extend_from_slice(format!("{sha}^{{commit}}\n").as_bytes());
        }
        let out = self.run_with_stdin(&["cat-file", "--batch-check"], input)?;
        let text = String::from_utf8_lossy(&out);
        let lines: Vec<&str> = text.lines().collect();
        if lines.len() != shas.len() {
            return Err(Error::Git {
                args: "cat-file --batch-check (commits)".to_string(),
                stderr: format!("expected {} lines, got {}", shas.len(), lines.len()),
            });
        }
        Ok(shas
            .iter()
            .zip(lines)
            .filter(|(_, line)| !line.ends_with(" missing"))
            .map(|(sha, _)| sha.clone())
            .collect())
    }

    /// Runs `git cat-file <mode>` (`--batch` or `--batch-check`) with `reqs`
    /// written one per line to its stdin, and returns raw stdout once the
    /// process exits successfully. Shared by [`Repo::read_blobs`] and
    /// [`Repo::blob_sizes`] — same request-writing/response-draining dance
    /// either way, only the header format (and, for `--batch`, the content
    /// following it) differs, which the caller's own parser handles.
    fn run_cat_file_batch(&self, mode: &'static str, reqs: &[(Sha, String)]) -> Result<Vec<u8>> {
        let mut input = Vec::new();
        for (sha, path) in reqs {
            input.extend_from_slice(format!("{sha}:{path}\n").as_bytes());
        }
        self.run_with_stdin(&["cat-file", mode], input)
    }

    /// Runs `git <args>` with `input` written to its stdin and returns raw
    /// stdout once the process exits successfully.
    ///
    /// stdin is written from a thread while stdout is drained here, so a
    /// large response can't fill the pipe buffer and deadlock against the
    /// writer still pushing the request.
    fn run_with_stdin(&self, args: &[&str], input: Vec<u8>) -> Result<Vec<u8>> {
        let mut child = command("git")
            .arg("-C")
            .arg(&self.path)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;

        let mut stdin = child.stdin.take().expect("stdin was piped");
        let writer = std::thread::spawn(move || -> std::io::Result<()> { stdin.write_all(&input) });

        // Drain stdout and stderr concurrently (stderr from a thread), and
        // only then wait(): a full pipe on either side would otherwise
        // block git (stderr can carry many `.gitattributes` warnings) while
        // we sit reading the other one, or our writer thread.
        let mut stderr = child.stderr.take().expect("stderr was piped");
        let stderr_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.read_to_end(&mut buf);
            buf
        });
        let mut stdout = child.stdout.take().expect("stdout was piped");
        let mut buf = Vec::new();
        stdout.read_to_end(&mut buf)?;

        let status = child.wait()?;
        let stderr_buf = stderr_reader.join().unwrap_or_default();
        if !status.success() {
            // If git exited early (e.g. the repo path vanished), the writer
            // may be blocked or have hit a broken pipe; that's expected once
            // we already know git failed, so it must not shadow git's own
            // stderr.
            let _ = writer.join();
            return Err(Error::Git {
                args: args.join(" "),
                stderr: String::from_utf8_lossy(&stderr_buf).trim().to_string(),
            });
        }

        writer
            .join()
            .unwrap_or_else(|e| std::panic::resume_unwind(e))?;

        Ok(buf)
    }

    /// The `linguist-generated` attribute of each of `paths` as of the
    /// commit `rev` (docs/design.md §23), in the order of `paths`:
    /// `Some(true)` for set or any value but `false`, `Some(false)` for
    /// unset or `false`, `None` for unspecified. Asked with
    /// `git check-attr --source=<rev> -z --stdin`, so the `.gitattributes`
    /// of that commit's tree decides, not the working tree.
    ///
    /// Starts no process for an empty `paths`. A path containing NUL cannot
    /// be sent over `-z` and reads as unspecified. Fails when `check-attr`
    /// does (`--source` needs git 2.40).
    pub fn linguist_generated(&self, rev: &Sha, paths: &[String]) -> Result<Vec<Option<bool>>> {
        let mut results = vec![None; paths.len()];
        let mut sent: Vec<usize> = Vec::new();
        let mut input = Vec::new();
        for (i, p) in paths.iter().enumerate() {
            if p.contains('\0') {
                continue;
            }
            input.extend_from_slice(p.as_bytes());
            input.push(0);
            sent.push(i);
        }
        if sent.is_empty() {
            return Ok(results);
        }
        let source = format!("--source={rev}");
        let buf = self.run_with_stdin(
            &["check-attr", &source, "-z", "--stdin", "linguist-generated"],
            input,
        )?;
        let sent_paths: Vec<&str> = sent.iter().map(|&i| paths[i].as_str()).collect();
        let parsed = parse_check_attr_generated(&buf, &sent_paths)?;
        for (i, v) in sent.into_iter().zip(parsed) {
            results[i] = v;
        }
        Ok(results)
    }

    /// Creates a new detached worktree at `dest`, checked out at `sha`.
    ///
    /// `dest` must be absolute: `-C <repo>` makes git resolve a relative
    /// `dest` against the repository, not the caller's current directory.
    ///
    /// No git hook runs (docs/design.md §1 "worktree"; see [`no_hooks_args`]).
    pub fn worktree_add_detached(&self, dest: &Path, sha: &Sha) -> Result<()> {
        require_absolute(dest)?;
        let mut args = no_hooks_args(dest);
        args.extend(git_args!["worktree", "add", "--detach", dest, sha.as_ref()]);
        self.git(args)?;
        Ok(())
    }

    /// Creates a worktree at `dest` on a NEW local branch `branch` started at
    /// `base` (`git worktree add --no-track -b <branch> <dest> <base>`;
    /// docs/design.md §59 "作成"). `dest` must be absolute (see
    /// [`Repo::worktree_add_detached`]). `--no-track`: starting from
    /// `origin/main` would otherwise make `origin/main` the branch's upstream,
    /// so a plain `git push` / `git pull` would aim at main. `branch` must
    /// already have passed [`Repo::is_valid_branch_name`] (so it cannot be
    /// read as an option) and not exist. No git hook runs (see
    /// [`no_hooks_args`]); the hooks of the git commands the user runs in the
    /// worktree afterwards are untouched.
    pub fn worktree_add_new_branch(&self, dest: &Path, branch: &str, base: &str) -> Result<()> {
        require_absolute(dest)?;
        let mut args = no_hooks_args(dest);
        args.extend(git_args![
            "worktree",
            "add",
            "--no-track",
            "-b",
            branch,
            dest,
            base
        ]);
        self.git(args)?;
        Ok(())
    }

    /// Creates a worktree at `dest` that checks out the EXISTING local branch
    /// `branch` (`git worktree add <dest> <branch>`; docs/design.md §59
    /// "Review のセッションを Develop へ移す"). The branch's upstream is not
    /// touched. `dest` must be absolute and `branch` must have passed
    /// [`Repo::is_valid_branch_name`] (so it cannot be read as an option).
    /// No git hook runs (see [`no_hooks_args`]).
    pub fn worktree_add_existing_branch(&self, dest: &Path, branch: &str) -> Result<()> {
        require_absolute(dest)?;
        let mut args = no_hooks_args(dest);
        args.extend(git_args!["worktree", "add", dest, branch]);
        self.git(args)?;
        Ok(())
    }

    /// Creates a worktree at `dest` on a NEW local branch `branch` that
    /// tracks `remote_ref` (`git worktree add --track -b <branch> <dest>
    /// <remote_ref>`): the upstream is `remote_ref`, so a plain `git push`
    /// aims at the pull request's own branch (docs/design.md §59 "Review の
    /// セッションを Develop へ移す"). Same preconditions as
    /// [`Repo::worktree_add_new_branch`].
    pub fn worktree_add_tracking_branch(
        &self,
        dest: &Path,
        branch: &str,
        remote_ref: &str,
    ) -> Result<()> {
        require_absolute(dest)?;
        let mut args = no_hooks_args(dest);
        args.extend(git_args![
            "worktree", "add", "--track", "-b", branch, dest, remote_ref
        ]);
        self.git(args)?;
        Ok(())
    }

    /// Checks the local branch `branch` out in `worktree` (`git switch <branch>`, no hook runs),
    /// for putting a slot back on the branch it had. `branch` has passed
    /// [`Repo::is_valid_branch_name`].
    pub fn worktree_switch_branch(&self, worktree: &Path, branch: &str) -> Result<()> {
        require_absolute(worktree)?;
        let mut args = no_hooks_args(worktree);
        args.extend(git_args!["switch", "-q", branch]);
        git(worktree, args)?;
        Ok(())
    }

    /// The upstream of the local branch `branch` as `origin/x` (`for-each-ref
    /// %(upstream:short)`); `None` when it has none or does not exist.
    pub fn branch_upstream(&self, branch: &str) -> Option<String> {
        let refname = format!("refs/heads/{branch}");
        let out = self
            .git(git_args![
                "for-each-ref",
                "--format=%(upstream:short)",
                refname.as_str()
            ])
            .ok()?;
        let name = stdout_text(&out);
        (!name.is_empty()).then_some(name)
    }

    /// Moves `refname` from `old` to `new` only if it still is `old`
    /// (`git update-ref --no-deref <refname> <new> <old>`). `refname` must
    /// start with `refs/`.
    pub fn update_ref_checked(&self, refname: &str, new: &Sha, old: &Sha) -> Result<()> {
        self.git(git_args![
            "update-ref",
            "--no-deref",
            refname,
            new.as_ref(),
            old.as_ref()
        ])?;
        Ok(())
    }

    /// Fetches `refs/heads/<branch>` of `origin` into `refs/remotes/origin/<branch>` (forced, as
    /// a plain `git fetch` would update it). Spelled out in full, so a tag of the same name is
    /// not taken for the branch; `branch` cannot hold `:` and the refspec starts with `+`, so
    /// it is never read as an option or as another refspec.
    pub fn fetch_origin_branch(&self, branch: &str) -> Result<()> {
        self.fetch(
            "origin",
            &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}"),
        )
    }

    /// Unsets `branch.<branch>.remote` and `branch.<branch>.merge` (what `--track` writes); a key
    /// that is not there is left alone.
    pub fn remove_branch_config(&self, branch: &str) -> Result<()> {
        for key in ["remote", "merge"] {
            let key = format!("branch.{branch}.{key}");
            if self.git(git_args!["config", "--get", key.as_str()]).is_ok() {
                self.git(git_args!["config", "--unset", key.as_str()])?;
            }
        }
        Ok(())
    }

    /// Whether the remote-tracking branch `origin/<branch>` exists at hand.
    pub fn origin_branch_exists(&self, branch: &str) -> bool {
        rev_parse_commit(&self.path, &format!("refs/remotes/origin/{branch}")).is_ok()
    }

    /// Whether `name` is usable as a new local branch name
    /// (`git check-ref-format --branch`; a name that git would expand, like
    /// `@{-1}`, is refused).
    pub fn is_valid_branch_name(&self, name: &str) -> bool {
        if name.is_empty() || name.starts_with('-') {
            return false;
        }
        self.git(git_args!["check-ref-format", "--branch", name])
            .map(|out| stdout_text(&out) == name)
            .unwrap_or(false)
    }

    /// The branch HEAD points at (`git symbolic-ref --short -q HEAD`); `None` when detached.
    pub fn current_branch(&self) -> Option<String> {
        let out = self
            .git(git_args!["symbolic-ref", "--short", "-q", "HEAD"])
            .ok()?;
        let name = stdout_text(&out);
        (!name.is_empty()).then_some(name)
    }

    /// Whether the local branch `branch` exists.
    pub fn local_branch_exists(&self, branch: &str) -> bool {
        self.branch_sha(branch).is_ok()
    }

    /// Whether `worktree` has uncommitted changes or untracked files
    /// (`git status --porcelain`; ignored files are not counted, as with
    /// `git worktree remove`). Untracked files are always counted
    /// (`status.showUntrackedFiles=no` in the user's config must not hide
    /// them) and so are changes inside submodules.
    pub fn worktree_is_dirty(&self, worktree: &Path) -> Result<bool> {
        require_absolute(worktree)?;
        let out = git(
            worktree,
            git_args![
                "status",
                "--porcelain",
                "--untracked-files=normal",
                "--ignore-submodules=none"
            ],
        )?;
        Ok(!out.is_empty())
    }

    /// Whether `worktree`'s HEAD is detached and has a commit that is in no
    /// local or remote branch: removing the worktree would drop the only
    /// reference (its reflog goes with it).
    pub fn worktree_has_detached_commits(&self, worktree: &Path) -> Result<bool> {
        require_absolute(worktree)?;
        // `symbolic-ref -q HEAD` fails when HEAD is detached.
        if git(worktree, git_args!["symbolic-ref", "-q", "HEAD"]).is_ok() {
            return Ok(false);
        }
        let out = git(
            worktree,
            git_args![
                "rev-list",
                "--max-count=1",
                "HEAD",
                "--not",
                "--branches",
                "--remotes"
            ],
        )?;
        Ok(!out.is_empty())
    }

    /// Whether `dest` is a locked worktree of this clone (`git worktree lock`).
    pub fn worktree_is_locked(&self, dest: &Path) -> bool {
        let want = crate::resolve::canon(dest);
        self.worktree_list()
            .map(|list| {
                list.iter()
                    .any(|w| w.locked && crate::resolve::canon(&w.path) == want)
            })
            .unwrap_or(false)
    }

    /// What `git worktree remove` without `--force` would lose in `dest`
    /// (docs/design.md §59 "削除"): uncommitted changes
    /// ([`Error::WorktreeDirty`]) or commits only a detached HEAD holds
    /// ([`Error::DetachedCommits`]). `None` when nothing, or when `dest` is
    /// gone or cannot be read.
    pub fn worktree_remove_blocker(&self, dest: &Path) -> Result<Option<Error>> {
        require_absolute(dest)?;
        if !dest.exists() {
            return Ok(None);
        }
        if self.worktree_is_dirty(dest).unwrap_or(false) {
            return Ok(Some(Error::WorktreeDirty(dest.to_path_buf())));
        }
        if self.worktree_has_detached_commits(dest).unwrap_or(false) {
            return Ok(Some(Error::DetachedCommits(dest.to_path_buf())));
        }
        Ok(None)
    }

    /// `git worktree remove <dest>`, with `--force` only when `force`.
    /// Without it, what [`Repo::worktree_remove_blocker`] reports is
    /// refused (docs/design.md §59 "削除").
    pub fn worktree_remove_checked(&self, dest: &Path, force: bool) -> Result<()> {
        require_absolute(dest)?;
        if !force && let Some(blocker) = self.worktree_remove_blocker(dest)? {
            return Err(blocker);
        }
        let mut args = git_args!["worktree", "remove"].to_vec();
        if force {
            args.push(os("--force"));
        }
        args.push(os(dest));
        match self.git(args) {
            Ok(_) => Ok(()),
            // git itself said no for another reason (a submodule, a lock): `--force` may go on.
            Err(Error::Git { stderr, .. }) if !force => Err(Error::WorktreeRemoveRefused {
                path: dest.to_path_buf(),
                message: stderr,
            }),
            Err(e) => Err(e),
        }
    }

    /// Whether every commit of the local branch `branch` is also in
    /// `origin/<branch>` or in `base_ref` (docs/design.md §59 "削除": only
    /// then is the branch safe to delete). A missing branch counts as pushed
    /// (there is nothing to lose); a ref that cannot be resolved does not
    /// count as containing it.
    pub fn branch_is_pushed(&self, branch: &str, base_ref: &str) -> bool {
        let Ok(tip) = self.branch_sha(branch) else {
            return true;
        };
        let remote = format!("refs/remotes/origin/{branch}");
        [remote.as_str(), base_ref].iter().any(|r| {
            self.rev_parse(r)
                .map(|sha| self.is_ancestor(&tip, &sha))
                .unwrap_or(false)
        })
    }

    /// `git branch -D <branch>`. `branch` is a branch name that exists
    /// (it came from a session's `kind`), passed after `--end-of-options`.
    pub fn delete_branch_force(&self, branch: &str) -> Result<()> {
        self.git(git_args!["branch", "-D", "--end-of-options", branch])?;
        Ok(())
    }

    /// Checks out `sha` in an existing worktree, detached. `worktree` must
    /// be absolute (see [`Repo::worktree_add_detached`]). No git hook runs
    /// (see [`no_hooks_args`]).
    pub fn worktree_checkout_detached(&self, worktree: &Path, sha: &Sha) -> Result<()> {
        require_absolute(worktree)?;
        let mut args = no_hooks_args(worktree);
        args.extend(git_args!["checkout", "--detach", sha.as_ref()]);
        git(worktree, args)?;
        Ok(())
    }

    /// [`Repo::worktree_checkout_detached`] with `-f`: local changes are
    /// discarded instead of failing the checkout. For a worktree serpiff
    /// owns alone (the Commits view's commit worktree, docs/design.md §28
    /// "LSP"): on a case-insensitive filesystem a repository with paths that
    /// differ only in case (linux) leaves its working tree "modified" from
    /// the start, and a plain checkout then refuses to switch.
    pub fn worktree_checkout_detached_force(&self, worktree: &Path, sha: &Sha) -> Result<()> {
        require_absolute(worktree)?;
        let mut args = no_hooks_args(worktree);
        args.extend(git_args!["checkout", "-f", "--detach", sha.as_ref()]);
        git(worktree, args)?;
        Ok(())
    }

    /// `git clean -ffdx` in a worktree serpiff owns: removes every untracked
    /// file and directory, gitignored ones (`node_modules`, `.env`) and
    /// nested repositories included. For a managed slot (docs/design.md §42)
    /// that goes to another session, so nothing of the previous one stays.
    /// `worktree` must be absolute and have its own `.git` entry (git would
    /// otherwise clean the repository the directory sits inside). No git hook
    /// runs (see [`no_hooks_args`]; `clean` runs none today, the shape is
    /// kept with the other calls on these worktrees).
    pub fn worktree_clean_all(&self, worktree: &Path) -> Result<()> {
        require_absolute(worktree)?;
        if std::fs::symlink_metadata(worktree.join(".git")).is_err() {
            return Err(Error::NotARepo(worktree.to_path_buf()));
        }
        let mut args = no_hooks_args(worktree);
        args.extend(git_args!["clean", "-ffdx"]);
        git(worktree, args)?;
        Ok(())
    }

    /// `git worktree move <from> <to>`: moves a registered worktree and
    /// updates its registration. Both must be absolute. Git refuses a
    /// worktree with submodules, a locked one and an existing `to`.
    pub fn worktree_move(&self, from: &Path, to: &Path) -> Result<()> {
        require_absolute(from)?;
        require_absolute(to)?;
        self.git(git_args!["worktree", "move", from, to])?;
        Ok(())
    }

    /// Removes a worktree previously created with
    /// [`Repo::worktree_add_detached`]. `dest` must be absolute (see
    /// [`Repo::worktree_add_detached`]).
    pub fn worktree_remove(&self, dest: &Path) -> Result<()> {
        require_absolute(dest)?;
        self.git(git_args!["worktree", "remove", "--force", dest])?;
        Ok(())
    }

    /// Runs `git worktree repair` (no arguments) in this clone: re-links the
    /// worktrees whose admin directories and `.git` files still point at
    /// where the clone used to be (docs/design.md §1 "clone の付け替え").
    pub fn worktree_repair(&self) -> Result<()> {
        self.git(git_args!["worktree", "repair"])?;
        Ok(())
    }

    /// Every registered worktree's admin directory (`<git-common-dir>/worktrees/<id>`)
    /// paired with the checkout path its own `gitdir` file points at (that
    /// file holds the path to the worktree's OWN `.git` file, so its parent
    /// is the checkout directory itself) — shared by
    /// [`Repo::remove_worktree_registration`]/
    /// [`Repo::remove_worktree_registrations_under`]. `Ok(vec![])` if the
    /// repo has no worktrees at all (no `worktrees/` directory yet) or the
    /// admin directory can't be read for some other reason — never fails
    /// the caller over this being purely informational-gathering.
    pub(crate) fn worktree_registrations(&self) -> Result<Vec<(PathBuf, PathBuf)>> {
        let admin_root = self.git_common_dir()?.join("worktrees");
        let mut result = Vec::new();
        let Ok(entries) = std::fs::read_dir(&admin_root) else {
            return Ok(result);
        };
        for entry in entries.flatten() {
            let admin_dir = entry.path();
            let Ok(contents) = std::fs::read_to_string(admin_dir.join("gitdir")) else {
                continue;
            };
            if let Some(dir) = checkout_dir_from_gitdir(&admin_dir, &contents) {
                result.push((admin_dir, dir));
            }
        }
        Ok(result)
    }

    /// Every worktree `git worktree list --porcelain -z` reports, the main
    /// checkout included — docs/design.md §1 「既存 worktree の提案」.
    /// Unlike [`Repo::worktree_registrations`] (admin directories only) this
    /// carries each worktree's HEAD and branch.
    pub fn worktree_list(&self) -> Result<Vec<WorktreeEntry>> {
        let out = self.git(git_args!["worktree", "list", "--porcelain", "-z"])?;
        Ok(parse_worktree_list(&out))
    }

    /// Every local branch (`refs/heads`), newest HEAD commit first —
    /// docs/design.md §1 「ブランチピッカー」.
    pub fn local_branches(&self) -> Result<Vec<BranchInfo>> {
        let out = self.git(git_args![
            "for-each-ref",
            "--sort=-committerdate",
            BRANCH_FORMAT,
            "refs/heads"
        ])?;
        Ok(parse_local_branches(&out))
    }

    /// Like [`Repo::worktree_registrations`], but for callers that decide
    /// something destructive from the answer: nothing is skipped silently.
    /// A missing `<git-common-dir>/worktrees` is an empty list; any other
    /// failure to read it, or an entry whose `gitdir` can't be read or
    /// understood, is an error.
    pub(crate) fn worktree_registrations_strict(&self) -> Result<Vec<(PathBuf, PathBuf)>> {
        let admin_root = self.git_common_dir()?.join("worktrees");
        let entries = match std::fs::read_dir(&admin_root) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut result = Vec::new();
        for entry in entries {
            let entry = entry?;
            // Stray files (`.DS_Store`, ...) are not registrations.
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let admin_dir = entry.path();
            let contents = std::fs::read_to_string(admin_dir.join("gitdir"))?;
            let dir = checkout_dir_from_gitdir(&admin_dir, &contents).ok_or_else(|| {
                Error::Io(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("unusable gitdir in {}", admin_dir.display()),
                ))
            })?;
            result.push((admin_dir, dir));
        }
        Ok(result)
    }

    /// Removes the ONE worktree registration whose checkout path is
    /// exactly `worktree_path`, by deleting its admin directory directly —
    /// docs/design.md §21 "片付け", review "n1": the fallback
    /// [`crate::storybook::run_build`]'s own cleanup guard uses when
    /// [`Repo::worktree_remove`] itself fails (the checkout directory
    /// already gone by other means, say). Deliberately NOT `git worktree
    /// prune` (review "m7"): that command inspects and can drop EVERY
    /// registered worktree whose directory is currently missing, including
    /// a user's own EXTERNAL worktree that just happens to be temporarily
    /// unreachable (an unmounted external disk — docs/design.md §1
    /// "worktree" "external") — a real §1 violation. This only ever
    /// touches the ONE admin directory whose own `gitdir` matches
    /// `worktree_path` exactly, comparing the paths git itself recorded
    /// (whatever `worktree_add_detached`'s own caller — always
    /// `crate::storybook::run_build` — originally passed), not a
    /// re-canonicalized form (the checkout directory may already be gone
    /// by the time this runs, which would make canonicalizing it fail).
    pub fn remove_worktree_registration(&self, worktree_path: &Path) -> Result<()> {
        for (admin_dir, dir) in self.worktree_registrations()? {
            if dir == worktree_path {
                std::fs::remove_dir_all(&admin_dir)?;
            }
        }
        Ok(())
    }

    /// Removes every worktree registration whose checkout path is under
    /// `root` — docs/design.md §21 "片付け", review "m7": the startup-only,
    /// narrowly-scoped replacement for a blanket `git worktree prune` (see
    /// [`Repo::remove_worktree_registration`]'s own doc for why that's
    /// unsafe here). Only ever called with `root` =
    /// `crate::storybook::tmp_worktree_root`, a directory serpiff alone
    /// ever creates worktrees under — so every match here is unambiguously
    /// serpiff's own, never a worktree the user created themselves.
    pub fn remove_worktree_registrations_under(&self, root: &Path) -> Result<()> {
        for (admin_dir, dir) in self.worktree_registrations()? {
            if dir.starts_with(root) {
                std::fs::remove_dir_all(&admin_dir)?;
            }
        }
        Ok(())
    }

    /// Lists every file path in the tree at `rev` (`git ls-tree -r
    /// --name-only -z`), for docs/design.md §21 "Storybook"'s project/
    /// lockfile detection (`crate::storybook::find_storybook_project`/
    /// `find_install`), which need to know what files exist at a commit
    /// WITHOUT checking it out. `-z` (NUL-separated) avoids the same
    /// newline-in-filename ambiguity `parse_name_status`'s own `-z`
    /// sidesteps.
    pub fn ls_tree(&self, rev: &Sha) -> Result<Vec<String>> {
        let out = self.git(git_args![
            "ls-tree",
            "-r",
            "--name-only",
            "-z",
            rev.as_ref()
        ])?;
        Ok(out
            .split(|&b| b == 0)
            .filter(|f| !f.is_empty())
            .map(|f| String::from_utf8_lossy(f).into_owned())
            .collect())
    }

    /// Every file of `rev`'s tree, in git's order, cut at `limit` paths
    /// (docs/design.md §103 "一覧の API"). See [`parse_ls_tree_z`].
    pub fn ls_tree_files(&self, rev: &Sha, limit: usize) -> Result<TreeFiles> {
        let out = self.git(git_args!["ls-tree", "-r", "-z", rev.as_ref()])?;
        Ok(parse_ls_tree_z(&out, limit))
    }

    /// Lists the IMMEDIATE entries (no `-r`, i.e. non-recursive) of each of
    /// `dirs` at `rev` — docs/design.md §21 "コンポーネントとペアの story"
    /// (review fix a1): pairing a changed component with its story only
    /// ever needs to know what's in ONE (or a handful of) specific
    /// directories, never the whole tree the way [`Repo::ls_tree`]'s own
    /// `.storybook/main.*` project-detection scan does. `git ls-tree
    /// --name-only <rev> -- <dir>/` (a trailing `/`, no `-r`) resolves down
    /// to `<dir>`'s own tree object and lists just its direct children,
    /// paths still qualified from the repository root — confirmed against
    /// git's actual behavior (not just its docs) before relying on it here.
    /// `""` (the repository root) is passed as `.`, git's own pathspec for
    /// "the root, non-recursively".
    ///
    /// **`--literal-pathspecs`** (review fix b1, a global option so it must
    /// precede the `ls-tree` subcommand itself): without it, a `dir` that
    /// happens to start with `:` is parsed as git's own pathspec MAGIC
    /// syntax, not a literal directory name — `:(glob)q/` fails outright
    /// (`fatal: ... pathspec magic not supported by this command: 'glob'`,
    /// caught here as an ordinary [`Error::Git`]), and, worse, a plain
    /// `:foo/` silently drops the leading `:` and matches `foo/` instead —
    /// wrong, and wrong silently. A directory name is just whatever
    /// [`crate::storybook::paired_story_candidate_parts`] sliced out of a
    /// real path in the tree, so it can be anything a filesystem allows,
    /// `:`-prefixed included. Confirmed against git's actual behavior (not
    /// just its docs): `:foo/` (no magic) is silently treated as `foo/`
    /// without this flag, and `:(glob)q/` is REJECTED outright without it;
    /// with it, both `:foo/` and `:(glob)q/` are looked up literally
    /// (finding nothing unless a directory with that exact, colon-prefixed
    /// name genuinely exists) and `.` still resolves to the repository
    /// root exactly as before (`--literal-pathspecs` only turns off MAGIC
    /// parsing, not path resolution itself).
    ///
    /// **Batched, but capped per `git` invocation** (review fix b2): all of
    /// `dirs` are still resolved in as few `git` calls as possible — `git`
    /// itself dedupes/merges overlapping pathspecs within one invocation —
    /// but grouped into chunks of at most [`LS_TREE_DIRS_MAX_ARGS_BYTES`]
    /// bytes each ([`chunk_by_byte_len`]) rather than always a single `git`
    /// call no matter how many directories `dirs` holds: a codemod PR
    /// spanning hundreds of directories could otherwise build a single
    /// argv line long enough to hit Windows' ~32,767-character command-line
    /// limit. The results of every chunk's call are concatenated — from the
    /// caller's point of view this is still "the union of `dirs`' own
    /// immediate entries", just possibly fetched over more than one `git`
    /// process.
    ///
    /// Returns `Ok(vec![])` WITHOUT running `git` at all when `dirs` is
    /// empty (an empty pathspec list would otherwise make plain `ls-tree`
    /// list the ENTIRE tree — the opposite of what this function is for).
    pub fn ls_tree_dirs(&self, rev: &Sha, dirs: &[String]) -> Result<Vec<String>> {
        if dirs.is_empty() {
            return Ok(Vec::new());
        }
        let pathspecs: Vec<String> = dirs
            .iter()
            .map(|dir| {
                if dir.is_empty() {
                    ".".to_string()
                } else {
                    format!("{dir}/")
                }
            })
            .collect();

        let mut results = Vec::new();
        for chunk in chunk_by_byte_len(&pathspecs, LS_TREE_DIRS_MAX_ARGS_BYTES) {
            let mut args: Vec<OsString> = vec![
                // Global option — must come before the `ls-tree` subcommand
                // name (review fix b1's own doc above).
                os("--literal-pathspecs"),
                os("ls-tree"),
                os("--name-only"),
                os("-z"),
                os(rev.as_ref()),
                os("--"),
            ];
            args.extend(chunk.iter().map(os));
            let out = self.git(args)?;
            results.extend(
                out.split(|&b| b == 0)
                    .filter(|f| !f.is_empty())
                    .map(|f| String::from_utf8_lossy(f).into_owned()),
            );
        }
        Ok(results)
    }

    /// Returns the commit currently checked out in `worktree`.
    pub fn worktree_head(&self, worktree: &Path) -> Result<Sha> {
        rev_parse_commit(worktree, "HEAD")
    }

    /// [`Repo::worktree_head`], but a branch without commits (an unborn HEAD:
    /// `HEAD` names a branch that has no commit yet) is the empty tree
    /// ([`Sha::empty_tree`], docs/design.md §79) instead of an error.
    pub fn worktree_head_or_unborn(&self, worktree: &Path) -> Result<Sha> {
        match self.worktree_head(worktree) {
            Err(Error::RefNotFound(_)) if worktree_head_is_unborn(worktree) => {
                Ok(Sha::empty_tree())
            }
            other => other,
        }
    }

    /// Whether the local branch `branch` has no commit yet: it is checked out
    /// in a worktree of this repository whose HEAD is unborn (git lists that
    /// HEAD as 40 zeros, [`WorktreeEntry::head`] is `None`). A branch that
    /// does not exist at all is not unborn (docs/design.md §79).
    pub fn branch_is_unborn(&self, branch: &str) -> bool {
        if self.branch_sha(branch).is_ok() {
            return false;
        }
        self.worktree_list().is_ok_and(|list| {
            list.iter()
                .any(|w| !w.bare && w.head.is_none() && w.branch.as_deref() == Some(branch))
        })
    }

    /// Writes a tree of `worktree`'s files as they are on disk (tracked
    /// changes, staged changes, new files; `.gitignore`d files left out) and
    /// returns its id (docs/design.md §69 "作業ツリーの写し"). The worktree's
    /// own index is copied to a temporary file, `git add -A` and
    /// `git write-tree` run on the copy (`GIT_INDEX_FILE`), and the copy is
    /// removed again whatever happens: the real index and every ref stay as
    /// they were. A worktree without an index starts from an empty one. The
    /// blobs and trees written are loose objects no ref reaches.
    pub fn worktree_snapshot_tree(&self, worktree: &Path) -> Result<Sha> {
        self.worktree_snapshot_tree_in(worktree, &std::env::temp_dir())
    }

    /// [`Repo::worktree_snapshot_tree`] with the scratch directory made under
    /// `scratch_root` (a test passes its own, so it can see nothing is left).
    pub(crate) fn worktree_snapshot_tree_in(
        &self,
        worktree: &Path,
        scratch_root: &Path,
    ) -> Result<Sha> {
        // Whatever repository-selecting variables the server was started
        // with must not redirect these calls.
        let clean: [(&str, Option<&OsStr>); 5] = [
            ("GIT_DIR", None),
            ("GIT_WORK_TREE", None),
            ("GIT_COMMON_DIR", None),
            ("GIT_OBJECT_DIRECTORY", None),
            ("GIT_ALTERNATE_OBJECT_DIRECTORIES", None),
        ];
        let index = git_env(
            worktree,
            git_args!["rev-parse", "--git-path", "index"],
            &[clean.as_slice(), &[("GIT_INDEX_FILE", None)]].concat(),
        )?;
        let index = PathBuf::from(stdout_text(&index));
        // `--git-path` answers relative to the directory git ran in.
        let index = worktree.join(index);
        let scratch = tempfile::Builder::new()
            .prefix("serpiff-snapshot-")
            .tempdir_in(scratch_root)?;
        let copy = scratch.path().join("index");
        match std::fs::copy(&index, &copy) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let envs = [
            clean.as_slice(),
            &[("GIT_INDEX_FILE", Some(copy.as_os_str()))],
        ]
        .concat();
        // `--ignore-errors`: a file that cannot be added (an untracked nested
        // repository without a commit, an unreadable file) is left out
        // instead of failing the whole snapshot; git then exits 1, which is
        // only logged. Any other exit (a `fatal:` is 128: safecrlf, a full
        // disk) stopped `add` half way, so the copy is not the worktree and
        // that is an error.
        match git_env_coded(worktree, git_args!["add", "-A", "--ignore-errors"], &envs)? {
            Ok(_) => {}
            Err((1, e)) => {
                tracing::warn!(error = %e, "worktree snapshot: git add -A did not add everything");
            }
            Err((_, e)) => return Err(e),
        }
        let out = git_env(worktree, git_args!["write-tree"], &envs)?;
        // `scratch` removes the copy when it goes out of scope, on the error
        // paths above too.
        Sha::new(stdout_text(&out))
    }

    /// The number of commits reachable from `head` but not from `base`
    /// (`git rev-list --count base..head`).
    pub fn rev_list_count(&self, base: &Sha, head: &Sha) -> Result<usize> {
        // No commit yet (docs/design.md §79): nothing is ahead. A base that is
        // the empty tree (no merge-base) counts every commit of `head`.
        if head.is_empty_tree() {
            return Ok(0);
        }
        if base.is_empty_tree() {
            let out = self.git(git_args!["rev-list", "--count", head.as_ref()])?;
            return stdout_text(&out)
                .trim()
                .parse()
                .map_err(|_| Error::MalformedOutput {
                    command: "rev-list --count",
                    detail: stdout_text(&out),
                });
        }
        let range = format!("{base}..{head}");
        let out = self.git(git_args!["rev-list", "--count", range.as_str()])?;
        stdout_text(&out)
            .trim()
            .parse()
            .map_err(|_| Error::MalformedOutput {
                command: "rev-list --count",
                detail: stdout_text(&out),
            })
    }

    /// Whether `commit` has a commit that `other` cannot reach
    /// (`git rev-list --max-count=1 commit ^other` is not empty).
    pub fn has_commits_not_in(&self, commit: &Sha, other: &Sha) -> Result<bool> {
        // The empty tree is "no commit" (docs/design.md §79).
        if commit.is_empty_tree() {
            return Ok(false);
        }
        if other.is_empty_tree() {
            return Ok(true);
        }
        let exclude = format!("^{other}");
        let out = self.git(git_args![
            "rev-list",
            "--max-count=1",
            commit.as_ref(),
            exclude.as_str()
        ])?;
        Ok(!stdout_text(&out).trim().is_empty())
    }

    /// What `worktree` holds that is not committed, untracked files included
    /// (`git status --porcelain -z`, ignored files excluded), for the
    /// managed-worktree update guard (docs/design.md §27 "managed の
    /// worktree の更新"). `--no-optional-locks` keeps this read-only probe from
    /// taking the index lock a concurrent `git` in the user's terminal may
    /// want; `--untracked-files=normal` ignores a user's
    /// `status.showUntrackedFiles=no`.
    ///
    /// A ` M` line that only a case-insensitive filesystem explains (Issue
    /// #459, §27) is not counted: see [`WorktreeChanges`]. Any line other
    /// than ` M` (or one that cannot be read) makes the answer `dirty` at
    /// once, without looking further. `ls-tree` and `hash-object` run only
    /// when every line is ` M`, so an ordinary repository costs the one
    /// `git status`. A failing `hash-object` leaves its line counted.
    pub fn worktree_changes(&self, worktree: &Path) -> Result<WorktreeChanges> {
        let out = git(
            worktree,
            git_args![
                "--no-optional-locks",
                "status",
                "--porcelain",
                "-z",
                "--untracked-files=normal"
            ],
        )?;
        let entries = parse_status_z(&out);
        if entries.is_empty() {
            return Ok(WorktreeChanges::plain(false));
        }
        if entries.iter().any(|e| e.xy != *b" M") {
            return Ok(WorktreeChanges::plain(true));
        }
        let tree = git(worktree, git_args!["ls-tree", "-r", "-z", "HEAD"])?;
        let groups = case_collision_groups(&tree);
        let mut check_mode = None;
        let mut excused = Vec::new();
        for entry in &entries {
            let Some(group) = groups.get(&entry.path.to_lowercase()) else {
                continue;
            };
            // Read lazily: only a repository with a candidate line needs it.
            let check_mode = *check_mode.get_or_insert_with(|| file_mode_enabled(worktree));
            if collision_line_matches(worktree, &entry.path, group, check_mode) {
                excused.push(entry.path.clone());
            }
        }
        Ok(WorktreeChanges {
            dirty: entries.len() > excused.len(),
            excused,
            groups,
            check_mode: check_mode.unwrap_or(true),
        })
    }

    /// Deletes the excused collision files of `changes` from the disk, so a
    /// plain `checkout` can move the worktree without `-f` (§27). Each file
    /// is checked again first ([`collision_line_matches`]); if any no longer
    /// matches (the user wrote it in between) nothing is deleted and `false`
    /// is returned. One file serves every name of a collision, so the second
    /// removal finding it gone is not an error.
    pub fn worktree_clear_excused(
        &self,
        worktree: &Path,
        changes: &WorktreeChanges,
    ) -> Result<bool> {
        require_absolute(worktree)?;
        let still_matching = changes.excused.iter().all(|path| {
            changes
                .groups
                .get(&path.to_lowercase())
                .is_some_and(|group| {
                    collision_line_matches(worktree, path, group, changes.check_mode)
                })
        });
        if !still_matching {
            return Ok(false);
        }
        for path in &changes.excused {
            match std::fs::remove_file(worktree.join(path)) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(true)
    }

    /// After a plain checkout from `old` to `new` (§27): when `new` deletes
    /// a path, a case variant of it that `new` keeps may have gone from the
    /// disk with it (one file serves both names; the usual `git status` does
    /// not show it when the two blobs are equal). Restores those from the
    /// index ([`Repo::worktree_restore_missing`]). `git diff-tree` finds the
    /// deleted paths, and is empty unless the push deletes a file. Runs only
    /// when `core.ignorecase` is true (git sets it on a case-insensitive
    /// filesystem; unset or unreadable counts as false, since a
    /// case-sensitive one cannot lose the other name).
    pub fn worktree_restore_deleted_case_variants(
        &self,
        worktree: &Path,
        old: &Sha,
        new: &Sha,
    ) -> Result<()> {
        require_absolute(worktree)?;
        let ignorecase = git(
            worktree,
            git_args!["config", "--type=bool", "core.ignorecase"],
        )
        .map(|out| stdout_text(&out) == "true")
        .unwrap_or(false);
        if !ignorecase {
            return Ok(());
        }
        let deleted = git(
            worktree,
            git_args![
                "diff-tree",
                "-r",
                "-z",
                "--name-only",
                "--diff-filter=D",
                old.as_ref(),
                new.as_ref()
            ],
        )?;
        let deleted_lower: std::collections::HashSet<String> = deleted
            .split(|&b| b == 0)
            .filter(|f| !f.is_empty())
            .map(|f| String::from_utf8_lossy(f).to_lowercase())
            .collect();
        if deleted_lower.is_empty() {
            return Ok(());
        }
        let indexed = git(worktree, git_args!["ls-files", "-z"])?;
        let variants: Vec<String> = indexed
            .split(|&b| b == 0)
            .filter(|f| !f.is_empty())
            .map(|f| String::from_utf8_lossy(f).into_owned())
            .filter(|p| deleted_lower.contains(&p.to_lowercase()))
            .collect();
        self.worktree_restore_missing(worktree, &variants)
    }

    /// After a checkout in a worktree with case collisions (§27): of `paths`,
    /// restores from the index those that the index has but the disk lost
    /// (`symlink_metadata` says NotFound). One file serves both names of a
    /// collision, so a commit deleting one name takes the other with it.
    /// `worktree` must be absolute; no git hook runs.
    pub fn worktree_restore_missing(&self, worktree: &Path, paths: &[String]) -> Result<()> {
        require_absolute(worktree)?;
        let missing: Vec<&String> = paths
            .iter()
            .filter(|p| {
                matches!(
                    std::fs::symlink_metadata(worktree.join(p)),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound
                )
            })
            .collect();
        if missing.is_empty() {
            return Ok(());
        }
        let mut args = vec![
            os("--literal-pathspecs"),
            os("ls-files"),
            os("-z"),
            os("--"),
        ];
        args.extend(missing.iter().map(os));
        let listed = git(worktree, args)?;
        let in_index: Vec<OsString> = listed
            .split(|&b| b == 0)
            .filter(|f| !f.is_empty())
            .map(|f| os(String::from_utf8_lossy(f).as_ref()))
            .collect();
        if in_index.is_empty() {
            return Ok(());
        }
        // `checkout-index` writes no index, so it takes no index lock a
        // `git` in the user's terminal may be holding. `-f` overwrites an
        // existing file, which is why only paths missing on disk go in.
        let restore = || {
            let mut args = no_hooks_args(worktree);
            args.push(os("--literal-pathspecs"));
            args.extend(git_args!["checkout-index", "-f", "--"]);
            args.extend(in_index.iter().cloned());
            git(worktree, args)
        };
        // One retry, then the error: a file that stays missing would keep
        // the worktree "modified" for good.
        restore().or_else(|_| restore())?;
        Ok(())
    }

    /// Resolves a local branch name to its current sha.
    pub fn branch_sha(&self, branch: &str) -> Result<Sha> {
        rev_parse_commit(&self.path, &format!("refs/heads/{branch}"))
    }

    /// The repository's **common** git directory (`git rev-parse
    /// --git-common-dir`), as an absolute path.
    ///
    /// For a plain repository this is just its own `.git`; for a worktree
    /// it's the ORIGINAL repository's `.git` — a worktree's own `.git` is a
    /// file pointing back at it, not a directory of its own (`git worktree`'s
    /// own docs). This matters for Git LFS (docs/design.md §2 "画像"'s LFS
    /// section, [`crate::lfs::local_object_path`]): LFS objects live once,
    /// shared, under the common dir's `lfs/objects/` — never duplicated per
    /// worktree — so resolving a session's LFS objects against `self.path`
    /// (this crate's own [`Repo`], always the ORIGINAL clone, never a
    /// managed/external worktree — see this struct's own doc) already finds
    /// them, but a caller that ever opened a [`Repo`] at a worktree path
    /// instead needs this rather than assuming `<path>/.git` is a real
    /// directory.
    ///
    /// `git rev-parse --git-common-dir` itself prints a path relative to the
    /// `-C <dir>` it was run with whenever the common dir is nested under
    /// that directory (the overwhelmingly common case — the plain repo case
    /// above always hits this), so this joins it onto `self.path` when it
    /// isn't already absolute.
    pub fn git_common_dir(&self) -> Result<PathBuf> {
        let out = self.git(git_args!["rev-parse", "--git-common-dir"])?;
        let printed = PathBuf::from(stdout_text(&out));
        Ok(if printed.is_absolute() {
            printed
        } else {
            self.path.join(printed)
        })
    }
}

/// The checkout directory a worktree admin directory's `gitdir` file
/// points at (that file holds the path of the worktree's OWN `.git` file,
/// so its parent is the checkout). A relative path (git 2.48+
/// `worktree.useRelativePaths`) is relative to the admin directory; it is
/// resolved lexically (the target may not exist any more).
fn checkout_dir_from_gitdir(admin_dir: &Path, contents: &str) -> Option<PathBuf> {
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return None;
    }
    let written = PathBuf::from(trimmed);
    let git_file = if written.is_absolute() {
        written
    } else {
        // git writes the relative path between two realpaths, so resolve
        // against the admin directory's realpath too (e.g. macOS `/private`).
        // `crate::resolve::canon` (not `Path::canonicalize` directly) so the
        // result stays a plain drive path on Windows — `canonicalize` alone
        // would prefix it with `\\?\`, which then leaks into the checkout
        // dir this function returns (docs/design.md §109 "Windows").
        let admin_real = crate::resolve::canon(admin_dir);
        let mut resolved = PathBuf::new();
        for component in admin_real.join(written).components() {
            match component {
                std::path::Component::ParentDir => {
                    resolved.pop();
                }
                std::path::Component::CurDir => {}
                other => resolved.push(other),
            }
        }
        resolved
    };
    git_file.parent().map(Path::to_path_buf)
}

/// The result of [`Repo::worktree_changes`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeChanges {
    /// The user has uncommitted changes (case-collision lines excluded).
    pub dirty: bool,
    /// The paths of the lines excluded as case-collision artifacts
    /// (docs/design.md §27). Not empty means the worktree is not clean: a
    /// plain checkout may refuse to move it; see
    /// [`Repo::worktree_clear_excused`].
    pub excused: Vec<String>,
    groups: HashMap<String, Vec<GroupEntry>>,
    check_mode: bool,
}

impl WorktreeChanges {
    /// Every path of HEAD that is in a case-collision group (empty when the
    /// groups were not looked up), for [`Repo::worktree_restore_missing`].
    pub fn collision_paths(&self) -> Vec<String> {
        let mut paths: Vec<String> = self
            .groups
            .values()
            .flatten()
            .map(|g| g.path.clone())
            .collect();
        paths.sort();
        paths
    }

    fn plain(dirty: bool) -> Self {
        Self {
            dirty,
            excused: Vec::new(),
            groups: HashMap::new(),
            check_mode: true,
        }
    }
}

/// One entry of `git status --porcelain -z`.
#[derive(Debug, PartialEq, Eq)]
struct StatusEntry {
    xy: [u8; 2],
    path: String,
}

/// Parses `git status --porcelain -z`: `XY path\0`, and for a rename or
/// copy `XY new\0old\0` (the original path is its own entry, which is
/// dropped here). A field that cannot be read becomes an entry with
/// `xy == [0, 0]`, which is never ` M`, so it counts as a change.
fn parse_status_z(out: &[u8]) -> Vec<StatusEntry> {
    let mut entries = Vec::new();
    let mut fields = out.split(|&b| b == 0).filter(|f| !f.is_empty());
    while let Some(field) = fields.next() {
        if field.len() < 4 || field[2] != b' ' {
            entries.push(StatusEntry {
                xy: [0, 0],
                path: String::new(),
            });
            continue;
        }
        let xy = [field[0], field[1]];
        if matches!(xy[0], b'R' | b'C') || matches!(xy[1], b'R' | b'C') {
            fields.next();
        }
        entries.push(StatusEntry {
            xy,
            path: String::from_utf8_lossy(&field[3..]).into_owned(),
        });
    }
    entries
}

/// A blob path in a case-collision group.
#[derive(Debug, Clone, PartialEq, Eq)]
struct GroupEntry {
    path: String,
    sha: String,
    /// The tree mode as printed by `ls-tree` (`100644`, `100755`, ...).
    mode: String,
}

/// From `git ls-tree -r -z` output, the groups of two or more blob paths
/// that are equal once lowercased (docs/design.md §27), keyed by the
/// lowercased path.
fn case_collision_groups(ls_tree: &[u8]) -> HashMap<String, Vec<GroupEntry>> {
    let mut by_lower: HashMap<String, Vec<GroupEntry>> = HashMap::new();
    for record in ls_tree.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        // `<mode> SP <type> SP <sha> TAB <path>`
        let Some(tab) = record.iter().position(|&b| b == b'\t') else {
            continue;
        };
        let meta = String::from_utf8_lossy(&record[..tab]);
        let mut parts = meta.split(' ');
        let (Some(mode), Some("blob"), Some(sha)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        // Only regular files can be what the disk holds (not a symlink).
        if mode != "100644" && mode != "100755" {
            continue;
        }
        let path = String::from_utf8_lossy(&record[tab + 1..]).into_owned();
        by_lower
            .entry(path.to_lowercase())
            .or_default()
            .push(GroupEntry {
                path,
                sha: sha.to_string(),
                mode: mode.to_string(),
            });
    }
    by_lower.retain(|_, entries| entries.len() >= 2);
    by_lower
}

/// Whether `core.fileMode` is on (the default; off on Windows), i.e.
/// whether the executable bit is part of what git compares. Unreadable
/// counts as on.
fn file_mode_enabled(worktree: &Path) -> bool {
    git(
        worktree,
        git_args!["config", "--type=bool", "core.fileMode"],
    )
    .map(|out| stdout_text(&out) != "false")
    .unwrap_or(true)
}

/// The file's executable bit, where the platform has one.
#[cfg(unix)]
fn executable_bit(meta: &std::fs::Metadata) -> Option<bool> {
    use std::os::unix::fs::MetadataExt;
    Some(meta.mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn executable_bit(_meta: &std::fs::Metadata) -> Option<bool> {
    None
}

/// Whether the status line ` M <path>` is only a case-collision artifact
/// (docs/design.md §27), all of:
/// - `path` is a regular file (a symlink's content is its target, which
///   hashing through it would not read);
/// - opening another path of `group` leads to the same file (`same-file`:
///   on a case-sensitive filesystem they are separate files and the change
///   is real; not found or any error counts as "different");
/// - the on-disk (`git hash-object --path`, filters applied; executable bit
///   unless `check_mode` is off or the platform has none) pair equals the
///   (blob, mode) pair of some member of `group`. The one file on disk holds
///   whichever member was written last, so not only `path`'s own pair counts.
///
/// A failing `hash-object` is "not matching" (the line stays counted).
fn collision_line_matches(
    worktree: &Path,
    path: &str,
    group: &[GroupEntry],
    check_mode: bool,
) -> bool {
    if !group.iter().any(|g| g.path == path) {
        return false;
    }
    let full = worktree.join(path);
    let Ok(meta) = std::fs::symlink_metadata(&full) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let same_file = group
        .iter()
        .filter(|g| g.path != path)
        .any(|g| same_file::is_same_file(&full, worktree.join(&g.path)).unwrap_or(false));
    if !same_file {
        return false;
    }
    let Ok(hash) = git(
        worktree,
        git_args!["hash-object", format!("--path={path}"), "--", path],
    ) else {
        return false;
    };
    let exec = if check_mode {
        executable_bit(&meta)
    } else {
        None
    };
    group.iter().any(|g| {
        g.sha.as_bytes() == hash.trim_ascii() && exec.is_none_or(|e| e == (g.mode == "100755"))
    })
}

/// Returns an error unless `path` is absolute.
fn require_absolute(path: &Path) -> Result<()> {
    if path.is_absolute() {
        Ok(())
    } else {
        Err(Error::RelativeWorktreePath(path.to_path_buf()))
    }
}

/// `-c core.hooksPath=<parent of path>/.serpiff-no-hooks`, placed before the
/// subcommand of every git call that creates or moves a worktree serpiff
/// owns. The directory is next to `path` and never created, so there are no
/// hooks: a pull request's code is checked out there, and its hooks (a
/// `core.hooksPath` into the tree, husky) or the user's own must never run
/// (docs/design.md §1 "worktree"). Not `/dev/null`: that is a path only on
/// Unix. `path` is absolute (see [`require_absolute`]); a root with no
/// parent uses itself as the base.
fn no_hooks_args(path: &Path) -> Vec<OsString> {
    let hooks = path.parent().unwrap_or(path).join(".serpiff-no-hooks");
    let mut value = OsString::from("core.hooksPath=");
    value.push(hooks);
    vec![os("-c"), value]
}

/// Whether `HEAD` of the worktree at `dir` names a branch that has no commit
/// (`symbolic-ref` answers, `rev-parse` does not; docs/design.md §79).
fn worktree_head_is_unborn(dir: &Path) -> bool {
    let Ok(out) = git(dir, git_args!["symbolic-ref", "-q", "HEAD"]) else {
        return false;
    };
    let target = stdout_text(&out);
    let Some(name) = target.strip_prefix("refs/heads/") else {
        return false;
    };
    // The ref itself must be absent: a branch whose ref is there but broken is not "unborn".
    git(
        dir,
        git_args!["show-ref", "--verify", "--quiet", target.as_str()],
    )
    .is_err()
        && !name.is_empty()
}

/// Runs `git rev-parse --verify --end-of-options <rev>^{commit}` in `dir`,
/// peeling annotated tags to the commit they point at and preventing
/// option-injection from a `rev` starting with `-`.
fn rev_parse_commit(dir: &Path, rev: &str) -> Result<Sha> {
    let arg = format!("{rev}^{{commit}}");
    let out = git(
        dir,
        git_args!["rev-parse", "--verify", "--end-of-options", arg.as_str()],
    )
    .map_err(|e| classify_rev_parse_error(rev, e))?;
    Sha::new(stdout_text(&out))
}

/// Recognizes git's "that revision doesn't exist" stderr patterns (the
/// wording differs by which part of `rev-parse` rejects it) and maps them
/// to [`Error::RefNotFound`]; any other failure (git missing, a corrupt
/// repository, ...) passes through as the original [`Error::Git`]
/// unchanged.
fn classify_rev_parse_error(rev: &str, err: Error) -> Error {
    let Error::Git { stderr, .. } = &err else {
        return err;
    };
    let is_missing_ref = stderr.contains("Needed a single revision")
        || stderr.contains("unknown revision")
        || stderr.contains("not a valid object name");
    if is_missing_ref {
        Error::RefNotFound(rev.to_string())
    } else {
        err
    }
}

/// What `refs/remotes/origin/HEAD` resolves to in the clone at `dir`, as git
/// prints it (for example `refs/remotes/origin/develop`), or `None` when the
/// ref is missing, dangling (its target branch is gone), or git fails. For a
/// non-symbolic ref git prints `refs/remotes/origin/HEAD` itself; the caller
/// rejects that. Offline, one git process, and takes a path so callers need
/// no [`Repo::open`] first (docs/design.md §1 "ブランチのセッションの base の既定").
pub fn origin_head_target(dir: &Path) -> Option<String> {
    let out = git(
        dir,
        git_args![
            "rev-parse",
            "--symbolic-full-name",
            "--verify",
            "--quiet",
            "refs/remotes/origin/HEAD"
        ],
    )
    .ok()?;
    Some(stdout_text(&out))
}

/// Runs `git <args>` with working directory `dir`, returning stdout.
///
/// Fails with [`Error::Git`] (containing the args and stderr) on a
/// non-zero exit status.
fn git<I: IntoIterator<Item = OsString>>(dir: &Path, args: I) -> Result<Vec<u8>> {
    git_env(dir, args, &[])
}

/// [`git`] with extra environment variables for the child (the snapshot's
/// `GIT_INDEX_FILE`).
fn git_env<I: IntoIterator<Item = OsString>>(
    dir: &Path,
    args: I,
    envs: &[(&str, Option<&OsStr>)],
) -> Result<Vec<u8>> {
    git_env_coded(dir, args, envs)?.map_err(|(_, e)| e)
}

/// [`git_env`] that tells a non-zero exit (with its exit code, -1 for a
/// signal) apart from a failure to run git at all: the outer `Err` is the
/// latter, the inner one the former.
fn git_env_coded<I: IntoIterator<Item = OsString>>(
    dir: &Path,
    args: I,
    envs: &[(&str, Option<&OsStr>)],
) -> Result<std::result::Result<Vec<u8>, (i32, Error)>> {
    // `git -C ""` runs in the process's own directory: an empty path (a
    // managed session without a slot, docs/design.md §42) must never reach it.
    if dir.as_os_str().is_empty() {
        return Err(Error::RelativeWorktreePath(dir.to_path_buf()));
    }
    let mut cmd = command("git");
    let mut arg_strings = Vec::new();
    let args: Vec<OsString> = args.into_iter().collect();
    for arg in &args {
        arg_strings.push(arg.to_string_lossy().into_owned());
    }
    let batch_mode = prepare_git_command(
        &mut cmd,
        dir,
        arg_strings.first().map(String::as_str),
        envs,
        false,
    );
    for arg in args {
        cmd.arg(arg);
    }
    let output = cmd.output()?;
    if !output.status.success() {
        let mut stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if batch_mode && is_ssh_prompt_failure(&stderr) {
            stderr.push('\n');
            stderr.push_str(SSH_BATCH_MODE_HINT);
        }
        return Ok(Err((
            output.status.code().unwrap_or(-1),
            Error::Git {
                args: arg_strings.join(" "),
                stderr,
            },
        )));
    }
    Ok(Ok(output.stdout))
}

/// Gives `cmd` (a `git` call run in `dir`) the environment every git child
/// here runs under, and `-C <dir>`; the caller adds the arguments. Returns
/// whether ssh was told to run with `BatchMode=yes` (the first argument is a
/// network subcommand), so the caller can add [`SSH_BATCH_MODE_HINT`] to a
/// failure that [`is_ssh_prompt_failure`] recognizes. `outside_repo` is for a
/// call that belongs to no repository (a clone run in the folder it will go
/// into): `dir` may be inside another repository, whose own `core.sshCommand`
/// must not apply, so only the global one is read.
pub(crate) fn prepare_git_command(
    cmd: &mut std::process::Command,
    dir: &Path,
    first_arg: Option<&str>,
    envs: &[(&str, Option<&OsStr>)],
    outside_repo: bool,
) -> bool {
    // Never let git ask a question: serpiff is non-interactive (a server,
    // or the app), and git's terminal prompt bypasses `Stdio::null()` —
    // it opens the console device directly, so with a console that has no
    // window (the app on Windows, docs/design.md §17 「子プロセス」) a
    // credential or host-key prompt would block this `fetch` forever, and
    // every later poller tick behind it. `GIT_TERMINAL_PROMPT=0` turns the
    // prompt into a fast `fatal: could not read Username` instead. ssh's
    // own prompts (an unknown host key, a key passphrase) are outside git's
    // control, so the calls that reach the network also get
    // `-o BatchMode=yes` on ssh (docs/design.md §17 「子プロセス」).
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    // `None` removes the variable from the child's environment.
    for (key, value) in envs {
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        };
    }
    cmd.arg("-C").arg(dir);
    // Only the first argument is looked at: a prefix such as `-c k=v` takes
    // the call out of this check.
    if first_arg.is_some_and(is_network_subcommand)
        && let Some(value) = ssh_batch_env(dir, outside_repo)
    {
        cmd.env("GIT_SSH_COMMAND", value);
        return true;
    }
    false
}

/// Appended to the stderr of a failed network call that ran with
/// `BatchMode=yes` and died on an ssh question.
pub(crate) const SSH_BATCH_MODE_HINT: &str = "hint: serpiff runs ssh non-interactively (BatchMode=yes), so ssh could not ask a question. If the host is new to you, run `git fetch` once in a terminal to check and accept its host key; if your key has a passphrase, add it to ssh-agent (`ssh-add`).";

/// Whether `stderr` looks like ssh failing because it could not ask.
pub(crate) fn is_ssh_prompt_failure(stderr: &str) -> bool {
    stderr.contains("Host key verification failed.")
        || stderr.contains("Permission denied (publickey")
}

/// Whether `git <subcommand>` may reach the network.
fn is_network_subcommand(subcommand: &str) -> bool {
    matches!(
        subcommand,
        "fetch" | "ls-remote" | "clone" | "push" | "pull"
    )
}

/// The `GIT_SSH_COMMAND` to give a network git call run in `dir`, or `None`
/// to leave the environment alone. A non-UTF-8 user value (environment or
/// `core.sshCommand`) can't be extended safely, so it is left alone too.
fn ssh_batch_env(dir: &Path, outside_repo: bool) -> Option<String> {
    let env = std::env::var_os("GIT_SSH_COMMAND")
        .filter(|v| !v.is_empty())
        .map(OsString::into_string)
        .transpose()
        .ok()?;
    let git_ssh = std::env::var_os("GIT_SSH").is_some_and(|v| !v.is_empty());
    // Only read the config when the environment doesn't already decide.
    let core = if env.is_some() {
        None
    } else {
        core_ssh_command(dir, outside_repo)?
    };
    ssh_batch_command(env.as_deref(), core.as_deref(), git_ssh)
}

/// Reads `core.sshCommand` for the repository at `dir`: `Some(None)` if
/// unset or empty (exit status 1 means unset), `Some(Some(v))` if set, and
/// `None` if it can't be read as UTF-8 (the caller must not touch it).
fn core_ssh_command(dir: &Path, global_only: bool) -> Option<Option<String>> {
    if dir.as_os_str().is_empty() {
        return None;
    }
    let mut cmd = command("git");
    cmd.arg("-C").arg(dir).arg("config");
    if global_only {
        cmd.arg("--global");
    }
    let output = cmd.args(["--get", "core.sshCommand"]).output().ok()?;
    if !output.status.success() {
        return Some(None);
    }
    let value = String::from_utf8(output.stdout).ok()?;
    let value = value.trim();
    Some((!value.is_empty()).then(|| value.to_string()))
}

/// The first word of a shell-ish command line: leading whitespace skipped,
/// a `'...'` / `"..."` quote stripped. No further shell interpretation.
fn first_word(command_line: &str) -> Option<&str> {
    let s = command_line.trim_start();
    let first = s.chars().next()?;
    if first == '\'' || first == '"' {
        let rest = &s[1..];
        let end = rest.find(first)?;
        Some(&rest[..end])
    } else {
        s.split_whitespace().next()
    }
}

/// Whether the command line runs plain `ssh` (basename `ssh` / `ssh.exe`).
fn is_ssh_program(command_line: &str) -> bool {
    let Some(word) = first_word(command_line) else {
        return false;
    };
    let base = word.rsplit(['/', '\\']).next().unwrap_or(word);
    base.eq_ignore_ascii_case("ssh") || base.eq_ignore_ascii_case("ssh.exe")
}

/// The `GIT_SSH_COMMAND` to give a network git call so ssh never asks
/// questions (docs/design.md §17), or `None` to leave the environment
/// alone. Follows git's own precedence: `GIT_SSH_COMMAND`, then
/// `core.sshCommand`, then `GIT_SSH`, then `ssh`. Anything whose program is
/// not `ssh` (a non-OpenSSH client such as `plink`, or a wrapper) or a lone
/// `GIT_SSH` is left as is.
fn ssh_batch_command(
    env_ssh_command: Option<&str>,
    core_ssh_command: Option<&str>,
    env_git_ssh: bool,
) -> Option<String> {
    let user = env_ssh_command
        .filter(|v| !v.is_empty())
        .or(core_ssh_command.filter(|v| !v.is_empty()));
    match user {
        Some(value) => is_ssh_program(value).then(|| format!("{value} -o BatchMode=yes")),
        None if env_git_ssh => None,
        None => Some("ssh -o BatchMode=yes".to_string()),
    }
}

/// The files of a tree (docs/design.md §103): `git ls-tree -r -z`'s paths cut
/// at a limit.
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize)]
pub struct TreeFiles {
    /// Paths in git's order (lossy UTF-8, like [`Repo::ls_tree`]). A submodule
    /// is one path.
    pub paths: Vec<String>,
    /// The paths of `paths` that are submodules (mode 160000).
    pub submodules: Vec<String>,
    /// The tree had more files than the limit; `paths` is its first `limit`.
    pub truncated: bool,
}

/// Parses `git ls-tree -r -z` output (`<mode> SP <type> SP <sha> TAB <path> NUL`)
/// into at most `limit` paths. Pure so the cut can be tested with a small limit.
pub fn parse_ls_tree_z(out: &[u8], limit: usize) -> TreeFiles {
    let mut files = TreeFiles::default();
    for record in out.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let Some(tab) = record.iter().position(|&b| b == b'\t') else {
            continue;
        };
        if files.paths.len() >= limit {
            files.truncated = true;
            break;
        }
        let path = String::from_utf8_lossy(&record[tab + 1..]).into_owned();
        if record.starts_with(b"160000 ") {
            files.submodules.push(path.clone());
        }
        files.paths.push(path);
    }
    files
}

/// Runs `git <args>` in `dir` (the same isolation as every other call here)
/// and returns its stdout; for callers outside this module that hold no
/// [`Repo`] (the one-time data migration, [`crate::migrate`]).
pub(crate) fn run_git(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    git(dir, args.iter().map(os))
}

/// Maximum total byte length of the pathspecs bundled into ONE `git
/// ls-tree` call by [`Repo::ls_tree_dirs`] before starting a new one
/// (docs/design.md §21 review fix b2): Windows caps a single process's
/// command line at roughly 32,767 characters, and a PR that touches a
/// codemod spanning hundreds of directories could plausibly build a
/// pathspec list that large on its own if never split. `git()` also adds
/// its own fixed args (`-C <dir>`, `--literal-pathspecs`, `ls-tree`, the
/// revision, ...) on top, so this stays comfortably under the actual OS
/// limit rather than trying to hit it exactly.
const LS_TREE_DIRS_MAX_ARGS_BYTES: usize = 8 * 1024;

/// Splits `items` into consecutive groups whose own UTF-8 byte lengths sum
/// to at most `max_bytes` each (docs/design.md §21 review fix b2) — never
/// splits a SINGLE item across groups (an individual item longer than
/// `max_bytes` on its own just gets its own, over-budget group: there's no
/// way to shrink it further and still pass it to `git` at all). Preserves
/// `items`' own order. Returns no groups at all for an empty `items` (a
/// caller that already special-cased that never sees a spurious empty
/// group from this).
fn chunk_by_byte_len(items: &[String], max_bytes: usize) -> Vec<Vec<&str>> {
    let mut groups: Vec<Vec<&str>> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut current_len = 0usize;
    for item in items {
        if !current.is_empty() && current_len + item.len() > max_bytes {
            groups.push(std::mem::take(&mut current));
            current_len = 0;
        }
        current.push(item.as_str());
        current_len += item.len();
    }
    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

const NAME_STATUS_CMD: &str = "diff --name-status";
const BATCH_CMD: &str = "cat-file --batch";
const BATCH_CHECK_CMD: &str = "cat-file --batch-check";

/// Splits `reqs` into the ones safe to send to `git cat-file` (no `path`
/// containing `\n`, `\r`, or `\0` — see [`Repo::read_blobs`]'s doc) and the
/// original index each one came from, so [`Repo::read_blobs`]/
/// [`Repo::blob_sizes`] can reinsert `None` at every filtered-out position
/// without desyncing git's per-line output from the requests actually sent.
fn filter_batch_requests(reqs: &[(Sha, String)]) -> (Vec<usize>, Vec<(Sha, String)>) {
    let mut indices = Vec::with_capacity(reqs.len());
    let mut filtered = Vec::with_capacity(reqs.len());
    for (i, (sha, path)) in reqs.iter().enumerate() {
        if !path.contains(['\n', '\r', '\0']) {
            indices.push(i);
            filtered.push((sha.clone(), path.clone()));
        }
    }
    (indices, filtered)
}

fn malformed(command: &'static str, detail: impl Into<String>) -> Error {
    Error::MalformedOutput {
        command,
        detail: detail.into(),
    }
}

/// Parses the NUL-separated output of `git diff --name-status -M -z`.
///
/// Recognizes `A`/`M`/`D` (added/modified/deleted), `R<score>` (renamed) and,
/// defensively (not requested by `-M` alone but harmless to handle),
/// `C<score>` (copied, folded into `Added` since we don't track copy
/// provenance) and `T` (type change, folded into `Modified`).
fn parse_name_status(out: &[u8]) -> Result<Vec<ChangedFile>> {
    let fields: Vec<&[u8]> = out.split(|&b| b == 0).filter(|f| !f.is_empty()).collect();

    let mut result = Vec::new();
    let mut i = 0;
    while i < fields.len() {
        let status = to_utf8(NAME_STATUS_CMD, get_field(&fields, i)?)?;
        i += 1;
        let first_byte = status
            .as_bytes()
            .first()
            .copied()
            .ok_or_else(|| malformed(NAME_STATUS_CMD, "empty status field"))?;

        match first_byte {
            b'R' | b'C' => {
                let from = to_utf8(NAME_STATUS_CMD, get_field(&fields, i)?)?;
                let to = to_utf8(NAME_STATUS_CMD, get_field(&fields, i + 1)?)?;
                i += 2;
                if first_byte == b'R' {
                    let similarity: u8 = status[1..]
                        .parse()
                        .map_err(|_| malformed(NAME_STATUS_CMD, format!("bad score: {status}")))?;
                    result.push(ChangedFile {
                        path: to,
                        kind: ChangeKind::Renamed { from, similarity },
                    });
                } else {
                    result.push(ChangedFile {
                        path: to,
                        kind: ChangeKind::Added,
                    });
                }
            }
            _ => {
                let path = to_utf8(NAME_STATUS_CMD, get_field(&fields, i)?)?;
                i += 1;
                let kind = match status.as_str() {
                    "A" => ChangeKind::Added,
                    "D" => ChangeKind::Deleted,
                    // "M", "T" (type change), and anything else
                    // unrecognized are treated as a plain content change.
                    _ => ChangeKind::Modified,
                };
                result.push(ChangedFile { path, kind });
            }
        }
    }
    Ok(result)
}

fn get_field<'a>(fields: &[&'a [u8]], i: usize) -> Result<&'a [u8]> {
    fields
        .get(i)
        .copied()
        .ok_or_else(|| malformed(NAME_STATUS_CMD, "truncated record"))
}

fn to_utf8(command: &'static str, bytes: &[u8]) -> Result<String> {
    String::from_utf8(bytes.to_vec()).map_err(|e| malformed(command, format!("invalid utf-8: {e}")))
}

/// Parses `expected` responses out of `git cat-file --batch` output.
///
/// A response for a non-`blob` object (e.g. a `tree`, when a request path
/// names a directory) is reported as `None`, since it is not file content.
fn parse_batch_output(buf: &[u8], expected: usize) -> Result<Vec<Option<Vec<u8>>>> {
    let mut results = Vec::with_capacity(expected);
    let mut pos = 0usize;
    while results.len() < expected {
        let rest = buf
            .get(pos..)
            .ok_or_else(|| malformed(BATCH_CMD, "truncated response"))?;
        let line_len = rest
            .iter()
            .position(|&b| b == b'\n')
            .ok_or_else(|| malformed(BATCH_CMD, "unterminated header line"))?;
        let header = to_utf8(BATCH_CMD, &rest[..line_len])?;
        pos += line_len + 1;

        if header.ends_with(" missing") {
            results.push(None);
            continue;
        }

        let mut parts = header.split(' ');
        let _oid = parts
            .next()
            .ok_or_else(|| malformed(BATCH_CMD, format!("bad header: {header:?}")))?;
        let kind = parts
            .next()
            .ok_or_else(|| malformed(BATCH_CMD, format!("bad header: {header:?}")))?;
        let size: usize = parts
            .next()
            .ok_or_else(|| malformed(BATCH_CMD, format!("bad header: {header:?}")))?
            .parse()
            .map_err(|_| malformed(BATCH_CMD, format!("bad size in header: {header:?}")))?;

        let content_end = pos
            .checked_add(size)
            .ok_or_else(|| malformed(BATCH_CMD, "size overflow"))?;
        let content = buf
            .get(pos..content_end)
            .ok_or_else(|| malformed(BATCH_CMD, "content shorter than declared size"))?;

        results.push(if kind == "blob" {
            Some(content.to_vec())
        } else {
            None
        });
        pos = content_end
            .checked_add(1) // skip the trailing newline after the content
            .ok_or_else(|| malformed(BATCH_CMD, "position overflow"))?;
    }
    Ok(results)
}

/// Parses `expected` responses out of `git cat-file --batch-check` output:
/// one header line per request (`<oid> <type> <size>`, or `<oid> missing`),
/// no content body the way `--batch` has — the header line alone is every
/// response. Reports the size only for a `blob` (`None` for `missing`, or
/// for a non-blob object such as a `tree`, same as [`parse_batch_output`]
/// reports `None` content for those).
fn parse_batch_check_output(buf: &[u8], expected: usize) -> Result<Vec<Option<u64>>> {
    let text = to_utf8(BATCH_CHECK_CMD, buf)?;
    let mut lines = text.lines();
    let mut results = Vec::with_capacity(expected);
    for _ in 0..expected {
        let header = lines
            .next()
            .ok_or_else(|| malformed(BATCH_CHECK_CMD, "truncated response"))?;
        if header.ends_with(" missing") {
            results.push(None);
            continue;
        }
        let mut parts = header.split(' ');
        let _oid = parts
            .next()
            .ok_or_else(|| malformed(BATCH_CHECK_CMD, format!("bad header: {header:?}")))?;
        let kind = parts
            .next()
            .ok_or_else(|| malformed(BATCH_CHECK_CMD, format!("bad header: {header:?}")))?;
        let size: u64 = parts
            .next()
            .ok_or_else(|| malformed(BATCH_CHECK_CMD, format!("bad header: {header:?}")))?
            .parse()
            .map_err(|_| malformed(BATCH_CHECK_CMD, format!("bad size in header: {header:?}")))?;
        results.push(if kind == "blob" { Some(size) } else { None });
    }
    Ok(results)
}

/// Parses `git check-attr -z linguist-generated` output for `paths` (same
/// order): `<path>\0linguist-generated\0<info>\0` per path. See
/// [`Repo::linguist_generated`] for the value mapping.
fn parse_check_attr_generated(buf: &[u8], paths: &[&str]) -> Result<Vec<Option<bool>>> {
    let bad = |what: &str| Error::Git {
        args: "check-attr linguist-generated".to_string(),
        stderr: format!("unexpected output: {what}"),
    };
    let mut fields = buf.split(|&b| b == 0);
    let mut out = Vec::with_capacity(paths.len());
    for path in paths {
        let (Some(p), Some(attr), Some(info)) = (fields.next(), fields.next(), fields.next())
        else {
            return Err(bad("truncated"));
        };
        if p != path.as_bytes() || attr != b"linguist-generated" {
            return Err(bad("path or attribute mismatch"));
        }
        out.push(match info {
            b"unspecified" => None,
            b"unset" | b"false" => Some(false),
            _ => Some(true),
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    /// `to` as seen from `from` (both absolute and canonical) — climbs to
    /// their common ancestor component by component and back down, the way
    /// git itself writes a relative `gitdir` file. Used only to fabricate a
    /// realistic one in tests; real path-surgery code (not this) must stay
    /// aware that a Windows drive letter is a path PREFIX, never a plain
    /// component (see `checkout_dir_from_gitdir`'s own doc).
    fn relative_path_for_test(from: &std::path::Path, to: &std::path::Path) -> std::path::PathBuf {
        let from: Vec<_> = from.components().collect();
        let to: Vec<_> = to.components().collect();
        let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
        let mut result = std::path::PathBuf::new();
        for _ in common..from.len() {
            result.push("..");
        }
        for component in &to[common..] {
            result.push(component.as_os_str());
        }
        result
    }

    #[test]
    fn parse_ls_tree_z_lists_paths_marks_submodules_and_cuts_at_the_limit() {
        let out =
            b"100644 blob aaaa\ta.txt\x00160000 commit bbbb\tsub\x00100644 blob cccc\tz y/\xe3\0";
        let all = parse_ls_tree_z(out, 10);
        assert_eq!(all.paths, vec!["a.txt", "sub", "z y/\u{fffd}"]);
        assert_eq!(all.submodules, vec!["sub"]);
        assert!(!all.truncated);
        // Exactly at the limit is not a cut.
        assert!(!parse_ls_tree_z(out, 3).truncated);
        let cut = parse_ls_tree_z(out, 2);
        assert_eq!(cut.paths, vec!["a.txt", "sub"]);
        assert_eq!(cut.submodules, vec!["sub"]);
        assert!(cut.truncated);
        let cut = parse_ls_tree_z(out, 1);
        assert!(cut.submodules.is_empty() && cut.truncated);
    }

    #[test]
    fn parse_local_branches_reads_fields_and_keeps_odd_subjects() {
        let out = format!(
            "main\0{SHA_A}\02026-10-05T10:00:00+09:00\0fix: a | b \"c\" 日本語\nfeature/x\0{SHA_B}\02026-10-04T10:00:00+09:00\0\nbad line\n"
        );
        let list = parse_local_branches(out.as_bytes());
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "main");
        assert_eq!(list[0].subject, "fix: a | b \"c\" 日本語");
        assert_eq!(list[0].committed_at, "2026-10-05T10:00:00+09:00");
        assert_eq!(list[1].name, "feature/x");
        assert_eq!(list[1].subject, "");
    }

    #[cfg(unix)]
    #[test]
    fn parse_local_branches_drops_a_non_utf8_name() {
        let mut out = Vec::new();
        out.extend_from_slice(b"bad-\xff\0");
        out.extend_from_slice(format!("{SHA_A}\02026-10-05T10:00:00Z\0s\n").as_bytes());
        out.extend_from_slice(format!("ok\0{SHA_B}\02026-10-05T10:00:00Z\0s\n").as_bytes());
        let list = parse_local_branches(&out);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "ok");
    }

    #[test]
    fn local_branches_are_newest_commit_first() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "x\n");
        commit_all_at(dir.path(), "first commit", "2020-01-01T00:00:00Z");
        run(dir.path(), &["branch", "old"]);
        write_file(dir.path(), "a.txt", "y\n");
        commit_all_at(dir.path(), "newer | subject", "2020-01-02T00:00:00Z");
        let list = repo.local_branches().expect("branches");
        let names: Vec<_> = list.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(names, ["main", "old"]);
        assert_eq!(list[0].subject, "newer | subject");
    }

    // -- parse_worktree_list (docs/design.md §1 「既存 worktree の提案」) --

    const SHA_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const SHA_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn list_bytes(records: &[&[&str]]) -> Vec<u8> {
        let mut out = Vec::new();
        for record in records {
            for field in *record {
                out.extend_from_slice(field.as_bytes());
                out.push(0);
            }
            out.push(0);
        }
        out
    }

    #[test]
    fn parse_worktree_list_reads_branch_detached_and_special_paths() {
        let out = list_bytes(&[
            &[
                "worktree /repo",
                &format!("HEAD {SHA_A}"),
                "branch refs/heads/main",
            ],
            &[
                "worktree /wt/空白 と 日本語",
                &format!("HEAD {SHA_B}"),
                "detached",
            ],
            &[
                "worktree /wt/new\nline",
                &format!("HEAD {SHA_B}"),
                "branch refs/heads/feature/x",
            ],
        ]);
        let list = parse_worktree_list(&out);
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].path, PathBuf::from("/repo"));
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[0].head, Some(SHA_A.parse().unwrap()));
        assert_eq!(list[1].path, PathBuf::from("/wt/空白 と 日本語"));
        assert_eq!(list[1].branch, None);
        assert_eq!(list[2].branch.as_deref(), Some("feature/x"));
        assert!(list.iter().all(|e| !e.locked && !e.prunable && !e.bare));
    }

    #[test]
    fn parse_worktree_list_reads_locked_prunable_and_bare() {
        let out = list_bytes(&[
            &["worktree /bare.git", "bare"],
            &[
                "worktree /a",
                &format!("HEAD {SHA_A}"),
                "detached",
                "locked",
            ],
            &[
                "worktree /b",
                &format!("HEAD {SHA_A}"),
                "detached",
                "locked on a usb disk",
            ],
            &[
                "worktree /c",
                &format!("HEAD {SHA_A}"),
                "detached",
                "prunable gitdir file points to non-existent location",
            ],
        ]);
        let list = parse_worktree_list(&out);
        assert_eq!(list.len(), 4);
        assert!(list[0].bare && list[0].head.is_none());
        assert!(list[1].locked && !list[1].prunable);
        assert!(list[2].locked);
        assert!(list[3].prunable && !list[3].locked);
    }

    #[cfg(unix)]
    #[test]
    fn parse_worktree_list_drops_a_worktree_whose_path_is_not_utf8() {
        let mut out = Vec::new();
        out.extend_from_slice(b"worktree /wt/\xff\0");
        out.extend_from_slice(format!("HEAD {SHA_A}\0branch refs/heads/x\0\0").as_bytes());
        out.extend_from_slice(format!("worktree /ok\0HEAD {SHA_B}\0detached\0\0").as_bytes());
        let list = parse_worktree_list(&out);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].path, PathBuf::from("/ok"));
        assert_eq!(list[0].branch, None);
    }

    #[test]
    fn parse_worktree_list_of_empty_output_is_empty() {
        assert!(parse_worktree_list(b"").is_empty());
    }

    #[test]
    fn worktree_list_includes_main_and_linked_checkouts() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "x\n");
        commit_all(dir.path(), "init");
        let wt = tempfile::TempDir::new().expect("tempdir");
        let dest = wt.path().join("linked");
        run(
            dir.path(),
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "topic",
                dest.to_str().unwrap(),
            ],
        );
        let list = repo.worktree_list().expect("list");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].branch.as_deref(), Some("topic"));
    }

    use super::*;
    #[cfg(unix)]
    use crate::test_util::commit_blobs_with_modes;
    use crate::test_util::{
        commit_all, commit_all_at, commit_blobs, init_repo, is_case_insensitive_fs, run, write_file,
    };
    use tempfile::TempDir;

    #[test]
    fn ssh_batch_command_follows_git_precedence() {
        let bm = |a, b, c| ssh_batch_command(a, b, c);
        assert_eq!(
            bm(Some("ssh -i k"), Some("ssh -x"), false).as_deref(),
            Some("ssh -i k -o BatchMode=yes")
        );
        assert_eq!(
            bm(None, Some("ssh -x"), true).as_deref(),
            Some("ssh -x -o BatchMode=yes")
        );
        assert_eq!(
            bm(Some(""), None, false).as_deref(),
            Some("ssh -o BatchMode=yes")
        );
        assert_eq!(
            bm(None, None, false).as_deref(),
            Some("ssh -o BatchMode=yes")
        );
        assert_eq!(bm(None, None, true), None);
        assert_eq!(bm(Some("plink -batch"), None, false), None);
        assert_eq!(bm(None, Some("/usr/bin/plink.exe"), false), None);
        assert_eq!(bm(None, Some("sh -c 'ssh \"$@\"'"), false), None);
        assert_eq!(
            bm(None, Some("\"/Applications/My App/ssh\" -v"), false).as_deref(),
            Some("\"/Applications/My App/ssh\" -v -o BatchMode=yes")
        );
        assert_eq!(
            bm(
                None,
                Some(r#""C:\Program Files\Git\usr\bin\ssh.exe""#),
                false
            )
            .as_deref(),
            Some(r#""C:\Program Files\Git\usr\bin\ssh.exe" -o BatchMode=yes"#)
        );
        assert_eq!(
            bm(None, Some("  'ssh.exe' -v"), false).as_deref(),
            Some("  'ssh.exe' -v -o BatchMode=yes")
        );
        assert_eq!(bm(None, Some("GIT_X=1 ssh"), false), None);
    }

    #[test]
    fn only_network_subcommands_get_batch_mode() {
        for s in ["fetch", "ls-remote", "clone", "push", "pull"] {
            assert!(is_network_subcommand(s), "{s}");
        }
        for s in ["rev-parse", "diff", "config", "remote"] {
            assert!(!is_network_subcommand(s), "{s}");
        }
    }

    #[test]
    fn ssh_prompt_failures_are_recognised() {
        assert!(is_ssh_prompt_failure(
            "Host key verification failed.\nfatal: x"
        ));
        assert!(is_ssh_prompt_failure(
            "git@h: Permission denied (publickey)."
        ));
        assert!(!is_ssh_prompt_failure("fatal: repository not found"));
    }

    /// Runs `Repo::fetch` against an `ssh://` origin whose ssh is a fake
    /// script named `name`; returns the fetch error and the fake's args.
    #[cfg(unix)]
    fn fetch_with_fake_ssh(name: &str) -> (Error, String) {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, repo) = init_repo();
        let bin = TempDir::new().expect("tempdir");
        let fake = bin.path().join(name);
        let log = bin.path().join("args.txt");
        std::fs::write(
            &fake,
            format!(
                "#!/bin/sh\necho \"$@\" > '{}'\necho 'Host key verification failed.' >&2\nexit 1\n",
                log.display()
            ),
        )
        .expect("write fake ssh");
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        run(
            repo.path(),
            &["config", "core.sshCommand", fake.to_str().expect("utf8")],
        );
        run(
            repo.path(),
            &["remote", "add", "origin", "ssh://example.invalid/repo"],
        );
        let err = repo.fetch("origin", "main").expect_err("fake ssh exits 1");
        let args = std::fs::read_to_string(&log).unwrap_or_default();
        (err, args)
    }

    // The child inherits the test process's environment, and mutating that
    // would race other tests, so these skip when the developer has
    // `GIT_SSH_COMMAND` set (it would shadow `core.sshCommand`).
    #[cfg(unix)]
    #[test]
    fn fetch_adds_batch_mode_to_core_ssh_command() {
        if std::env::var_os("GIT_SSH_COMMAND").is_some() {
            return;
        }
        let (err, args) = fetch_with_fake_ssh("ssh");
        assert!(args.contains("-o BatchMode=yes"), "args: {args:?}");
        match err {
            Error::Git { stderr, .. } => {
                assert!(stderr.contains("BatchMode=yes"), "stderr: {stderr:?}")
            }
            other => panic!("expected Error::Git, got {other:?}"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn fetch_leaves_non_ssh_wrapper_alone() {
        if std::env::var_os("GIT_SSH_COMMAND").is_some() {
            return;
        }
        let (err, args) = fetch_with_fake_ssh("plink");
        match err {
            Error::Git { stderr, .. } => {
                assert!(stderr.contains("Host key verification failed."));
                assert!(!stderr.contains("BatchMode"), "stderr: {stderr:?}")
            }
            other => panic!("expected Error::Git, got {other:?}"),
        }
        assert!(!args.is_empty(), "the fake wrapper should have run");
        assert!(!args.contains("BatchMode"), "args: {args:?}");
    }

    #[test]
    fn open_on_non_repo_fails_with_not_a_repo() {
        let dir = TempDir::new().expect("tempdir");
        match Repo::open(dir.path()) {
            Err(Error::NotARepo(_)) => {}
            other => panic!("expected NotARepo, got {other:?}"),
        }
    }

    #[test]
    fn open_error_mapping_only_converts_git_errors() {
        let path = PathBuf::from("/tmp/does-not-matter");

        let git_err = Error::Git {
            args: "rev-parse --show-toplevel".to_string(),
            stderr: "fatal: not a git repository".to_string(),
        };
        let mapped = map_open_error_for_test(git_err, &path);
        match mapped {
            Error::NotARepo(p) => assert_eq!(p, path),
            other => panic!("expected NotARepo, got {other:?}"),
        }

        let io_err = Error::Io(std::io::Error::other("no such binary"));
        let mapped = map_open_error_for_test(io_err, &path);
        match mapped {
            Error::Io(_) => {}
            other => panic!("expected Io to propagate unchanged, got {other:?}"),
        }
    }

    /// Mirrors the mapping done inside [`Repo::open`], so the mapping logic
    /// can be tested without needing a subprocess spawn failure.
    fn map_open_error_for_test(e: Error, path: &Path) -> Error {
        match e {
            Error::Git { .. } => Error::NotARepo(path.to_path_buf()),
            other => other,
        }
    }

    #[test]
    fn open_and_path() {
        let (dir, repo) = init_repo();
        // Canonicalize both sides: on macOS `/tmp` is a symlink to `/private/tmp`,
        // and git's `--show-toplevel` resolves it.
        assert_eq!(
            repo.path().canonicalize().unwrap(),
            dir.path().canonicalize().unwrap()
        );
    }

    #[test]
    fn rev_parse_head() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "hello\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");
        assert_eq!(sha.to_string().len(), 40);
    }

    #[test]
    fn rev_parse_peels_annotated_tag_to_commit() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let commit_sha = repo.rev_parse("HEAD").expect("rev-parse HEAD");

        run(dir.path(), &["tag", "-a", "v1.0", "-m", "release"]);
        let tag_sha = repo.rev_parse("v1.0").expect("rev-parse tag");

        assert_eq!(tag_sha, commit_sha);
    }

    #[test]
    fn rev_parse_missing_ref_is_ref_not_found() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "hello\n");
        commit_all(dir.path(), "init");

        match repo.rev_parse("refs/heads/does-not-exist") {
            Err(Error::RefNotFound(rev)) => assert_eq!(rev, "refs/heads/does-not-exist"),
            other => panic!("expected RefNotFound, got {other:?}"),
        }
    }

    #[test]
    fn merge_base_finds_common_ancestor() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "hello\n");
        commit_all(dir.path(), "base");
        let base_sha = repo.rev_parse("HEAD").expect("rev-parse base");

        run(dir.path(), &["branch", "feature"]);
        run(dir.path(), &["checkout", "-q", "feature"]);
        write_file(dir.path(), "b.txt", "feature\n");
        commit_all(dir.path(), "feature commit");
        let feature_sha = repo.rev_parse("HEAD").expect("rev-parse feature");

        run(dir.path(), &["checkout", "-q", "main"]);
        write_file(dir.path(), "c.txt", "main\n");
        commit_all(dir.path(), "main commit");

        let mb = repo
            .merge_base(feature_sha.as_ref(), "main")
            .expect("merge-base");
        assert_eq!(mb, base_sha);
    }

    #[test]
    fn diff_name_status_covers_all_kinds() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "modified.txt", "line one\nline two\n");
        write_file(dir.path(), "deleted.txt", "bye\n");
        write_file(
            dir.path(),
            "old name.txt",
            "renamed content that is long enough to be detected as a rename by git's similarity heuristic\n",
        );
        commit_all(dir.path(), "base");
        let base = repo.rev_parse("HEAD").expect("base sha");

        write_file(dir.path(), "modified.txt", "line one\nline two changed\n");
        std::fs::remove_file(dir.path().join("deleted.txt")).expect("rm");
        run(dir.path(), &["mv", "old name.txt", "new name — 日本語.txt"]);
        write_file(dir.path(), "added.txt", "new file\n");
        commit_all(dir.path(), "head");
        let head = repo.rev_parse("HEAD").expect("head sha");

        let mut changes = repo.diff_name_status(&base, &head).expect("diff");
        changes.sort_by(|a, b| a.path.cmp(&b.path));

        assert_eq!(changes.len(), 4);

        let added = changes.iter().find(|c| c.path == "added.txt").unwrap();
        assert_eq!(added.kind, ChangeKind::Added);

        let modified = changes.iter().find(|c| c.path == "modified.txt").unwrap();
        assert_eq!(modified.kind, ChangeKind::Modified);

        let deleted = changes.iter().find(|c| c.path == "deleted.txt").unwrap();
        assert_eq!(deleted.kind, ChangeKind::Deleted);

        let renamed = changes
            .iter()
            .find(|c| c.path == "new name — 日本語.txt")
            .expect("renamed file present");
        match &renamed.kind {
            ChangeKind::Renamed { from, similarity } => {
                assert_eq!(from, "old name.txt");
                assert!(*similarity > 0);
            }
            other => panic!("expected Renamed, got {other:?}"),
        }
    }

    #[test]
    fn parse_name_status_handles_copy_and_type_change() {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"C100\0src.txt\0copy.txt\0");
        buf.extend_from_slice(b"T\0link.txt\0");
        let changes = parse_name_status(&buf).expect("parse");
        assert_eq!(changes.len(), 2);
        assert_eq!(changes[0].path, "copy.txt");
        assert_eq!(changes[0].kind, ChangeKind::Added);
        assert_eq!(changes[1].path, "link.txt");
        assert_eq!(changes[1].kind, ChangeKind::Modified);
    }

    #[test]
    fn parse_name_status_errors_on_truncated_rename_record() {
        // A rename status with only the "from" field, missing "to".
        let buf = b"R100\0src.txt\0".to_vec();
        assert!(parse_name_status(&buf).is_err());
    }

    #[test]
    fn parse_batch_output_returns_none_for_non_blob() {
        let oid = "0".repeat(40);
        let buf = format!("{oid} tree 0\n\n").into_bytes();
        let results = parse_batch_output(&buf, 1).expect("parse");
        assert_eq!(results, vec![None]);
    }

    #[test]
    fn parse_batch_output_errors_on_truncated_content() {
        let oid = "0".repeat(40);
        let buf = format!("{oid} blob 100\nshort").into_bytes();
        assert!(parse_batch_output(&buf, 1).is_err());
    }

    #[test]
    fn parse_batch_check_output_reports_size_missing_and_non_blob() {
        let oid = "0".repeat(40);
        let buf = format!("{oid} blob 42\n{oid} missing\n{oid} tree 0\n").into_bytes();
        let results = parse_batch_check_output(&buf, 3).expect("parse");
        assert_eq!(results, vec![Some(42), None, None]);
    }

    #[test]
    fn parse_batch_check_output_errors_on_truncated_response() {
        let oid = "0".repeat(40);
        let buf = format!("{oid} blob 42\n").into_bytes();
        assert!(parse_batch_check_output(&buf, 2).is_err());
    }

    #[test]
    fn parse_check_attr_generated_maps_every_info_value() {
        let buf = b"a\0linguist-generated\0set\0b\0linguist-generated\0unset\0\
c\0linguist-generated\0unspecified\0d\0linguist-generated\0false\0\
e\0linguist-generated\0true\0f\0linguist-generated\0yes\0";
        let paths = ["a", "b", "c", "d", "e", "f"];
        assert_eq!(
            parse_check_attr_generated(buf, &paths).expect("parse"),
            vec![
                Some(true),
                Some(false),
                None,
                Some(false),
                Some(true),
                Some(true)
            ]
        );
    }

    #[test]
    fn parse_check_attr_generated_rejects_truncated_or_mismatched_output() {
        let buf = b"a\0linguist-generated\0set\0";
        assert!(parse_check_attr_generated(buf, &["a", "b"]).is_err());
        assert!(parse_check_attr_generated(buf, &["z"]).is_err());
        assert!(parse_check_attr_generated(b"a\0other\0set\0", &["a"]).is_err());
    }

    #[test]
    fn linguist_generated_reads_the_attributes_of_the_given_commit() {
        let (dir, repo) = init_repo();
        write_file(
            dir.path(),
            ".gitattributes",
            "*.pb.rs linguist-generated\nkeep.pb.rs -linguist-generated\nx.rs linguist-generated=false\n",
        );
        commit_all(dir.path(), "attrs");
        let first = repo.rev_parse("HEAD").expect("rev");
        // The working tree changes after the commit must not matter.
        write_file(dir.path(), ".gitattributes", "");
        let paths: Vec<String> = [
            "a.pb.rs",
            "keep.pb.rs",
            "x.rs",
            "plain.rs",
            "we ird\nname.pb.rs",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(
            repo.linguist_generated(&first, &paths).expect("attrs"),
            vec![Some(true), Some(false), Some(false), None, Some(true)]
        );
    }

    #[test]
    fn linguist_generated_skips_git_for_nothing_and_nul_paths() {
        let (_dir, repo) = init_repo();
        // A revision that does not exist would fail if git were started.
        let bogus = Sha::from_str(&"1".repeat(40)).expect("sha");
        assert_eq!(repo.linguist_generated(&bogus, &[]).expect("empty"), vec![]);
        assert_eq!(
            repo.linguist_generated(&bogus, &["a\0b".to_string()])
                .expect("nul"),
            vec![None]
        );
    }

    #[test]
    fn read_blob_present_and_missing() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "hello\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let content = repo.read_blob(&sha, "a.txt").expect("read_blob");
        assert_eq!(content, Some(b"hello\n".to_vec()));

        let missing = repo.read_blob(&sha, "no-such-file.txt").expect("read_blob");
        assert_eq!(missing, None);
    }

    #[test]
    fn read_blob_of_directory_path_is_none() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "sub/a.txt", "hi\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let result = repo.read_blob(&sha, "sub").expect("read_blob");
        assert_eq!(result, None);
    }

    #[test]
    fn read_blobs_batches_several_requests_including_missing() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "aaa\n");
        write_file(dir.path(), "b.txt", "bbb\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let reqs = vec![
            (sha.clone(), "a.txt".to_string()),
            (sha.clone(), "missing.txt".to_string()),
            (sha.clone(), "b.txt".to_string()),
        ];
        let results = repo.read_blobs(&reqs).expect("read_blobs");
        assert_eq!(results.len(), 3);
        assert_eq!(results[0], Some(b"aaa\n".to_vec()));
        assert_eq!(results[1], None);
        assert_eq!(results[2], Some(b"bbb\n".to_vec()));
    }

    #[test]
    fn read_blobs_propagates_git_error_with_stderr() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "hi\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        // Delete the repo out from under the handle so the subprocess itself
        // fails (fatal: cannot change to ...), instead of merely reporting
        // objects as missing.
        drop(dir);

        let reqs = vec![(sha, "a.txt".to_string())];
        match repo.read_blobs(&reqs) {
            Err(Error::Git { stderr, .. }) => assert!(!stderr.is_empty()),
            other => panic!("expected Git error, got {other:?}"),
        }
    }

    /// A path containing `\n`, `\r`, or `\0` must never reach `git` at all
    /// (Issue #108 review m1): sent as-is it would be misparsed as more
    /// than one batch request, letting a path like `secret.txt\n.png`
    /// smuggle a request for `secret.txt` in under a different, attacker
    /// chosen name. `read_blobs` reports it as `None` — same as any other
    /// request `git` itself reports missing — without ever spawning a
    /// process for it, and does so without disturbing the other requests
    /// in the same batch.
    #[test]
    fn read_blobs_rejects_paths_containing_control_line_breaks() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "secret.txt", "top secret\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        for injected in ["secret.txt\n.png", "secret.txt\r.png", "secret.txt\0.png"] {
            let reqs = vec![
                (sha.clone(), injected.to_string()),
                (sha.clone(), "secret.txt".to_string()),
            ];
            let results = repo.read_blobs(&reqs).expect("read_blobs");
            assert_eq!(results.len(), 2);
            assert_eq!(results[0], None, "injected path {injected:?} must be None");
            assert_eq!(
                results[1],
                Some(b"top secret\n".to_vec()),
                "the other request in the same batch must still resolve"
            );
        }
    }

    #[test]
    fn read_blobs_of_only_unsafe_paths_never_spawns_git() {
        // Every request filtered out — must short-circuit to an all-`None`
        // result rather than run `git cat-file --batch` with an empty batch
        // (which would just hang reading stdin).
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "hi\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let reqs = vec![(sha, "a\n.txt".to_string())];
        let results = repo.read_blobs(&reqs).expect("read_blobs");
        assert_eq!(results, vec![None]);
    }

    #[test]
    fn blob_size_present_missing_and_directory() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "hello\n");
        write_file(dir.path(), "sub/b.txt", "hi\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        assert_eq!(repo.blob_size(&sha, "a.txt").expect("blob_size"), Some(6));
        assert_eq!(
            repo.blob_size(&sha, "no-such-file.txt").expect("blob_size"),
            None
        );
        // A directory path is a tree, not a blob.
        assert_eq!(repo.blob_size(&sha, "sub").expect("blob_size"), None);
    }

    #[test]
    fn blob_size_rejects_a_path_containing_a_control_line_break() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "secret.txt", "top secret\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        assert_eq!(
            repo.blob_size(&sha, "secret.txt\n.png").expect("blob_size"),
            None
        );
    }

    #[test]
    fn blob_sizes_batches_several_requests_including_missing() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "aaa\n");
        write_file(dir.path(), "b.txt", "bbbbb\n");
        commit_all(dir.path(), "init");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let reqs = vec![
            (sha.clone(), "a.txt".to_string()),
            (sha.clone(), "missing.txt".to_string()),
            (sha.clone(), "b.txt".to_string()),
        ];
        let results = repo.blob_sizes(&reqs).expect("blob_sizes");
        assert_eq!(results, vec![Some(4), None, Some(6)]);
    }

    #[test]
    fn worktree_lifecycle() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha1 = repo.rev_parse("HEAD").expect("rev-parse v1");

        write_file(dir.path(), "a.txt", "v2\n");
        commit_all(dir.path(), "v2");
        let sha2 = repo.rev_parse("HEAD").expect("rev-parse v2");

        let worktree_dir = TempDir::new().expect("tempdir");
        let wt_path = worktree_dir.path().join("wt");
        repo.worktree_add_detached(&wt_path, &sha1)
            .expect("worktree add");
        assert_eq!(repo.worktree_head(&wt_path).expect("head"), sha1);
        assert_eq!(
            std::fs::read_to_string(wt_path.join("a.txt")).unwrap(),
            "v1\n"
        );

        repo.worktree_checkout_detached(&wt_path, &sha2)
            .expect("checkout");
        assert_eq!(repo.worktree_head(&wt_path).expect("head"), sha2);
        assert_eq!(
            std::fs::read_to_string(wt_path.join("a.txt")).unwrap(),
            "v2\n"
        );

        repo.worktree_remove(&wt_path).expect("remove");
        assert!(!wt_path.exists());
    }

    // -- worktree_changes (docs/design.md §27 "managed の worktree の更新", Issue #459) --

    /// A repository whose HEAD holds `Foo.txt` and `foo.txt` with different
    /// contents (plus an unrelated `other.txt`), and a detached worktree of
    /// it. `None` on a case-sensitive filesystem: the collision (and so
    /// everything these tests are about) cannot happen there.
    fn case_colliding_worktree() -> Option<(TempDir, Repo, TempDir, PathBuf)> {
        let (dir, repo) = init_repo();
        if !is_case_insensitive_fs(dir.path()) {
            return None;
        }
        commit_blobs(
            dir.path(),
            &[
                // The contents differ in length: git decides by size and time stamp whether a
                // checked-out file is changed, and the two names share one file on disk.
                ("Foo.txt", "upper\n"),
                ("foo.txt", "lower-case\n"),
                ("other.txt", "other\n"),
            ],
            "collide",
        );
        let head = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("tempdir");
        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &head)
            .expect("worktree add");
        Some((dir, repo, out, wt))
    }

    #[test]
    fn worktree_changes_ignores_case_collision_lines_right_after_checkout() {
        let Some((_dir, repo, _out, wt)) = case_colliding_worktree() else {
            return; // case-sensitive filesystem: no collision to observe
        };
        let changes = repo.worktree_changes(&wt).expect("changes");
        assert!(!changes.dirty);
        assert_eq!(changes.excused.len(), 1);
        assert_eq!(changes.collision_paths(), ["Foo.txt", "foo.txt"]);
    }

    #[test]
    fn worktree_changes_counts_an_edit_of_a_collision_file() {
        let Some((_dir, repo, _out, wt)) = case_colliding_worktree() else {
            return;
        };
        // One file on disk serves both names: appending matches neither blob.
        let mut text = std::fs::read_to_string(wt.join("foo.txt")).unwrap();
        text.push_str("my edit\n");
        std::fs::write(wt.join("foo.txt"), text).unwrap();
        assert!(repo.worktree_changes(&wt).expect("changes").dirty);
    }

    #[test]
    fn worktree_clear_excused_deletes_nothing_when_a_file_changed_since() {
        let Some((_dir, repo, _out, wt)) = case_colliding_worktree() else {
            return;
        };
        let changes = repo.worktree_changes(&wt).expect("changes");
        assert!(!changes.excused.is_empty());
        let mut text = std::fs::read_to_string(wt.join("foo.txt")).unwrap();
        text.push_str("written after the first look\n");
        std::fs::write(wt.join("foo.txt"), &text).unwrap();

        assert!(!repo.worktree_clear_excused(&wt, &changes).expect("clear"));
        assert_eq!(std::fs::read_to_string(wt.join("foo.txt")).unwrap(), text);
    }

    #[test]
    fn worktree_restore_deleted_case_variants_brings_back_the_twin() {
        let (dir, repo) = init_repo();
        if !is_case_insensitive_fs(dir.path()) {
            return;
        }
        commit_blobs(
            dir.path(),
            &[("Same.txt", "same\n"), ("same.txt", "same\n")],
            "twins",
        );
        let old = repo.rev_parse("HEAD").expect("rev-parse");
        run(dir.path(), &["update-index", "--force-remove", "same.txt"]);
        run(dir.path(), &["commit", "-q", "-m", "delete one"]);
        let new = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("tempdir");
        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &old).expect("worktree add");
        repo.worktree_checkout_detached(&wt, &new)
            .expect("checkout");
        assert!(!wt.join("Same.txt").exists(), "the twin went with it");
        repo.worktree_restore_deleted_case_variants(&wt, &old, &new)
            .expect("restore");
        assert_eq!(
            std::fs::read_to_string(wt.join("Same.txt")).unwrap(),
            "same\n"
        );
    }

    #[test]
    fn case_collision_groups_ignores_symlinks_and_other_modes() {
        let tree = format!("100644 blob {SHA_A}\tFoo\0120000 blob {SHA_B}\tfoo\0");
        assert!(case_collision_groups(tree.as_bytes()).is_empty());
    }

    #[test]
    fn worktree_changes_counts_unrelated_edits_next_to_a_collision() {
        let Some((_dir, repo, _out, wt)) = case_colliding_worktree() else {
            return;
        };
        write_file(&wt, "other.txt", "changed\n");
        let changes = repo.worktree_changes(&wt).expect("changes");
        assert!(changes.dirty);
        assert_eq!(changes.excused.len(), 1);

        run(&wt, &["checkout", "-q", "--", "other.txt"]);
        assert!(!repo.worktree_changes(&wt).expect("changes").dirty);
        write_file(&wt, "scratch.txt", "untracked\n");
        assert!(repo.worktree_changes(&wt).expect("changes").dirty);
    }

    #[test]
    fn worktree_changes_of_an_ordinary_repository() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let head = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("tempdir");
        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &head)
            .expect("worktree add");

        assert_eq!(
            repo.worktree_changes(&wt).expect("changes"),
            WorktreeChanges::plain(false)
        );
        write_file(&wt, "a.txt", "edited\n");
        assert_eq!(
            repo.worktree_changes(&wt).expect("changes"),
            WorktreeChanges::plain(true)
        );
    }

    #[cfg(unix)]
    #[test]
    fn worktree_changes_counts_a_chmod_of_a_collision_file() {
        use std::os::unix::fs::PermissionsExt;
        let Some((_dir, repo, _out, wt)) = case_colliding_worktree() else {
            return;
        };
        std::fs::set_permissions(wt.join("foo.txt"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        // Content still matches a blob, but the mode no longer matches HEAD's.
        assert!(repo.worktree_changes(&wt).expect("changes").dirty);
    }

    #[test]
    fn worktree_changes_counts_a_staged_collision_file() {
        let Some((_dir, repo, _out, wt)) = case_colliding_worktree() else {
            return;
        };
        // `git add foo.txt` cannot stage this (core.ignorecase maps the name
        // to the first index entry), so put another blob into the index.
        let blob = git(&wt, git_args!["rev-parse", "HEAD:other.txt"]).expect("rev-parse");
        run(
            &wt,
            &[
                "update-index",
                "--cacheinfo",
                &format!("100644,{},foo.txt", stdout_text(&blob)),
            ],
        );
        let changes = repo.worktree_changes(&wt).expect("changes");
        // A staged line is `M ` or `MM`, never ` M`: nothing is excused.
        assert_eq!(changes, WorktreeChanges::plain(true));
    }

    #[test]
    fn worktree_restore_missing_brings_back_a_file_the_checkout_took() {
        let Some((_dir, repo, _out, wt)) = case_colliding_worktree() else {
            return;
        };
        let paths = repo
            .worktree_changes(&wt)
            .expect("changes")
            .collision_paths();
        assert_eq!(paths, ["Foo.txt", "foo.txt"]);
        // One file serves both names; deleting it loses both.
        std::fs::remove_file(wt.join("foo.txt")).unwrap();
        repo.worktree_restore_missing(&wt, &paths).expect("restore");
        // The index's content is back (whichever name was written last).
        let text = std::fs::read_to_string(wt.join("Foo.txt")).unwrap();
        assert!(text == "upper\n" || text == "lower-case\n", "got {text:?}");
        let changes = repo.worktree_changes(&wt).expect("changes");
        assert!(!changes.dirty && !changes.excused.is_empty());
    }

    #[test]
    fn worktree_restore_missing_never_overwrites_a_file_that_is_there() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        write_file(dir.path(), "b.txt", "b\n");
        commit_all(dir.path(), "two files");
        let head = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("tempdir");
        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &head)
            .expect("worktree add");

        write_file(&wt, "a.txt", "mine\n");
        std::fs::remove_file(wt.join("b.txt")).unwrap();
        repo.worktree_restore_missing(&wt, &["a.txt".to_string(), "b.txt".to_string()])
            .expect("restore");
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "mine\n");
        assert_eq!(std::fs::read_to_string(wt.join("b.txt")).unwrap(), "b\n");
    }

    #[test]
    fn collision_line_matches_needs_the_other_path_to_be_the_same_file() {
        let dir = TempDir::new().expect("tempdir");
        write_file(dir.path(), "a.txt", "same\n");
        write_file(dir.path(), "b.txt", "same\n");
        // `hash-object --path` needs a repository around the files.
        let wt = dir.path();
        run(wt, &["init", "-q"]);
        let blob = stdout_text(&git(wt, git_args!["hash-object", "a.txt"]).expect("hash"));
        let group = vec![
            GroupEntry {
                path: "a.txt".into(),
                sha: blob.clone(),
                mode: "100644".into(),
            },
            GroupEntry {
                path: "b.txt".into(),
                sha: blob,
                mode: "100644".into(),
            },
        ];
        // Two separate files with equal content: a real change, whatever the
        // filesystem (this is what a case-sensitive one looks like).
        assert!(!collision_line_matches(wt, "a.txt", &group, true));
        // One file under two names (a hard link stands in for case folding).
        std::fs::remove_file(wt.join("b.txt")).unwrap();
        std::fs::hard_link(wt.join("a.txt"), wt.join("b.txt")).unwrap();
        assert!(collision_line_matches(wt, "a.txt", &group, true));
        assert!(collision_line_matches(wt, "b.txt", &group, true));
    }

    #[test]
    fn worktree_changes_excuses_a_collision_across_differently_spelled_directories() {
        let (dir, repo) = init_repo();
        if !is_case_insensitive_fs(dir.path()) {
            return;
        }
        commit_blobs(
            dir.path(),
            &[("Dir/x", "upper\n"), ("dir/x", "lower-case\n")],
            "collide dirs",
        );
        let head = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("tempdir");
        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &head)
            .expect("worktree add");
        let changes = repo.worktree_changes(&wt).expect("changes");
        assert!(!changes.dirty);
        assert_eq!(changes.excused.len(), 1);
    }

    /// `Foo.txt` is executable in HEAD, `foo.txt` is not.
    #[cfg(unix)]
    fn mode_differing_worktree() -> Option<(TempDir, Repo, TempDir, PathBuf)> {
        let (dir, repo) = init_repo();
        if !is_case_insensitive_fs(dir.path()) {
            return None;
        }
        commit_blobs_with_modes(
            dir.path(),
            &[
                ("Foo.txt", "upper\n", "100755"),
                ("foo.txt", "lower-case\n", "100644"),
            ],
            "collide with modes",
        );
        let head = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("tempdir");
        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &head)
            .expect("worktree add");
        Some((dir, repo, out, wt))
    }

    #[cfg(unix)]
    #[test]
    fn worktree_changes_matches_content_and_mode_as_a_pair() {
        use std::os::unix::fs::PermissionsExt;
        let Some((_dir, repo, _out, wt)) = mode_differing_worktree() else {
            return;
        };
        // Whichever name was written last, its own (blob, mode) is on disk.
        let changes = repo.worktree_changes(&wt).expect("changes");
        assert!(!changes.dirty);
        assert_eq!(changes.excused.len(), 1);

        // Flipping the executable bit pairs one blob with the other's mode.
        let path = wt.join("foo.txt");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode ^ 0o111)).unwrap();
        assert!(repo.worktree_changes(&wt).expect("changes").dirty);
    }

    #[test]
    fn parse_status_z_counts_an_unreadable_field_as_an_entry() {
        let entries = parse_status_z(b" M a.txt\0x\0");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].xy, [0, 0]);
    }

    #[test]
    fn parse_status_z_skips_the_original_path_of_a_rename() {
        let out = b" M a.txt\0R  new.txt\0old.txt\0?? sp ace.txt\0 M b.txt\0";
        let entries = parse_status_z(out);
        let got: Vec<(&[u8; 2], &str)> = entries.iter().map(|e| (&e.xy, e.path.as_str())).collect();
        assert_eq!(
            got,
            vec![
                (b" M", "a.txt"),
                (b"R ", "new.txt"),
                (b"??", "sp ace.txt"),
                (b" M", "b.txt")
            ]
        );
        assert!(parse_status_z(b"").is_empty());
    }

    #[test]
    fn case_collision_groups_keeps_only_blob_paths_equal_when_lowercased() {
        let tree = format!(
            "100644 blob {SHA_A}\tFoo.txt\0100644 blob {SHA_B}\tfoo.txt\0100644 blob {SHA_A}\tbar.txt\x00160000 commit {SHA_A}\tSub\0160000 commit {SHA_B}\tsub\0"
        );
        let groups = case_collision_groups(tree.as_bytes());
        assert_eq!(groups.len(), 1);
        let got: Vec<(&str, &str, &str)> = groups["foo.txt"]
            .iter()
            .map(|g| (g.path.as_str(), g.sha.as_str(), g.mode.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![("Foo.txt", SHA_A, "100644"), ("foo.txt", SHA_B, "100644")]
        );
    }

    // -- no hooks in worktrees serpiff creates or moves (docs/design.md §1 "worktree") --

    /// `.husky/post-checkout` in `dir` (to be committed): touches `marker`.
    #[cfg(unix)]
    fn write_husky_hook(dir: &Path, marker: &Path) {
        use std::os::unix::fs::PermissionsExt;
        write_file(
            dir,
            ".husky/post-checkout",
            &format!("#!/bin/sh\ntouch '{}'\n", marker.display()),
        );
        std::fs::set_permissions(
            dir.join(".husky/post-checkout"),
            std::fs::Permissions::from_mode(0o755),
        )
        .expect("chmod");
    }

    /// A repo whose `core.hooksPath` is the relative `.husky`, with a first
    /// commit without hooks and a second one (the "pull request") that
    /// carries `.husky/post-checkout`.
    #[cfg(unix)]
    fn repo_with_hook_in_second_commit(marker: &Path) -> (TempDir, Repo, Sha, Sha) {
        let (dir, repo) = init_repo();
        run(dir.path(), &["config", "core.hooksPath", ".husky"]);
        write_file(dir.path(), "a.txt", "one\n");
        commit_all(dir.path(), "one");
        let first = repo.rev_parse("HEAD").expect("first");
        write_husky_hook(dir.path(), marker);
        commit_all(dir.path(), "two (with a hook)");
        let second = repo.rev_parse("HEAD").expect("second");
        (dir, repo, first, second)
    }

    #[cfg(unix)]
    #[test]
    fn worktree_add_detached_runs_no_hook() {
        let (dir, repo) = init_repo();
        let marker = dir.path().join("hook-ran");
        run(dir.path(), &["config", "core.hooksPath", ".husky"]);
        write_file(dir.path(), "a.txt", "one\n");
        write_husky_hook(dir.path(), &marker);
        commit_all(dir.path(), "one");
        let sha = repo.rev_parse("HEAD").expect("sha");
        let out = TempDir::new().expect("out");

        // Control: plain git runs the hook, so the assertion below means
        // something.
        run(
            dir.path(),
            &[
                "worktree",
                "add",
                "--detach",
                out.path().join("plain").to_str().unwrap(),
                sha.as_ref(),
            ],
        );
        assert!(marker.exists(), "the control must run the hook");
        std::fs::remove_file(&marker).expect("reset marker");

        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &sha).expect("add");
        assert!(wt.join("a.txt").exists());
        assert!(!marker.exists(), "post-checkout must not run");
        assert!(!out.path().join(".serpiff-no-hooks").exists());
    }

    #[cfg(unix)]
    #[test]
    fn worktree_add_new_branch_runs_no_hook_and_sets_no_upstream() {
        let (dir, repo) = init_repo();
        let marker = dir.path().join("hook-ran");
        run(dir.path(), &["config", "core.hooksPath", ".husky"]);
        write_file(dir.path(), "a.txt", "one\n");
        write_husky_hook(dir.path(), &marker);
        commit_all(dir.path(), "one");
        // `origin/main` to start from, as in a real clone.
        run(
            dir.path(),
            &["update-ref", "refs/remotes/origin/main", "HEAD"],
        );
        run(dir.path(), &["config", "remote.origin.url", "/nonexistent"]);
        run(
            dir.path(),
            &[
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        );
        let out = TempDir::new().expect("out");

        let wt = out.path().join("wt");
        repo.worktree_add_new_branch(&wt, "topic", "origin/main")
            .expect("add");
        assert!(wt.join("a.txt").exists());
        assert!(!marker.exists(), "post-checkout must not run");
        assert_eq!(
            repo.branch_sha("topic").unwrap(),
            repo.rev_parse("HEAD").unwrap()
        );
        // `--no-track`: starting from a remote branch must not set an upstream.
        let upstream = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["config", "--get", "branch.topic.remote"])
            .output()
            .expect("git config");
        assert!(upstream.stdout.is_empty(), "no upstream expected");
        // The branch exists already: git refuses, nothing is overwritten.
        let other = out.path().join("other");
        assert!(
            repo.worktree_add_new_branch(&other, "topic", "origin/main")
                .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn worktree_add_existing_and_tracking_branch_run_no_hook() {
        let (dir, repo) = init_repo();
        let marker = dir.path().join("hook-ran");
        run(dir.path(), &["config", "core.hooksPath", ".husky"]);
        write_file(dir.path(), "a.txt", "one\n");
        write_husky_hook(dir.path(), &marker);
        commit_all(dir.path(), "one");
        run(dir.path(), &["branch", "existing"]);
        run(
            dir.path(),
            &["update-ref", "refs/remotes/origin/remote-only", "HEAD"],
        );
        run(dir.path(), &["config", "remote.origin.url", "/nonexistent"]);
        run(
            dir.path(),
            &[
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        );
        let out = TempDir::new().expect("out");

        let wt = out.path().join("existing");
        repo.worktree_add_existing_branch(&wt, "existing")
            .expect("add");
        assert!(wt.join("a.txt").exists());
        assert!(
            repo.worktree_add_existing_branch(&out.path().join("again"), "existing")
                .is_err(),
            "checked out elsewhere"
        );

        assert!(repo.origin_branch_exists("remote-only"));
        assert!(!repo.origin_branch_exists("existing"));
        // A tag of the short name must not be taken for the start point.
        run(dir.path(), &["tag", "origin/remote-only", "existing"]);
        let wt = out.path().join("tracking");
        repo.worktree_add_tracking_branch(&wt, "remote-only", "refs/remotes/origin/remote-only")
            .expect("add");
        assert!(!marker.exists(), "post-checkout must not run");
        let upstream = repo
            .git(git_args![
                "rev-parse",
                "--symbolic-full-name",
                "remote-only@{upstream}"
            ])
            .map(|o| stdout_text(&o))
            .unwrap_or_default();
        assert_eq!(upstream, "refs/remotes/origin/remote-only");
        assert_eq!(
            stdout_text(
                &repo
                    .git(git_args!["config", "branch.remote-only.merge"])
                    .unwrap()
            ),
            "refs/heads/remote-only"
        );
        repo.remove_branch_config("remote-only").unwrap();
        assert!(
            repo.git(git_args!["config", "--get", "branch.remote-only.remote"])
                .is_err()
        );
        repo.remove_branch_config("remote-only").unwrap();
    }

    #[test]
    fn branch_name_validation_and_pushed_check() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "one\n");
        commit_all(dir.path(), "one");
        assert!(repo.is_valid_branch_name("noi/fix-login"));
        assert!(!repo.is_valid_branch_name(""));
        assert!(!repo.is_valid_branch_name("-x"));
        assert!(!repo.is_valid_branch_name("a b"));
        assert!(!repo.is_valid_branch_name("a..b"));
        assert!(!repo.is_valid_branch_name("@{-1}"));
        assert!(!repo.is_valid_branch_name("x.lock"));

        run(dir.path(), &["branch", "topic"]);
        run(
            dir.path(),
            &["update-ref", "refs/remotes/origin/main", "HEAD"],
        );
        // At the base: pushed.
        assert!(repo.branch_is_pushed("topic", "origin/main"));
        // A commit past both the base and any origin/topic: not pushed.
        run(dir.path(), &["checkout", "-q", "topic"]);
        write_file(dir.path(), "b.txt", "two\n");
        commit_all(dir.path(), "two");
        assert!(!repo.branch_is_pushed("topic", "origin/main"));
        // origin/topic at the tip: pushed.
        run(
            dir.path(),
            &["update-ref", "refs/remotes/origin/topic", "HEAD"],
        );
        assert!(repo.branch_is_pushed("topic", "origin/main"));
        // A branch that is gone has nothing to lose.
        assert!(repo.branch_is_pushed("missing", "origin/main"));
    }

    #[cfg(unix)]
    #[test]
    fn worktree_checkout_detached_runs_no_hook() {
        let marker_dir = TempDir::new().expect("marker dir");
        let marker = marker_dir.path().join("hook-ran");
        let (_dir, repo, first, second) = repo_with_hook_in_second_commit(&marker);
        let out = TempDir::new().expect("out");

        // Control: plain git checkout of the commit that carries the hook.
        let plain = out.path().join("plain");
        repo.worktree_add_detached(&plain, &first).expect("add");
        run(&plain, &["checkout", "-q", "--detach", second.as_ref()]);
        assert!(marker.exists(), "the control must run the hook");
        std::fs::remove_file(&marker).expect("reset marker");

        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &first).expect("add");
        repo.worktree_checkout_detached(&wt, &second)
            .expect("checkout");
        assert_eq!(repo.worktree_head(&wt).expect("head"), second);
        assert!(wt.join(".husky/post-checkout").exists());
        assert!(!marker.exists(), "post-checkout must not run");
        assert!(!out.path().join(".serpiff-no-hooks").exists());
    }

    #[cfg(unix)]
    #[test]
    fn worktree_checkout_detached_force_runs_no_hook() {
        let marker_dir = TempDir::new().expect("marker dir");
        let marker = marker_dir.path().join("hook-ran");
        let (_dir, repo, first, second) = repo_with_hook_in_second_commit(&marker);
        let out = TempDir::new().expect("out");

        let plain = out.path().join("plain");
        repo.worktree_add_detached(&plain, &first).expect("add");
        run(
            &plain,
            &["checkout", "-q", "-f", "--detach", second.as_ref()],
        );
        assert!(marker.exists(), "the control must run the hook");
        std::fs::remove_file(&marker).expect("reset marker");

        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &first).expect("add");
        repo.worktree_checkout_detached_force(&wt, &second)
            .expect("checkout");
        assert_eq!(repo.worktree_head(&wt).expect("head"), second);
        assert!(!marker.exists(), "post-checkout must not run");
        assert!(!out.path().join(".serpiff-no-hooks").exists());
    }

    #[test]
    fn worktree_clean_all_removes_ignored_and_untracked_files_and_keeps_tracked_ones() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), ".gitignore", "node_modules/\n.env\n");
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("out");
        let wt = out.path().join("wt");
        repo.worktree_add_detached(&wt, &sha).expect("add");
        write_file(&wt, "node_modules/x/index.js", "1\n");
        write_file(&wt, ".env", "SECRET=1\n");
        write_file(&wt, "untracked.txt", "u\n");
        write_file(&wt, "a.txt", "changed\n");

        repo.worktree_clean_all(&wt).expect("clean");

        assert!(!wt.join("node_modules").exists());
        assert!(!wt.join(".env").exists());
        assert!(!wt.join("untracked.txt").exists());
        // Tracked files are `checkout`'s business, not `clean`'s.
        assert_eq!(
            std::fs::read_to_string(wt.join("a.txt")).expect("read"),
            "changed\n"
        );
    }

    #[test]
    fn worktree_clean_all_refuses_a_directory_without_its_own_git_entry() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sub = dir.path().join("sub");
        std::fs::create_dir(&sub).expect("mkdir");
        write_file(&sub, "keep.txt", "k\n");

        assert!(repo.worktree_clean_all(&sub).is_err());
        assert!(sub.join("keep.txt").exists());
        assert!(matches!(
            repo.worktree_clean_all(Path::new("relative")),
            Err(Error::RelativeWorktreePath(_))
        ));
    }

    #[test]
    fn worktree_move_moves_the_checkout_and_its_registration() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");
        let out = TempDir::new().expect("out");
        let from = out.path().join("from");
        let to = out.path().join("to");
        repo.worktree_add_detached(&from, &sha).expect("add");

        repo.worktree_move(&from, &to).expect("move");

        assert!(!from.exists());
        assert_eq!(repo.worktree_head(&to).expect("head"), sha);
        let registered = repo.worktree_registrations_strict().expect("list");
        assert!(registered.iter().any(|(_, d)| d.ends_with("to")));
    }

    #[test]
    fn an_empty_directory_is_refused_instead_of_running_in_the_process_directory() {
        assert!(matches!(
            Repo::open(""),
            Err(Error::RelativeWorktreePath(_))
        ));
        assert!(matches!(
            git(Path::new(""), git_args!["status"]),
            Err(Error::RelativeWorktreePath(_))
        ));
    }

    #[test]
    fn worktree_operations_reject_relative_paths() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let relative = Path::new("relative/dest");
        assert!(matches!(
            repo.worktree_add_detached(relative, &sha),
            Err(Error::RelativeWorktreePath(_))
        ));
        assert!(matches!(
            repo.worktree_checkout_detached(relative, &sha),
            Err(Error::RelativeWorktreePath(_))
        ));
        assert!(matches!(
            repo.worktree_remove(relative),
            Err(Error::RelativeWorktreePath(_))
        ));
    }

    #[test]
    fn ls_tree_lists_every_blob_path_at_a_revision() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        write_file(dir.path(), "sub/b.txt", "b\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let mut paths = repo.ls_tree(&sha).expect("ls-tree");
        paths.sort();
        assert_eq!(paths, vec!["a.txt".to_string(), "sub/b.txt".to_string()]);
    }

    #[test]
    fn ls_tree_dirs_lists_only_the_immediate_entries_of_the_requested_directories() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        write_file(dir.path(), "sub/b.txt", "b\n");
        write_file(dir.path(), "sub/nested/c.txt", "c\n");
        write_file(dir.path(), "other/d.txt", "d\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let mut paths = repo
            .ls_tree_dirs(&sha, &["sub".to_string()])
            .expect("ls-tree-dirs");
        paths.sort();
        // "sub/nested/c.txt" is NOT listed — non-recursive, only "sub"'s own
        // immediate children ("sub/b.txt", "sub/nested" the directory
        // itself) — and "other/d.txt"/"a.txt" are excluded entirely (a
        // different directory / the root, neither requested).
        assert_eq!(
            paths,
            vec!["sub/b.txt".to_string(), "sub/nested".to_string()]
        );
    }

    #[test]
    fn ls_tree_dirs_resolves_the_root_via_a_dot_pathspec() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        write_file(dir.path(), "sub/b.txt", "b\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let mut paths = repo
            .ls_tree_dirs(&sha, &[String::new()])
            .expect("ls-tree-dirs");
        paths.sort();
        assert_eq!(paths, vec!["a.txt".to_string(), "sub".to_string()]);
    }

    #[test]
    fn ls_tree_dirs_batches_several_directories_into_one_call() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "sub/b.txt", "b\n");
        write_file(dir.path(), "other/d.txt", "d\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let mut paths = repo
            .ls_tree_dirs(&sha, &["sub".to_string(), "other".to_string()])
            .expect("ls-tree-dirs");
        paths.sort();
        assert_eq!(
            paths,
            vec!["other/d.txt".to_string(), "sub/b.txt".to_string()]
        );
    }

    #[test]
    fn ls_tree_dirs_is_empty_without_running_git_when_dirs_is_empty() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        assert_eq!(
            repo.ls_tree_dirs(&sha, &[]).expect("ls-tree-dirs"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn ls_tree_dirs_tolerates_a_directory_that_does_not_exist_at_this_revision() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        assert_eq!(
            repo.ls_tree_dirs(&sha, &["nope".to_string()])
                .expect("ls-tree-dirs"),
            Vec::<String>::new()
        );
    }

    // -- review fix b1 (--literal-pathspecs) --------------------------------

    // A file name starting with `:` cannot exist on Windows.
    #[cfg(unix)]
    #[test]
    fn ls_tree_dirs_treats_a_colon_prefixed_directory_literally_not_as_pathspec_magic() {
        let (dir, repo) = init_repo();
        // A REAL directory that happens to start with `:` — without
        // `--literal-pathspecs`, git would silently strip the leading `:`
        // and treat this pathspec as plain `foo/`, matching THIS directory
        // by accident even though that's not what was asked for. With it,
        // `:foo/` must resolve to the directory actually named `:foo`.
        write_file(dir.path(), ":foo/bar.txt", "bar\n");
        write_file(dir.path(), "foo/baz.txt", "baz\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let paths = repo
            .ls_tree_dirs(&sha, &[":foo".to_string()])
            .expect("ls-tree-dirs");
        assert_eq!(paths, vec![":foo/bar.txt".to_string()]);
    }

    #[test]
    fn ls_tree_dirs_does_not_reject_a_directory_that_looks_like_pathspec_magic() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        // Without `--literal-pathspecs`, git rejects this outright with
        // "pathspec magic not supported by this command: 'glob'" — a
        // directory name derived from an arbitrary tree path should never
        // be able to make this whole call fail just by looking like magic
        // syntax. With the flag, it's just an ordinary (nonexistent)
        // directory name: no match, no error.
        assert_eq!(
            repo.ls_tree_dirs(&sha, &[":(glob)q".to_string()])
                .expect("ls-tree-dirs"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn ls_tree_dirs_still_resolves_the_root_via_a_dot_pathspec_with_literal_pathspecs() {
        // Same scenario as `ls_tree_dirs_resolves_the_root_via_a_dot_pathspec`
        // above, re-asserted here as the regression test for b1 specifically
        // — `--literal-pathspecs` only turns off MAGIC parsing, not path
        // resolution, so `.` must still mean "the repository root".
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "a\n");
        write_file(dir.path(), "sub/b.txt", "b\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let mut paths = repo
            .ls_tree_dirs(&sha, &[String::new()])
            .expect("ls-tree-dirs");
        paths.sort();
        assert_eq!(paths, vec!["a.txt".to_string(), "sub".to_string()]);
    }

    // -- review fix b2 (argv byte-length chunking) --------------------------

    #[test]
    fn chunk_by_byte_len_keeps_a_group_under_the_byte_budget() {
        let items = vec!["aa".to_string(), "bb".to_string(), "cc".to_string()];
        let groups = chunk_by_byte_len(&items, 4);
        assert_eq!(groups, vec![vec!["aa", "bb"], vec!["cc"]]);
    }

    #[test]
    fn chunk_by_byte_len_never_splits_a_single_oversized_item() {
        let items = vec![
            "a".to_string(),
            "much-too-long-for-the-budget".to_string(),
            "b".to_string(),
        ];
        let groups = chunk_by_byte_len(&items, 4);
        assert_eq!(
            groups,
            vec![vec!["a"], vec!["much-too-long-for-the-budget"], vec!["b"]]
        );
    }

    #[test]
    fn chunk_by_byte_len_is_empty_for_an_empty_input() {
        let items: Vec<String> = Vec::new();
        assert_eq!(chunk_by_byte_len(&items, 4), Vec::<Vec<&str>>::new());
    }

    #[test]
    fn ls_tree_dirs_batches_hundreds_of_directories_across_several_git_calls() {
        let (dir, repo) = init_repo();
        // Each directory name is long enough that a few hundred of them
        // comfortably exceed one `LS_TREE_DIRS_MAX_ARGS_BYTES`-sized chunk,
        // exercising the actual multi-call path end to end (not just
        // `chunk_by_byte_len` in isolation).
        let mut expected: Vec<String> = Vec::new();
        for i in 0..400 {
            let path = format!("dir-{i:04}-with-a-somewhat-long-name-for-the-test/f.txt");
            write_file(dir.path(), &path, "x\n");
            expected.push(path);
        }
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let dirs: Vec<String> = (0..400)
            .map(|i| format!("dir-{i:04}-with-a-somewhat-long-name-for-the-test"))
            .collect();
        let mut paths = repo.ls_tree_dirs(&sha, &dirs).expect("ls-tree-dirs");
        paths.sort();
        expected.sort();
        assert_eq!(paths, expected);
    }

    #[test]
    fn remove_worktree_registration_removes_only_the_exact_match() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let worktree_dir = TempDir::new().expect("tempdir");
        // Canonicalized up front (same reason `crate::storybook::run_build`
        // itself canonicalizes before creating a worktree — its own doc:
        // a `TempDir`/`TMPDIR`-derived path is commonly a symlink on
        // macOS, and `git worktree add` records whatever path it's given
        // verbatim) — `wt1` won't exist on disk any more by the time it's
        // passed to `remove_worktree_registration` below, so it has to be
        // canonical BEFORE that, while the parent directory still is.
        let worktree_root =
            crate::storybook::canonicalize_for_worktree_compare(worktree_dir.path());
        let wt1 = worktree_root.join("wt1");
        let wt2 = worktree_root.join("wt2");
        repo.worktree_add_detached(&wt1, &sha).expect("add wt1");
        repo.worktree_add_detached(&wt2, &sha).expect("add wt2");

        // Simulate a process that died mid-build: the directory is removed
        // by hand (not via `worktree_remove`), leaving `git worktree list`
        // still reporting it.
        std::fs::remove_dir_all(&wt1).expect("remove dir");
        let listing_before = repo.git(git_args!["worktree", "list"]).expect("list");
        assert!(String::from_utf8_lossy(&listing_before).contains("wt1"));
        assert!(String::from_utf8_lossy(&listing_before).contains("wt2"));

        repo.remove_worktree_registration(&wt1)
            .expect("remove registration");

        let listing_after = repo.git(git_args!["worktree", "list"]).expect("list");
        let listing_after = String::from_utf8_lossy(&listing_after);
        assert!(!listing_after.contains("wt1"));
        // The unrelated worktree (still present, still fully valid) is
        // left completely untouched — the whole point of this being a
        // targeted removal rather than `git worktree prune` (review "m7").
        assert!(listing_after.contains("wt2"));
        assert!(wt2.exists());
    }

    #[test]
    fn strict_registrations_resolve_a_relative_gitdir_and_fail_on_an_unreadable_one() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");
        let wt = dir.path().join("wt-inside");
        repo.worktree_add_detached(&wt, &sha).expect("add");

        assert!(repo.worktree_registrations_strict().expect("strict").len() == 1);
        let (admin, _) = repo
            .worktree_registrations_strict()
            .expect("strict")
            .remove(0);
        std::fs::write(admin.join("gitdir"), "../../../wt-inside/.git\n").expect("rewrite");
        let regs = repo.worktree_registrations_strict().expect("strict");
        assert_eq!(regs.len(), 1);
        assert_eq!(
            regs[0].1.canonicalize().expect("canonicalize"),
            wt.canonicalize().expect("canonicalize")
        );

        // A worktree outside the clone: the relative path climbs out of it.
        let outside = TempDir::new().expect("tempdir");
        let far = outside.path().join("far-wt");
        repo.worktree_add_detached(&far, &sha).expect("add outside");
        let far_admin = repo
            .worktree_registrations_strict()
            .expect("strict")
            .into_iter()
            .map(|(a, _)| a)
            .find(|a| *a != admin)
            .expect("second admin dir");
        let admin_real = far_admin.canonicalize().expect("canonicalize");
        let far_real = far.canonicalize().expect("canonicalize");
        // Climb from `admin_real` up to the shared ancestor and back down to
        // `far_real/.git`, component by component — not by climbing to `/`
        // and splicing `far_real`'s own display string back in: on Windows
        // that string starts with a drive letter (`C:\...`), and a drive
        // letter is only ever a path PREFIX, never a path component you can
        // embed in the middle of a relative path (confirmed empirically:
        // doing so earlier silently dropped the root separator — "C:Users\\..."
        // instead of "C:\\Users\\...").
        let gitdir_path = relative_path_for_test(&admin_real, &far_real.join(".git"));
        std::fs::write(
            far_admin.join("gitdir"),
            format!("{}\n", gitdir_path.display()),
        )
        .expect("rewrite far");
        let regs = repo.worktree_registrations_strict().expect("strict");
        assert!(
            regs.iter()
                .any(|(_, d)| d.canonicalize().ok() == Some(far_real.clone())),
            "{regs:?}"
        );

        // An empty gitdir is unusable.
        std::fs::write(far_admin.join("gitdir"), "\n").expect("empty");
        assert!(repo.worktree_registrations_strict().is_err());
        std::fs::write(
            far_admin.join("gitdir"),
            format!("{}/.git\n", far_real.display()),
        )
        .expect("restore");

        std::fs::remove_file(admin.join("gitdir")).expect("rm gitdir");
        assert!(repo.worktree_registrations_strict().is_err());
        // The lenient version skips it (only the far worktree is left).
        assert_eq!(repo.worktree_registrations().expect("lenient").len(), 1);
    }

    #[test]
    fn remove_worktree_registrations_under_only_touches_matching_worktrees() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let tmp_root_dir = TempDir::new().expect("tempdir");
        // Canonicalized up front — see the previous test's own comment for
        // why.
        let tmp_root = crate::storybook::canonicalize_for_worktree_compare(tmp_root_dir.path());
        let under_tmp = tmp_root.join("wt-under-tmp");
        repo.worktree_add_detached(&under_tmp, &sha)
            .expect("add under tmp");

        let elsewhere = TempDir::new().expect("tempdir");
        let outside_tmp = crate::storybook::canonicalize_for_worktree_compare(elsewhere.path())
            .join("wt-outside-tmp");
        repo.worktree_add_detached(&outside_tmp, &sha)
            .expect("add outside tmp");

        std::fs::remove_dir_all(&under_tmp).expect("remove dir");
        std::fs::remove_dir_all(&outside_tmp).expect("remove dir");

        repo.remove_worktree_registrations_under(&tmp_root)
            .expect("remove registrations under tmp_root");

        let listing = repo.git(git_args!["worktree", "list"]).expect("list");
        let listing = String::from_utf8_lossy(&listing);
        assert!(!listing.contains("wt-under-tmp"));
        // A missing directory OUTSIDE `tmp_root` (this test's stand-in for
        // an unmounted external worktree) must survive — the exact §1
        // hazard a blanket `git worktree prune` would not have avoided
        // (review "m7").
        assert!(listing.contains("wt-outside-tmp"));
    }

    #[test]
    fn branch_sha_resolves_local_branch() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        run(dir.path(), &["branch", "topic"]);
        let expected = repo.rev_parse("topic").expect("rev-parse topic");
        let actual = repo.branch_sha("topic").expect("branch_sha");
        assert_eq!(actual, expected);
    }

    #[test]
    fn git_common_dir_of_a_plain_repo_is_its_own_dot_git() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");

        let common = repo.git_common_dir().expect("git_common_dir");
        assert!(common.is_absolute());
        assert_eq!(
            common.canonicalize().unwrap(),
            dir.path().join(".git").canonicalize().unwrap()
        );
    }

    #[test]
    fn git_common_dir_of_a_worktree_is_the_shared_original_dot_git() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let worktree_dir = TempDir::new().expect("tempdir");
        let wt_path = worktree_dir.path().join("wt");
        repo.worktree_add_detached(&wt_path, &sha)
            .expect("worktree add");

        // Opening a `Repo` AT the worktree itself (not the original clone) —
        // its `git_common_dir` must still resolve to the ORIGINAL repo's
        // `.git`, shared across every worktree, not something under the
        // worktree's own (file, not directory) `.git`.
        let wt_repo = Repo::open(&wt_path).expect("open worktree");
        let common = wt_repo.git_common_dir().expect("git_common_dir");
        assert_eq!(
            common.canonicalize().unwrap(),
            dir.path().join(".git").canonicalize().unwrap()
        );

        repo.worktree_remove(&wt_path).expect("cleanup worktree");
    }

    #[test]
    fn branch_sha_missing_branch_is_ref_not_found() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");

        match repo.branch_sha("does-not-exist") {
            Err(Error::RefNotFound(_)) => {}
            other => panic!("expected RefNotFound, got {other:?}"),
        }
    }

    #[test]
    fn sha_rejects_non_hex_lowercase_letters() {
        // All of 'a'..='z' pass `is_ascii_lowercase()`, but only 'a'..='f'
        // are valid hex digits.
        let s = "g".repeat(40);
        assert!(Sha::new(s).is_err());
    }

    #[test]
    fn sha_normalizes_uppercase_hex() {
        let upper = "AB01".repeat(10); // 40 chars, valid hex
        let sha = Sha::new(upper).expect("valid hex once lowercased");
        assert_eq!(sha.to_string(), "ab01".repeat(10));
    }

    #[test]
    fn stdout_text_strips_only_trailing_newline() {
        assert_eq!(stdout_text(b" hello world \n"), " hello world ");
        assert_eq!(stdout_text(b"no newline"), "no newline");
    }

    #[test]
    fn parse_github_remote_all_forms() {
        let https = parse_github_remote("https://github.com/o/r.git").unwrap();
        assert_eq!(https.owner, "o");
        assert_eq!(https.name, "r");

        let https_no_git = parse_github_remote("https://github.com/o/r").unwrap();
        assert_eq!(https_no_git.owner, "o");
        assert_eq!(https_no_git.name, "r");

        let ssh_scp = parse_github_remote("git@github.com:o/r.git").unwrap();
        assert_eq!(ssh_scp.owner, "o");
        assert_eq!(ssh_scp.name, "r");

        let ssh_url = parse_github_remote("ssh://git@github.com/o/r.git").unwrap();
        assert_eq!(ssh_url.owner, "o");
        assert_eq!(ssh_url.name, "r");

        assert!(parse_github_remote("https://gitlab.com/o/r.git").is_none());
    }

    #[test]
    fn parse_github_remote_trailing_slash_and_case_insensitive_host() {
        let trailing_slash = parse_github_remote("https://github.com/o/r/").unwrap();
        assert_eq!(trailing_slash.owner, "o");
        assert_eq!(trailing_slash.name, "r");

        let upper_host = parse_github_remote("HTTPS://GitHub.com/o/r").unwrap();
        assert_eq!(upper_host.owner, "o");
        assert_eq!(upper_host.name, "r");
    }

    #[test]
    fn ssh_host_and_path_forms() {
        assert_eq!(
            ssh_host_and_path("git@alias:o/r.git"),
            Some(("alias", "o/r.git"))
        );
        assert_eq!(ssh_host_and_path("alias:o/r"), Some(("alias", "o/r")));
        assert_eq!(
            ssh_host_and_path("git@gh.work:o/r"),
            Some(("gh.work", "o/r"))
        );
        assert_eq!(
            ssh_host_and_path("git@my_host:o/r"),
            Some(("my_host", "o/r"))
        );
        assert_eq!(
            ssh_host_and_path("ssh://git@alias/o/r.git"),
            Some(("alias", "o/r.git"))
        );
        assert_eq!(
            ssh_host_and_path("ssh://git@alias:2222/o/r.git"),
            Some(("alias", "o/r.git"))
        );
        assert_eq!(
            ssh_host_and_path("SSH://alias:22/o/r"),
            Some(("alias", "o/r"))
        );
        for none in [
            "https://alias/o/r.git",
            "file:///tmp/r",
            "/path/to/repo",
            "./x:y",
            "../repo",
            "C:\\Users\\r",
            "C:foo",
            "c:/foo",
            "-oProxyCommand=x:o/r",
            "git@-bad:o/r",
            "ssh://-bad/o/r",
            "ssh://git@alias:x/o/r",
            "ssh://[::1]/o/r",
            "git@[::1]:o/r",
            "ssh://alias",
            ":o/r",
            "git@:o/r",
            "a b:o/r",
            "a;b:o/r",
            "a$(x):o/r",
            "a'b:o/r",
            "a\u{7}b:o/r",
            "plain",
        ] {
            assert_eq!(ssh_host_and_path(none), None, "{none}");
        }
    }

    #[test]
    fn parse_ssh_g_hostname_line() {
        let out = "user git\nhostname github.com\nport 22\n";
        assert_eq!(parse_ssh_g_hostname(out), Some("github.com"));
        assert_eq!(parse_ssh_g_hostname("port 22\nhostnamex a\n"), None);
        assert_eq!(parse_ssh_g_hostname("hostname\n"), None);
    }

    #[test]
    fn resolve_skips_lookup_when_parse_succeeds_or_not_ssh() {
        let never = |_: &str| -> Option<String> { panic!("ssh must not run") };
        assert!(resolve_github_remote_with("git@github.com:o/r.git", never).is_some());
        assert!(resolve_github_remote_with("https://example.com/o/r", never).is_none());
        assert!(resolve_github_remote_with("/tmp/x", never).is_none());
        assert!(resolve_github_remote_with("C:foo", never).is_none());
    }

    #[test]
    fn resolve_with_lookup_results() {
        let gh = |_: &str| Some("GitHub.com".to_string());
        let r = resolve_github_remote_with("git@alias:o/r.git", gh).unwrap();
        assert_eq!((r.owner.as_str(), r.name.as_str()), ("o", "r"));
        let ssh_gh = |_: &str| Some("ssh.github.com".to_string());
        assert!(resolve_github_remote_with("ssh://git@alias:443/o/r/", ssh_gh).is_some());
        assert!(resolve_github_remote_with("git@alias:o/r/x", gh).is_none());
        assert!(resolve_github_remote_with("git@alias:o", gh).is_none());
        let other = |_: &str| Some("gitlab.com".to_string());
        assert!(resolve_github_remote_with("git@alias:o/r.git", other).is_none());
        assert!(resolve_github_remote_with("git@alias:o/r.git", |_| None).is_none());
    }

    #[test]
    fn ssh_hostname_with_real_ssh() {
        if command("ssh").arg("-V").output().is_err() {
            return;
        }
        let dir = tempfile::TempDir::new().unwrap();
        let config = dir.path().join("config");
        std::fs::write(
            &config,
            "Host github-alias\n  HostName github.com\nHost ssh-alias\n  HostName ssh.github.com\nHost other-alias\n  HostName gitlab.com\n",
        )
        .unwrap();
        let lookup = |host: &str| ssh_hostname(host, Some(&config));
        let r = resolve_github_remote_with("git@github-alias:o/r.git", lookup).unwrap();
        assert_eq!((r.owner.as_str(), r.name.as_str()), ("o", "r"));
        assert!(resolve_github_remote_with("ssh://git@github-alias:22/o/r.git", lookup).is_some());
        assert!(resolve_github_remote_with("git@ssh-alias:o/r.git", lookup).is_some());
        assert!(resolve_github_remote_with("git@other-alias:o/r.git", lookup).is_none());
        assert!(resolve_github_remote_with("git@unknown-host:o/r.git", lookup).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn run_with_timeout_kills_a_slow_child() {
        let start = std::time::Instant::now();
        let out = run_with_timeout(
            "sh",
            &["-c", "sleep 30"],
            std::time::Duration::from_millis(200),
        );
        assert!(out.is_none());
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        let ok = run_with_timeout("sh", &["-c", "echo hi"], std::time::Duration::from_secs(5));
        assert_eq!(ok.as_deref(), Some(&b"hi\n"[..]));
        assert!(
            run_with_timeout("sh", &["-c", "exit 1"], std::time::Duration::from_secs(5)).is_none()
        );
    }

    #[test]
    fn change_kind_serde_round_trip() {
        let added = ChangeKind::Added;
        let json = serde_json::to_string(&added).unwrap();
        assert_eq!(json, r#"{"type":"added"}"#);
        assert_eq!(serde_json::from_str::<ChangeKind>(&json).unwrap(), added);

        let renamed = ChangeKind::Renamed {
            from: "a.txt".to_string(),
            similarity: 90,
        };
        let json = serde_json::to_string(&renamed).unwrap();
        assert_eq!(json, r#"{"type":"renamed","from":"a.txt","similarity":90}"#);
        assert_eq!(serde_json::from_str::<ChangeKind>(&json).unwrap(), renamed);
    }
}
