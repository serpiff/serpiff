//! What the server does for `POST /api/open-requests` (docs/design.md §7
//! "セッションを開く間の表示", §30 "`--open`"): find the session a `<target>`
//! names, create it if need be, and report. `serp` only parses the arguments
//! and resolves the worktree it was pointed at; the decisions it used to make
//! itself (which repo, an existing session, the pull request of a path's
//! branch, an existing worktree) are made here, with the same results and the
//! same messages.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use serpiff_core::resolve::{
    PathKind, RegisteredRepo, RepoRef, canon, decide_after_lookup, find_path_session, infer_repo,
    match_by_paths, pick_repo,
};
use serpiff_core::store::{RepoId, RepoRecord, SessionId, SessionKind, SessionRecord};

use crate::error::ApiError;
use crate::routes::{
    CreateSessionBody, create_session_record, fetch_pull_request, open_pull_request_of_branch,
};
use crate::state::{
    AppState, CliError, CliErrors, MAX_FIELD_BYTES, OpenMode, OpenRequests, OpenResult, OpenState,
    OpenTicket, truncate_utf8,
};

/// Body of `POST /api/open-requests`: the `<target>` as `serp` resolved it
/// locally.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OpenRequestBody {
    /// The `<target>` as it was written (at most 8 KiB). Names the failure in
    /// the app's dialog (`POST /api/cli-errors`' `target`).
    pub target: String,
    /// What the target means.
    pub spec: OpenSpec,
    /// `true` for `session add --open` (create the session if there is none),
    /// `false` for `session open` (only find it).
    pub create: bool,
    /// `--worktree`; only used when a session is created.
    #[serde(default)]
    pub worktree: WorktreeSpec,
    /// `serp`'s working directory (`-C` applied), absolute. Needed to find the
    /// repo of a branch target, or of a PR target that names no repo.
    #[serde(default)]
    pub cwd: Option<PathBuf>,
    /// Which screen the window opens the session in (docs/design.md §62).
    /// `develop` only accepts a session of the Develop list.
    #[serde(default)]
    pub mode: OpenMode,
}

impl OpenRequestBody {
    /// The paths that come from outside must be absolute: a relative one would
    /// mean the server's own working directory. `Err` is the 400's message.
    pub(crate) fn validate(&self) -> std::result::Result<(), String> {
        // A Develop open only finds a session; one made here would be a
        // Review session (docs/design.md §62).
        if self.mode == OpenMode::Develop && self.create {
            return Err(
                "a Develop open cannot create a session (create must be false)".to_string(),
            );
        }
        let mut paths: Vec<(&str, &Path)> = Vec::new();
        if let Some(cwd) = &self.cwd {
            paths.push(("cwd", cwd));
        }
        if let WorktreeSpec::Path(path) = &self.worktree {
            paths.push(("worktree", path));
        }
        if let OpenSpec::Path {
            toplevel,
            common_dir,
            ..
        } = &self.spec
        {
            paths.push(("toplevel", toplevel));
            paths.push(("common_dir", common_dir));
        }
        match paths.iter().find(|(_, path)| !path.is_absolute()) {
            Some((name, path)) => Err(format!(
                "{name} is not an absolute path: {}",
                path.display()
            )),
            None => Ok(()),
        }
    }
}

/// A parsed `<target>` (`serp`'s `Target`).
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum OpenSpec {
    /// A pull request. `repo` is `owner/name` or `name` as written, if the
    /// target named one.
    Pr {
        #[serde(default)]
        repo: Option<String>,
        number: u64,
    },
    /// A local branch, with the `<base>` of `<base>...<head>` if given.
    Branch {
        name: String,
        #[serde(default)]
        base: Option<String>,
    },
    /// A session id.
    Id { id: i64 },
    /// A worktree: its root (`git rev-parse --show-toplevel`), the clone's
    /// `.git` (`--git-common-dir`) and the branch checked out there, all
    /// absolute and already checked by `serp`.
    Path {
        toplevel: PathBuf,
        common_dir: PathBuf,
        branch: String,
        path_kind: PathKind,
    },
}

