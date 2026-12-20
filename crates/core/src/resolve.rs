//! Resolving a `<repo>` (by name, or from a directory) against the registered
//! repositories (docs/design.md §30 "`<repo>`"). Shared by `serp` (which lists
//! repos over HTTP) and `serpiff-server` (which handles `POST
//! /api/open-requests` itself, §7 "セッションを開く間の表示"), so both agree on
//! which repo a name or a worktree means.

use std::path::{Path, PathBuf};
use std::str::FromStr;

use serpiff_i18n::{Lang, Message};

use crate::store::{RepoRecord, SessionKind, SessionRecord};

/// Why a repository or a worktree could not be resolved. The values hold what goes into the
/// sentence: [`Display`](std::fmt::Display) is the English text (what the server and the app
/// show, docs/design.md §44 "server の文は訳さない"), [`message`](Self::message) the text in a
/// language (what `serp` shows, "`serp` の文言").
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveError {
    /// `owner/name` or `name` expected.
    InvalidRepo { spec: String },
    /// No registered repository matches.
    NotRegistered { spec: String },
    /// More than one does: `(owner/name, clone path)` of each.
    Ambiguous {
        spec: String,
        candidates: Vec<(String, String)>,
    },
    /// The directory is not inside a git repository.
    NotInGitRepo { path: String },
    /// The repository of the directory is not registered.
    DirNotRegistered { path: String },
    /// `--type pr` and the branch has no open pull request.
    NoOpenPr { branch: String, repo: String },
    /// `--type pr` and the pull request lookup failed.
    LookupFailed { branch: String, message: String },
}

impl ResolveError {
    /// The sentence in `lang`.
    pub fn message(&self, lang: Lang) -> String {
        match self {
            ResolveError::InvalidRepo { spec } => {
                Message::SerpResolveInvalidRepo.format(lang, &[("spec", spec)])
            }
            ResolveError::NotRegistered { spec } => {
                Message::SerpResolveNotRegistered.format(lang, &[("spec", spec)])
            }
            ResolveError::Ambiguous { spec, candidates } => {
                let mut msg = Message::SerpResolveAmbiguous.format(lang, &[("spec", spec)]);
                for (name, path) in candidates {
                    msg.push_str(&format!("\n  {name}  ({path})"));
                }
                msg
            }
            ResolveError::NotInGitRepo { path } => {
                Message::SerpResolveNotInGitRepo.format(lang, &[("path", path)])
            }
            ResolveError::DirNotRegistered { path } => {
                Message::SerpResolveDirNotRegistered.format(lang, &[("path", path)])
            }
            ResolveError::NoOpenPr { branch, repo } => {
                Message::SerpResolveNoOpenPr.format(lang, &[("branch", branch), ("repo", repo)])
            }
            ResolveError::LookupFailed { branch, message } => Message::SerpResolveLookupFailed
                .format(lang, &[("branch", branch), ("message", message)]),
        }
    }
}

impl std::fmt::Display for ResolveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message(Lang::En))
    }
}

impl std::error::Error for ResolveError {}

/// For the callers (the server) that carry the English sentence as a `String`.
impl From<ResolveError> for String {
    fn from(e: ResolveError) -> String {
        e.to_string()
    }
}

/// A line for the user about how a path target was decided (see [`PathDecision`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolveNote {
    /// The pull request lookup failed; a branch session is created.
    LookupFailed { branch: String, message: String },
}

impl ResolveNote {
    /// The line in `lang`.
    pub fn message(&self, lang: Lang) -> String {
        match self {
            ResolveNote::LookupFailed { branch, message } => Message::SerpResolveLookupNote
                .format(lang, &[("branch", branch), ("message", message)]),
        }
    }
}

impl std::fmt::Display for ResolveNote {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message(Lang::En))
    }
}

/// `owner/name` or just `name`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRef {
    pub owner: Option<String>,
    pub name: String,
}

impl FromStr for RepoRef {
    type Err = ResolveError;

    fn from_str(s: &str) -> Result<Self, ResolveError> {
        let bad = || ResolveError::InvalidRepo {
            spec: s.to_string(),
        };
        let mut parts = s.split('/');
        let first = parts.next().filter(|p| !p.is_empty()).ok_or_else(bad)?;
        match (parts.next(), parts.next()) {
            (None, _) => Ok(RepoRef {
                owner: None,
                name: first.to_string(),
            }),
            (Some(name), None) if !name.is_empty() => Ok(RepoRef {
                owner: Some(first.to_string()),
                name: name.to_string(),
            }),
            _ => Err(bad()),
        }
    }
}

