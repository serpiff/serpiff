//! `serp worktree` (docs/design.md §62): the Develop mode's worktrees from a terminal.
//!
//! The list the commands work on is the Develop list of the screen (§59 「画面」): the sessions with
//! `develop` set, and each repository's own clone as its first row. [`build_groups`] is
//! `buildDevelopGroups` of `web/src/lib/develop.ts` in Rust, and [`name_from_branch`] is its
//! `nameFromBranch`, so the screen and the terminal name and order things the same way.

use std::cmp::Ordering;
use std::collections::HashMap;

use serpiff_core::session::WorktreeMode;

use super::*;
use crate::client::ApiFailure;
use crate::resolve::{RegisteredRepo, canon, git_paths};

/// The fields of a `GET /api/repos` row the Develop list looks at.
#[derive(Debug, Clone, Deserialize)]
pub struct DevRepo {
    pub id: i64,
    pub path: PathBuf,
    pub owner: String,
    pub name: String,
    /// The session of the clone's own path that is in the Develop list (the server compares paths).
    #[serde(default)]
    pub clone_session_id: Option<i64>,
    /// The branch the clone has checked out now (`null`: detached, or unreadable).
    #[serde(default)]
    pub clone_branch: Option<String>,
    #[serde(default)]
    pub clone_missing: bool,
    /// Where this repository's Develop worktrees go.
    #[serde(default)]
    pub develop_worktree_dir: PathBuf,
    /// The repository card's place among the repositories (§59 「カードと並べ替え」); `None`: never reordered.
    #[serde(default)]
    pub develop_position: Option<i64>,
}

impl RegisteredRepo for DevRepo {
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

/// One row of the Develop list.
#[derive(Debug, Clone)]
pub struct Row {
    /// `None`: the repository's own clone, which has no session yet.
    pub session: Option<SessionRow>,
    /// The worktree's directory (the session's, else the clone's).
    pub path: PathBuf,
    /// The worktree's directory name.
    pub name: String,
    pub branch: String,
    pub claude: Option<String>,
    pub is_clone: bool,
    pub deletable: bool,
}

/// A repository and its rows, in the order the screen draws them.
#[derive(Debug, Clone)]
pub struct Group {
    pub repo: DevRepo,
    pub rows: Vec<Row>,
}

/// The last segment of a path (either separator), ignoring a trailing one.
pub fn worktree_dir_name(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    match trimmed.rfind(['/', '\\']) {
        Some(i) => trimmed[i + 1..].to_string(),
        None => trimmed.to_string(),
    }
}

fn branch_of(session: &SessionRow) -> String {
    match &session.kind {
        SessionKind::LocalBranch { name } => name.clone(),
        SessionKind::PullRequest { number } => format!("#{number}"),
    }
}

/// The order ICU (`localeCompare('en')`, what the screen sorts with) gives ASCII punctuation:
/// `a b` < `a_b` < `a-b` < `a,b` < … Each is before digits, which are before letters.
const PUNCT_ORDER: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";

/// How `web/src/lib/develop.ts` orders names: `localeCompare('en', { numeric: true,
/// sensitivity: 'base' })`, then the plain order. Case is ignored, digit runs compare as numbers,
/// and punctuation (in [`PUNCT_ORDER`]; other characters after it) comes before digits before
/// letters. Accents are not folded.
pub fn collate(a: &str, b: &str) -> Ordering {
    #[derive(PartialEq, Eq, PartialOrd, Ord)]
    enum Tok {
        Punct(u32),
        Num(String),
        Letter(char),
    }
    fn tokens(s: &str) -> Vec<Tok> {
        let mut out = Vec::new();
        let mut digits = String::new();
        let flush = |digits: &mut String, out: &mut Vec<Tok>| {
            if !digits.is_empty() {
                let trimmed = digits.trim_start_matches('0');
                // Equal-length digit strings compare as numbers; a longer one is larger.
                out.push(Tok::Num(format!("{:04}{trimmed}", trimmed.len())));
                digits.clear();
            }
        };
        for c in s.chars() {
            if c.is_ascii_digit() {
                digits.push(c);
                continue;
            }
            flush(&mut digits, &mut out);
            if c.is_alphabetic() {
                out.push(Tok::Letter(c.to_lowercase().next().unwrap_or(c)));
            } else {
                let rank = PUNCT_ORDER.chars().position(|p| p == c);
                out.push(Tok::Punct(match rank {
                    Some(i) => i as u32,
                    None => PUNCT_ORDER.len() as u32 + c as u32,
                }));
            }
        }
        flush(&mut digits, &mut out);
        out
    }
    tokens(a).cmp(&tokens(b)).then_with(|| a.cmp(b))
}

/// The Develop list's rows, grouped by repository (docs/design.md §59 「画面」; the same as
/// `buildDevelopGroups`). In each group the repository's own clone comes first: its session when
/// there is one (`clone_session_id`), else a row with no session yet, with the branch the clone has
/// checked out (none when the clone is missing or detached). The other rows are the sessions with
/// `develop` set: those with no `develop_position` first, by worktree name, then those with one, in its
/// order. The groups follow the same rule on the repository's `develop_position`, then the name.
/// A repository with no row has no group.
pub fn build_groups(
    sessions: &[SessionRow],
    repos: &[DevRepo],
    status: &HashMap<i64, Option<String>>,
) -> Vec<Group> {
    let mut result = Vec::new();
    for repo in repos {
        let mut rows: Vec<Row> = Vec::new();
        let mut clone_row: Option<Row> = None;
        for session in sessions {
            if !session.develop || session.repo_id != repo.id {
                continue;
            }
            let is_clone = repo.clone_session_id == Some(session.id);
            let path = session.worktree_path.clone();
            let row = Row {
                name: worktree_dir_name(&path.to_string_lossy()),
                path,
                // The clone may have moved to another branch since the session was made.
                branch: match (&repo.clone_branch, is_clone) {
                    (Some(branch), true) => branch.clone(),
                    _ => branch_of(session),
                },
                claude: status.get(&session.id).cloned().flatten(),
                is_clone,
                // A clone that is gone can no longer be opened: its session can be removed.
                deletable: !is_clone || repo.clone_missing,
                session: Some(session.clone()),
            };
            if is_clone {
                clone_row = Some(row);
            } else {
                rows.push(row);
            }
        }
        // §59 「カードと並べ替え」: no position first, by name; then those with one, in its order.
        let by_name = |a: &Row, b: &Row| {
            collate(&a.name, &b.name).then_with(|| {
                let id = |r: &Row| r.session.as_ref().map_or(0, |s| s.id);
                id(a).cmp(&id(b))
            })
        };
        let position = |r: &Row| r.session.as_ref().and_then(|s| s.develop_position);
        rows.sort_by(|a, b| by_position(position(a), position(b)).then_with(|| by_name(a, b)));
        if clone_row.is_none()
            && !repo.clone_missing
            && let Some(branch) = &repo.clone_branch
        {
            clone_row = Some(Row {
                session: None,
                path: repo.path.clone(),
                name: worktree_dir_name(&repo.path.to_string_lossy()),
                branch: branch.clone(),
                claude: None,
                is_clone: true,
                deletable: false,
            });
        }
        if let Some(row) = clone_row {
            rows.insert(0, row);
        }
        if rows.is_empty() {
            continue;
        }
        result.push(Group {
            repo: repo.clone(),
            rows,
        });
    }
    result.sort_by(|a, b| {
        by_position(a.repo.develop_position, b.repo.develop_position).then_with(|| {
            collate(&a.repo.name, &b.repo.name).then_with(|| a.repo.id.cmp(&b.repo.id))
        })
    });
    result
}

/// Cards with no position come first, then those with one in its order (equal ones are left to the
/// caller's tie-break).
fn by_position(a: Option<i64>, b: Option<i64>) -> Ordering {
    match (a, b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(a), Some(b)) => a.cmp(&b),
    }
}

