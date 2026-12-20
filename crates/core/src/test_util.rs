//! Shared test helpers for building throwaway git repos, isolated from the
//! developer's own git config (global config, hooks, gpg signing) so tests
//! behave the same on any machine.
//!
//! Compiled in for this crate's own `#[cfg(test)]` modules, and additionally
//! exposed as public API (see [`crate::test_util`] at the crate root) when
//! the `test-util` feature is enabled, so other workspace crates' tests
//! (e.g. `serpiff-server`'s) can build the same kind of repo without
//! duplicating this logic.

use std::path::Path;
use std::process::Command as StdCommand;

use tempfile::TempDir;

use crate::git::Repo;

/// A helper must never act on the process's own directory (an empty path is
/// the current directory to `git -C`, and a relative one too): that once
/// committed into the checkout the tests run from.
fn assert_usable_dir(dir: &Path) {
    assert!(
        dir.is_absolute(),
        "test helpers need an absolute directory, got {dir:?}"
    );
}

/// Creates an empty repo in a fresh temp dir, with a deterministic,
/// machine-independent author/committer identity, isolated from the
/// developer's own global git config.
pub fn init_repo() -> (TempDir, Repo) {
    let dir = TempDir::new().expect("tempdir");
    run(dir.path(), &["init", "-q", "-b", "main"]);
    // Local config wins over global and is shared by linked worktrees, so
    // this also isolates any `worktree add`/`checkout` calls from the
    // developer's global config (hooks, gpg signing, templates, ...) which
    // would otherwise break these tests.
    run(
        dir.path(),
        &["config", "core.hooksPath", "does-not-exist-hooks"],
    );
    run(dir.path(), &["config", "commit.gpgsign", "false"]);
    // Without this, a developer machine with `core.autocrlf=true` (a common
    // Windows git install default) would have `git checkout`/`worktree add`
    // rewrite these tests' LF fixture content to CRLF, breaking any test
    // that reads a checked-out file back and compares it byte-for-byte.
    // `crates::git`'s own module doc comment explains why serpiff
    // otherwise deliberately leaves `core.autocrlf` etc. up to the user's
    // real `.gitconfig` — this override is local to each throwaway test
    // repo, not a change to that production behavior.
    run(dir.path(), &["config", "core.autocrlf", "false"]);
    let repo = Repo::open(dir.path()).expect("open");
    (dir, repo)
}

/// Runs a git command in `dir` with a fixed, isolated identity/config;
/// panics if it exits non-zero.
pub fn run(dir: &Path, args: &[&str]) {
    assert_usable_dir(dir);
    let status = StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .expect("run git");
    assert!(status.success(), "git {args:?} failed");
}

/// Writes `content` to `dir/rel`, creating parent directories as needed.
pub fn write_file(dir: &Path, rel: &str, content: &str) {
    assert_usable_dir(dir);
    let path = dir.join(rel);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("mkdir");
    }
    std::fs::write(path, content).expect("write file");
}

/// `git add -A && git commit -m <message>`.
pub fn commit_all(dir: &Path, message: &str) {
    assert_usable_dir(dir);
    run(dir, &["add", "-A"]);
    run(dir, &["commit", "-q", "-m", message]);
}

/// Like [`commit_all`], with `date` (any format git accepts, e.g.
/// `2026-01-02T03:04:05Z`) as both author and committer date. Set on the
/// child process only, so nothing leaks to other tests.
pub fn commit_all_at(dir: &Path, message: &str, date: &str) {
    assert_usable_dir(dir);
    run(dir, &["add", "-A"]);
    let status = StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args(["commit", "-q", "-m", message])
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .env("GIT_AUTHOR_DATE", date)
        .env("GIT_COMMITTER_DATE", date)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .expect("run git");
    assert!(status.success(), "git commit at {date} failed");
}

/// Whether the filesystem under `dir` ignores case in file names (macOS's
/// default). A test that needs paths differing only in case to collide
/// returns early when this is `false` (docs/design.md §27 "managed の
/// worktree の更新").
pub fn is_case_insensitive_fs(dir: &Path) -> bool {
    let probe = dir.join("CaseProbe");
    std::fs::write(&probe, b"").expect("write probe");
    let insensitive = dir.join("caseprobe").exists();
    std::fs::remove_file(&probe).expect("remove probe");
    insensitive
}

/// Commits `files` (path, content) on the branch HEAD points at through
/// git plumbing (`hash-object -w`, `update-index --cacheinfo`), never
/// touching the working tree. This is the only way to commit paths that
/// differ only in case from a case-insensitive filesystem; the index keeps
/// everything committed before.
pub fn commit_blobs(dir: &Path, files: &[(&str, &str)], message: &str) {
    let with_mode: Vec<(&str, &str, &str)> =
        files.iter().map(|(p, c)| (*p, *c, "100644")).collect();
    commit_blobs_with_modes(dir, &with_mode, message);
}

/// [`commit_blobs`] with a git mode (`100644` or `100755`) per file.
pub fn commit_blobs_with_modes(dir: &Path, files: &[(&str, &str, &str)], message: &str) {
    use std::io::Write;
    use std::process::Stdio;

    for (path, content, mode) in files {
        let mut child = StdCommand::new("git")
            .arg("-C")
            .arg(dir)
            .args(["hash-object", "-w", "--stdin"])
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn hash-object");
        child
            .stdin
            .take()
            .expect("stdin")
            .write_all(content.as_bytes())
            .expect("write blob");
        let out = child.wait_with_output().expect("hash-object");
        assert!(out.status.success(), "git hash-object failed");
        let blob = String::from_utf8(out.stdout)
            .expect("utf8")
            .trim()
            .to_string();
        run(
            dir,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("{mode},{blob},{path}"),
            ],
        );
    }
    run(dir, &["commit", "-q", "-m", message]);
}

/// Whether this process can make symbolic links. Always on Unix; on Windows it takes
/// administrator rights or Developer Mode, so a test that needs one checks this first and
/// skips that part when it is `false`.
pub fn links_work() -> bool {
    static WORK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *WORK.get_or_init(|| {
        let dir = TempDir::new().expect("tempdir");
        let target = dir.path().join("target");
        std::fs::write(&target, "").expect("write");
        make_symlink(&target, &dir.path().join("link")).is_ok()
    })
}

/// A symbolic link at `link` to `target` (which exists: Windows has a call each for a file and
/// a directory). Panics when it cannot be made; see [`links_work`].
pub fn symlink(target: &Path, link: &Path) {
    make_symlink(target, link).expect("symlink");
}

/// Removes the link `link` (a link to a directory is removed like a directory on Windows).
pub fn remove_link(link: &Path) {
    std::fs::remove_file(link)
        .or_else(|_| std::fs::remove_dir(link))
        .expect("remove link");
}

#[cfg(unix)]
fn make_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

#[cfg(windows)]
fn make_symlink(target: &Path, link: &Path) -> std::io::Result<()> {
    if target.is_dir() {
        std::os::windows::fs::symlink_dir(target, link)
    } else {
        std::os::windows::fs::symlink_file(target, link)
    }
}