/// `--worktree`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WorktreeSpec {
    /// Omitted: for a path, that worktree; for a branch, its existing
    /// worktree if there is one, otherwise a managed one; for a PR, managed.
    #[default]
    Default,
    /// `:managed`.
    Managed,
    /// An existing directory (absolute).
    Path(PathBuf),
}

/// The successful end of a request.
struct Opened {
    /// `Value::Null` when `develop_pr` is set.
    session: Value,
    existed: bool,
    notes: Vec<String>,
    mode: OpenMode,
    /// A Develop open that found no session: the window opens the `New
    /// worktree` dialog for this PR (repo, number).
    develop_pr: Option<(RepoId, u64)>,
}

/// A Develop open of a PR from outside the CLI (`serpiff://open?...&mode=develop`,
/// docs/design.md §37 "Review と Develop のどちらで開くか"). It has no HTTP
/// body: `POST /api/open-requests` cannot make one, only `external_open`.
#[derive(Debug, Clone)]
pub(crate) struct DevelopPrRequest {
    /// The link's `url` value (at most 8 KiB), for the failure dialog.
    pub target: String,
    /// `owner/name` of the PR's repository.
    pub repo: String,
    pub number: u64,
}

/// Accepts a request: starts it and tells the app, as `POST
/// /api/open-requests` does once the body is checked. Returns the request's
/// id. Shared with the opens that come from outside (`external_open`).
pub(crate) fn accept(state: AppState, requests: &Arc<OpenRequests>, body: OpenRequestBody) -> u64 {
    let ticket = requests.begin(body.mode);
    let id = ticket.id();
    spawn(state, ticket, body);
    // After the work is running, so a failing hook cannot leave the request
    // unowned.
    requests.notify();
    id
}

/// [`accept`] for a [`DevelopPrRequest`]: the same request numbers, `opening`,
/// hook and failure dialog.
pub(crate) fn accept_develop_pr(
    state: AppState,
    requests: &Arc<OpenRequests>,
    request: DevelopPrRequest,
) -> u64 {
    let ticket = requests.begin(OpenMode::Develop);
    let id = ticket.id();
    let target = request.target.clone();
    let cli_errors = state.cli_errors.clone();
    tokio::spawn(run_to_end(ticket, cli_errors, target, async move {
        execute_develop_pr(&state, request).await
    }));
    requests.notify();
    id
}

/// Runs a request to its end in the background and records the result.
/// Detached from the HTTP request on purpose: nothing about the client's
/// connection can stop it.
pub(crate) fn spawn(state: AppState, ticket: OpenTicket, body: OpenRequestBody) {
    let target = body.target.clone();
    let cli_errors = state.cli_errors.clone();
    tokio::spawn(run_to_end(ticket, cli_errors, target, async move {
        execute(&state, body).await
    }));
}

/// Awaits `work` (itself spawned, so a panic in it is a failure rather than
/// a request left running) and records how it ended. A failure is queued for
/// the app's dialog before the window hears of the end of the request.
async fn run_to_end(
    ticket: OpenTicket,
    cli_errors: Option<std::sync::Arc<CliErrors>>,
    target: String,
    work: impl std::future::Future<Output = std::result::Result<Opened, Failure>> + Send + 'static,
) {
    let result = match tokio::spawn(work).await {
        Ok(result) => result,
        Err(e) => Err(Failure {
            message: format!("internal error: {e}"),
            notes: Vec::new(),
        }),
    };
    match result {
        Ok(opened) => {
            let session_id = opened
                .session
                .get("id")
                .and_then(Value::as_i64)
                .map(SessionId);
            let mode = opened.mode;
            let develop_pr = opened.develop_pr;
            let result = OpenResult {
                state: OpenState::Done,
                session: develop_pr.is_none().then_some(opened.session),
                existed: opened.existed,
                notes: opened.notes,
                message: None,
            };
            match (develop_pr, session_id) {
                (Some((repo_id, number)), _) => ticket.done_develop_pr(repo_id, number, result),
                (None, Some(id)) => ticket.done(id, mode, result),
                // Not reachable: the session came from `session_info`.
                (None, None) => ticket.failed(OpenResult {
                    state: OpenState::Failed,
                    session: None,
                    message: Some("internal error: the session has no id".to_string()),
                    ..result
                }),
            }
        }
        Err(failure) => {
            if let Some(errors) = &cli_errors {
                errors.push(CliError {
                    target: truncate_utf8(&target, MAX_FIELD_BYTES).to_string(),
                    message: truncate_utf8(&failure.message, MAX_FIELD_BYTES).to_string(),
                });
            }
            ticket.failed(OpenResult {
                state: OpenState::Failed,
                session: None,
                existed: false,
                notes: failure.notes,
                message: Some(failure.message),
            });
        }
    }
}

