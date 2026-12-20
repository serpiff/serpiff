//! Shell completion (docs/design.md §31): the candidates `CompleteEnv`
//! asks for on each Tab, and `serp completion <shell>`.
//!
//! Candidate functions are synchronous (clap_complete calls them from
//! `main` before anything else runs), so the ones that need the server build
//! a small runtime of their own. They never start the app, never print an
//! error, and give up after [`LIMIT`].

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use clap::builder::StyledStr;
use clap_complete::engine::CompletionCandidate;
use serpiff_core::server_file::server_file_path;
use serpiff_core::store::SessionKind;

use crate::client::Client;
use crate::commands::worktree::{DevRepo, build_groups};
use crate::commands::{SessionRow, TargetType};
use crate::resolve::{RepoRow, infer_repo, pick_repo};
use crate::target::RepoRef;

/// The environment variable that switches `serp` into completion mode.
pub const ENV_VAR: &str = "_SERP_COMPLETE";

/// How long the requests to the server may take in total.
const LIMIT: Duration = Duration::from_millis(500);

/// `-C` and `--type` as typed so far.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Line {
    pub dir: Option<PathBuf>,
    pub ty: Option<TargetType>,
    /// `--repo` (`serp worktree`).
    pub repo: Option<String>,
}

/// The words of `serp -- serp session open ...` that were typed before the
/// word being completed (without the binary's name). bash, zsh and elvish
/// pass every word of the line and say which one is being completed in
/// `_CLAP_COMPLETE_INDEX` (`index`, counting the binary's name as 0); fish
/// and a missing index mean the last word. Words after the cursor are not
/// read. A call without `--` (never from a shell) is read as the plain
/// command line.
pub fn typed_words(args: &[OsString], index: Option<usize>) -> &[OsString] {
    let rest = args.get(1..).unwrap_or_default();
    let after = match rest.iter().position(|a| a == "--") {
        Some(i) => &rest[i + 1..],
        None => rest,
    };
    let index = index
        .unwrap_or_else(|| after.len().saturating_sub(1))
        .min(after.len());
    after.get(1..index).unwrap_or_default()
}

/// Reads `-C`, `--type` and `--repo` out of the typed words. The last one wins, like
/// clap. A malformed value is ignored (clap will report it when the command
/// runs).
pub fn read_line(words: &[OsString]) -> Line {
    let parse_ty = |v: &OsStr| match v.to_str() {
        Some("pr") => Some(TargetType::Pr),
        Some("branch") => Some(TargetType::Branch),
        Some("id") => Some(TargetType::Id),
        _ => None,
    };
    let mut line = Line::default();
    let mut it = words.iter();
    while let Some(word) = it.next() {
        let Some(w) = word.to_str() else { continue };
        match w {
            "--" => break,
            "-C" => {
                if let Some(v) = it.next() {
                    line.dir = Some(PathBuf::from(v));
                }
            }
            "--type" => {
                if let Some(v) = it.next() {
                    line.ty = parse_ty(v);
                }
            }
            "--repo" => {
                if let Some(v) = it.next() {
                    line.repo = v.to_str().map(str::to_string);
                }
            }
            // Options whose value could be mistaken for a flag.
            "--worktree" | "--base" | "--name" | "--prompt-file" | "--model" | "--mode"
            | "--effort" => {
                it.next();
            }
            _ => {
                if let Some(v) = w.strip_prefix("--repo=") {
                    line.repo = Some(v.to_string());
                } else if let Some(v) = w.strip_prefix("--type=") {
                    line.ty = parse_ty(OsStr::new(v));
                } else if let Some(v) = w.strip_prefix("-C") {
                    // `-Cpath` and `-C=path`.
                    line.dir = Some(PathBuf::from(v.strip_prefix('=').unwrap_or(v)));
                }
            }
        }
    }
    line
}

