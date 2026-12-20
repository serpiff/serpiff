//! The commands of docs/design.md §30 "コマンド".

use std::path::{Path, PathBuf};

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};
use serpiff_core::store::SessionKind;
use serpiff_i18n::{Lang, Message};

use crate::client::{CliError, Client, Result, browser_url, fail, is_app};
use crate::lang::t;
use crate::proc::{allow_set_foreground, bring_app_to_front};
use crate::resolve::{RepoRow, infer_repo, pick_repo};
use crate::target::{PrTarget, RepoRef, parse_pr_target};
pub use serpiff_core::resolve::PathKind;
use serpiff_core::resolve::{
    PathDecision, PathSession, decide_after_lookup as core_decide, find_path_session,
};

/// `--type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetType {
    Pr,
    Branch,
    Id,
}

/// A parsed `<target>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Pr(PrTarget),
    Branch {
        name: String,
        base: Option<String>,
    },
    Id(i64),
    /// A worktree path as written (trimmed): see [`is_path_shape`]. Made
    /// absolute against the working directory by [`resolve_path`]. The
    /// [`PathKind`] is which kind of session `session add` creates for it
    /// (docs/design.md §32 "パスのとき PR があれば PR のセッション").
    Path(String, PathKind),
}

/// Parses a `<target>` for `--type` (`None`: detect the kind from the shape),
/// without touching the server. `allow_base` is true only for `session add`,
/// the one command that uses a `<base>...<head>` base. The message is for a
/// usage error, in `lang`.
pub fn parse_target(
    target: &str,
    ty: Option<TargetType>,
    allow_base: bool,
    lang: Lang,
) -> std::result::Result<Target, String> {
    let target = target.trim();
    if ty == Some(TargetType::Id) {
        return target
            .parse::<i64>()
            .map(Target::Id)
            .map_err(|_| Message::SerpTargetInvalidId.format(lang, &[("target", target)]));
    }
    // A path is decided first (also for `--type pr` / `branch`, which only
    // pick the session kind): a branch name cannot start with `/`, `.` or
    // `~` nor contain `\` or `:` (docs/design.md §32), so `./a...b` is a
    // path and nothing else is lost.
    if is_path_shape(target) {
        let kind = match ty {
            None => Some(PathKind::Auto),
            Some(TargetType::Branch) => Some(PathKind::Branch),
            Some(TargetType::Pr) => Some(PathKind::Pr),
            Some(TargetType::Id) => None,
        };
        if let Some(kind) = kind {
            return Ok(Target::Path(target.to_string(), kind));
        }
    }
    let ty = match ty {
        Some(ty) => ty,
        None if is_pr_shape(target) => {
            // A PR-shaped value that does not parse (`fix#12`) may be a branch.
            return parse_pr_target(target, lang).map(Target::Pr).map_err(|e| {
                if target.contains("://") || target.starts_with("github.com/") {
                    e
                } else {
                    // Joined here: `e` holds the user's text, which must not be filled.
                    let hint = Message::SerpTargetBranchHint.format(lang, &[("target", target)]);
                    format!("{e}{hint}")
                }
            });
        }
        None => TargetType::Branch,
    };
    if ty == TargetType::Pr {
        return parse_pr_target(target, lang).map(Target::Pr);
    }
    let base_only = |head: &str| {
        Message::SerpTargetBaseOnly.format(lang, &[("target", target), ("head", head)])
    };
    if target.contains("..") && !target.contains("...") {
        if !allow_base {
            return Err(base_only(target));
        }
        return Err(Message::SerpTargetTwoDots.format(lang, &[("target", target)]));
    }
    match target.split("...").collect::<Vec<_>>()[..] {
        [name] => match name.trim() {
            "" => Err(Message::SerpTargetEmptyBranch.format(lang, &[])),
            name => Ok(Target::Branch {
                name: name.to_string(),
                base: None,
            }),
        },
        [base, head] => {
            let (base, head) = (base.trim(), head.trim());
            if base.is_empty() || head.is_empty() {
                return Err(Message::SerpTargetEmptySide.format(lang, &[("target", target)]));
            }
            if base.contains("..")
                || head.contains("..")
                || base.ends_with('.')
                || head.starts_with('.')
            {
                return Err(Message::SerpTargetDots.format(lang, &[("target", target)]));
            }
            if !allow_base {
                return Err(base_only(head));
            }
            Ok(Target::Branch {
                name: head.to_string(),
                base: Some(base.to_string()),
            })
        }
        _ => Err(Message::SerpTargetDotsOnce.format(lang, &[("target", target)])),
    }
}