/// Why a request failed, with the notes made before it did.
struct Failure {
    message: String,
    notes: Vec<String>,
}

type Outcome<T> = std::result::Result<T, String>;

fn api_message(error: ApiError) -> String {
    error.message().to_string()
}

fn core_message(error: serpiff_core::Error) -> String {
    api_message(ApiError::from(error))
}

/// Runs `f` on the blocking pool.
async fn blocking_task<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Outcome<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("internal error: blocking task panicked: {e}"))
}

fn kind_label(kind: &SessionKind) -> String {
    match kind {
        SessionKind::PullRequest { number } => format!("PR #{number}"),
        SessionKind::LocalBranch { name } => format!("branch {name}"),
    }
}

/// The error for a `<target>` no session matches. A session switched to its
/// pull request (docs/design.md §1) no longer has a branch name, so a branch
/// gets a hint.
fn not_found_message(kind: &SessionKind, repo: &str) -> String {
    let mut message = format!("no session for {} in {repo}", kind_label(kind));
    if matches!(kind, SessionKind::LocalBranch { .. }) {
        message.push_str(" (a session switched to its pull request is named by the PR number)");
    }
    message
}

async fn list_repos(state: &AppState) -> Outcome<Vec<RepoRecord>> {
    crate::blocking_core(&state.service, |service| service.store().list_repos())
        .await
        .map_err(core_message)
}

async fn list_sessions(state: &AppState) -> Outcome<std::sync::Arc<Vec<SessionRecord>>> {
    crate::blocking_core(&state.service, |service| service.store().list_sessions())
        .await
        .map(std::sync::Arc::new)
        .map_err(core_message)
}

/// [`find_path_session`] on the blocking pool (it canonicalizes paths):
/// the id and kind of the session found.
async fn find_path_session_blocking(
    sessions: &std::sync::Arc<Vec<SessionRecord>>,
    repo_id: RepoId,
    toplevel: &Path,
    branch: &str,
    kind: PathKind,
) -> Outcome<Option<(i64, SessionKind)>> {
    let (sessions, toplevel, branch) = (
        std::sync::Arc::clone(sessions),
        toplevel.to_path_buf(),
        branch.to_string(),
    );
    blocking_task(move || {
        find_path_session(&sessions, repo_id.0, &toplevel, &branch, kind)
            .map(|s| (s.id.0, s.kind.clone()))
    })
    .await
}

/// The repo a PR/branch target belongs to: the one it names, or the one the
/// working directory is in.
async fn repo_for(
    repos: Vec<RepoRecord>,
    named: Option<RepoRef>,
    cwd: Option<PathBuf>,
) -> Outcome<RepoRecord> {
    blocking_task(move || {
        match &named {
            Some(spec) => pick_repo(&repos, spec).map_err(String::from),
            None => match &cwd {
                Some(cwd) => infer_repo(&repos, cwd).map_err(String::from),
                None => Err("the request has no working directory to find the repository from. Name the repository in the target (e.g. <repo>#1)".to_string()),
            },
        }
        .cloned()
    })
    .await?
}