/// The current command line, read from the process's arguments.
fn current_line() -> Line {
    let args: Vec<OsString> = std::env::args_os().collect();
    let index = std::env::var("_CLAP_COMPLETE_INDEX")
        .ok()
        .and_then(|i| i.parse().ok());
    read_line(typed_words(&args, index))
}

/// The directory `-C` (relative to the process's) points at, or the
/// process's own.
fn working_dir(line: &Line) -> Option<PathBuf> {
    let cwd = std::env::current_dir().ok()?;
    Some(match &line.dir {
        Some(dir) => cwd.join(expand_tilde(dir, home_dir().as_deref())),
        None => cwd,
    })
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// `~` and `~/...` as `home` (bash and zsh pass the word as typed). Other
/// forms (`~user`) are left alone.
pub fn expand_tilde(path: &Path, home: Option<&Path>) -> PathBuf {
    match (home, path.strip_prefix("~")) {
        (Some(home), Ok(rest)) => home.join(rest),
        _ => path.to_path_buf(),
    }
}

/// A value and its description, before it becomes a clap candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cand {
    pub value: String,
    pub help: Option<String>,
}

impl Cand {
    fn new(value: impl Into<String>, help: Option<String>) -> Cand {
        Cand {
            value: value.into(),
            help,
        }
    }
}

/// Whether a value is offered for the typed `current`: a prefix match, and
/// not a word starting with `#` (a comment in bash and fish).
fn keep(value: &str, current: &str) -> bool {
    value.starts_with(current) && !value.starts_with('#')
}

fn into_candidates(cands: Vec<Cand>, current: &OsStr) -> Vec<CompletionCandidate> {
    let Some(current) = current.to_str() else {
        return Vec::new();
    };
    cands
        .into_iter()
        .filter(|c| keep(&c.value, current))
        .map(|c| {
            CompletionCandidate::new(c.value).help(c.help.map(|h| StyledStr::from(one_line(&h))))
        })
        .collect()
}

/// Descriptions are one line (tab and newline end a fish candidate's value
/// and description).
fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// What the registered repos are called in candidates: `name`, or
/// `owner/name` when another repo has the same name (compared the way
/// `pick_repo` does).
pub fn repo_labels(repos: &[RepoRow]) -> Vec<String> {
    repos
        .iter()
        .map(|r| {
            let same = repos
                .iter()
                .filter(|o| o.name.eq_ignore_ascii_case(&r.name))
                .count();
            if same > 1 {
                r.full_name()
            } else {
                r.name.clone()
            }
        })
        .collect()
}

pub fn repo_candidates(repos: &[RepoRow]) -> Vec<Cand> {
    repos
        .iter()
        .zip(repo_labels(repos))
        .map(|(r, label)| Cand::new(label, Some(r.path.display().to_string())))
        .collect()
}

/// The session candidates for `open` / `refresh` / `remove` / `status`. `scope` is the
/// repo the directory is in (`None`: outside the registered repos).
pub fn session_candidates(
    repos: &[RepoRow],
    sessions: &[SessionRow],
    scope: Option<&RepoRow>,
    ty: Option<TargetType>,
) -> Vec<Cand> {
    let labels = repo_labels(repos);
    let label_of = |repo_id: i64| {
        repos
            .iter()
            .position(|r| r.id == repo_id)
            .map(|i| labels[i].clone())
    };
    let mut out = Vec::new();
    for s in sessions {
        if let Some(repo) = scope
            && s.repo_id != repo.id
        {
            continue;
        }
        // Outside a registered repo only the repo-qualified PR form (and
        // ids) can name a session.
        let outside = scope.is_none();
        match (&s.kind, ty) {
            (SessionKind::PullRequest { number }, None | Some(TargetType::Pr)) => {
                let value = if outside {
                    let Some(label) = label_of(s.repo_id) else {
                        continue;
                    };
                    format!("{label}#{number}")
                } else {
                    number.to_string()
                };
                out.push(Cand::new(value, s.title.clone()));
            }
            (SessionKind::LocalBranch { name }, None | Some(TargetType::Branch)) if !outside => {
                out.push(Cand::new(
                    name.clone(),
                    Some(format!("base {}", s.base_ref)),
                ));
            }
            (kind, Some(TargetType::Id)) => {
                let what = match kind {
                    SessionKind::PullRequest { number } => match &s.title {
                        Some(title) => format!("#{number} {title}"),
                        None => format!("#{number}"),
                    },
                    SessionKind::LocalBranch { name } => name.clone(),
                };
                let help = match (outside, label_of(s.repo_id)) {
                    (true, Some(label)) => format!("{label} {what}"),
                    _ => what,
                };
                out.push(Cand::new(s.id.to_string(), Some(help)));
            }
            _ => {}
        }
    }
    out
}