/// `Branch` → the default `--name` (docs/design.md §59 「作成」; the same as `nameFromBranch`):
/// the whole branch with each run of characters outside `[A-Za-z0-9._-]`, `/` included, replaced
/// with one `-`, what does not start with a letter or digit dropped from the front, and a `-` so
/// made at the end dropped.
pub fn name_from_branch(branch: &str) -> String {
    serpiff_core::session::develop_name_from_branch(branch)
}

/// What `<target>` of `open` / `remove` names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Query {
    /// A worktree's root (`git rev-parse --show-toplevel`).
    Path(PathBuf),
    /// A worktree's name, else a branch.
    Name(String),
}

/// Why [`find_row`] found no one row.
#[derive(Debug, PartialEq, Eq)]
pub enum FindError {
    /// The path has no row.
    NotInDevelop,
    /// No name and no branch matches.
    NotFound,
    /// More than one does: `(owner/name, worktree name, path)` of each.
    Ambiguous(Vec<(String, String, PathBuf)>),
}

/// The row a `<target>` names (docs/design.md §62 「`<target>` の探し方」). A path: the row at that
/// path (the clone's path is its default-branch row). A name: the worktree's name, else the branch
/// name. `only_repo` (`--repo`) restricts the rows; when several repositories still match,
/// `cwd_repo` (the repository of the current directory) narrows them.
pub fn find_row<'a>(
    groups: &'a [Group],
    query: &Query,
    only_repo: Option<i64>,
    cwd_repo: Option<i64>,
) -> std::result::Result<(&'a Group, &'a Row), FindError> {
    let rows = || {
        groups
            .iter()
            .filter(move |g| only_repo.is_none_or(|id| id == g.repo.id))
            .flat_map(|g| g.rows.iter().map(move |r| (g, r)))
    };
    match query {
        // A path names one worktree whatever `--repo` says; the caller checks the repository.
        Query::Path(path) => groups
            .iter()
            .flat_map(|g| g.rows.iter().map(move |r| (g, r)))
            .find(|(_, r)| canon(&r.path) == *path)
            .ok_or(FindError::NotInDevelop),
        Query::Name(target) => {
            let mut found: Vec<(&Group, &Row)> =
                rows().filter(|(_, r)| r.name == *target).collect();
            if found.is_empty() {
                found = rows().filter(|(_, r)| r.branch == *target).collect();
            }
            if found.len() > 1
                && let Some(cwd) = cwd_repo
            {
                let narrowed: Vec<_> = found
                    .iter()
                    .copied()
                    .filter(|(g, _)| g.repo.id == cwd)
                    .collect();
                if !narrowed.is_empty() {
                    found = narrowed;
                }
            }
            match found.len() {
                0 => Err(FindError::NotFound),
                1 => Ok(found[0]),
                _ => Err(FindError::Ambiguous(
                    found
                        .into_iter()
                        .map(|(g, r)| (g.repo.full_name(), r.name.clone(), r.path.clone()))
                        .collect(),
                )),
            }
        }
    }
}

/// The answer of `GET /develop/target`: `kind` is `worktree`, `branch`, `remote_branch` or `new`;
/// `worktree` is the canonical path of the worktree that has the branch (kind `worktree`).
struct DevTarget {
    kind: String,
    worktree: Option<PathBuf>,
}

/// What `serp worktree add` was given besides the target.
pub struct AddOptions {
    pub base: Option<String>,
    pub name: Option<String>,
    pub repo: Option<RepoRef>,
    pub open: bool,
    pub json: bool,
    /// `--prompt-file` and what goes with it: start Claude once the worktree is there (§65).
    pub prompt: Option<PromptOptions>,
}

/// `--prompt-file`, `--model`, `--mode` and `--effort` (docs/design.md §65).
#[derive(Debug, Clone)]
pub struct PromptOptions {
    /// The file the first message is read from (`-`: standard input).
    pub file: String,
    /// What `file` holds ([`read_prompt`], read before anything else is done).
    pub text: String,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub effort: Option<String>,
    /// The bot that runs this `serp` (`SERPIFF_BOT_ID`, see [`bot_id_from_env`]): serpiff tells it
    /// when the conversation stops (docs/design.md §80).
    pub bot_id: Option<i64>,
}

/// The name of the variable serpiff gives a bot's `claude` (docs/design.md §80).
pub const BOT_ID_ENV: &str = "SERPIFF_BOT_ID";

/// The bot id `SERPIFF_BOT_ID` holds (`raw`, passed in so a test need not set the environment):
/// `Ok(None)` when it is unset or blank, `Err` (the value) when it cannot be read as a bot id.
pub fn bot_id_from_env(raw: Option<&str>) -> std::result::Result<Option<i64>, String> {
    let Some(raw) = raw.map(str::trim).filter(|r| !r.is_empty()) else {
        return Ok(None);
    };
    match raw.parse::<i64>() {
        Ok(id) if id > 0 => Ok(Some(id)),
        _ => Err(raw.to_string()),
    }
}

/// [`bot_id_from_env`] for the value as the environment holds it (it may not be UTF-8).
pub fn bot_id_from_os(raw: Option<&std::ffi::OsStr>) -> std::result::Result<Option<i64>, String> {
    match raw {
        None => Ok(None),
        Some(os) => match os.to_str() {
            Some(s) => bot_id_from_env(Some(s)),
            None => Err(os.to_string_lossy().into_owned()),
        },
    }
}

/// The most bytes of a first message; the server refuses more (`MAX_PROMPT_BYTES`).
const MAX_PROMPT_BYTES: usize = 256 * 1024;

/// The first message: the file (`-`: standard input) as UTF-8. A file that cannot be read, an
/// empty one and one over 256 KiB are refused (the server refuses the last two as well,
/// docs/design.md §65). Called before the server is connected to, so a mistyped file does not
/// start the app, and before anything is created.
pub fn read_prompt(file: &str, cwd: &Path) -> Result<String> {
    use std::io::IsTerminal;
    let lang = crate::lang::current();
    let label = if file == "-" {
        Message::SerpWorktreePromptStdin.format(lang, &[])
    } else {
        file.to_string()
    };
    let read_failed = |error: String| {
        CliError::Failed(
            Message::SerpWorktreePromptReadFailed
                .format(lang, &[("file", &label), ("error", &error)]),
        )
    };
    let bytes = if file == "-" {
        if std::io::stdin().is_terminal() {
            eprintln!("{}", Message::SerpWorktreePromptStdinHint.format(lang, &[]));
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut std::io::stdin().lock(), &mut bytes)
            .map_err(|e| read_failed(e.to_string()))?;
        bytes
    } else {
        let path =
            resolve_path(file, cwd, home_dir().as_deref(), lang).map_err(CliError::Failed)?;
        std::fs::read(&path).map_err(|e| read_failed(e.to_string()))?
    };
    let text = String::from_utf8(bytes)
        .map_err(|_| read_failed(Message::SerpWorktreePromptNotUtf8.format(lang, &[])))?;
    if text.trim().is_empty() {
        return fail(Message::SerpWorktreePromptEmpty.format(lang, &[("file", &label)]));
    }
    if text.len() > MAX_PROMPT_BYTES {
        return fail(Message::SerpWorktreePromptTooLarge.format(lang, &[("file", &label)]));
    }
    Ok(text)
}

/// Whether starting again with `serp worktree chat` can help: not when a conversation is
/// running (`running`, `replaced`), one that only timed out is going on in the chat
/// (`claude_timeout`), or the session is gone (`session_gone`).
fn retry_helps(code: &str) -> bool {
    !matches!(
        code,
        "claude_timeout" | "running" | "replaced" | "session_gone"
    )
}

/// Why a conversation could not be started: the server's `code` (`request_failed` when there was
/// no answer) and the sentence for it.
#[derive(Debug, Clone)]
struct ClaudeFailure {
    code: String,
    message: String,
}