/// Registers the clone at `path`. A repo registered there already is the
/// result (the bool says so), as `POST /api/repos`' 409 was for `serp`.
async fn register_repo(state: &AppState, path: PathBuf) -> Outcome<(RepoRecord, bool)> {
    let result = crate::blocking_core(&state.service, move |service| {
        service.register_repo(&path, None)
    })
    .await;
    match result {
        Ok(row) => Ok((row, false)),
        Err(error) => {
            let api = ApiError::from(error);
            let Some(id) = api.existing_repo_id() else {
                return Err(api_message(api));
            };
            let repos = list_repos(state).await?;
            match repos.into_iter().find(|r| r.id.0 == id) {
                Some(row) => Ok((row, true)),
                None => Err(api_message(api)),
            }
        }
    }
}

/// The repo of a worktree target. With `register`, an unregistered one is
/// registered from its original clone (docs/design.md §32).
async fn path_repo(
    state: &AppState,
    toplevel: &Path,
    common_dir: &Path,
    register: bool,
    notes: &mut Vec<String>,
) -> Outcome<RepoRecord> {
    let repos = list_repos(state).await?;
    let (top, common) = (toplevel.to_path_buf(), common_dir.to_path_buf());
    let matched = blocking_task(move || match_by_paths(&repos, &top, &common).cloned()).await?;
    if let Some(row) = matched {
        return Ok(row);
    }
    if !register {
        return Err(format!(
            "{} is not a registered repository. Run `serp session add` on it first",
            toplevel.display()
        ));
    }
    let common_dir = common_dir.to_path_buf();
    let (common, clone) = blocking_task(move || {
        let common = canon(&common_dir);
        let clone = match common.file_name() {
            Some(name) if name == ".git" => common.parent().map(Path::to_path_buf),
            _ => None,
        };
        (common, clone)
    })
    .await?;
    let Some(clone) = clone else {
        return Err(format!(
            "the repository of {} has no `.git` of a clone to register (bare or a submodule): {}",
            toplevel.display(),
            common.display()
        ));
    };
    let (row, existed) = register_repo(state, clone).await?;
    if !existed {
        notes.push(format!(
            "Registered {}: {}",
            row.full_name(),
            row.path.display()
        ));
    }
    Ok(row)
}

/// The open pull request of `branch` (a lookup that fails is the message).
async fn branch_pull(state: &AppState, repo_id: RepoId, branch: &str) -> Outcome<Option<u64>> {
    open_pull_request_of_branch(state, repo_id, branch)
        .await
        .map(|pr| pr.map(|pr| pr.number))
        .map_err(api_message)
}

/// The existing worktree whose branch is `branch` (the default for a new
/// branch session, like the web form; docs/design.md §1). Any failure to ask
/// means managed, as in the web. Returns the path to use and the path to
/// show.
async fn existing_worktree(
    state: &AppState,
    repo_id: RepoId,
    branch: &str,
) -> Option<(PathBuf, String)> {
    let rows = crate::blocking_core(&state.service, move |service| {
        service.suggest_worktrees(repo_id)
    })
    .await
    .ok()?;
    let row = rows
        .into_iter()
        .find(|r| r.branch.as_deref() == Some(branch))?;
    Some((row.path, row.display_path))
}

/// The session as `GET /api/sessions/{id}` reports it. Also counts as using
/// it: `last_opened_at` moves.
async fn session_json(state: &AppState, id: i64) -> Outcome<Value> {
    let id = serpiff_core::store::SessionId(id);
    let info = crate::slot_assignment::touch_and_info(state, id)
        .await
        .map_err(core_message)?;
    serde_json::to_value(state.with_polled_at(info)).map_err(|e| format!("internal error: {e}"))
}

async fn execute(state: &AppState, body: OpenRequestBody) -> std::result::Result<Opened, Failure> {
    let mut notes = Vec::new();
    let mode = body.mode;
    match run(state, body, &mut notes).await {
        Ok((session, existed)) => Ok(Opened {
            session,
            existed,
            notes,
            mode,
            develop_pr: None,
        }),
        Err(message) => Err(Failure { message, notes }),
    }
}