/// The `session add` candidates from the clone's local branches. A `current`
/// with `...` (`main...fe`) gets the branches appended after `main...`.
pub fn branch_candidates(branches: &[String], current: &str, ty: Option<TargetType>) -> Vec<Cand> {
    if ty == Some(TargetType::Pr) {
        return Vec::new();
    }
    let (base, rest) = match current.split_once("...") {
        Some((base, rest)) => (Some(base), rest),
        None => (None, current),
    };
    branches
        .iter()
        .filter(|b| b.starts_with(rest) && base != Some(b.as_str()))
        .map(|b| match base {
            Some(base) => Cand::new(format!("{base}...{b}"), None),
            None => Cand::new(b.clone(), None),
        })
        .collect()
}

/// Local branches of the clone at `dir`, most recently committed first.
fn local_branches(dir: &Path) -> Vec<String> {
    let out = Command::new("git")
        .args([
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:lstrip=2)",
            "refs/heads",
        ])
        .current_dir(dir)
        .output();
    match out {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .lines()
            // A word starting with `#` is a comment in bash and fish.
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

/// The registered repos (and sessions) of the running serpiff. Never starts
/// the app; any failure or a timeout is `None`.
fn fetch<R, S>(want_sessions: bool) -> Option<(Vec<R>, Vec<S>)>
where
    R: serde::de::DeserializeOwned,
    S: serde::de::DeserializeOwned,
{
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    rt.block_on(async {
        tokio::time::timeout(LIMIT, async {
            let path = server_file_path(&serpiff_core::config::dirs());
            let client = Client::connect_with(&path).ok()?;
            // A different API gives no candidates, and no error (§30
            // 「`serp` とサーバーの版の食い違い」).
            if !client.api_matches() {
                return None;
            }
            let repos = client.get_as::<Vec<R>>("/api/repos");
            let sessions = async {
                if want_sessions {
                    client.get_as::<Vec<S>>("/api/sessions").await
                } else {
                    Ok(Vec::new())
                }
            };
            let (repos, sessions) = tokio::join!(repos, sessions);
            Some((repos.ok()?, sessions.ok()?))
        })
        .await
        .ok()
        .flatten()
    })
}

/// `<repo>` (`repo remove`, `session list --repo`).
pub fn complete_repo(current: &OsStr) -> Vec<CompletionCandidate> {
    let cands = fetch::<RepoRow, SessionRow>(false)
        .map(|(repos, _)| repo_candidates(&repos))
        .unwrap_or_default();
    into_candidates(cands, current)
}

/// `<target>` of `session open` / `refresh` / `remove` / `url` / `status`.
pub fn complete_session_target(current: &OsStr) -> Vec<CompletionCandidate> {
    let line = current_line();
    let Some(cwd) = working_dir(&line) else {
        return Vec::new();
    };
    let cands = fetch(true)
        .map(|(repos, sessions)| {
            let scope = infer_repo(&repos, &cwd).ok();
            session_candidates(&repos, &sessions, scope, line.ty)
        })
        .unwrap_or_default();
    into_candidates(cands, current)
}

/// `<target>` of `session add`: the clone's local branches. Does not need
/// serpiff.
pub fn complete_add_target(current: &OsStr) -> Vec<CompletionCandidate> {
    let line = current_line();
    let (Some(cwd), Some(current_str)) = (working_dir(&line), current.to_str()) else {
        return Vec::new();
    };
    let cands = branch_candidates(&local_branches(&cwd), current_str, line.ty);
    into_candidates(cands, current)
}

/// The candidates for `<target>` of `worktree open` / `remove`: the worktrees of the Develop list
/// by name, each described as `<repo> · <branch>` (docs/design.md §62). `only` is the typed `--repo`.
pub fn worktree_candidates(
    repos: &[DevRepo],
    sessions: &[SessionRow],
    only: Option<&RepoRef>,
) -> Vec<Cand> {
    let only = only
        .and_then(|spec| pick_repo(repos, spec).ok())
        .map(|r| r.id);
    build_groups(sessions, repos, &Default::default())
        .into_iter()
        .filter(|g| only.is_none_or(|id| id == g.repo.id))
        .flat_map(|g| {
            let repo = g.repo.name;
            g.rows
                .into_iter()
                .map(move |r| Cand::new(r.name, Some(format!("{repo} · {}", r.branch))))
        })
        .collect()
}

/// The `--base` candidates: the remote branches of `origin` (`origin/main`), most recently
/// committed first, from the clone at `dir`.
pub fn base_candidates(dir: &Path) -> Vec<Cand> {
    let out = Command::new("git")
        .args([
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:lstrip=2)",
            "refs/remotes/origin",
        ])
        .current_dir(dir)
        .output();
    match out {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .lines()
            // `origin/HEAD` points at another one of them.
            .filter(|l| !l.is_empty() && *l != "origin/HEAD")
            .map(|l| Cand::new(l, None))
            .collect(),
        _ => Vec::new(),
    }
}