impl std::fmt::Display for RepoRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.owner {
            Some(owner) => write!(f, "{owner}/{}", self.name),
            None => write!(f, "{}", self.name),
        }
    }
}

/// A registered repository as the resolvers below see it: the server's
/// [`RepoRecord`], or the row `serp` read from `GET /api/repos`.
pub trait RegisteredRepo {
    fn repo_path(&self) -> &Path;
    fn repo_owner(&self) -> &str;
    fn repo_name(&self) -> &str;

    fn full_name(&self) -> String {
        format!("{}/{}", self.repo_owner(), self.repo_name())
    }
}

impl RegisteredRepo for RepoRecord {
    fn repo_path(&self) -> &Path {
        &self.path
    }
    fn repo_owner(&self) -> &str {
        &self.owner
    }
    fn repo_name(&self) -> &str {
        &self.name
    }
}

/// Finds the one registered repo that `spec` names.
pub fn pick_repo<'a, R: RegisteredRepo>(
    repos: &'a [R],
    spec: &RepoRef,
) -> Result<&'a R, ResolveError> {
    let matches: Vec<&R> = repos
        .iter()
        .filter(|r| {
            r.repo_name().eq_ignore_ascii_case(&spec.name)
                && spec
                    .owner
                    .as_ref()
                    .is_none_or(|owner| r.repo_owner().eq_ignore_ascii_case(owner))
        })
        .collect();
    match matches.as_slice() {
        [one] => Ok(one),
        [] => Err(ResolveError::NotRegistered {
            spec: spec.to_string(),
        }),
        many => Err(ResolveError::Ambiguous {
            spec: spec.to_string(),
            candidates: many
                .iter()
                .map(|r| (r.full_name(), r.repo_path().display().to_string()))
                .collect(),
        }),
    }
}

/// Strips the `\\?\` prefix `canonicalize` adds on Windows, so a path that
/// went through it still compares equal to one the server stored.
fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(rest) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\"))
            && !rest.starts_with("UNC")
        {
            return PathBuf::from(rest);
        }
    }
    path
}

/// `canonicalize`, falling back to the path as given (a registered clone
/// that has since been moved still compares by its stored spelling).
pub fn canon(path: &Path) -> PathBuf {
    strip_verbatim(std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
}

/// The registered repo whose clone is `toplevel` itself, or whose `.git` is
/// `common_dir` (inside a linked worktree `--show-toplevel` is the
/// worktree, but `--git-common-dir` is the original clone's `.git`).
pub fn match_by_paths<'a, R: RegisteredRepo>(
    repos: &'a [R],
    toplevel: &Path,
    common_dir: &Path,
) -> Option<&'a R> {
    let toplevel = canon(toplevel);
    let common_dir = canon(common_dir);
    // A row that is the work tree itself wins over one that merely shares
    // the git dir (e.g. a clone registered next to its linked worktree).
    repos
        .iter()
        .find(|r| canon(r.repo_path()) == toplevel)
        .or_else(|| {
            repos
                .iter()
                .find(|r| canon(&canon(r.repo_path()).join(".git")) == common_dir)
        })
}

/// `git rev-parse --show-toplevel` and `--git-common-dir` in `cwd`, both
/// absolute. `None` when `cwd` is not inside a work tree (or git is missing).
pub fn git_paths(cwd: &Path) -> Option<(PathBuf, PathBuf)> {
    // One process for both. Not `--path-format=absolute` (git 2.31+): the
    // common dir may come back relative to `cwd`, resolved below.
    let out = serpiff_lsp::process::command("git")
        .args(["rev-parse", "--show-toplevel", "--git-common-dir"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    let mut lines = text.lines().filter(|l| !l.is_empty());
    let toplevel = cwd.join(lines.next()?);
    let common_dir = cwd.join(lines.next()?);
    Some((toplevel, common_dir))
}

/// The repo for the current directory (docs/design.md §30: `-C` already
/// applied by the caller). Never registers anything.
pub fn infer_repo<'a, R: RegisteredRepo>(
    repos: &'a [R],
    cwd: &Path,
) -> Result<&'a R, ResolveError> {
    let Some((toplevel, common_dir)) = git_paths(cwd) else {
        return Err(ResolveError::NotInGitRepo {
            path: cwd.display().to_string(),
        });
    };
    match_by_paths(repos, &toplevel, &common_dir).ok_or_else(|| ResolveError::DirNotRegistered {
        path: toplevel.display().to_string(),
    })
}