/// A PR's Develop open (docs/design.md §37): the repo must be registered
/// (the same error as a Review open). The PR is read from GitHub; a Develop
/// branch session on its head (a PR of this repository, open or not) is
/// opened like a `mode: develop` request, and otherwise the window is asked
/// for the `New worktree` dialog (a fork, no session, or a PR that cannot be
/// read: the dialog says why).
async fn execute_develop_pr(
    state: &AppState,
    request: DevelopPrRequest,
) -> std::result::Result<Opened, Failure> {
    match run_develop_pr(state, &request).await {
        Ok(found) => {
            let (session, develop_pr) = match found {
                Ok(session) => (session, None),
                Err(target) => (Value::Null, Some(target)),
            };
            Ok(Opened {
                session,
                existed: develop_pr.is_none(),
                notes: Vec::new(),
                mode: OpenMode::Develop,
                develop_pr,
            })
        }
        Err(message) => Err(Failure {
            message,
            notes: Vec::new(),
        }),
    }
}

/// The Develop branch session of `repo_id` on the head of a PR of the same
/// repository (`develop = 1`, `kind = local_branch`; docs/design.md §37,
/// the same test as the web's `developPrTargetFor`). `None` for a fork.
fn develop_session_for_pr(
    sessions: &[SessionRecord],
    repo_id: RepoId,
    head_ref: &str,
    cross_repository: bool,
) -> Option<SessionId> {
    if cross_repository {
        return None;
    }
    sessions
        .iter()
        .find(|s| {
            s.repo_id == repo_id
                && s.develop
                && matches!(&s.kind, SessionKind::LocalBranch { name } if name == head_ref)
        })
        .map(|s| s.id)
}

/// `Ok(Ok(session))` when a Develop session was found, `Ok(Err((repo, number)))`
/// when the dialog is to open, `Err` for an unregistered repository.
async fn run_develop_pr(
    state: &AppState,
    request: &DevelopPrRequest,
) -> Outcome<std::result::Result<Value, (RepoId, u64)>> {
    let named = request.repo.parse::<RepoRef>()?;
    let repos = list_repos(state).await?;
    let repo = repo_for(repos, Some(named), None).await?;
    let target = (repo.id, request.number);
    let pr = match fetch_pull_request(state, repo.id, request.number).await {
        Ok(pr) => pr,
        // Not readable (404, network, token): the dialog decides.
        Err(error) => {
            tracing::info!(
                "could not read PR #{} of {}: {error}",
                request.number,
                request.repo
            );
            return Ok(Err(target));
        }
    };
    let sessions = list_sessions(state).await?;
    match develop_session_for_pr(&sessions, repo.id, &pr.head_ref, pr.cross_repository) {
        Some(id) => Ok(Ok(session_json(state, id.0).await?)),
        None => Ok(Err(target)),
    }
}

/// The decisions of `serp session add [--open]`, `serp session open` and
/// `serp worktree open` (`mode: develop`, docs/design.md §62). Returns the
/// session and whether it existed already.
async fn run(
    state: &AppState,
    body: OpenRequestBody,
    notes: &mut Vec<String>,
) -> Outcome<(Value, bool)> {
    if body.mode == OpenMode::Develop {
        // Only finds (`validate` refused `create`). The window replaces a
        // session missing from the Develop list with another row without a
        // word, so one outside it is refused here, from the store's row and
        // before `session_json` counts it as used (`last_opened_at`, the
        // managed worktree assignment).
        let (id, develop) = locate(state, &body, notes).await?;
        if !develop {
            return Err(
                "the session is not a Develop session: it is not in the Develop list".to_string(),
            );
        }
        return Ok((session_json(state, id).await?, true));
    }
    find_or_create(state, body, notes).await
}