/// `--base` of `worktree add`: the remote branches of the clone of the typed `--repo` (found
/// through serpiff), else of the current directory's.
pub fn complete_base(current: &OsStr) -> Vec<CompletionCandidate> {
    let line = current_line();
    let Some(cwd) = working_dir(&line) else {
        return Vec::new();
    };
    let named = line.repo.as_deref().and_then(|r| r.parse::<RepoRef>().ok());
    let dir = match named {
        Some(spec) => {
            let Some((repos, _)) = fetch::<RepoRow, SessionRow>(false) else {
                return Vec::new();
            };
            let Ok(repo) = pick_repo(&repos, &spec) else {
                return Vec::new();
            };
            repo.path.clone()
        }
        None => cwd,
    };
    into_candidates(base_candidates(&dir), current)
}

/// `<target>` of `worktree open` / `chat` / `remove`.
pub fn complete_worktree_target(current: &OsStr) -> Vec<CompletionCandidate> {
    let line = current_line();
    let only = line.repo.as_deref().and_then(|r| r.parse::<RepoRef>().ok());
    let cands = fetch::<DevRepo, SessionRow>(true)
        .map(|(repos, sessions)| worktree_candidates(&repos, &sessions, only.as_ref()))
        .unwrap_or_default();
    into_candidates(cands, current)
}

/// The `--model` candidates: the aliases (a full model name is accepted too).
pub fn model_candidates() -> Vec<Cand> {
    ["fable", "opus", "sonnet", "haiku"]
        .into_iter()
        .map(|m| Cand::new(m, None))
        .collect()
}

/// The `--mode` candidates: the permission modes the server accepts.
pub fn mode_candidates() -> Vec<Cand> {
    serpiff_core::claude_chat::PERMISSION_MODES
        .iter()
        .map(|m| Cand::new(*m, None))
        .collect()
}

/// The `--effort` candidates: the efforts the server accepts.
pub fn effort_candidates() -> Vec<Cand> {
    serpiff_core::claude_chat::EFFORT_LEVELS
        .iter()
        .map(|e| Cand::new(*e, None))
        .collect()
}

/// `--model` of `worktree add` / `chat`.
pub fn complete_model(current: &OsStr) -> Vec<CompletionCandidate> {
    into_candidates(model_candidates(), current)
}