/// Which kind of session a path target asks for (`--type` omitted, `branch`
/// or `pr`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathKind {
    /// A pull request session if the branch has an open PR, else a branch one.
    Auto,
    /// Always a branch session (the PR is not looked up).
    Branch,
    /// A pull request session; an error when there is no open PR.
    Pr,
}

/// A session as [`find_path_session`] sees it: the server's
/// [`SessionRecord`], or the row `serp` read from `GET /api/sessions`.
pub trait PathSession {
    fn session_id(&self) -> i64;
    fn session_repo(&self) -> i64;
    fn session_kind(&self) -> &SessionKind;
    fn session_worktree(&self) -> &Path;
    /// ISO 8601 UTC with a fixed width, so strings compare in time order.
    fn session_opened_at(&self) -> &str;
}

impl PathSession for SessionRecord {
    fn session_id(&self) -> i64 {
        self.id.0
    }
    fn session_repo(&self) -> i64 {
        self.repo_id.0
    }
    fn session_kind(&self) -> &SessionKind {
        &self.kind
    }
    fn session_worktree(&self) -> &Path {
        &self.worktree_path
    }
    fn session_opened_at(&self) -> &str {
        &self.last_opened_at
    }
}

/// The session of a worktree (docs/design.md §32): a session of the repo
/// whose worktree is `toplevel` (the most recently opened one; a branch
/// session switched to its PR is found here), else the branch session of
/// `branch`. `kind` narrows it: `Pr` looks only at PR sessions of the
/// worktree (no fallback), `Branch` only at branch sessions.
pub fn find_path_session<'a, S: PathSession>(
    sessions: &'a [S],
    repo_id: i64,
    toplevel: &Path,
    branch: &str,
    kind: PathKind,
) -> Option<&'a S> {
    let newest = |rows: &mut dyn Iterator<Item = &'a S>| {
        rows.max_by(|a, b| {
            (a.session_opened_at(), a.session_id()).cmp(&(b.session_opened_at(), b.session_id()))
        })
    };
    let toplevel = canon(toplevel);
    newest(&mut sessions.iter().filter(|s| {
        s.session_repo() == repo_id
            // A managed session without a slot has no worktree (§42): its
            // empty path must match nothing.
            && !s.session_worktree().as_os_str().is_empty()
            && canon(s.session_worktree()) == toplevel
            && match kind {
                PathKind::Auto => true,
                PathKind::Branch => matches!(s.session_kind(), SessionKind::LocalBranch { .. }),
                PathKind::Pr => matches!(s.session_kind(), SessionKind::PullRequest { .. }),
            }
    }))
    .or_else(|| {
        if kind == PathKind::Pr {
            return None;
        }
        newest(&mut sessions.iter().filter(|s| {
            s.session_repo() == repo_id
                && matches!(s.session_kind(), SessionKind::LocalBranch { name } if name == branch)
        }))
    })
}

/// What `session add <path>` does with the result of the pull request lookup
/// (docs/design.md §32 "パスのとき PR があれば PR のセッション").
#[derive(Debug, PartialEq, Eq)]
pub struct PathDecision {
    /// The kind to create; `None` keeps the branch session.
    pub kind: Option<SessionKind>,
    /// An existing session of the PR (same repo, same number).
    pub found: Option<(i64, SessionKind)>,
    /// A line for the user.
    pub note: Option<ResolveNote>,
}