async fn find_or_create(
    state: &AppState,
    body: OpenRequestBody,
    notes: &mut Vec<String>,
) -> Outcome<(Value, bool)> {
    if !body.create {
        let (id, _) = locate(state, &body, notes).await?;
        return Ok((session_json(state, id).await?, true));
    }
    // A path names a worktree: its repo (registered here if need be), its
    // branch, and the worktree itself as the new session's Existing path.
    let (repo, wanted, base, found, default_external) = match &body.spec {
        OpenSpec::Path {
            toplevel,
            common_dir,
            branch,
            path_kind,
        } => {
            let repo = path_repo(state, toplevel, common_dir, true, notes).await?;
            let sessions = list_sessions(state).await?;
            let mut found =
                find_path_session_blocking(&sessions, repo.id, toplevel, branch, *path_kind)
                    .await?;
            let mut kind = SessionKind::LocalBranch {
                name: branch.clone(),
            };
            // Nothing found: a pull request session if the branch has an open
            // PR (docs/design.md §32). Only asked when something is to be
            // created, and never for `--type branch`.
            if found.is_none() && *path_kind != PathKind::Branch {
                let lookup = branch_pull(state, repo.id, branch).await;
                let decision = decide_after_lookup(
                    lookup,
                    *path_kind,
                    branch,
                    &repo.full_name(),
                    repo.id.0,
                    &sessions,
                )?;
                notes.extend(decision.note.map(|note| note.to_string()));
                if let Some(k) = decision.kind {
                    kind = k;
                }
                found = decision.found;
            }
            (repo, kind, None, found, Some(toplevel.clone()))
        }
        OpenSpec::Id { .. } => return Err("a session id cannot be added".to_string()),
        spec => {
            let (named, wanted, base) = kind_of(spec)?;
            let repos = list_repos(state).await?;
            let repo = repo_for(repos, named, body.cwd.clone()).await?;
            // An existing session is found locally first, so this succeeds
            // even when GitHub cannot be reached.
            let found = list_sessions(state)
                .await?
                .iter()
                .find(|s| s.repo_id == repo.id && s.kind == wanted)
                .map(|s| (s.id.0, s.kind.clone()));
            (repo, wanted, base, found, None)
        }
    };
    let is_path = default_external.is_some();
    let (id, existed) = match found {
        Some((id, _)) => (id, true),
        None => {
            let mut announce = None;
            let external = match (&body.worktree, &wanted) {
                (WorktreeSpec::Path(path), _) => Some(path.clone()),
                (WorktreeSpec::Managed, _) => None,
                (WorktreeSpec::Default, _) if is_path => default_external,
                (WorktreeSpec::Default, SessionKind::LocalBranch { name }) => {
                    existing_worktree(state, repo.id, name)
                        .await
                        .map(|(path, shown)| {
                            announce =
                                Some(format!("Using the existing worktree of {name}: {shown}"));
                            path
                        })
                }
                _ => None,
            };
            let create = CreateSessionBody {
                repo_id: repo.id,
                kind: wanted,
                base_ref: base.clone(),
                external_worktree: external,
                auto_requested_at: None,
            };
            let (id, existed) = match create_session_record(state, create).await {
                Ok(record) => (record.id.0, false),
                // The session exists already: success.
                Err(error) => match error.existing_session_id() {
                    Some(id) => (id, true),
                    None => return Err(api_message(error)),
                },
            };
            // Said only once the session was really created with it.
            if !existed {
                notes.extend(announce);
            }
            (id, existed)
        }
    };
    // New or existing, the same shape: the session as `GET` reports it.
    let session = session_json(state, id).await?;
    if existed
        && let Some(base) = &base
        && let Some(current) = session.get("base_ref").and_then(Value::as_str)
        && current != base
    {
        notes.push(format!(
            "note: the existing session compares against `{current}`, not `{base}` (the base is not changed)"
        ));
    }
    Ok((session, existed))
}