/// The sentence for a failed `POST /api/sessions/{id}/claude/start` (docs/design.md §65), without
/// the `could not start Claude:` that goes before it.
fn claude_failure_reason(f: &ApiFailure, lang: Lang) -> String {
    let code = f.body.get("code").and_then(Value::as_str).unwrap_or("");
    match code {
        "prompt_empty" => Message::SerpWorktreeClaudePromptEmpty.format(lang, &[]),
        "prompt_too_large" => Message::SerpWorktreeClaudePromptTooLarge.format(lang, &[]),
        "token_required" => Message::SerpWorktreeClaudeNeedsToken.format(lang, &[]),
        "running" => Message::SerpWorktreeClaudeRunning.format(lang, &[]),
        "replaced" => Message::SerpWorktreeClaudeReplaced.format(lang, &[]),
        "session_gone" => Message::SerpWorktreeClaudeSessionGone.format(lang, &[]),
        "claude_exited" => {
            Message::SerpWorktreeClaudeExited.format(lang, &[("message", &f.message)])
        }
        "claude_timeout" => Message::SerpWorktreeClaudeTimeout.format(lang, &[]),
        // `not_develop`, `invalid_request`, a missing worktree, ...: the server's own sentence.
        _ => f.message.clone(),
    }
}

fn claude_failure(e: CliError, lang: Lang) -> ClaudeFailure {
    match e {
        CliError::Api(f) => ClaudeFailure {
            code: f
                .body
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            message: Message::SerpWorktreeClaudeFailed
                .format(lang, &[("reason", &claude_failure_reason(&f, lang))]),
        },
        other => ClaudeFailure {
            code: "request_failed".to_string(),
            message: Message::SerpWorktreeClaudeFailed
                .format(lang, &[("reason", &other.message())]),
        },
    }
}

/// `path` with the home directory as `~`.
fn short_path(path: &Path) -> String {
    serpiff_core::session::display_path(path, home_dir().as_deref())
}

/// The sentence for a `code` the Develop routes answer with, or the server's own when there is no
/// sentence for it (docs/design.md §62 「`worktree add`」).
fn develop_failure(
    f: ApiFailure,
    lang: Lang,
    repo: &DevRepo,
    (name, branch, path): (&str, &str, &Path),
) -> CliError {
    let code = f.body.get("code").and_then(Value::as_str).unwrap_or("");
    let message = match code {
        "path_exists" => {
            // The server says where (`display_path`); an old one does not, so it is worked out here.
            let dest = match f.body.get("display_path").and_then(Value::as_str) {
                Some(shown) => shown.to_string(),
                None if name.is_empty() => path.display().to_string(),
                None => repo.develop_worktree_dir.join(name).display().to_string(),
            };
            Message::SerpWorktreePathExists.format(lang, &[("path", &dest)])
        }
        "branch_exists" => Message::SerpWorktreeBranchExists.format(lang, &[("branch", branch)]),
        "detached_head" => Message::SerpPathDetached.format(lang, &[]),
        "managed_worktree" => {
            Message::SerpWorktreeManaged.format(lang, &[("path", &path.display().to_string())])
        }
        _ => match f.body.get("existing_session_id").and_then(Value::as_i64) {
            Some(id) if f.status == 409 => {
                Message::SerpWorktreeExistingSession.format(lang, &[("id", &id.to_string())])
            }
            _ => return CliError::Api(f),
        },
    };
    CliError::Failed(message)
}

/// The sentence for a note of a creation or a removal (`{ "code": ... }`).
fn note_text(note: &Value, lang: Lang) -> Option<String> {
    let text = |key: &str| {
        note.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    Some(match note.get("code")?.as_str()? {
        "fetch_failed" => {
            Message::SerpWorktreeNoteFetchFailed.format(lang, &[("ref", &text("ref"))])
        }
        "kept_branch" => {
            Message::SerpWorktreeNoteKeptBranch.format(lang, &[("branch", &text("branch"))])
        }
        "branch_delete_failed" => Message::SerpWorktreeNoteBranchDeleteFailed.format(
            lang,
            &[("branch", &text("branch")), ("message", &text("message"))],
        ),
        "clone_missing" => Message::SerpWorktreeNoteCloneMissing.format(lang, &[]),
        "not_a_worktree" => {
            Message::SerpWorktreeNoteNotAWorktree.format(lang, &[("path", &text("path"))])
        }
        _ => return None,
    })
}

fn print_notes(response: &Value) {
    let lang = crate::lang::current();
    for note in response
        .get("notes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(text) = note_text(note, lang) {
            eprintln!("{text}");
        }
    }
}

/// One entry per session from the per-chat status (docs/design.md §62): the strongest state among its
/// chats, `permission` over `busy` over anything else.
fn strongest_claude(
    entries: impl IntoIterator<Item = (i64, Option<String>)>,
) -> HashMap<i64, Option<String>> {
    fn rank(state: &Option<String>) -> u8 {
        match state.as_deref() {
            Some("permission") => 2,
            Some("busy") => 1,
            _ => 0,
        }
    }
    let mut result: HashMap<i64, Option<String>> = HashMap::new();
    for (session, state) in entries {
        match result.get(&session) {
            Some(held) if rank(held) >= rank(&state) => {}
            _ => {
                result.insert(session, state);
            }
        }
    }
    result
}

impl Ctx {
    async fn dev_repos(&self) -> Result<Vec<DevRepo>> {
        self.client.get_as("/api/repos").await
    }

    /// `GET /api/develop/status`: what each worktree's Claude is doing. The marks are a
    /// nicety: whatever goes wrong, the list has none.
    async fn dev_status(&self) -> Result<HashMap<i64, Option<String>>> {
        #[derive(Deserialize)]
        struct Entry {
            session_id: i64,
            claude: Option<String>,
        }
        Ok(self
            .client
            .get_as::<Vec<Entry>>("/api/develop/status")
            .await
            .map(|entries| strongest_claude(entries.into_iter().map(|e| (e.session_id, e.claude))))
            .unwrap_or_default())
    }