/// Whether an untyped target reads as a path (docs/design.md §32): it starts
/// with `/`, `.` (so `.`, `./x`, `../x`) or `~`, or is a Windows path
/// (`C:\x`, `C:/x`, `\\server\share`). Decided by the text alone, on every OS.
pub fn is_path_shape(target: &str) -> bool {
    // `...feat` is a `<base>...<head>` with no base (an error), not a path.
    if (target.starts_with(['/', '.', '~']) && !target.starts_with("..."))
        || target.starts_with("\\\\")
    {
        return true;
    }
    let b = target.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// The absolute path a path target names: `~` and `~/…` are under `home`,
/// a relative path is under `cwd` (`-C` applied). `~name` is not a home
/// directory lookup; it is an ordinary relative name.
pub fn resolve_path(
    raw: &str,
    cwd: &Path,
    home: Option<&Path>,
    lang: Lang,
) -> std::result::Result<PathBuf, String> {
    let rest = if raw == "~" {
        Some("")
    } else {
        raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\"))
    };
    if let Some(rest) = rest {
        let Some(home) = home else {
            return Err(Message::SerpPathNoHome.format(lang, &[("path", raw)]));
        };
        return Ok(if rest.is_empty() {
            home.to_path_buf()
        } else {
            home.join(rest)
        });
    }
    Ok(cwd.join(raw))
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// Cuts `text` to at most `max` bytes at a UTF-8 character boundary.
pub fn truncate_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The most the server accepts for `target` in `POST /api/open-requests` and for
/// `target` / `message` in `POST /api/cli-errors`.
const CLI_ERROR_MAX_BYTES: usize = 8192;

/// Whether an untyped target reads as a pull request: `1`, `#1`,
/// `<repo>#1` or a PR URL (anything URL-like). A `...` makes it a branch.
fn is_pr_shape(target: &str) -> bool {
    if target.contains("...") {
        return false;
    }
    target.contains("://")
        || target.starts_with("github.com/")
        || target.contains('#')
        || (!target.is_empty() && target.chars().all(|c| c.is_ascii_digit()))
}

impl Target {
    /// The repo the target names (if any), the session kind it tracks and
    /// the base ref it asks for; `None` for an id.
    fn into_kind(self) -> Option<(Option<RepoRef>, SessionKind, Option<String>)> {
        match self {
            Target::Pr(t) => Some((t.repo, SessionKind::PullRequest { number: t.number }, None)),
            Target::Branch { name, base } => Some((None, SessionKind::LocalBranch { name }, base)),
            Target::Id(_) | Target::Path(..) => None,
        }
    }
}

/// What `--worktree` asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeChoice {
    /// Omitted: for a branch, its existing worktree if there is one,
    /// otherwise Managed; for a PR, Managed.
    Default,
    /// `:managed`.
    Managed,
    /// An existing directory.
    Path(PathBuf),
}

/// Parses `--worktree`. A leading `:` is reserved (like a git pathspec
/// magic): `:managed` is the only value, a directory starting with `:` is
/// written `./:name`. The message is for a usage error.
pub fn parse_worktree(
    value: Option<&str>,
    lang: Lang,
) -> std::result::Result<WorktreeChoice, String> {
    match value {
        None => Ok(WorktreeChoice::Default),
        Some("") => Err(Message::SerpWorktreeEmpty.format(lang, &[])),
        Some(":managed") => Ok(WorktreeChoice::Managed),
        Some(v) if v.starts_with(':') => {
            Err(Message::SerpWorktreeReserved.format(lang, &[("value", v)]))
        }
        Some(v) => Ok(WorktreeChoice::Path(PathBuf::from(v))),
    }
}

/// The fields of a `GET /api/repos/{id}/worktrees` entry the CLI looks at.
#[derive(Debug, Deserialize)]
struct WorktreeRow {
    path: PathBuf,
    display_path: Option<String>,
    branch: Option<String>,
}

/// The error for a `<target>` no session matches. A session switched to its
/// pull request (docs/design.md §1) no longer has a branch name, so a branch
/// gets a hint.
fn not_found_message(kind: &SessionKind, repo: &str, lang: Lang) -> String {
    let mut message = Message::SerpSessionNotFound
        .format(lang, &[("label", &kind_text(kind, lang)), ("repo", repo)]);
    if matches!(kind, SessionKind::LocalBranch { .. }) {
        message.push_str(&Message::SerpSessionNotFoundHint.format(lang, &[]));
    }
    message
}

pub struct Ctx {
    pub client: Client,
    /// The working directory, with `-C` applied.
    pub cwd: PathBuf,
}

/// The fields of a `GET /api/sessions` row the CLI looks at.
#[derive(Debug, Clone, Deserialize)]
pub struct SessionRow {
    pub id: i64,
    pub repo_id: i64,
    pub kind: SessionKind,
    pub title: Option<String>,
    pub base_ref: String,
    pub worktree_path: PathBuf,
    /// ISO 8601 UTC with a fixed width, so strings compare in time order.
    pub last_opened_at: String,
    /// In the Develop list (docs/design.md §59).
    #[serde(default)]
    pub develop: bool,
    #[serde(default)]
    pub worktree_mode: Option<serpiff_core::session::WorktreeMode>,
    /// The worktree card's place among its repository's (§59 「カードと並べ替え」); `None`: never reordered.
    #[serde(default)]
    pub develop_position: Option<i64>,
}

impl PathSession for SessionRow {
    fn session_id(&self) -> i64 {
        self.id
    }
    fn session_repo(&self) -> i64 {
        self.repo_id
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

/// `serpiff_core::resolve::decide_after_lookup` (shared with the server) with
/// the CLI's errors: only a failure the server answered (`CliError::Api`)
/// counts as "could not look up"; any other error (not running, ...) is
/// returned as it is.
fn decide_after_lookup(
    lookup: Result<Option<u64>>,
    path_kind: PathKind,
    branch: &str,
    full_name: &str,
    repo_id: i64,
    sessions: &[SessionRow],
    lang: Lang,
) -> Result<PathDecision> {
    let lookup = match lookup {
        Ok(number) => Ok(number),
        Err(CliError::Api(f)) => Err(f.message),
        Err(e) => return Err(e),
    };
    core_decide(lookup, path_kind, branch, full_name, repo_id, sessions)
        .map_err(|e| CliError::Failed(e.message(lang)))
}

/// A path target resolved to its worktree.
struct PathTarget {
    /// The worktree's root (`--show-toplevel`).
    toplevel: PathBuf,
    common_dir: PathBuf,
    branch: String,
}

/// The target of a session as the `session list` table shows it (English in every language,
/// like its column names).
fn kind_label(kind: &SessionKind) -> String {
    match kind {
        SessionKind::PullRequest { number } => format!("PR #{number}"),
        SessionKind::LocalBranch { name } => format!("branch {name}"),
    }
}

/// The target of a session inside a sentence.
fn kind_text(kind: &SessionKind, lang: Lang) -> String {
    match kind {
        SessionKind::PullRequest { number } => {
            Message::SerpKindPr.format(lang, &[("number", &number.to_string())])
        }
        SessionKind::LocalBranch { name } => {
            Message::SerpKindBranch.format(lang, &[("name", name)])
        }
    }
}

fn print_json(value: &Value) {
    println!(
        "{}",
        serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string())
    );
}

fn print_table(headers: &[&str], rows: &[Vec<String>]) {
    let mut widths: Vec<usize> = headers.iter().map(|h| h.chars().count()).collect();
    for row in rows {
        for (w, cell) in widths.iter_mut().zip(row) {
            *w = (*w).max(cell.chars().count());
        }
    }
    let line = |cells: Vec<&str>| {
        let last = cells.len() - 1;
        let mut out = String::new();
        for (i, cell) in cells.iter().enumerate() {
            if i == last {
                out.push_str(cell);
            } else {
                let pad = widths[i] - cell.chars().count();
                out.push_str(cell);
                out.push_str(&" ".repeat(pad + 2));
            }
        }
        println!("{}", out.trim_end());
    };
    line(headers.to_vec());
    for row in rows {
        line(row.iter().map(String::as_str).collect());
    }
}

/// `path` as a string for a JSON body; non-UTF-8 paths cannot be sent.
fn path_str(path: &Path) -> Result<&str> {
    path.to_str().ok_or_else(|| {
        CliError::Failed(t(
            Message::SerpPathNotUtf8,
            &[("path", &path.display().to_string())],
        ))
    })
}

/// `path` as an absolute path (relative ones against `cwd`), canonicalized
/// when it exists.
fn absolutize(cwd: &Path, path: &Path) -> PathBuf {
    let joined = cwd.join(path);
    crate::resolve::canon(&joined)
}

impl Ctx {
    async fn repos(&self) -> Result<Vec<RepoRow>> {
        self.client.get_as("/api/repos").await
    }

    async fn sessions(&self) -> Result<Vec<SessionRow>> {
        self.client.get_as("/api/sessions").await
    }

    /// The sessions as the server sent them (for `--json`), each with its parsed row.
    async fn sessions_raw(&self) -> Result<Vec<(Value, SessionRow)>> {
        let raw = self.client.get("/api/sessions").await?;
        let raw = raw
            .as_array()
            .ok_or_else(|| CliError::Failed(t(Message::SerpSessionUnexpectedList, &[])))?;
        raw.iter()
            .map(|value| {
                serde_json::from_value(value.clone())
                    .map(|row| (value.clone(), row))
                    .map_err(|e| {
                        CliError::Failed(t(
                            Message::SerpSessionUnexpectedRow,
                            &[("error", &e.to_string())],
                        ))
                    })
            })
            .collect()
    }

    /// The repo a PR/branch target belongs to: the one it names, or the one
    /// the current directory is in.
    fn repo_for<'a>(&self, repos: &'a [RepoRow], named: Option<&RepoRef>) -> Result<&'a RepoRow> {
        match named {
            Some(spec) => pick_repo(repos, spec),
            None => infer_repo(repos, &self.cwd),
        }
        .map_err(|e| CliError::Failed(e.message(crate::lang::current())))
    }

    /// The worktree a path target names: its root, the clone's `.git` and
    /// the branch checked out there (docs/design.md §32).
    fn path_target(&self, raw: &str) -> Result<PathTarget> {
        let path = resolve_path(
            raw,
            &self.cwd,
            home_dir().as_deref(),
            crate::lang::current(),
        )
        .map_err(CliError::Failed)?;
        let Some((toplevel, common_dir)) = crate::resolve::git_paths(&path) else {
            return fail(t(
                Message::SerpPathNotWorktree,
                &[("path", &path.display().to_string())],
            ));
        };
        let out = std::process::Command::new("git")
            .args(["symbolic-ref", "HEAD"])
            .current_dir(&toplevel)
            .output()
            .map_err(|e| {
                CliError::Failed(t(Message::SerpGitRunFailed, &[("error", &e.to_string())]))
            })?;
        // Not `--short`: with a tag of the same name it prints `heads/<name>`.
        let head = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let branch = match head.strip_prefix("refs/heads/") {
            Some(name) if out.status.success() && !name.is_empty() => name.to_string(),
            _ => return fail(t(Message::SerpPathDetached, &[])),
        };
        Ok(PathTarget {
            toplevel,
            common_dir,
            branch,
        })
    }

    /// The repo of a path target. With `register`, an unregistered one is
    /// registered from its original clone (docs/design.md §32).
    async fn path_repo(&self, target: &PathTarget, register: bool) -> Result<RepoRow> {
        let repos = self.repos().await?;
        if let Some(row) =
            crate::resolve::match_by_paths(&repos, &target.toplevel, &target.common_dir)
        {
            return Ok(row.clone());
        }
        if !register {
            return fail(t(
                Message::SerpPathNotRegistered,
                &[("path", &target.toplevel.display().to_string())],
            ));
        }
        let common = crate::resolve::canon(&target.common_dir);
        let clone = match common.file_name() {
            Some(name) if name == ".git" => common.parent().map(Path::to_path_buf),
            _ => None,
        };
        let Some(clone) = clone else {
            return fail(t(
                Message::SerpPathNoClone,
                &[
                    ("path", &target.toplevel.display().to_string()),
                    ("common", &common.display().to_string()),
                ],
            ));
        };
        let (row, existed) = self.register_repo(&clone).await?;
        if !existed {
            eprintln!(
                "{}",
                t(
                    Message::SerpRepoRegisteredNote,
                    &[
                        ("name", &row.full_name()),
                        ("path", &row.path.display().to_string()),
                    ],
                )
            );
        }
        Ok(row)
    }

    // ---- repo ----

    /// `POST /api/repos`; a 409 is the registered repo (success). The bool
    /// says it was registered already.
    async fn register_repo(&self, path: &Path) -> Result<(RepoRow, bool)> {
        let body = json!({ "path": path_str(path)? });
        let (repo, existed) = match self
            .client
            .request(Method::POST, "/api/repos", Some(body))
            .await
        {
            Ok(value) => (value, false),
            Err(CliError::Api(f)) if f.status == 409 => {
                let Some(id) = f.body.get("existing_repo_id").and_then(Value::as_i64) else {
                    return Err(CliError::Api(f));
                };
                let repos: Vec<Value> = self.client.get_as("/api/repos").await?;
                let Some(row) = repos
                    .into_iter()
                    .find(|r| r.get("id").and_then(Value::as_i64) == Some(id))
                else {
                    return Err(CliError::Api(f));
                };
                (row, true)
            }
            Err(e) => return Err(e),
        };
        let row: RepoRow = serde_json::from_value(repo).map_err(|e| {
            CliError::Failed(t(
                Message::SerpRepoUnexpectedResponse,
                &[("error", &e.to_string())],
            ))
        })?;
        Ok((row, existed))
    }

    pub async fn repo_add(&self, path: Option<PathBuf>) -> Result<()> {
        let path = absolutize(&self.cwd, path.as_deref().unwrap_or(Path::new("")));
        let (row, existed) = self.register_repo(&path).await?;
        let message = if existed {
            Message::SerpRepoAlreadyAdded
        } else {
            Message::SerpRepoAdded
        };
        println!(
            "{}",
            t(
                message,
                &[
                    ("name", &row.full_name()),
                    ("id", &row.id.to_string()),
                    ("path", &row.path.display().to_string()),
                ],
            )
        );
        Ok(())
    }

    pub async fn repo_list(&self, json: bool) -> Result<()> {
        let value = self.client.get("/api/repos").await?;
        if json {
            print_json(&value);
            return Ok(());
        }
        let repos: Vec<RepoRow> = serde_json::from_value(value).map_err(|e| {
            CliError::Failed(t(
                Message::SerpRepoUnexpectedResponse,
                &[("error", &e.to_string())],
            ))
        })?;
        let rows: Vec<Vec<String>> = repos
            .iter()
            .map(|r| {
                vec![
                    r.id.to_string(),
                    r.full_name(),
                    r.path.display().to_string(),
                ]
            })
            .collect();
        print_table(&["ID", "REPO", "PATH"], &rows);
        Ok(())
    }

    pub async fn repo_remove(&self, repo: &RepoRef, force: bool) -> Result<()> {
        let repos = self.repos().await?;
        let repo = pick_repo(&repos, repo)
            .map_err(|e| CliError::Failed(e.message(crate::lang::current())))?;
        let count = self
            .sessions()
            .await?
            .iter()
            .filter(|s| s.repo_id == repo.id)
            .count();
        if count > 0 && !force {
            return fail(t(
                Message::SerpRepoHasSessions,
                &[("name", &repo.full_name()), ("count", &count.to_string())],
            ));
        }
        self.client
            .request(Method::DELETE, &format!("/api/repos/{}", repo.id), None)
            .await?;
        println!(
            "{}",
            t(
                Message::SerpRepoRemoved,
                &[("name", &repo.full_name()), ("count", &count.to_string())],
            )
        );
        Ok(())
    }

    // ---- session ----

    pub async fn session_add(
        &self,
        raw_target: &str,
        target: Target,
        worktree: WorktreeChoice,
        open: bool,
        json: bool,
    ) -> Result<()> {
        // The app's server does the rest (docs/design.md §30 "`--open`", §7
        // "セッションを開く間の表示").
        if open && is_app(&self.client.server) {
            return self
                .hand_to_app(raw_target, target, worktree, true, json)
                .await;
        }
        // A path names a worktree: its repo (registered here if need be), its
        // branch, and the worktree itself as the new session's Existing path.
        let (repo, wanted, base, found, default_external) = match target {
            Target::Path(raw, path_kind) => {
                let path = self.path_target(&raw)?;
                let repo = self.path_repo(&path, true).await?;
                let sessions = self.sessions().await?;
                let mut found =
                    find_path_session(&sessions, repo.id, &path.toplevel, &path.branch, path_kind)
                        .map(|s| (s.id, s.kind.clone()));
                let external = Some(path_str(&path.toplevel)?.to_string());
                let mut kind = SessionKind::LocalBranch {
                    name: path.branch.clone(),
                };
                // Nothing found: a pull request session if the branch has an
                // open PR (docs/design.md §32). Only asked when something is
                // to be created, and never for `--type branch`.
                if found.is_none() && path_kind != PathKind::Branch {
                    let lookup = self.branch_pull(repo.id, &path.branch).await;
                    let decision = decide_after_lookup(
                        lookup,
                        path_kind,
                        &path.branch,
                        &repo.full_name(),
                        repo.id,
                        &sessions,
                        crate::lang::current(),
                    )?;
                    if let Some(note) = decision.note {
                        eprintln!("{}", note.message(crate::lang::current()));
                    }
                    if let Some(k) = decision.kind {
                        kind = k;
                    }
                    found = decision.found;
                }
                (repo, kind, None, found, external)
            }
            target => {
                let Some((named, wanted, base)) = target.into_kind() else {
                    return fail(t(Message::SerpSessionIdCannotAdd, &[]));
                };
                let repos = self.repos().await?;
                let repo = self.repo_for(&repos, named.as_ref())?.clone();
                // An existing session is found locally first, so this
                // succeeds even when GitHub cannot be reached.
                let found = self
                    .sessions()
                    .await?
                    .into_iter()
                    .find(|s| s.repo_id == repo.id && s.kind == wanted)
                    .map(|s| (s.id, s.kind));
                (repo, wanted, base, found, None)
            }
        };
        let is_path = default_external.is_some();
        let label = kind_text(
            found.as_ref().map_or(&wanted, |(_, kind)| kind),
            crate::lang::current(),
        );

        let mut body = json!({ "repo_id": repo.id, "kind": wanted });
        if let Some(base) = &base {
            body["base_ref"] = json!(base);
        }
        let (id, existed) = match found {
            Some((id, _)) => (id, true),
            None => {
                let mut announce = None;
                let external = match (&worktree, &wanted) {
                    (WorktreeChoice::Path(path), _) => {
                        Some(path_str(&absolutize(&self.cwd, path))?.to_string())
                    }
                    (WorktreeChoice::Managed, _) => None,
                    (WorktreeChoice::Default, _) if is_path => default_external,
                    (WorktreeChoice::Default, SessionKind::LocalBranch { name }) => self
                        .existing_worktree(repo.id, name)
                        .await
                        .map(|(path, shown)| {
                            announce = Some(t(
                                Message::SerpSessionUsingWorktree,
                                &[("name", name), ("shown", &shown)],
                            ));
                            path
                        }),
                    _ => None,
                };
                if let Some(path) = external {
                    body["external_worktree"] = json!(path);
                }
                let (id, existed) = self.create_session(body).await?;
                // Said only once the session was really created with it.
                if !existed && let Some(line) = announce {
                    eprintln!("{line}");
                }
                (id, existed)
            }
        };
        // New or existing, the same shape: the session as `GET` reports it.
        // A plain read: it neither touches the session nor gives a managed one
        // its worktree (docs/design.md §42), so `worktree_status` can be
        // `unassigned` here; opening it in the app does that.
        let session = self.client.get(&format!("/api/sessions/{id}")).await?;
        if existed
            && let Some(base) = &base
            && let Some(current) = session.get("base_ref").and_then(Value::as_str)
            && current != base
        {
            eprintln!(
                "{}",
                t(
                    Message::SerpSessionBaseNote,
                    &[("current", current), ("base", base)],
                )
            );
        }
        if json {
            print_json(&session);
        } else {
            let message = if existed {
                Message::SerpSessionAlreadyExists
            } else {
                Message::SerpSessionCreated
            };
            println!(
                "{}",
                t(
                    message,
                    &[
                        ("id", &id.to_string()),
                        ("label", &label),
                        ("repo", &repo.full_name()),
                    ],
                )
            );
        }
        if open {
            self.open_session(id, !json).await?;
        }
        Ok(())
    }

    /// The number of the open pull request of `branch`
    /// (`GET /api/repos/{id}/branch-pull`, docs/design.md §3). A failure of
    /// the lookup itself (GitHub, the token) is `CliError::Api`.
    async fn branch_pull(&self, repo_id: i64, branch: &str) -> Result<Option<u64>> {
        #[derive(Deserialize)]
        struct Response {
            pull_request: Option<PullNumber>,
        }
        #[derive(Deserialize)]
        struct PullNumber {
            number: u64,
        }
        let response: Response = self
            .client
            .get_as(&format!(
                "/api/repos/{repo_id}/branch-pull?branch={}",
                form_urlencoded::byte_serialize(branch.as_bytes()).collect::<String>()
            ))
            .await?;
        Ok(response.pull_request.map(|pr| pr.number))
    }

    /// `POST /api/sessions`; a 409 is the existing session (success).
    async fn create_session(&self, body: Value) -> Result<(i64, bool)> {
        match self
            .client
            .request(Method::POST, "/api/sessions", Some(body))
            .await
        {
            Ok(value) => {
                let id = value
                    .get("id")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| CliError::Failed(t(Message::SerpSessionNoId, &[])))?;
                Ok((id, false))
            }
            Err(CliError::Api(f)) if f.status == 409 => {
                let Some(id) = f.body.get("existing_session_id").and_then(Value::as_i64) else {
                    return Err(CliError::Api(f));
                };
                Ok((id, true))
            }
            Err(e) => Err(e),
        }
    }

    /// The existing worktree whose branch is `branch` (the default for a new
    /// branch session, like the web form; docs/design.md §1). Any failure to
    /// ask means Managed, as in the web.
    /// Returns the path to send and the path to show.
    async fn existing_worktree(&self, repo_id: i64, branch: &str) -> Option<(String, String)> {
        let rows: Vec<WorktreeRow> = self
            .client
            .get_as(&format!("/api/repos/{repo_id}/worktrees"))
            .await
            .ok()?;
        let row = rows
            .into_iter()
            .find(|r| r.branch.as_deref() == Some(branch))?;
        let path = row.path.to_str()?.to_string();
        let shown = row.display_path.unwrap_or_else(|| path.clone());
        Some((path, shown))
    }

    pub async fn session_list(&self, repo: Option<&RepoRef>, json: bool) -> Result<()> {
        let repos = self.repos().await?;
        let only = repo
            .map(|spec| pick_repo(&repos, spec).map(|r| r.id))
            .transpose()
            .map_err(|e| CliError::Failed(e.message(crate::lang::current())))?;
        let kept: Vec<(Value, SessionRow)> = self
            .sessions_raw()
            .await?
            .into_iter()
            .filter(|(_, row)| only.is_none_or(|id| id == row.repo_id))
            .collect();
        if json {
            print_json(&Value::Array(kept.into_iter().map(|(v, _)| v).collect()));
            return Ok(());
        }
        let rows: Vec<Vec<String>> = kept
            .iter()
            .map(|(_, s)| {
                let repo = repos
                    .iter()
                    .find(|r| r.id == s.repo_id)
                    .map(RepoRow::full_name)
                    .unwrap_or_else(|| format!("#{}", s.repo_id));
                vec![
                    s.id.to_string(),
                    repo,
                    kind_label(&s.kind),
                    s.title.clone().unwrap_or_default(),
                ]
            })
            .collect();
        print_table(&["ID", "REPO", "TARGET", "TITLE"], &rows);
        Ok(())
    }

    /// Finds the session a `<target>` + `--type` names.
    async fn locate(&self, target: Target) -> Result<SessionRow> {
        let sessions = self.sessions().await?;
        if let Target::Id(id) = target {
            return match sessions.into_iter().find(|s| s.id == id) {
                Some(s) => Ok(s),
                None => fail(t(
                    Message::SerpSessionNoSessionId,
                    &[("id", &id.to_string())],
                )),
            };
        }
        if let Target::Path(raw, _) = &target {
            let path = self.path_target(raw)?;
            let repo = self.path_repo(&path, false).await?;
            return match find_path_session(
                &sessions,
                repo.id,
                &path.toplevel,
                &path.branch,
                // Nothing is created, so the kind has nothing to choose.
                PathKind::Auto,
            ) {
                Some(s) => Ok(s.clone()),
                None => fail(t(
                    Message::SerpSessionNoWorktreeSession,
                    &[
                        ("path", &path.toplevel.display().to_string()),
                        ("branch", &path.branch),
                        ("repo", &repo.full_name()),
                    ],
                )),
            };
        }
        let Some((named, wanted, _)) = target.into_kind() else {
            return fail(t(Message::SerpTargetUnexpected, &[]));
        };
        let repos = self.repos().await?;
        let repo = self.repo_for(&repos, named.as_ref())?;
        match sessions
            .into_iter()
            .find(|s| s.repo_id == repo.id && s.kind == wanted)
        {
            Some(s) => Ok(s),
            None => fail(not_found_message(
                &wanted,
                &repo.full_name(),
                crate::lang::current(),
            )),
        }
    }

    pub async fn session_open(&self, raw_target: &str, target: Target) -> Result<()> {
        if is_app(&self.client.server) {
            return self
                .hand_to_app(raw_target, target, WorktreeChoice::Default, false, false)
                .await;
        }
        let session = self.locate(target).await?;
        self.open_session(session.id, true).await
    }

    /// `session url`: the web URL of a session, on stdout (docs/design.md §30,
    /// §107). Never opens anything, for the app too.
    pub async fn session_url(&self, target: Target, review_only: bool) -> Result<()> {
        let session = self.locate(target).await?;
        println!(
            "{}",
            browser_url(&self.client.server, session.id, None, review_only)
        );
        Ok(())
    }

    pub async fn session_refresh(&self, target: Target) -> Result<()> {
        let session = self.locate(target).await?;
        let outcome = self
            .client
            .request(
                Method::POST,
                &format!("/api/sessions/{}/refresh", session.id),
                None,
            )
            .await?;
        let short = |key: &str| {
            outcome
                .get(key)
                .and_then(Value::as_str)
                .map(|s| s.chars().take(7).collect::<String>())
                .unwrap_or_default()
        };
        match outcome.get("type").and_then(Value::as_str) {
            // The head is the same: only the base moved (docs/design.md §1 "base の tip の追従").
            Some("updated") if outcome.get("old_head") == outcome.get("new_head") => println!(
                "{}",
                t(
                    Message::SerpSessionBaseRefreshed,
                    &[("id", &session.id.to_string())],
                )
            ),
            Some("updated") => println!(
                "{}",
                t(
                    Message::SerpSessionRefreshed,
                    &[
                        ("id", &session.id.to_string()),
                        ("old", &short("old_head")),
                        ("new", &short("new_head")),
                    ],
                )
            ),
            _ => println!(
                "{}",
                t(
                    Message::SerpSessionUpToDate,
                    &[("id", &session.id.to_string())],
                )
            ),
        }
        Ok(())
    }

    /// `session status` (docs/design.md §30): the Viewed counts of the
    /// located session from `GET /api/sessions/{id}/progress`. Only the list
    /// and that endpoint are read, so `last_opened_at` does not move.
    pub async fn session_status(&self, target: Target, json: bool) -> Result<()> {
        let session = self.locate(target).await?;
        let progress = self
            .client
            .get(&format!("/api/sessions/{}/progress", session.id))
            .await?;
        if json {
            // The progress response plus the language `serp` speaks, which
            // the Claude Code mod uses for its own messages (§30, §35). A
            // response that is not an object is printed as it is.
            let mut progress = progress;
            if let Some(object) = progress.as_object_mut() {
                object.insert("language".into(), json!(crate::lang::current().code()));
            }
            print_json(&progress);
            return Ok(());
        }
        let Some(state) = progress_text(&progress) else {
            return fail(t(Message::SerpSessionUnexpectedProgress, &[]));
        };
        let label = match &session.kind {
            SessionKind::PullRequest { number } => format!("PR #{number}"),
            SessionKind::LocalBranch { name } => name.clone(),
        };
        println!("{label}  {state}");
        Ok(())
    }

    pub async fn session_remove(&self, target: Target) -> Result<()> {
        let session = self.locate(target).await?;
        self.client
            .request(
                Method::DELETE,
                &format!("/api/sessions/{}", session.id),
                None,
            )
            .await?;
        println!(
            "{}",
            t(
                Message::SerpSessionRemoved,
                &[
                    ("id", &session.id.to_string()),
                    ("label", &kind_text(&session.kind, crate::lang::current())),
                ],
            )
        );
        Ok(())
    }

    /// `session add --open` / `session open` against the app (docs/design.md
    /// §30 "`--open`"): does only what can be done here (the worktree of a
    /// path target) and sends `POST /api/open-requests`; the server finds or
    /// creates the session and switches the window whether or not `serp`
    /// stays. With `json`, polls the request and prints the session like
    /// `session add --json`; a failure there was queued for the app's dialog
    /// by the server, so it is [`CliError::Reported`].
    async fn hand_to_app(
        &self,
        raw_target: &str,
        target: Target,
        worktree: WorktreeChoice,
        create: bool,
        json: bool,
    ) -> Result<()> {
        let spec = match target {
            Target::Pr(t) => json!({
                "type": "pr",
                "repo": t.repo.map(|r| r.to_string()),
                "number": t.number,
            }),
            Target::Branch { name, base } => {
                json!({ "type": "branch", "name": name, "base": base })
            }
            Target::Id(id) => json!({ "type": "id", "id": id }),
            Target::Path(raw, path_kind) => {
                let path = self.path_target(&raw)?;
                json!({
                    "type": "path",
                    "toplevel": path_str(&path.toplevel)?,
                    "common_dir": path_str(&path.common_dir)?,
                    "branch": path.branch,
                    "path_kind": match path_kind {
                        PathKind::Auto => "auto",
                        PathKind::Branch => "branch",
                        PathKind::Pr => "pr",
                    },
                })
            }
        };
        let worktree = match worktree {
            WorktreeChoice::Default => json!("default"),
            WorktreeChoice::Managed => json!("managed"),
            WorktreeChoice::Path(path) => {
                json!({ "path": path_str(&absolutize(&self.cwd, &path))? })
            }
        };
        let body = json!({
            "target": truncate_utf8(raw_target, CLI_ERROR_MAX_BYTES),
            "spec": spec,
            "create": create,
            "worktree": worktree,
            // Only some targets need it; a path that is not UTF-8 is left out.
            "cwd": self.cwd.to_str(),
        });
        allow_set_foreground(&self.client.server);
        let accepted = self
            .client
            .request(Method::POST, "/api/open-requests", Some(body))
            .await?;
        bring_app_to_front(&self.client.server);
        // From here the server owns the request (and its dialog): nothing that
        // goes wrong in `serp` is sent to `/api/cli-errors`.
        let id = request_id(&accepted).map_err(after_accept)?;
        if !json {
            println!("{}", t(Message::SerpOpenOpening, &[]));
            return Ok(());
        }
        loop {
            let result = self
                .client
                .get(&format!("/api/open-requests/{id}"))
                .await
                .map_err(after_accept)?;
            match classify(&result, crate::lang::current()) {
                Polled::Running => tokio::time::sleep(OPEN_POLL).await,
                Polled::Done => {
                    for note in notes_of(&result) {
                        eprintln!("{note}");
                    }
                    print_json(result.get("session").unwrap_or(&Value::Null));
                    return Ok(());
                }
                Polled::Failed(message) => {
                    for note in notes_of(&result) {
                        eprintln!("{note}");
                    }
                    return Err(CliError::Reported(message));
                }
                Polled::Unexpected(message) => return Err(CliError::Failed(message)),
            }
        }
    }

    /// Passes the result of `session add --open` / `session open` through; if
    /// it failed with exit 1 and the server is the app, also shows the failure
    /// there (docs/design.md §32 "`--open` の失敗をアプリに出す"). Exit 2 and 3
    /// are not sent, and a failed request changes nothing.
    pub async fn show_open_failure(&self, raw_target: &str, result: Result<()>) -> Result<()> {
        let Err(error) = &result else {
            return result;
        };
        if error.exit_code() != 1
            || matches!(error, CliError::Reported(_))
            || !is_app(&self.client.server)
        {
            return result;
        }
        let body = json!({
            "target": truncate_utf8(raw_target, CLI_ERROR_MAX_BYTES),
            "message": truncate_utf8(&error.message(), CLI_ERROR_MAX_BYTES),
        });
        allow_set_foreground(&self.client.server);
        if self
            .client
            .request(
                Method::POST,
                serpiff_core::server_file::CLI_ERRORS_PATH,
                Some(body),
            )
            .await
            .is_ok()
        {
            bring_app_to_front(&self.client.server);
        }
        result
    }

    /// `--open` for `serve`: the browser (the app takes `hand_to_app`).
    async fn open_session(&self, id: i64, announce: bool) -> Result<()> {
        let url = browser_url(&self.client.server, id, None, false);
        open::that_detached(&url).map_err(|e| {
            CliError::Failed(t(
                Message::SerpOpenBrowserFailed,
                &[("error", &e.to_string())],
            ))
        })?;
        if announce {
            println!("{}", t(Message::SerpOpenOpened, &[("id", &id.to_string())]));
        }
        Ok(())
    }
}