/// Pure so the rule is testable without GitHub. `lookup`'s error is the
/// message of the failed lookup. `path_kind` is not `Branch`. The error is
/// the message of a failure.
pub fn decide_after_lookup<S: PathSession>(
    lookup: Result<Option<u64>, String>,
    path_kind: PathKind,
    branch: &str,
    full_name: &str,
    repo_id: i64,
    sessions: &[S],
) -> Result<PathDecision, ResolveError> {
    match lookup {
        Ok(Some(number)) => {
            let kind = SessionKind::PullRequest { number };
            let found = sessions
                .iter()
                .find(|s| s.session_repo() == repo_id && *s.session_kind() == kind)
                .map(|s| (s.session_id(), kind.clone()));
            Ok(PathDecision {
                kind: Some(kind),
                found,
                note: None,
            })
        }
        Ok(None) if path_kind == PathKind::Pr => Err(ResolveError::NoOpenPr {
            branch: branch.to_string(),
            repo: full_name.to_string(),
        }),
        Ok(None) => Ok(PathDecision {
            kind: None,
            found: None,
            note: None,
        }),
        Err(message) if path_kind == PathKind::Pr => Err(ResolveError::LookupFailed {
            branch: branch.to_string(),
            message,
        }),
        Err(message) => Ok(PathDecision {
            kind: None,
            found: None,
            note: Some(ResolveNote::LookupFailed {
                branch: branch.to_string(),
                message,
            }),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_is_the_english_sentence_and_message_follows_the_language() {
        let cases = [
            (
                ResolveError::InvalidRepo { spec: "a/".into() },
                "invalid repository `a/`: expected `owner/name` or `name`",
            ),
            (
                ResolveError::NotRegistered { spec: "x".into() },
                "repository `x` is not registered. Run `serp repo add <path>` in its clone",
            ),
            (
                ResolveError::Ambiguous {
                    spec: "x".into(),
                    candidates: vec![("a/x".into(), "/a".into()), ("b/x".into(), "/b".into())],
                },
                "`x` matches more than one repository; use owner/name:\n  a/x  (/a)\n  b/x  (/b)",
            ),
            (
                ResolveError::NotInGitRepo { path: "/p".into() },
                "/p is not inside a git repository. Name the repository in the target (e.g. <repo>#1) or use -C <path>",
            ),
            (
                ResolveError::DirNotRegistered { path: "/p".into() },
                "/p is not a registered repository. Run `serp repo add` there first",
            ),
            (
                ResolveError::NoOpenPr {
                    branch: "f".into(),
                    repo: "o/r".into(),
                },
                "no open pull request for f in o/r",
            ),
            (
                ResolveError::LookupFailed {
                    branch: "f".into(),
                    message: "boom".into(),
                },
                "could not look up the pull request of f (boom)",
            ),
        ];
        for (error, english) in cases {
            assert_eq!(error.to_string(), english);
            assert_eq!(error.message(Lang::En), english);
            assert_ne!(error.message(Lang::Ja), english);
        }
        let note = ResolveNote::LookupFailed {
            branch: "f".into(),
            message: "boom".into(),
        };
        assert_eq!(
            note.to_string(),
            "note: could not look up the pull request of f (boom); creating a branch session"
        );
        // A value that looks like a placeholder is kept as it is.
        let tricky = ResolveError::NoOpenPr {
            branch: "{repo}".into(),
            repo: "o/r".into(),
        };
        assert_eq!(tricky.to_string(), "no open pull request for {repo} in o/r");
    }

    struct Row {
        id: i64,
        repo: i64,
        kind: SessionKind,
        path: PathBuf,
        opened: String,
    }

    impl PathSession for Row {
        fn session_id(&self) -> i64 {
            self.id
        }
        fn session_repo(&self) -> i64 {
            self.repo
        }
        fn session_kind(&self) -> &SessionKind {
            &self.kind
        }
        fn session_worktree(&self) -> &Path {
            &self.path
        }
        fn session_opened_at(&self) -> &str {
            &self.opened
        }
    }

    fn row(id: i64, repo: i64, kind: SessionKind, path: &Path, opened: &str) -> Row {
        Row {
            id,
            repo,
            kind,
            path: path.to_path_buf(),
            opened: opened.to_string(),
        }
    }

    fn local(name: &str) -> SessionKind {
        SessionKind::LocalBranch { name: name.into() }
    }

    fn pr(number: u64) -> SessionKind {
        SessionKind::PullRequest { number }
    }

    #[test]
    fn finds_the_session_of_a_worktree() {
        let tmp = tempfile::tempdir().unwrap();
        let wt = tmp.path().join("wt");
        std::fs::create_dir(&wt).unwrap();
        let other = tmp.path().join("other");
        // A symlinked spelling of the same directory still matches.
        #[cfg(unix)]
        let link = {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(&wt, &link).unwrap();
            link
        };
        #[cfg(not(unix))]
        let link = wt.clone();
        let (t1, t2) = ("2026-10-01T00:00:00.000Z", "2026-10-02T00:00:00.000Z");
        let sessions = [
            row(1, 1, local("feat"), &wt, t1),
            // Switched to its PR: same worktree, no branch name; newer.
            row(2, 1, pr(7), &link, t2),
            // Another repo's session on the same path is ignored.
            row(3, 2, local("feat"), &wt, "2027-01-01T00:00:00.000Z"),
            row(4, 1, local("feat"), &other, "2026-12-01T00:00:00.000Z"),
        ];
        let found = |repo, path: &Path, branch, kind| {
            find_path_session(&sessions, repo, path, branch, kind).map(|s| s.id)
        };
        let new = tmp.path().join("new");
        // The worktree match beats the branch fallback (a PR session has no
        // branch name), and the most recently opened one wins.
        assert_eq!(found(1, &wt, "feat", PathKind::Auto), Some(2));
        // Another path of the same branch: the newest branch session.
        assert_eq!(found(1, &new, "feat", PathKind::Auto), Some(4));
        // Another repo's rows are not picked up.
        assert_eq!(found(2, &wt, "x", PathKind::Auto), Some(3));
        assert_eq!(found(3, &wt, "feat", PathKind::Auto), None);
        assert_eq!(found(1, &new, "nope", PathKind::Auto), None);
        // A PR session is never matched by branch name.
        assert_eq!(found(1, &new, "7", PathKind::Auto), None);
        // `pr` sees only the PR sessions of the worktree (no branch
        // fallback), `branch` only the branch sessions (with the fallback).
        assert_eq!(found(1, &wt, "feat", PathKind::Pr), Some(2));
        assert_eq!(found(1, &wt, "feat", PathKind::Branch), Some(1));
        assert_eq!(found(1, &new, "feat", PathKind::Pr), None);
        assert_eq!(found(1, &new, "feat", PathKind::Branch), Some(4));
        assert_eq!(found(1, &other, "x", PathKind::Pr), None);
    }

    #[test]
    fn a_session_without_a_worktree_path_matches_no_path() {
        // `Path::starts_with("")` is true, and a managed session without a
        // slot (§42) has an empty path.
        let sessions = [row(1, 1, pr(7), Path::new(""), "t")];
        for toplevel in ["", "/wt"] {
            assert_eq!(
                find_path_session(&sessions, 1, Path::new(toplevel), "x", PathKind::Auto)
                    .map(|s| s.id),
                None,
                "{toplevel:?}"
            );
        }
    }

    #[test]
    fn the_lookup_result_decides_the_session_of_a_path() {
        let sessions = [
            row(5, 1, pr(7), Path::new("/a"), "t"),
            row(6, 2, pr(8), Path::new("/b"), "t"),
        ];
        let decide =
            |lookup, kind, repo| decide_after_lookup(lookup, kind, "feat", "o/r", repo, &sessions);
        // A PR with no session yet: create a PR session.
        let d = decide(Ok(Some(9)), PathKind::Auto, 1).unwrap();
        assert_eq!((d.kind, d.found, d.note), (Some(pr(9)), None, None));
        // A PR with a session in the same repo: that one.
        let d = decide(Ok(Some(7)), PathKind::Pr, 1).unwrap();
        assert_eq!(d.kind, Some(pr(7)));
        assert_eq!(d.found, Some((5, pr(7))));
        // The same number in another repo does not match.
        assert_eq!(decide(Ok(Some(8)), PathKind::Auto, 1).unwrap().found, None);
        assert_eq!(
            decide(Ok(Some(8)), PathKind::Auto, 2).unwrap().found,
            Some((6, pr(8)))
        );
        // No PR: the branch session, or an error for `--type pr`.
        let d = decide(Ok(None), PathKind::Auto, 1).unwrap();
        assert_eq!((d.kind, d.found, d.note), (None, None, None));
        assert_eq!(
            decide(Ok(None), PathKind::Pr, 1).unwrap_err().to_string(),
            "no open pull request for feat in o/r"
        );
        // A failed lookup: a note and the branch session, or an error.
        let d = decide(Err("boom".into()), PathKind::Auto, 1).unwrap();
        assert_eq!(d.kind, None);
        assert_eq!(
            d.note.map(|n| n.to_string()).as_deref(),
            Some(
                "note: could not look up the pull request of feat (boom); creating a branch session"
            )
        );
        assert_eq!(
            decide(Err("boom".into()), PathKind::Pr, 1)
                .unwrap_err()
                .to_string(),
            "could not look up the pull request of feat (boom)"
        );
    }
}