    fn dev_pick<'a>(&self, repos: &'a [DevRepo], spec: &RepoRef) -> Result<&'a DevRepo> {
        pick_repo(repos, spec).map_err(|e| CliError::Failed(e.message(crate::lang::current())))
    }

    /// The row `<target>` names, with its repository.
    async fn dev_locate(
        &self,
        target: Option<&str>,
        named: Option<&RepoRef>,
    ) -> Result<(DevRepo, Row)> {
        let repos = self.dev_repos().await?;
        let sessions = self.sessions().await?;
        let only_repo = named
            .map(|spec| self.dev_pick(&repos, spec).map(|r| r.id))
            .transpose()?;
        let groups = build_groups(&sessions, &repos, &HashMap::new());
        let lang = crate::lang::current();
        // The path of a worktree: its root, so a directory inside it names it too.
        let toplevel = |raw: &str| -> Result<PathBuf> {
            let path = resolve_path(raw, &self.cwd, home_dir().as_deref(), lang)
                .map_err(CliError::Failed)?;
            match git_paths(&path) {
                Some((toplevel, _)) => Ok(canon(&toplevel)),
                None => fail(t(
                    Message::SerpPathNotWorktree,
                    &[("path", &path.display().to_string())],
                )),
            }
        };
        let query = match target {
            None => Query::Path(toplevel(".")?),
            Some(raw) if is_path_shape(raw) => Query::Path(toplevel(raw)?),
            Some(name) => Query::Name(name.to_string()),
        };
        let cwd_repo = infer_repo(&repos, &self.cwd).ok().map(|r| r.id);
        match find_row(&groups, &query, only_repo, cwd_repo) {
            Ok((group, row)) => {
                // A path names its worktree whatever `--repo` says: say so when it is another's.
                if let (Some(spec), Some(only)) = (named, only_repo)
                    && group.repo.id != only
                {
                    return fail(t(
                        Message::SerpWorktreeOtherRepo,
                        &[
                            ("path", &short_path(&row.path)),
                            ("actual", &group.repo.full_name()),
                            ("repo", &spec.to_string()),
                        ],
                    ));
                }
                Ok((group.repo.clone(), row.clone()))
            }
            Err(FindError::NotInDevelop) => {
                let Query::Path(path) = &query else {
                    unreachable!("only a path is not in the list")
                };
                fail(t(
                    Message::SerpWorktreeNotInDevelop,
                    &[("path", &path.display().to_string())],
                ))
            }
            Err(FindError::NotFound) => fail(t(
                Message::SerpWorktreeNotFound,
                &[("target", target.unwrap_or_default())],
            )),
            Err(FindError::Ambiguous(candidates)) => {
                // One repository only: `--repo` cannot tell them apart, so it is not suggested.
                let one_repo = candidates.iter().all(|(repo, ..)| *repo == candidates[0].0);
                let head = if one_repo {
                    Message::SerpWorktreeAmbiguousOne
                } else {
                    Message::SerpWorktreeAmbiguous
                };
                let mut message = t(head, &[("target", target.unwrap_or_default())]);
                let mut same_repo = false;
                for (i, (repo, name, path)) in candidates.iter().enumerate() {
                    same_repo |= candidates[..i].iter().any(|(other, ..)| other == repo);
                    message.push_str(&format!("\n  {repo}/{name}  ({})", short_path(path)));
                }
                if same_repo {
                    message.push('\n');
                    message.push_str(&t(Message::SerpWorktreeAmbiguousSame, &[]));
                }
                Err(CliError::Failed(message))
            }
        }
    }

    /// `POST /api/sessions/{id}/claude/start`: begins a conversation with `text` and returns
    /// `{ session_id, model, permission_mode }` (the Claude Code session). The server waits up to
    /// 30 seconds for Claude to start; this client has no overall time limit, so it waits as long.
    /// Says `Starting Claude…` on stderr meanwhile.
    async fn claude_start(
        &self,
        session_id: i64,
        text: &str,
        prompt: &PromptOptions,
    ) -> std::result::Result<Value, ClaudeFailure> {
        let lang = crate::lang::current();
        eprintln!("{}", t(Message::SerpWorktreeClaudeStarting, &[]));
        let mut body = json!({ "text": text });
        if let Some(model) = &prompt.model {
            body["model"] = json!(model);
        }
        if let Some(mode) = &prompt.mode {
            body["mode"] = json!(mode);
        }
        if let Some(effort) = &prompt.effort {
            body["effort"] = json!(effort);
        }
        if let Some(bot_id) = prompt.bot_id {
            body["bot_id"] = json!(bot_id);
        }
        let response = self
            .client
            .request(
                Method::POST,
                &format!("/api/sessions/{session_id}/claude/start"),
                Some(body),
            )
            .await
            .map_err(|e| claude_failure(e, lang))?;
        let field = |key: &str| response.get(key).cloned().unwrap_or(Value::Null);
        let mut claude = json!({
            "session_id": field("claude_session_id"),
            "model": field("model"),
            "permission_mode": field("permission_mode"),
        });
        // Sentences of the server (docs/design.md §80); absent when there is nothing to say.
        if let Some(notes) = response
            .get("notes")
            .filter(|n| n.as_array().is_some_and(|a| !a.is_empty()))
        {
            claude["notes"] = notes.clone();
        }
        Ok(claude)
    }

    /// The `notes` of what [`Ctx::claude_start`] returned, one sentence a line on stderr.
    fn print_claude_notes(claude: &Value) {
        for note in claude
            .get("notes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            eprintln!("{note}");
        }
    }

    /// The "Started Claude" line for what [`Ctx::claude_start`] returned.
    fn claude_started_line(claude: &Value) -> String {
        let text = |key: &str| claude.get(key).and_then(Value::as_str).unwrap_or("");
        t(
            Message::SerpWorktreeClaudeStarted,
            &[
                ("model", text("model")),
                ("mode", text("permission_mode")),
                ("id", text("session_id")),
            ],
        )
    }

    /// The id of `row`'s session; the default-branch row has none until it is chosen (§59), so it
    /// is made the way the screen makes it.
    async fn dev_row_session(&self, repo: &DevRepo, row: &Row) -> Result<i64> {
        if let Some(session) = &row.session {
            return Ok(session.id);
        }
        let response = match self.dev_post(repo.id, json!({ "clone": true })).await {
            Ok(response) => response,
            Err(CliError::Api(f)) => {
                return Err(develop_failure(
                    f,
                    crate::lang::current(),
                    repo,
                    ("", &row.branch, &row.path),
                ));
            }
            Err(e) => return Err(e),
        };
        response
            .get("id")
            .and_then(Value::as_i64)
            .ok_or_else(|| CliError::Failed(t(Message::SerpSessionNoId, &[])))
    }

    /// `POST /api/repos/{id}/develop`.
    async fn dev_post(&self, repo_id: i64, body: Value) -> Result<Value> {
        self.client
            .request(
                Method::POST,
                &format!("/api/repos/{repo_id}/develop"),
                Some(body),
            )
            .await
    }

    /// The session of the worktree at `want` (canonical) in the repository, the most recently
    /// opened one (like §32).
    async fn session_at(&self, repo_id: i64, want: &Path) -> Result<Option<SessionRow>> {
        Ok(self
            .sessions()
            .await?
            .into_iter()
            .filter(|s| {
                s.repo_id == repo_id
                    && !s.worktree_path.as_os_str().is_empty()
                    && canon(&s.worktree_path) == want
            })
            .max_by(|a, b| (&a.last_opened_at, a.id).cmp(&(&b.last_opened_at, b.id))))
    }

    /// What the server's `GET /develop/target` says `branch` is (§59 「`Branch` の判定」). `None`
    /// when there is no answer (an older server without the route, or a branch the server
    /// refuses: `POST` says why).
    async fn develop_target(&self, repo_id: i64, branch: &str) -> Result<Option<DevTarget>> {
        let query = form_urlencoded::byte_serialize(branch.as_bytes()).collect::<String>();
        let target = match self
            .client
            .get(&format!(
                "/api/repos/{repo_id}/develop/target?branch={query}"
            ))
            .await
        {
            Ok(target) => target,
            Err(CliError::Api(_)) => return Ok(None),
            Err(e) => return Err(e),
        };
        let Some(kind) = target.get("kind").and_then(Value::as_str) else {
            return Ok(None);
        };
        Ok(Some(DevTarget {
            kind: kind.to_string(),
            worktree: target
                .pointer("/worktree/path")
                .and_then(Value::as_str)
                .map(|p| canon(Path::new(p))),
        }))
    }

    pub async fn worktree_add(&self, raw_target: &str, opts: AddOptions) -> Result<()> {
        let lang = crate::lang::current();
        let repos = self.dev_repos().await?;
        // Whether `GET /develop/target` answered (a branch target only).
        let mut decided = true;
        let (repo, body, existing, name, path) = if is_path_shape(raw_target) {
            // An existing worktree: its repository is the one it belongs to (`--repo` overrides).
            let path = resolve_path(raw_target, &self.cwd, home_dir().as_deref(), lang)
                .map_err(CliError::Failed)?;
            let Some((toplevel, common_dir)) = git_paths(&path) else {
                return fail(t(
                    Message::SerpPathNotWorktree,
                    &[("path", &path.display().to_string())],
                ));
            };
            let repo = match &opts.repo {
                Some(spec) => self.dev_pick(&repos, spec)?,
                None => crate::resolve::match_by_paths(&repos, &toplevel, &common_dir).ok_or_else(
                    || {
                        CliError::Failed(t(
                            Message::SerpWorktreePathNotRegistered,
                            &[("path", &toplevel.display().to_string())],
                        ))
                    },
                )?,
            };
            let want = canon(&toplevel);
            // A session of that worktree already (the most recently opened one, like §32).
            let existing = self.session_at(repo.id, &want).await?;
            // The repository's own clone is the default-branch row: it is made the way the
            // screen makes it (§59).
            let body = if want == canon(&repo.path) {
                json!({ "clone": true })
            } else {
                json!({ "existing_path": path_str(&toplevel)? })
            };
            (repo.clone(), body, Some(existing), String::new(), toplevel)
        } else {
            let repo = match &opts.repo {
                Some(spec) => self.dev_pick(&repos, spec)?,
                None => {
                    infer_repo(&repos, &self.cwd).map_err(|e| CliError::Failed(e.message(lang)))?
                }
            };
            let name = match &opts.name {
                Some(name) => name.clone(),
                None => name_from_branch(raw_target),
            };
            if name.is_empty() {
                return fail(t(Message::SerpWorktreeNoName, &[("branch", raw_target)]));
            }
            let mut body = json!({ "name": name, "branch": raw_target });
            if let Some(base) = &opts.base {
                body["base_ref"] = json!(base);
            }
            // The server decides what the branch is (§59 「`Branch` の判定」). Ask first, only
            // to word the result: a branch that is checked out in a worktree is adopted, which
            // reads like `worktree add <path>`. An older server has no such route (404): the
            // output is then the creation's. The state may change between this answer and the
            // creation, so the sentence can differ from what happened.
            let target = self.develop_target(repo.id, raw_target).await?;
            decided = target.is_some();
            let kind = target.as_ref().map_or("", |t| t.kind.as_str());
            let adopted = kind == "worktree";
            // `--json` prints no sentence, so the sessions are not asked for.
            let existing = match &target {
                Some(DevTarget {
                    worktree: Some(want),
                    ..
                }) if adopted && !opts.json => self.session_at(repo.id, want).await?,
                _ => None,
            };
            if !adopted {
                // Fetching the base takes a while.
                eprintln!("{}", t(Message::SerpWorktreeCreating, &[]));
            }
            if !opts.json {
                if matches!(kind, "worktree" | "branch" | "remote_branch") && opts.base.is_some() {
                    eprintln!("{}", t(Message::SerpWorktreeNoteBaseIgnored, &[]));
                }
                if adopted && opts.name.is_some() {
                    eprintln!("{}", t(Message::SerpWorktreeNoteNameIgnored, &[]));
                }
            }
            (
                repo.clone(),
                body,
                adopted.then_some(existing),
                name,
                PathBuf::new(),
            )
        };

        let response = match self.dev_post(repo.id, body).await {
            Ok(response) => response,
            Err(CliError::Api(f)) => {
                // Without the target route the server is an older one that stops at a branch that
                // exists; its `branch_exists` is not the "decided, then taken" of a newer one.
                if !decided && f.body.get("code").and_then(Value::as_str) == Some("branch_exists") {
                    return fail(t(
                        Message::SerpWorktreeBranchExistsOld,
                        &[("branch", raw_target)],
                    ));
                }
                return Err(develop_failure(f, lang, &repo, (&name, raw_target, &path)));
            }
            Err(e) => return Err(e),
        };
        if !opts.json {
            let session: SessionRow = serde_json::from_value(response.clone()).map_err(|e| {
                CliError::Failed(t(
                    Message::SerpWorktreeUnexpectedResponse,
                    &[("error", &e.to_string())],
                ))
            })?;
            // `existing`: `None` is a creation; `Some(None)` an adoption of a worktree that had no
            // session; `Some(Some(_))` one that had.
            let message = match &existing {
                Some(Some(_)) => Message::SerpWorktreeAlreadyExists,
                Some(None) => Message::SerpWorktreeAdded,
                None => Message::SerpWorktreeCreated,
            };
            println!(
                "{}",
                t(
                    message,
                    &[
                        (
                            "name",
                            &worktree_dir_name(&session.worktree_path.to_string_lossy())
                        ),
                        ("branch", &branch_of(&session)),
                        ("path", &session.worktree_path.display().to_string()),
                    ],
                )
            );
            print_notes(&response);
        }
        let no_id = || CliError::Failed(t(Message::SerpSessionNoId, &[]));
        let id = response.get("id").and_then(Value::as_i64);
        let dir_name = response
            .get("worktree_path")
            .and_then(Value::as_str)
            .map(worktree_dir_name)
            .unwrap_or_default();
        // The conversation is started once the worktree is there. Its failure leaves the worktree.
        let mut output = response.clone();
        let mut claude_failed: Option<ClaudeFailure> = None;
        if let Some(p) = &opts.prompt {
            match self.claude_start(id.ok_or_else(no_id)?, &p.text, p).await {
                Ok(claude) => {
                    if !opts.json {
                        println!("{}", Self::claude_started_line(&claude));
                        Self::print_claude_notes(&claude);
                    }
                    output["claude"] = claude;
                }
                Err(failure) => {
                    output["claude_error"] =
                        json!({ "code": failure.code, "message": failure.message });
                    claude_failed = Some(failure);
                }
            }
        }
        if opts.json {
            print_json(&output);
        }
        let failure_text = claude_failed.map(|failure| {
            if retry_helps(&failure.code) {
                format!(
                    "{}\n{}",
                    failure.message,
                    t(Message::SerpWorktreeClaudeRetry, &[("name", &dir_name)])
                )
            } else {
                failure.message
            }
        });
        if opts.open
            && let Err(e) = self
                .open_develop(id.ok_or_else(no_id)?, &dir_name, raw_target, !opts.json)
                .await
        {
            // The open's failure is what comes back; the Claude one must not be lost.
            if let Some(text) = &failure_text {
                eprintln!("{text}");
            }
            return Err(e);
        }
        match failure_text {
            // The worktree is open in the app: this is not a failure to open, so the app must not
            // be sent it as one (`show_open_failure` leaves a `Reported` alone).
            Some(text) if opts.open => Err(CliError::Reported(text)),
            Some(text) => fail(text),
            None => Ok(()),
        }
    }

    pub async fn worktree_list(&self, repo: Option<&RepoRef>, json: bool) -> Result<()> {
        let repos = self.dev_repos().await?;
        let only = repo
            .map(|spec| self.dev_pick(&repos, spec).map(|r| r.id))
            .transpose()?;
        let sessions = self.sessions_raw().await?;
        if json {
            let rows: Vec<Value> = sessions
                .into_iter()
                .filter(|(_, s)| s.develop && only.is_none_or(|id| id == s.repo_id))
                .map(|(v, _)| v)
                .collect();
            print_json(&Value::Array(rows));
            return Ok(());
        }
        let status = self.dev_status().await?;
        let sessions: Vec<SessionRow> = sessions.into_iter().map(|(_, s)| s).collect();
        let rows: Vec<Vec<String>> = build_groups(&sessions, &repos, &status)
            .iter()
            .filter(|g| only.is_none_or(|id| id == g.repo.id))
            .flat_map(|g| {
                g.rows.iter().map(move |r| {
                    vec![
                        r.session
                            .as_ref()
                            .map_or_else(|| "-".to_string(), |s| s.id.to_string()),
                        g.repo.full_name(),
                        r.name.clone(),
                        r.branch.clone(),
                        match r.claude.as_deref() {
                            Some(state @ ("permission" | "busy")) => state.to_string(),
                            _ => String::new(),
                        },
                        short_path(&r.path),
                    ]
                })
            })
            .collect();
        print_table(&["ID", "REPO", "NAME", "BRANCH", "CLAUDE", "PATH"], &rows);
        Ok(())
    }

    pub async fn worktree_open(
        &self,
        raw_target: Option<&str>,
        repo: Option<&RepoRef>,
    ) -> Result<()> {
        let (repo, row) = self.dev_locate(raw_target, repo).await?;
        let id = self.dev_row_session(&repo, &row).await?;
        self.open_develop(id, &row.name, raw_target.unwrap_or("."), true)
            .await
    }

    /// `serp worktree chat` (docs/design.md §65): begins a Claude conversation with the prompt in
    /// the Develop worktree `<target>` names (found as `open` does; the default-branch row gets
    /// its session first).
    pub async fn worktree_chat(
        &self,
        raw_target: Option<&str>,
        repo: Option<&RepoRef>,
        prompt: &PromptOptions,
        json: bool,
    ) -> Result<()> {
        let (repo, row) = self.dev_locate(raw_target, repo).await?;
        let id = self.dev_row_session(&repo, &row).await?;
        match self.claude_start(id, &prompt.text, prompt).await {
            Ok(claude) => {
                if json {
                    print_json(&json!({ "session_id": id, "claude": claude }));
                } else {
                    println!("{}", Self::claude_started_line(&claude));
                    Self::print_claude_notes(&claude);
                }
                Ok(())
            }
            Err(failure) => fail(failure.message),
        }
    }

    /// Shows the session in the Develop mode (docs/design.md §62 「`worktree open`」): the app is
    /// asked through `POST /api/open-requests` with `mode: "develop"` (it finds the session and
    /// switches whether or not `serp` stays), `serve` gets the browser.
    async fn open_develop(
        &self,
        id: i64,
        name: &str,
        raw_target: &str,
        announce: bool,
    ) -> Result<()> {
        if is_app(&self.client.server) {
            let body = json!({
                "target": truncate_utf8(raw_target, CLI_ERROR_MAX_BYTES),
                "spec": { "type": "id", "id": id },
                "create": false,
                "worktree": "default",
                "cwd": self.cwd.to_str(),
                "mode": "develop",
            });
            allow_set_foreground(&self.client.server);
            let accepted = self
                .client
                .request(Method::POST, "/api/open-requests", Some(body))
                .await?;
            bring_app_to_front(&self.client.server);
            // From here the server owns the request (and its dialog).
            request_id(&accepted).map_err(after_accept)?;
            if announce {
                println!("{}", t(Message::SerpWorktreeOpening, &[]));
            }
            return Ok(());
        }
        let url = browser_url(&self.client.server, id, Some("develop"), false);
        open::that_detached(&url).map_err(|e| {
            CliError::Failed(t(
                Message::SerpOpenBrowserFailed,
                &[("error", &e.to_string())],
            ))
        })?;
        if announce {
            println!("{}", t(Message::SerpWorktreeOpened, &[("name", name)]));
        }
        Ok(())
    }

    pub async fn worktree_remove(
        &self,
        raw_target: Option<&str>,
        repo: Option<&RepoRef>,
        force: bool,
    ) -> Result<()> {
        let lang = crate::lang::current();
        let (repo, row) = self.dev_locate(raw_target, repo).await?;
        // The clone itself is not removed here; only one that is gone, with its session.
        let session = match &row.session {
            Some(session) if !row.is_clone || row.deletable => session,
            _ => {
                return fail(t(
                    Message::SerpWorktreeRemoveClone,
                    &[("name", &row.name), ("repo", &repo.full_name())],
                ));
            }
        };
        let query = if force {
            "remove_worktree=1&force=1"
        } else {
            "remove_worktree=1"
        };
        let path = row.path.display().to_string();
        let response = match self
            .client
            .request(
                Method::DELETE,
                &format!("/api/sessions/{}?{query}", session.id),
                None,
            )
            .await
        {
            Ok(response) => response,
            Err(CliError::Api(f)) if f.status == 409 => {
                let message = match f.body.get("code").and_then(Value::as_str) {
                    Some("worktree_dirty") => {
                        Message::SerpWorktreeDirty.format(lang, &[("path", &path)])
                    }
                    Some("detached_commits") => {
                        Message::SerpWorktreeDetachedCommits.format(lang, &[("path", &path)])
                    }
                    Some("worktree_remove_refused") => Message::SerpWorktreeRemoveRefused
                        .format(lang, &[("path", &path), ("message", &f.message)]),
                    Some("worktree_locked") => {
                        Message::SerpWorktreeLocked.format(lang, &[("path", &path)])
                    }
                    _ => return Err(CliError::Api(f)),
                };
                return Err(CliError::Failed(message));
            }
            Err(e) => return Err(e),
        };
        println!(
            "{}",
            t(
                Message::SerpWorktreeRemoved,
                &[("name", &row.name), ("branch", &row.branch)],
            )
        );
        print_notes(&response);
        // A worktree that was added from an existing one (External): only the session goes.
        // (A clone that is gone has no folder left to keep.)
        if session.worktree_mode == Some(WorktreeMode::External) && !repo.clone_missing {
            eprintln!(
                "{}",
                t(Message::SerpWorktreeNoteSessionOnly, &[("path", &path)])
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_strongest_state_of_a_sessions_chats_wins() {
        let some = |s: &str| Some(s.to_string());
        let status = strongest_claude([
            (1, some("idle")),
            (1, some("permission")),
            (1, some("busy")),
            (2, some("busy")),
            (2, some("idle")),
            (2, None),
            (3, None),
            (3, some("idle")),
        ]);
        assert_eq!(status[&1], some("permission"));
        assert_eq!(status[&2], some("busy"));
        assert!(matches!(status[&3].as_deref(), None | Some("idle")));
        assert_eq!(status.len(), 3);
    }

    use super::*;

    fn repo(id: i64, owner: &str, name: &str, path: &str) -> DevRepo {
        DevRepo {
            id,
            path: PathBuf::from(path),
            owner: owner.into(),
            name: name.into(),
            clone_session_id: None,
            clone_branch: Some("main".into()),
            clone_missing: false,
            develop_worktree_dir: PathBuf::from("/dev").join(name),
            develop_position: None,
        }
    }

    fn session(id: i64, repo_id: i64, branch: &str, path: &str, develop: bool) -> SessionRow {
        SessionRow {
            id,
            repo_id,
            kind: SessionKind::LocalBranch {
                name: branch.into(),
            },
            title: None,
            base_ref: "origin/main".into(),
            worktree_path: PathBuf::from(path),
            develop,
            worktree_mode: Some(WorktreeMode::Develop),
            last_opened_at: String::new(),
            develop_position: None,
        }
    }

    fn names(group: &Group) -> Vec<&str> {
        group.rows.iter().map(|r| r.name.as_str()).collect()
    }

    // The examples of `nameFromBranch` in web/src/lib/develop.test.ts.
    #[test]
    fn the_name_comes_from_the_whole_branch_like_the_screen() {
        assert_eq!(name_from_branch("fix-login"), "fix-login");
        assert_eq!(name_from_branch("noi/fix-login"), "noi-fix-login");
        assert_eq!(name_from_branch("noi/i55/callers"), "noi-i55-callers");
        assert_eq!(name_from_branch(" feature/ログイン "), "feature");
        assert_eq!(name_from_branch("a/ログイン/b"), "a-b");
        assert_eq!(name_from_branch("feat/a+b@c"), "feat-a-b-c");
        assert_eq!(name_from_branch("/tmp"), "tmp");
        assert_eq!(name_from_branch("ログイン"), "");
        assert_eq!(name_from_branch(""), "");
        for branch in ["noi/fix-login", "feat/a+b@c", "x/.v1.2"] {
            let name = name_from_branch(branch);
            assert!(
                serpiff_core::session::is_valid_develop_name(&name),
                "{branch} -> {name}"
            );
        }
    }

    #[test]
    fn directory_names_ignore_trailing_separators() {
        assert_eq!(worktree_dir_name("/a/b/c"), "c");
        assert_eq!(worktree_dir_name("/a/b/c/"), "c");
        assert_eq!(worktree_dir_name(r"C:\a\b\"), "b");
        assert_eq!(worktree_dir_name("plain"), "plain");
    }

    #[test]
    fn names_sort_like_the_screen() {
        let mut v = vec!["i10-x", "I2-y", "i2-a", "b", "A", "_z", "9"];
        v.sort_by(|a, b| collate(a, b));
        assert_eq!(v, ["_z", "9", "A", "b", "i2-a", "I2-y", "i10-x"]);
        // ICU's order of punctuation, not the code points' (checked with node's `localeCompare`).
        let mut v = vec![
            "a.b", "a-b", "a_b", "a b", "a,b", "a/b", "a+b", "a~b", "a@b", "a#b",
        ];
        v.sort_by(|a, b| collate(a, b));
        assert_eq!(
            v,
            [
                "a b", "a_b", "a-b", "a,b", "a.b", "a@b", "a/b", "a#b", "a+b", "a~b"
            ]
        );
        let table: Vec<String> = PUNCT_ORDER
            .chars()
            .map(|c| format!("a{c}b"))
            .rev()
            .collect();
        let mut sorted = table.clone();
        sorted.sort_by(|a, b| collate(a, b));
        assert_eq!(sorted, table.into_iter().rev().collect::<Vec<_>>());
        // Punctuation before digits before letters.
        let mut v = vec!["aA", "a9", "a1", "a_"];
        v.sort_by(|a, b| collate(a, b));
        assert_eq!(v, ["a_", "a1", "a9", "aA"]);
        // Equal but for the case: the plain order decides.
        assert_eq!(collate("a", "A"), Ordering::Greater);
    }

    #[test]
    fn the_default_branch_row_comes_first_and_the_rest_by_name() {
        let mut r = repo(1, "o", "serpiff", "/clones/serpiff");
        r.clone_session_id = Some(5);
        r.clone_branch = Some("develop".into());
        let sessions = [
            session(2, 1, "noi/i55", "/dev/serpiff/i55-callers", true),
            session(5, 1, "main", "/clones/serpiff", true),
            session(3, 1, "noi/i9", "/dev/serpiff/i9-x", true),
            // Not in the Develop list.
            session(4, 1, "review", "/elsewhere/review", false),
        ];
        let groups = build_groups(&sessions, &[r], &HashMap::new());
        assert_eq!(groups.len(), 1);
        assert_eq!(names(&groups[0]), ["serpiff", "i9-x", "i55-callers"]);
        let clone = &groups[0].rows[0];
        assert!(clone.is_clone && !clone.deletable);
        // The clone's session shows the branch the clone is on now.
        assert_eq!(clone.branch, "develop");
        assert_eq!(clone.session.as_ref().map(|s| s.id), Some(5));
        assert_eq!(groups[0].rows[1].branch, "noi/i9");
    }

    #[test]
    fn a_clone_without_a_session_has_a_row_only_when_it_is_on_a_branch() {
        let sessions: [SessionRow; 0] = [];
        let ok = repo(1, "o", "a", "/clones/a");
        let groups = build_groups(&sessions, std::slice::from_ref(&ok), &HashMap::new());
        let row = &groups[0].rows[0];
        assert!(row.session.is_none() && row.is_clone && !row.deletable);
        assert_eq!((row.name.as_str(), row.branch.as_str()), ("a", "main"));
        assert_eq!(row.path, PathBuf::from("/clones/a"));

        let mut detached = ok.clone();
        detached.clone_branch = None;
        assert!(build_groups(&sessions, &[detached], &HashMap::new()).is_empty());
        let mut missing = ok;
        missing.clone_missing = true;
        assert!(build_groups(&sessions, &[missing], &HashMap::new()).is_empty());
    }

    #[test]
    fn a_clone_session_stays_while_the_clone_is_detached_or_gone_and_then_can_be_removed() {
        let mut r = repo(1, "o", "a", "/clones/a");
        r.clone_session_id = Some(7);
        r.clone_branch = None;
        let sessions = [session(7, 1, "main", "/clones/a", true)];
        let groups = build_groups(&sessions, &[r.clone()], &HashMap::new());
        let row = &groups[0].rows[0];
        // Detached: the session's own branch, and not removable.
        assert_eq!(row.branch, "main");
        assert!(!row.deletable);
        r.clone_missing = true;
        let groups = build_groups(&sessions, &[r], &HashMap::new());
        assert!(groups[0].rows[0].deletable);
    }

    #[test]
    fn groups_are_ordered_by_repository_name_and_skip_unknown_repositories() {
        let repos = [
            repo(2, "o", "zeta", "/c/zeta"),
            repo(1, "o", "Alpha", "/c/alpha"),
        ];
        let sessions = [
            session(1, 3, "x", "/dev/gone/x", true),
            session(2, 2, "y", "/dev/zeta/y", true),
        ];
        let status = HashMap::from([(2, Some("busy".to_string()))]);
        let groups = build_groups(&sessions, &repos, &status);
        let order: Vec<_> = groups.iter().map(|g| g.repo.name.as_str()).collect();
        assert_eq!(order, ["Alpha", "zeta"]);
        assert_eq!(names(&groups[1]), ["zeta", "y"]);
        assert_eq!(groups[1].rows[1].claude.as_deref(), Some("busy"));
        assert_eq!(groups[1].rows[0].claude, None);
    }

    #[test]
    fn cards_with_a_position_come_after_those_without_like_the_screen() {
        let mut r = repo(1, "o", "serpiff", "/clones/serpiff");
        r.clone_session_id = Some(5);
        let at = |id: i64, path: &str, pos: Option<i64>| SessionRow {
            develop_position: pos,
            ..session(id, 1, "b", path, true)
        };
        let mut sessions = vec![
            at(1, "/d/a", None),
            at(2, "/d/b", Some(1)),
            at(3, "/d/c", Some(0)),
            at(4, "/d/d", None),
            // The default-branch row stays first whatever its position.
            at(5, "/clones/serpiff", Some(0)),
            at(6, "/d/e", Some(1)),
        ];
        let rows = |sessions: &[SessionRow]| {
            let groups = build_groups(sessions, std::slice::from_ref(&r), &HashMap::new());
            names(&groups[0])
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>()
        };
        // Those with no position first, by name; then in the position's order (a tie by name).
        assert_eq!(rows(&sessions), ["serpiff", "a", "d", "c", "b", "e"]);
        // Nobody has a position: by name as before.
        for s in &mut sessions {
            s.develop_position = None;
        }
        assert_eq!(rows(&sessions), ["serpiff", "a", "b", "c", "d", "e"]);
    }

    #[test]
    fn repositories_with_a_position_come_after_those_without() {
        let at = |id: i64, name: &str, pos: Option<i64>| DevRepo {
            develop_position: pos,
            ..repo(id, "o", name, &format!("/c/{name}"))
        };
        let repos = [
            at(1, "delta", Some(0)),
            at(2, "alpha", Some(2)),
            at(3, "charlie", None),
            at(4, "bravo", Some(1)),
            at(5, "able", None),
        ];
        let groups = build_groups(&[], &repos, &HashMap::new());
        let order: Vec<_> = groups.iter().map(|g| g.repo.name.as_str()).collect();
        assert_eq!(order, ["able", "charlie", "delta", "bravo", "alpha"]);
    }

    fn fixture() -> Vec<Group> {
        let mut a = repo(1, "o", "serpiff", "/clones/serpiff");
        a.clone_session_id = Some(9);
        let mut b = repo(2, "o", "other", "/clones/other");
        b.clone_branch = Some("trunk".into());
        let sessions = [
            session(9, 1, "main", "/clones/serpiff", true),
            session(1, 1, "noi/fix", "/dev/serpiff/fix", true),
            session(2, 2, "noi/fix", "/dev/other/fix", true),
            session(3, 2, "feat/z", "/dev/other/z", true),
        ];
        build_groups(&sessions, &[a, b], &HashMap::new())
    }

    fn found(groups: &[Group], query: Query, only: Option<i64>, cwd: Option<i64>) -> String {
        match find_row(groups, &query, only, cwd) {
            Ok((g, r)) => format!("{}/{}", g.repo.name, r.name),
            Err(e) => format!("{e:?}"),
        }
    }

    #[test]
    fn a_target_is_found_by_name_then_branch_then_path() {
        let groups = fixture();
        let name = |s: &str| Query::Name(s.to_string());
        // A name.
        assert_eq!(found(&groups, name("z"), None, None), "other/z");
        // A branch.
        assert_eq!(found(&groups, name("feat/z"), None, None), "other/z");
        // The default-branch row: by its name and by the branch the clone is on.
        assert_eq!(
            found(&groups, name("serpiff"), None, None),
            "serpiff/serpiff"
        );
        assert_eq!(found(&groups, name("main"), None, None), "serpiff/serpiff");
        // Nothing.
        assert_eq!(found(&groups, name("nope"), None, None), "NotFound");
        // A path (the clone's path is its row).
        let path = |p: &str| Query::Path(PathBuf::from(p));
        assert_eq!(
            found(&groups, path("/clones/serpiff"), None, None),
            "serpiff/serpiff"
        );
        assert_eq!(found(&groups, path("/dev/other/z"), None, None), "other/z");
        // A worktree that is not in the Develop list.
        assert_eq!(
            found(&groups, path("/review/wt"), None, None),
            "NotInDevelop"
        );
        // A repository with no row for the clone (`/clones/other` is on main: it has one).
        assert_eq!(
            found(&groups, path("/clones/other"), None, None),
            "other/other"
        );
    }

    #[test]
    fn several_repositories_are_narrowed_by_repo_then_by_the_current_one() {
        let groups = fixture();
        let name = || Query::Name("fix".to_string());
        // `fix` is in both: ambiguous without anything to go by.
        let all = found(&groups, name(), None, None);
        assert!(all.starts_with("Ambiguous"), "{all}");
        assert!(
            all.contains("\"o/other\"") && all.contains("\"o/serpiff\""),
            "{all}"
        );
        // `--repo`.
        assert_eq!(found(&groups, name(), Some(1), None), "serpiff/fix");
        assert_eq!(found(&groups, name(), Some(2), None), "other/fix");
        // The current repository.
        assert_eq!(found(&groups, name(), None, Some(2)), "other/fix");
        // A current repository with no match leaves it ambiguous.
        assert!(found(&groups, name(), None, Some(99)).starts_with("Ambiguous"));
        // A path is found whatever `--repo` says (the caller names the other repository).
        let path = Query::Path(PathBuf::from("/dev/other/fix"));
        assert_eq!(found(&groups, path, Some(1), None), "other/fix");
        // `--repo` is a restriction: a name in the other repository is not found.
        assert_eq!(
            found(&groups, Query::Name("z".into()), Some(1), None),
            "NotFound"
        );
    }

    #[test]
    fn a_name_wins_over_a_branch_of_the_same_spelling() {
        let r = repo(1, "o", "r", "/clones/r");
        let sessions = [
            session(1, 1, "x", "/dev/r/a", true),
            session(2, 1, "a", "/dev/r/x", true),
        ];
        let groups = build_groups(&sessions, &[r], &HashMap::new());
        // `a` is the name of the first and the branch of the second.
        assert_eq!(found(&groups, Query::Name("a".into()), None, None), "r/a");
    }

    #[test]
    fn develop_codes_have_their_own_sentences() {
        let r = repo(1, "o", "serpiff", "/clones/serpiff");
        let failure = |status: u16, body: Value| ApiFailure {
            status,
            message: "server text".into(),
            body,
        };
        // The clone is joined with `Path::join`, so the separators are the OS's.
        let fix_path = Path::new("/dev")
            .join("serpiff")
            .join("fix")
            .display()
            .to_string();
        let msg =
            |f| develop_failure(f, Lang::En, &r, ("fix", "noi/fix", Path::new("/x/y"))).message();
        assert_eq!(
            msg(failure(409, json!({ "code": "path_exists" }))),
            format!("{fix_path} already exists. Choose another name with --name")
        );
        assert_eq!(
            msg(failure(
                409,
                json!({ "code": "path_exists", "display_path": "~/dev/serpiff/fix" })
            )),
            "~/dev/serpiff/fix already exists. Choose another name with --name"
        );
        assert!(
            msg(failure(
                409,
                json!({ "code": "branch_exists", "error": "x" })
            ))
            .starts_with("the branch `noi/fix` was made or checked out elsewhere")
        );
        assert_eq!(
            msg(failure(400, json!({ "code": "detached_head" }))),
            "The worktree is not on a branch (detached HEAD)."
        );
        assert!(
            msg(failure(400, json!({ "code": "managed_worktree" }))).starts_with("/x/y belongs")
        );
        assert_eq!(
            msg(failure(409, json!({ "existing_session_id": 4 }))),
            "the branch already has a session (session 4) that uses another worktree. \
Remove it first: `serp session remove 4 --type id`"
        );
        // Anything else is the server's own sentence.
        assert_eq!(
            msg(failure(500, json!({ "code": "something_else" }))),
            "server text"
        );
        assert_eq!(
            msg(failure(400, json!({ "code": "develop_root_conflict" }))),
            "server text"
        );
        // In Japanese, with no spaces around the English.
        assert_eq!(
            develop_failure(
                failure(409, json!({ "code": "path_exists" })),
                Lang::Ja,
                &r,
                ("fix", "noi/fix", Path::new("/x"))
            )
            .message(),
            format!("{fix_path}は既に存在します。--nameで別の名前を指定してください")
        );
    }

    #[test]
    fn claude_start_failures_have_their_own_sentences() {
        let failure = |status: u16, body: Value| ApiFailure {
            status,
            message: "server text".into(),
            body,
        };
        let en = |code: &str| {
            claude_failure(
                CliError::Api(failure(409, json!({ "code": code }))),
                Lang::En,
            )
        };
        let f = en("running");
        assert_eq!(f.code, "running");
        assert_eq!(
            f.message,
            "could not start Claude: Claude is already running in this worktree. \
Stop it in serpiff to start a new conversation"
        );
        assert!(en("claude_timeout").message.contains("30 seconds"));
        // Anything else is the server's own sentence.
        assert_eq!(
            en("invalid_request").message,
            "could not start Claude: server text"
        );
        let exited = claude_failure(
            CliError::Api(failure(
                502,
                json!({ "code": "claude_exited", "error": "x" }),
            )),
            Lang::Ja,
        );
        assert_eq!(
            exited.message,
            "Claudeを始められませんでした：Claudeが始まる前に終了しました（server text）"
        );
        // No answer at all.
        let f = claude_failure(CliError::NotRunning, Lang::En);
        assert_eq!(f.code, "request_failed");
    }

    #[test]
    fn a_retry_is_suggested_unless_the_conversation_runs_or_may_still_be_starting() {
        assert!(retry_helps("claude_exited"));
        assert!(retry_helps("request_failed"));
        assert!(!retry_helps("running"));
        assert!(!retry_helps("claude_timeout"));
        assert!(!retry_helps("replaced"));
        assert!(!retry_helps("session_gone"));
    }

    #[test]
    fn the_bot_id_is_a_positive_integer() {
        assert_eq!(bot_id_from_env(None), Ok(None));
        assert_eq!(bot_id_from_env(Some("")), Ok(None));
        assert_eq!(bot_id_from_env(Some(" 12 ")), Ok(Some(12)));
        assert_eq!(bot_id_from_env(Some("+5")), Ok(Some(5)));
        assert_eq!(bot_id_from_env(Some("\t\n ")), Ok(None));
        let huge = "99999999999999999999";
        assert_eq!(bot_id_from_env(Some(huge)), Err(huge.to_string()));
        // A value that is not valid text, built the way each OS has one.
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let bad = std::ffi::OsStr::from_bytes(&[0x66, 0xff]);
            assert_eq!(bot_id_from_os(Some(bad)), Err("f\u{fffd}".to_string()));
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStringExt;
            // A lone surrogate is invalid UTF-16.
            let bad = std::ffi::OsString::from_wide(&[0x66, 0xD800]);
            assert_eq!(
                bot_id_from_os(Some(bad.as_os_str())),
                Err("f\u{fffd}".to_string())
            );
        }
        assert_eq!(bot_id_from_os(None), Ok(None));
        assert_eq!(bot_id_from_env(Some("0")), Err("0".to_string()));
        assert_eq!(bot_id_from_env(Some("-3")), Err("-3".to_string()));
        assert_eq!(bot_id_from_env(Some("x1")), Err("x1".to_string()));
    }

    #[test]
    fn notes_are_worded_in_the_language() {
        let note = json!({ "code": "kept_branch", "branch": "noi/x" });
        assert_eq!(
            note_text(&note, Lang::En).unwrap(),
            "note: kept the branch noi/x (it has commits that are not pushed)"
        );
        assert_eq!(
            note_text(&note, Lang::Ja).unwrap(),
            "注：ブランチnoi/xは残しました（pushしていないコミットがあります）"
        );
        let fetch = json!({ "code": "fetch_failed", "ref": "origin/main" });
        assert_eq!(
            note_text(&fetch, Lang::En).unwrap(),
            "note: could not fetch origin/main; used the copy at hand"
        );
        assert_eq!(note_text(&json!({ "code": "future" }), Lang::En), None);
    }
}