/// The id of `POST /api/open-requests`' 202.
fn request_id(accepted: &Value) -> Result<u64> {
    accepted
        .get("id")
        .and_then(Value::as_u64)
        .ok_or_else(|| CliError::Failed(t(Message::SerpOpenNoId, &[])))
}

/// An error after the server took the request: exit 1 stays exit 1 but is not
/// sent to `/api/cli-errors` (the server queues its own); exit 3 is kept.
fn after_accept(error: CliError) -> CliError {
    if error.exit_code() == 1 {
        CliError::Reported(error.message())
    } else {
        error
    }
}

/// How a `GET /api/open-requests/{id}` stands.
#[derive(Debug, PartialEq, Eq)]
enum Polled {
    Running,
    Done,
    /// The server failed the request (and queued the dialog).
    Failed(String),
    /// A state or shape the server should not produce; a bug, shown (and
    /// queued) like any other failure of `serp`.
    Unexpected(String),
}

fn classify(result: &Value, lang: Lang) -> Polled {
    match result.get("state").and_then(Value::as_str) {
        Some("running") => Polled::Running,
        Some("done") => Polled::Done,
        Some("failed") => {
            Polled::Failed(result.get("message").and_then(Value::as_str).map_or_else(
                || Message::SerpOpenFailedDefault.format(lang, &[]),
                str::to_string,
            ))
        }
        other => {
            let state = other.map_or_else(
                || Message::SerpOpenStateNone.format(lang, &[]),
                str::to_string,
            );
            Polled::Unexpected(Message::SerpOpenUnexpectedState.format(lang, &[("state", &state)]))
        }
    }
}