/// The repo a PR/branch spec names (if any), the session kind it tracks and
/// the base ref it asks for.
fn kind_of(spec: &OpenSpec) -> Outcome<(Option<RepoRef>, SessionKind, Option<String>)> {
    match spec {
        OpenSpec::Pr { repo, number } => {
            let named = repo.as_deref().map(str::parse::<RepoRef>).transpose()?;
            Ok((named, SessionKind::PullRequest { number: *number }, None))
        }
        OpenSpec::Branch { name, base } => Ok((
            None,
            SessionKind::LocalBranch { name: name.clone() },
            base.clone(),
        )),
        OpenSpec::Id { .. } | OpenSpec::Path { .. } => Err("unexpected target".to_string()),
    }
}

/// Finds the id of the session the target names (`session open`).
async fn locate(
    state: &AppState,
    body: &OpenRequestBody,
    notes: &mut Vec<String>,
) -> Outcome<(i64, bool)> {
    let sessions = list_sessions(state).await?;
    match &body.spec {
        OpenSpec::Id { id } => match sessions.iter().find(|s| s.id.0 == *id) {
            Some(s) => Ok((s.id.0, s.develop)),
            None => Err(format!("no session with id {id}")),
        },
        OpenSpec::Path {
            toplevel,
            common_dir,
            branch,
            ..
        } => {
            let repo = path_repo(state, toplevel, common_dir, false, notes).await?;
            // Nothing is created, so the kind has nothing to choose.
            match find_path_session_blocking(&sessions, repo.id, toplevel, branch, PathKind::Auto)
                .await?
            {
                Some((id, _)) => Ok((id, sessions.iter().any(|s| s.id.0 == id && s.develop))),
                None => Err(format!(
                    "no session for the worktree {} (branch {branch}) in {}",
                    toplevel.display(),
                    repo.full_name()
                )),
            }
        }
        spec => {
            let (named, wanted, _) = kind_of(spec)?;
            let repos = list_repos(state).await?;
            let repo = repo_for(repos, named, body.cwd.clone()).await?;
            match sessions
                .iter()
                .find(|s| s.repo_id == repo.id && s.kind == wanted)
            {
                Some(s) => Ok((s.id.0, s.develop)),
                None => Err(not_found_message(&wanted, &repo.full_name())),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::OpenRequests;
    use serpiff_core::git::Sha;
    use serpiff_core::store::WorktreeMode;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn not_found_hints_at_pr_number_for_branches_only() {
        let branch = SessionKind::LocalBranch { name: "x".into() };
        let msg = not_found_message(&branch, "o/r");
        assert!(msg.starts_with("no session for branch x in o/r"), "{msg}");
        assert!(msg.contains("named by the PR number"), "{msg}");
        let msg = not_found_message(&SessionKind::PullRequest { number: 3 }, "o/r");
        assert_eq!(msg, "no session for PR #3 in o/r");
    }

    fn record(id: i64, repo: i64, kind: SessionKind, develop: bool) -> SessionRecord {
        let sha: Sha = "a".repeat(40).parse().unwrap();
        SessionRecord {
            id: SessionId(id),
            repo_id: RepoId(repo),
            kind,
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha.clone(),
            merge_base_sha: sha,
            worktree_path: PathBuf::from("/w"),
            worktree_mode: WorktreeMode::Managed,
            created_at: String::new(),
            updated_at: String::new(),
            last_opened_at: String::new(),
            remote_head: None,
            review_state: None,
            lsp_trusted: false,
            poll_error: None,
            pr_state: None,
            pr_draft: None,
            head_label: None,
            setup: None,
            auto_requested_at: None,
            develop,
            develop_owns_branch: false,
            branch_pr: None,
            checks_state: None,
            checks_sha: None,
            conflict_state: None,
            conflict_sha: None,
            branch_pr_local_head: None,
            branch_pr_branch: None,
            head_unborn: false,
            develop_position: None,
        }
    }

    fn branch(name: &str) -> SessionKind {
        SessionKind::LocalBranch { name: name.into() }
    }

    #[test]
    fn a_develop_session_is_the_one_of_this_repo_on_the_head_branch() {
        let sessions = [
            record(1, 2, branch("topic"), true),
            record(2, 1, branch("other"), true),
            record(3, 1, branch("topic"), true),
        ];
        let found = develop_session_for_pr(&sessions, RepoId(1), "topic", false);
        assert_eq!(found, Some(SessionId(3)));
        assert_eq!(
            develop_session_for_pr(&sessions, RepoId(1), "missing", false),
            None
        );
    }

    #[test]
    fn a_review_session_a_pr_session_or_a_fork_is_not_a_develop_session() {
        // develop = 0 on the branch; develop = 1 switched to its PR (#1131).
        let sessions = [
            record(1, 1, branch("topic"), false),
            record(2, 1, SessionKind::PullRequest { number: 7 }, true),
        ];
        assert_eq!(
            develop_session_for_pr(&sessions, RepoId(1), "topic", false),
            None
        );
        assert_eq!(
            develop_session_for_pr(&sessions, RepoId(1), "7", false),
            None
        );
        let develop = [record(3, 1, branch("topic"), true)];
        assert_eq!(
            develop_session_for_pr(&develop, RepoId(1), "topic", true),
            None
        );
    }

    fn body(json: serde_json::Value) -> OpenRequestBody {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn paths_from_outside_must_be_absolute() {
        let abs = if cfg!(windows) { "C:\\x" } else { "/x" };
        let ok = |extra: serde_json::Value| {
            let mut b = serde_json::json!({
                "target": "t", "spec": { "type": "id", "id": 1 }, "create": false,
            });
            b.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            body(b).validate()
        };
        assert!(ok(serde_json::json!({})).is_ok());
        assert!(ok(serde_json::json!({ "cwd": abs })).is_ok());
        assert!(
            ok(serde_json::json!({ "cwd": "rel" }))
                .unwrap_err()
                .starts_with("cwd ")
        );
        assert!(
            ok(serde_json::json!({ "worktree": { "path": "rel" } }))
                .unwrap_err()
                .starts_with("worktree ")
        );
        let path = |top: &str, common: &str| {
            body(serde_json::json!({
                "target": "t", "create": true,
                "spec": { "type": "path", "toplevel": top, "common_dir": common,
                          "branch": "b", "path_kind": "auto" },
            }))
            .validate()
        };
        assert!(path(abs, abs).is_ok());
        assert!(path("rel", abs).unwrap_err().starts_with("toplevel "));
        assert!(path(abs, "rel").unwrap_err().starts_with("common_dir "));
    }

    #[tokio::test]
    async fn a_panicking_request_ends_as_failed_with_a_dialog_and_hooks() {
        let hooks = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(OpenRequests::new({
            let hooks = Arc::clone(&hooks);
            Arc::new(move || {
                hooks.fetch_add(1, Ordering::SeqCst);
            })
        }));
        let error_hooks = Arc::new(AtomicUsize::new(0));
        let errors = Arc::new(CliErrors::new({
            let hooks = Arc::clone(&error_hooks);
            Arc::new(move || {
                hooks.fetch_add(1, Ordering::SeqCst);
            })
        }));
        let ticket = requests.begin(OpenMode::Review);
        let id = ticket.id();
        requests.notify();
        assert_eq!(requests.current().0, vec![OpenMode::Review]);
        let work = async {
            if true {
                panic!("boom");
            }
            Err(Failure {
                message: String::new(),
                notes: Vec::new(),
            })
        };
        run_to_end(ticket, Some(Arc::clone(&errors)), "the target".into(), work).await;
        let result = requests.result(id).unwrap();
        assert_eq!(result.state, OpenState::Failed);
        assert!(result.message.unwrap().starts_with("internal error"));
        assert_eq!(requests.current(), (Vec::new(), None));
        assert_eq!(hooks.load(Ordering::SeqCst), 2);
        assert_eq!(error_hooks.load(Ordering::SeqCst), 1);
        let queued = errors.queue.lock().unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].target, "the target");
    }
}