/// `--mode` of `worktree add` / `chat`.
pub fn complete_mode(current: &OsStr) -> Vec<CompletionCandidate> {
    into_candidates(mode_candidates(), current)
}

/// `--effort` of `worktree add` / `chat`.
pub fn complete_effort(current: &OsStr) -> Vec<CompletionCandidate> {
    into_candidates(effort_candidates(), current)
}

/// The shells `serp completion` accepts.
#[derive(Clone, Copy, clap::ValueEnum)]
pub enum ShellArg {
    Bash,
    Zsh,
    Fish,
    Powershell,
    Elvish,
}

impl ShellArg {
    fn name(self) -> String {
        clap::ValueEnum::to_possible_value(&self)
            .map(|v| v.get_name().to_string())
            .unwrap_or_default()
    }
}

/// The program the registration script calls back: `argv[0]`, made absolute
/// when it has a directory part (the same as `CompleteEnv`).
fn completer_path() -> String {
    let mut completer = PathBuf::from(std::env::args_os().next().unwrap_or_default());
    if let Ok(cwd) = std::env::current_dir()
        && completer.components().count() > 1
    {
        completer = cwd.join(completer);
    }
    completer.to_string_lossy().into_owned()
}

/// Writes the script that loads completions for `shell` to `out`.
pub fn write_script(shell: ShellArg, out: &mut dyn std::io::Write) -> std::io::Result<()> {
    let shells = clap_complete::env::Shells::builtins();
    let completer = shells
        .completer(&shell.name())
        .ok_or_else(|| std::io::Error::other("unsupported shell"))?;
    let cmd = <crate::Cli as clap::CommandFactory>::command();
    let name = cmd.get_name();
    completer.write_registration(ENV_VAR, name, name, &completer_path(), out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(words: &[&str]) -> Vec<OsString> {
        words.iter().map(OsString::from).collect()
    }

    fn repo(id: i64, owner: &str, name: &str) -> RepoRow {
        RepoRow {
            id,
            path: PathBuf::from(format!("/clones/{owner}-{name}")),
            owner: owner.into(),
            name: name.into(),
        }
    }

    fn pr(id: i64, repo_id: i64, number: u64, title: Option<&str>) -> SessionRow {
        SessionRow {
            id,
            repo_id,
            kind: SessionKind::PullRequest { number },
            title: title.map(str::to_string),
            base_ref: "main".into(),
            worktree_path: PathBuf::new(),
            last_opened_at: String::new(),
            develop: false,
            worktree_mode: None,
            develop_position: None,
        }
    }

    fn branch(id: i64, repo_id: i64, name: &str) -> SessionRow {
        SessionRow {
            id,
            repo_id,
            kind: SessionKind::LocalBranch { name: name.into() },
            title: None,
            base_ref: "main".into(),
            worktree_path: PathBuf::new(),
            last_opened_at: String::new(),
            develop: false,
            worktree_mode: None,
            develop_position: None,
        }
    }

    fn values(c: &[Cand]) -> Vec<&str> {
        c.iter().map(|c| c.value.as_str()).collect()
    }

    #[test]
    fn typed_words_drops_the_binary_and_the_current_word() {
        let args = os(&["serp", "--", "serp", "session", "open", "--type", "pr", "1"]);
        assert_eq!(
            typed_words(&args, None),
            &os(&["session", "open", "--type", "pr"])[..]
        );
        // bash: the cursor is on `open`; later words are not typed yet.
        assert_eq!(typed_words(&args, Some(2)), &os(&["session"])[..]);
        assert!(typed_words(&args, Some(0)).is_empty());
        assert_eq!(typed_words(&args, Some(99)).len(), 5);
        let args = os(&["serp", "--", "serp", ""]);
        assert!(typed_words(&args, None).is_empty());
        assert!(typed_words(&os(&["serp"]), None).is_empty());
        assert!(typed_words(&[], Some(3)).is_empty());
    }

    #[test]
    fn reads_dash_c_in_both_forms_and_the_last_wins() {
        let l = read_line(&os(&["-C", "a", "session", "open"]));
        assert_eq!(l.dir, Some(PathBuf::from("a")));
        let l = read_line(&os(&["-Cb", "session"]));
        assert_eq!(l.dir, Some(PathBuf::from("b")));
        let l = read_line(&os(&["-C", "a", "session", "-C=c", "open", "-Cd"]));
        assert_eq!(l.dir, Some(PathBuf::from("d")));
        assert_eq!(read_line(&os(&["session", "open"])), Line::default());
        // After `--` nothing is a flag; a --worktree value is not one either.
        let l = read_line(&os(&["session", "add", "--worktree", "-Cx", "--", "-Cy"]));
        assert_eq!(l.dir, None);
    }

    #[test]
    fn reads_type_in_both_forms_and_the_last_wins() {
        assert_eq!(read_line(&os(&["--type", "pr"])).ty, Some(TargetType::Pr));
        assert_eq!(
            read_line(&os(&["--type=branch"])).ty,
            Some(TargetType::Branch)
        );
        assert_eq!(
            read_line(&os(&["--type", "pr", "--type=id"])).ty,
            Some(TargetType::Id)
        );
        assert_eq!(read_line(&os(&["--type", "bogus"])).ty, None);
        assert_eq!(read_line(&os(&["--type"])).ty, None);
    }

    #[test]
    fn repo_labels_use_owner_only_for_shared_names() {
        let repos = [repo(1, "a", "x"), repo(2, "b", "X"), repo(3, "a", "y")];
        assert_eq!(repo_labels(&repos), ["a/x", "b/X", "y"]);
        let cands = repo_candidates(&repos);
        assert_eq!(cands[2].help.as_deref(), Some("/clones/a-y"));
    }

    #[test]
    fn inside_a_repo_prs_are_numbers_and_branches_are_names() {
        let repos = [repo(1, "o", "r"), repo(2, "o", "s")];
        let sessions = [
            pr(10, 1, 12, Some("Fix it")),
            branch(11, 1, "feat/x"),
            pr(12, 2, 7, None),
        ];
        let all = session_candidates(&repos, &sessions, Some(&repos[0]), None);
        assert_eq!(values(&all), ["12", "feat/x"]);
        assert_eq!(all[0].help.as_deref(), Some("Fix it"));
        let only_pr = session_candidates(&repos, &sessions, Some(&repos[0]), Some(TargetType::Pr));
        assert_eq!(values(&only_pr), ["12"]);
        let only_branch =
            session_candidates(&repos, &sessions, Some(&repos[0]), Some(TargetType::Branch));
        assert_eq!(values(&only_branch), ["feat/x"]);
        let ids = session_candidates(&repos, &sessions, Some(&repos[0]), Some(TargetType::Id));
        assert_eq!(values(&ids), ["10", "11"]);
        assert_eq!(ids[0].help.as_deref(), Some("#12 Fix it"));
        assert_eq!(ids[1].help.as_deref(), Some("feat/x"));
    }

    #[test]
    fn outside_a_repo_prs_are_repo_qualified_and_branches_are_left_out() {
        let repos = [repo(1, "o", "r"), repo(2, "p", "r"), repo(3, "o", "s")];
        let sessions = [
            pr(10, 1, 12, None),
            branch(11, 1, "feat/x"),
            pr(12, 3, 7, None),
        ];
        let all = session_candidates(&repos, &sessions, None, None);
        assert_eq!(values(&all), ["o/r#12", "s#7"]);
        assert!(session_candidates(&repos, &sessions, None, Some(TargetType::Branch)).is_empty());
        let ids = session_candidates(&repos, &sessions, None, Some(TargetType::Id));
        assert_eq!(values(&ids), ["10", "11", "12"]);
        assert_eq!(ids[1].help.as_deref(), Some("o/r feat/x"));
    }

    #[test]
    fn add_candidates_follow_the_typed_base() {
        let branches = [
            "main".to_string(),
            "feat/a".to_string(),
            "feat/b".to_string(),
        ];
        assert_eq!(
            values(&branch_candidates(&branches, "", None)),
            ["main", "feat/a", "feat/b"]
        );
        assert_eq!(
            values(&branch_candidates(&branches, "fe", None)),
            ["feat/a", "feat/b"]
        );
        assert_eq!(
            values(&branch_candidates(&branches, "main...", None)),
            ["main...feat/a", "main...feat/b"]
        );
        assert_eq!(
            values(&branch_candidates(
                &branches,
                "main...feat/a",
                Some(TargetType::Branch)
            )),
            ["main...feat/a"]
        );
        assert!(branch_candidates(&branches, "", Some(TargetType::Pr)).is_empty());
    }

    #[test]
    fn tilde_is_expanded_with_home() {
        let home = Path::new("/home/u");
        assert_eq!(expand_tilde(Path::new("~"), Some(home)), home);
        assert_eq!(
            expand_tilde(Path::new("~/a/b"), Some(home)),
            home.join("a/b")
        );
        assert_eq!(
            expand_tilde(Path::new("~x/a"), Some(home)),
            Path::new("~x/a")
        );
        assert_eq!(expand_tilde(Path::new("a/~"), Some(home)), Path::new("a/~"));
        assert_eq!(expand_tilde(Path::new("~/a"), None), Path::new("~/a"));
    }

    #[test]
    fn words_starting_with_hash_are_never_offered() {
        assert!(keep("feat/x", "fe"));
        assert!(!keep("feat/x", "x"));
        assert!(!keep("#odd", ""));
        assert!(keep("repo#12", "repo"));
    }

    #[test]
    fn reads_repo_for_the_worktree_commands() {
        assert_eq!(
            read_line(&os(&["--repo", "o/r"])).repo.as_deref(),
            Some("o/r")
        );
        assert_eq!(
            read_line(&os(&["--repo=r", "-C", "x"])).repo.as_deref(),
            Some("r")
        );
        assert_eq!(read_line(&os(&["worktree", "open"])).repo, None);
        // The value of `--base` is not read as a flag.
        assert_eq!(read_line(&os(&["--base", "-C"])).dir, None);
    }

    #[test]
    fn worktree_candidates_are_the_develop_rows_described_by_repo_and_branch() {
        use crate::commands::worktree::DevRepo;
        let dev_repo = |id: i64, name: &str| DevRepo {
            id,
            path: PathBuf::from(format!("/clones/{name}")),
            owner: "o".into(),
            name: name.into(),
            clone_session_id: None,
            clone_branch: Some("main".into()),
            clone_missing: false,
            develop_worktree_dir: PathBuf::new(),
            develop_position: None,
        };
        let session = |id: i64, repo_id: i64, branch: &str, path: &str, develop: bool| SessionRow {
            develop,
            worktree_path: PathBuf::from(path),
            ..self::branch(id, repo_id, branch)
        };
        let repos = [dev_repo(1, "a"), dev_repo(2, "b")];
        let sessions = [
            session(1, 1, "noi/x", "/dev/a/x", true),
            session(2, 2, "noi/y", "/dev/b/y", true),
            session(3, 2, "review", "/elsewhere/z", false),
        ];
        let c = worktree_candidates(&repos, &sessions, None);
        assert_eq!(values(&c), ["a", "x", "b", "y"]);
        assert_eq!(c[0].help.as_deref(), Some("a · main"));
        assert_eq!(c[1].help.as_deref(), Some("a · noi/x"));
        let only_b = worktree_candidates(&repos, &sessions, Some(&"b".parse().unwrap()));
        assert_eq!(values(&only_b), ["b", "y"]);
    }

    #[test]
    fn descriptions_stay_on_one_line() {
        assert_eq!(one_line("a\tb\n c"), "a b c");
    }
}