/// `notes` of a `GET /api/open-requests/{id}`.
fn notes_of(result: &Value) -> Vec<&str> {
    result
        .get("notes")
        .and_then(Value::as_array)
        .map(|notes| notes.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default()
}

/// How often `--json` asks the server whether the request has ended.
const OPEN_POLL: std::time::Duration = std::time::Duration::from_millis(200);

/// The human text of a `/progress` response (docs/design.md §30): files and
/// units, or `no changes`. A server older than the file counts (no
/// `files_*`) gets just `viewed/total viewed`. `None` if the counts are not
/// there at all.
fn progress_text(progress: &Value) -> Option<String> {
    let count = |key: &str| progress.get(key).and_then(Value::as_u64);
    let (total, viewed) = (count("total")?, count("viewed")?);
    if total == 0 {
        return Some("no changes".to_string());
    }
    Some(match (count("files_total"), count("files_viewed")) {
        (Some(files_total), Some(files_viewed)) => {
            format!("{files_viewed}/{files_total} ({viewed}/{total}) viewed")
        }
        _ => format!("{viewed}/{total} viewed"),
    })
}

pub(crate) mod worktree;

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(n: u64) -> Target {
        Target::Pr(PrTarget {
            repo: None,
            number: n,
        })
    }

    fn branch(name: &str, base: Option<&str>) -> Target {
        Target::Branch {
            name: name.into(),
            base: base.map(str::to_string),
        }
    }

    fn auto(t: &str) -> std::result::Result<Target, String> {
        parse_target(t, None, true, Lang::En)
    }

    #[test]
    fn detects_the_kind() {
        assert_eq!(auto("12").unwrap(), pr(12));
        assert_eq!(auto("#3").unwrap(), pr(3));
        assert!(matches!(auto("o/r#3").unwrap(), Target::Pr(_)));
        assert!(matches!(
            auto("https://github.com/o/r/pull/3").unwrap(),
            Target::Pr(_)
        ));
        assert_eq!(auto("feat/x").unwrap(), branch("feat/x", None));
        assert_eq!(auto(" feat/x ").unwrap(), branch("feat/x", None));
        assert_eq!(
            auto("main...feat/x").unwrap(),
            branch("feat/x", Some("main"))
        );
        assert_eq!(
            auto("origin/main...feat/x").unwrap(),
            branch("feat/x", Some("origin/main"))
        );
        // A malformed PR shape stays a PR error, with a hint for branches.
        let err = auto("fix#12x").unwrap_err();
        assert!(err.contains("--type branch"), "{err}");
        // `...` wins over `#`; surrounding spaces are ignored for every kind.
        assert_eq!(auto("main...fix#1").unwrap(), branch("fix#1", Some("main")));
        assert_eq!(auto(" 12").unwrap(), pr(12));
        assert_eq!(
            parse_target(" 12 ", Some(TargetType::Id), false, Lang::En).unwrap(),
            Target::Id(12)
        );
        assert_eq!(
            parse_target(" #3", Some(TargetType::Pr), true, Lang::En).unwrap(),
            pr(3)
        );
        // URL-like values are PR-shaped; the URL error has no branch hint.
        for url in ["https://example.com/o/r/pull/1", "github.com/o/r/pull/1"] {
            let err = auto(url).unwrap_err();
            assert!(!err.contains("--type branch"), "{err}");
        }
    }

    #[test]
    fn rejects_two_dots_and_bad_triple_dots() {
        let err = auto("main..feat").unwrap_err();
        assert!(err.contains("..."), "{err}");
        for bad in [
            "...feat",
            "a..b...c",
            "main...",
            "...",
            "a...b...c",
            "a....b",
            "  ...b",
            "a...  ",
            "a.....b",
        ] {
            assert!(auto(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn explicit_types() {
        let pr_ty = Some(TargetType::Pr);
        let br_ty = Some(TargetType::Branch);
        assert_eq!(parse_target("#3", pr_ty, true, Lang::En).unwrap(), pr(3));
        assert!(parse_target("x", pr_ty, true, Lang::En).is_err());
        assert!(parse_target("a...b", pr_ty, true, Lang::En).is_err());
        // --type branch reads a number as a branch name.
        assert_eq!(
            parse_target("123", br_ty, true, Lang::En).unwrap(),
            branch("123", None)
        );
        assert_eq!(
            parse_target("main...123", br_ty, true, Lang::En).unwrap(),
            branch("123", Some("main"))
        );
        assert!(parse_target("  ", br_ty, true, Lang::En).is_err());
        assert!(parse_target("a..b", br_ty, true, Lang::En).is_err());
        let id = Some(TargetType::Id);
        assert_eq!(
            parse_target("12", id, false, Lang::En).unwrap(),
            Target::Id(12)
        );
        assert!(parse_target("x", id, false, Lang::En).is_err());
    }

    #[test]
    fn worktree_values() {
        assert_eq!(
            parse_worktree(None, Lang::En).unwrap(),
            WorktreeChoice::Default
        );
        assert_eq!(
            parse_worktree(Some(":managed"), Lang::En).unwrap(),
            WorktreeChoice::Managed
        );
        assert_eq!(
            parse_worktree(Some("./:managed"), Lang::En).unwrap(),
            WorktreeChoice::Path("./:managed".into())
        );
        assert_eq!(
            parse_worktree(Some("../wt"), Lang::En).unwrap(),
            WorktreeChoice::Path("../wt".into())
        );
        let err = parse_worktree(Some(":foo"), Lang::En).unwrap_err();
        assert!(err.contains("./:foo") && err.contains(":managed"), "{err}");
        assert!(parse_worktree(Some(":"), Lang::En).is_err());
        assert!(parse_worktree(Some(""), Lang::En).is_err());
    }

    #[test]
    fn not_found_hints_at_pr_number_for_branches_only() {
        let branch = SessionKind::LocalBranch { name: "x".into() };
        let msg = not_found_message(&branch, "o/r", Lang::En);
        assert!(msg.starts_with("no session for branch x in o/r"), "{msg}");
        assert!(msg.contains("named by the PR number"), "{msg}");
        let msg = not_found_message(&SessionKind::PullRequest { number: 3 }, "o/r", Lang::En);
        assert_eq!(msg, "no session for PR #3 in o/r");
    }

    #[test]
    fn the_sentences_follow_the_language_they_are_given() {
        let branch = SessionKind::LocalBranch { name: "x".into() };
        assert_eq!(
            not_found_message(&branch, "o/r", Lang::Ja),
            "o/rにブランチxのセッションがありません\
（Pull Requestに切り替わったセッションはPRの番号で指定します）"
        );
        assert_eq!(
            not_found_message(&SessionKind::PullRequest { number: 3 }, "o/r", Lang::Ja),
            "o/rにPR #3のセッションがありません"
        );
        let err = parse_target("main...", None, true, Lang::Ja).unwrap_err();
        assert!(err.contains("の両側を空にしないでください"), "{err}");
        // The hint is joined after the user's text, which may hold braces.
        let err = parse_target("fix#{target}", None, true, Lang::Ja).unwrap_err();
        assert!(err.contains("`fix#{target}`というブランチなら"), "{err}");
        assert_eq!(
            parse_worktree(Some(""), Lang::Ja).unwrap_err(),
            "--worktreeの値が正しくありません。パスが空です"
        );
    }

    #[test]
    fn base_is_only_for_add() {
        let err = parse_target("main...feat", None, false, Lang::En).unwrap_err();
        assert!(err.contains("only used by `session add`"), "{err}");
        let err = parse_target("main..feat", None, false, Lang::En).unwrap_err();
        assert!(err.contains("only used by `session add`"), "{err}");
        assert!(parse_target("main...feat", Some(TargetType::Branch), false, Lang::En).is_err());
        assert_eq!(
            parse_target("feat", None, false, Lang::En).unwrap(),
            branch("feat", None)
        );
    }

    #[test]
    fn path_shapes() {
        for p in [
            "/abs/x",
            ".",
            "./x",
            "../x",
            "..",
            "~",
            "~/x",
            "./a...b",
            "C:\\x",
            "c:/x",
            "D:\\",
            "\\\\server\\share",
            ".hidden",
        ] {
            assert!(is_path_shape(p), "{p:?}");
            assert_eq!(
                auto(p).unwrap(),
                Target::Path(p.to_string(), PathKind::Auto),
                "{p:?}"
            );
        }
        for p in [
            "feat/x",
            "12",
            "#3",
            "o/r#3",
            "main...feat",
            "C",
            "C:",
            "C:x",
            "https://x/y",
        ] {
            assert!(!is_path_shape(p), "{p:?}");
        }
        // Trimmed. `--type pr` / `branch` still read a path (and pick the
        // kind); `--type id` does not.
        assert_eq!(
            auto(" ./x ").unwrap(),
            Target::Path("./x".into(), PathKind::Auto)
        );
        assert_eq!(
            parse_target("./x", Some(TargetType::Pr), true, Lang::En).unwrap(),
            Target::Path("./x".into(), PathKind::Pr)
        );
        assert_eq!(
            parse_target("~/x", Some(TargetType::Branch), true, Lang::En).unwrap(),
            Target::Path("~/x".into(), PathKind::Branch)
        );
        assert!(parse_target("/x", Some(TargetType::Id), true, Lang::En).is_err());
        // A value that is not path-shaped is read by its type as before.
        assert_eq!(
            parse_target("123", Some(TargetType::Branch), true, Lang::En).unwrap(),
            branch("123", None)
        );
        assert!(parse_target("x", Some(TargetType::Pr), true, Lang::En).is_err());
    }

    #[test]
    fn resolves_paths() {
        let cwd = Path::new("/work/repo");
        let home = Some(Path::new("/home/me"));
        let r = |raw| resolve_path(raw, cwd, home, Lang::En).unwrap();
        assert_eq!(r("~"), PathBuf::from("/home/me"));
        assert_eq!(r("~/wt/a"), PathBuf::from("/home/me/wt/a"));
        assert_eq!(r("/abs/x"), PathBuf::from("/abs/x"));
        assert_eq!(r("."), PathBuf::from("/work/repo/."));
        assert_eq!(r("../x"), PathBuf::from("/work/repo/../x"));
        assert_eq!(r("~other"), PathBuf::from("/work/repo/~other"));
        assert!(resolve_path("~/x", cwd, None, Lang::En).is_err());
    }

    #[test]
    fn truncates_at_a_character_boundary() {
        assert_eq!(truncate_utf8("abc", 8192), "abc");
        assert_eq!(truncate_utf8("abcdef", 3), "abc");
        // "あ" is 3 bytes: a cut inside it backs up to the previous boundary.
        assert_eq!(truncate_utf8("あいう", 7), "あい");
        assert_eq!(truncate_utf8("あいう", 6), "あい");
        assert_eq!(truncate_utf8("あいう", 2), "");
        let long = "😀".repeat(3000);
        let cut = truncate_utf8(&long, CLI_ERROR_MAX_BYTES);
        assert!(cut.len() <= CLI_ERROR_MAX_BYTES && cut.len() > CLI_ERROR_MAX_BYTES - 4);
    }

    fn row(id: i64, repo_id: i64, kind: SessionKind, path: &Path, opened: &str) -> SessionRow {
        SessionRow {
            id,
            repo_id,
            kind,
            title: None,
            base_ref: "main".into(),
            worktree_path: path.to_path_buf(),
            last_opened_at: opened.to_string(),
            develop: false,
            worktree_mode: None,
            develop_position: None,
        }
    }

    #[test]
    fn only_the_servers_own_answer_counts_as_a_failed_lookup() {
        let api = |status| {
            CliError::Api(crate::client::ApiFailure {
                status,
                message: "boom".into(),
                body: Value::Null,
            })
        };
        let pr = SessionKind::PullRequest { number: 7 };
        let sessions = [row(5, 1, pr.clone(), Path::new("/a"), "t")];
        let decide = |lookup, kind, repo| {
            decide_after_lookup(lookup, kind, "feat", "o/r", repo, &sessions, Lang::En)
        };
        let d = decide(Ok(Some(7)), PathKind::Pr, 1).unwrap();
        assert_eq!(d.found, Some((5, pr)));
        let d = decide(Err(api(401)), PathKind::Auto, 1).unwrap();
        assert_eq!(
            d.note.map(|n| n.to_string()).as_deref(),
            Some(
                "note: could not look up the pull request of feat (boom); creating a branch session"
            )
        );
        let err = decide(Err(api(502)), PathKind::Pr, 1).unwrap_err();
        assert_eq!(
            err.message(),
            "could not look up the pull request of feat (boom)"
        );
        assert_eq!(err.exit_code(), 1);
        // Anything but the server's own answer is passed on (exit 3).
        let err = decide(Err(CliError::NotRunning), PathKind::Auto, 1).unwrap_err();
        assert_eq!(err.exit_code(), 3);
    }

    #[test]
    fn errors_after_the_server_took_the_request_are_never_queued() {
        let api = CliError::Api(crate::client::ApiFailure {
            status: 404,
            message: "gone".into(),
            body: Value::Null,
        });
        let e = after_accept(api);
        assert!(matches!(e, CliError::Reported(ref m) if m == "gone"));
        assert_eq!(e.exit_code(), 1);
        let e = after_accept(request_id(&json!({})).unwrap_err());
        assert!(matches!(e, CliError::Reported(_)));
        assert_eq!(e.exit_code(), 1);
        // Not running stays exit 3.
        assert_eq!(after_accept(CliError::NotRunning).exit_code(), 3);
        assert_eq!(request_id(&json!({ "id": 4 })).unwrap(), 4);
    }

    #[test]
    fn progress_text_falls_back_without_file_counts() {
        let full = json!({ "total": 88, "viewed": 76, "files_total": 30, "files_viewed": 12 });
        assert_eq!(progress_text(&full).unwrap(), "12/30 (76/88) viewed");
        // An older server has no `files_*`.
        let old = json!({ "total": 88, "viewed": 76 });
        assert_eq!(progress_text(&old).unwrap(), "76/88 viewed");
        let none = json!({ "total": 0, "viewed": 0 });
        assert_eq!(progress_text(&none).unwrap(), "no changes");
        assert_eq!(progress_text(&json!({ "total": 1 })), None);
    }

    #[test]
    fn only_failed_is_the_servers_reported_failure() {
        assert_eq!(
            classify(&json!({ "state": "running" }), Lang::En),
            Polled::Running
        );
        assert_eq!(
            classify(&json!({ "state": "done" }), Lang::En),
            Polled::Done
        );
        assert_eq!(
            classify(&json!({ "state": "failed", "message": "m" }), Lang::En),
            Polled::Failed("m".into())
        );
        assert!(matches!(
            classify(&json!({ "state": "weird" }), Lang::En),
            Polled::Unexpected(_)
        ));
        assert!(matches!(
            classify(&json!({}), Lang::En),
            Polled::Unexpected(_)
        ));
    }
}
