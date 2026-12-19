//! Suggestions' runtime (Issue #347, docs/design.md §24): the per-session
//! run slot, the background task that drives one run, and Accept.
//!
//! The pure pieces (input, prompt, checks, rendering, the `claude` launch)
//! live in `serpiff_core::suggestions`; the rows live in
//! `serpiff_core::store`. This module is the glue that needs a runtime:
//! it owns which session has a run in flight (and how to stop it), turns a
//! `POST .../suggestions/runs` into a task that ends in a stored outcome and
//! a `suggestions_updated` event, and talks to GitHub for Accept.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serpiff_core::error::Error as CoreError;
use serpiff_core::github::{self, CommentSubject, PendingComment};
use serpiff_core::session::SuggestionDiffOptions;
use serpiff_core::store::{
    FinishedSuggestionRun, NewSuggestionRun, RepoRecord, SessionId, SessionKind, SessionRecord,
    SuggestionRecord,
};
use serpiff_core::suggestions::heading::with_heading;
use serpiff_core::suggestions::input::{
    DiffFile, Raised, RaisedComment, RaisedSuggestion, RaisedThread, SkipReason, build_input,
    new_nonce, tag_name,
};
use serpiff_core::suggestions::output::{KnownComment, Limits, one_line, reconcile};
use serpiff_core::suggestions::prompt::{output_schema, system_prompt};
use serpiff_core::suggestions::run::{ClaudeRequest, run_claude};
use serpiff_core::suggestions::{Model, Preset, RunStatus, SuggestionState};
use tokio_util::sync::CancellationToken;

use crate::error::ApiError;
use crate::run_slots::{RunSlots, spawn_watched};
use crate::state::{AppState, Event};

/// What a `POST .../suggestions/runs` asks for (already validated).
#[derive(Debug, Clone)]
pub(crate) struct RunRequest {
    pub preset: Preset,
    /// Non-empty (trimmed) exactly when `preset` is [`Preset::Custom`].
    pub custom_prompt: Option<String>,
    pub model: Model,
    /// Leave out generated files and files matching the Viewed patterns
    /// (docs/design.md §24 "入力", Issue #821). Not recorded with the run.
    pub skip_unreviewed: bool,
}

/// Test-only redirection of every GitHub call Suggestions makes (the PR's
/// title/body, the head check, `addPullRequestReviewThread`) to a local
/// mock, with a known token instead of `gh auth token` — same idea as
/// [`AppState::lfs_batch_base_url`]. `None` in every production path.
#[derive(Debug, Clone)]
pub struct GithubOverride {
    pub graphql_url: String,
    pub token: String,
}

/// Which session has a run in flight, which suggestions are being
/// accepted right now, and the test override. One per server.
#[derive(Default)]
pub struct SuggestionsHub {
    pub(crate) slots: RunSlots,
    accepting: Mutex<HashSet<i64>>,
    github: Option<GithubOverride>,
}

impl SuggestionsHub {
    /// A hub whose GitHub calls go to `github` (tests only).
    #[doc(hidden)]
    pub fn with_github_override(github: GithubOverride) -> Self {
        SuggestionsHub {
            github: Some(github),
            ..Default::default()
        }
    }

    /// Marks `id` as being accepted; `None` if it already is (a double click
    /// must not post the comment twice).
    fn begin_accept(self: &Arc<Self>, id: i64) -> Option<AcceptGuard> {
        self.accepting
            .lock()
            .unwrap()
            .insert(id)
            .then(|| AcceptGuard {
                hub: Arc::clone(self),
                id,
            })
    }

    /// Runs `f` with the set of suggestions being accepted, **holding the
    /// accept lock**: an Accept that starts meanwhile waits in
    /// [`Self::begin_accept`] until `f` returns, so what `f` decides from the
    /// set is still true when it writes (Deny all and Delete, docs/design.md §24). Blocking:
    /// call it from a blocking thread, and keep `f` short and free of awaits
    /// (and of anything that takes this lock again).
    pub(crate) fn with_accepting<R>(&self, f: impl FnOnce(&HashSet<i64>) -> R) -> R {
        f(&self.accepting.lock().unwrap())
    }

    /// The GraphQL endpoint every GitHub call goes to: GitHub's, or the
    /// test mock. Question (§41) reads the PR text through the same one.
    pub(crate) fn graphql_url(&self) -> &str {
        self.github
            .as_ref()
            .map_or(github::DEFAULT_GRAPHQL_URL, |g| g.graphql_url.as_str())
    }

    pub(crate) async fn token(&self, state: &AppState) -> Result<String, CoreError> {
        match &self.github {
            Some(g) => Ok(g.token.clone()),
            None => github::token(state.service.config().github_token).await,
        }
    }
}

struct AcceptGuard {
    hub: Arc<SuggestionsHub>,
    id: i64,
}

impl Drop for AcceptGuard {
    fn drop(&mut self) {
        self.hub.accepting.lock().unwrap().remove(&self.id);
    }
}

/// Tells the session's SSE subscribers that something about its
/// Suggestions changed (docs/design.md §3 "SSE").
pub(crate) fn notify(state: &AppState, session_id: SessionId) {
    // No subscriber is not an error.
    let _ = state.events.send(Event::SuggestionsUpdated { session_id });
}

/// [`notify`], plus the all-connections `suggestion_run_updated`: for the
/// places where a run's own state changed (docs/design.md §24).
fn notify_run(state: &AppState, session_id: SessionId) {
    notify(state, session_id);
    let _ = state
        .events
        .send(Event::SuggestionRunUpdated { session_id });
}

// == Runs ==================================================================

/// Starts a run for `session`: takes the slot (409 if a run is already in
/// flight), records it as `running`, and spawns the task that drives it.
/// Returns the new run's id. The caller has already checked the header and
/// validated `req`.
pub(crate) async fn start_run(
    state: &AppState,
    session: SessionRecord,
    req: RunRequest,
) -> Result<i64, ApiError> {
    let hub = Arc::clone(&state.suggestions);
    let Some((cancel, generation)) = hub.slots.reserve(session.id) else {
        return Err(ApiError::new(
            axum::http::StatusCode::CONFLICT,
            "a suggestions run is already in progress for this session",
        ));
    };

    let new_run = NewSuggestionRun {
        session_id: session.id,
        head_sha: session.head_sha.clone(),
        merge_base_sha: session.merge_base_sha.clone(),
        preset: req.preset,
        custom_prompt: req.custom_prompt.clone(),
        model: req.model,
    };
    let run_id = match crate::blocking(&state.service, move |s| {
        s.store().insert_suggestion_run(&new_run)
    })
    .await
    {
        Ok(id) => id,
        Err(e) => {
            hub.slots.release_reservation(session.id, generation);
            return Err(e);
        }
    };
    if !hub.slots.set_run_id(session.id, generation, run_id) {
        // The slot was taken away between the insert and here (the session
        // is being torn down): nothing will run, so close the row as the
        // cancel it is.
        let _ = crate::blocking_core(&state.service, move |s| {
            s.store().cancel_suggestion_run(run_id)
        })
        .await;
        notify_run(state, session.id);
        return Ok(run_id);
    }
    notify_run(state, session.id);

    let task_state = state.clone();
    let session_id = session.id;
    let watch_state = state.clone();
    spawn_watched(
        run_task(task_state, session, run_id, req, cancel),
        async move {
            tracing::error!(
                session_id = session_id.0,
                run_id,
                "suggestions task panicked"
            );
            let failed = failed_run("internal error: the suggestions task panicked", vec![]);
            finish(&watch_state, session_id, run_id, failed).await;
        },
    );
    Ok(run_id)
}

/// How a `DELETE .../runs/{run_id}` ended.
pub(crate) enum CancelOutcome {
    Canceled,
    /// No such run in this session.
    NotFound,
    /// The run exists but had already ended (finished, failed or canceled
    /// in the meantime): nothing was canceled.
    AlreadyFinished,
}

/// `DELETE .../runs/{run_id}`: closes the row as `canceled`, then stops the
/// process. The row is closed first and atomically (`WHERE status =
/// 'running'`), so a cancel racing the run's own ending has exactly one
/// winner and the loser says so ([`CancelOutcome::AlreadyFinished`]).
pub(crate) async fn cancel_run(
    state: &AppState,
    session_id: SessionId,
    run_id: i64,
) -> Result<CancelOutcome, ApiError> {
    let known = crate::blocking(&state.service, move |s| {
        s.store().get_suggestion_run(session_id, run_id)
    })
    .await?;
    if known.is_none() {
        return Ok(CancelOutcome::NotFound);
    }
    let canceled = crate::blocking_core(&state.service, move |s| {
        s.store().cancel_suggestion_run(run_id)
    })
    .await;
    match canceled {
        Ok(true) => {
            // The task's future is dropped on its next poll (killing `claude`).
            state.suggestions.slots.cancel_run(session_id, run_id);
            notify_run(state, session_id);
            Ok(CancelOutcome::Canceled)
        }
        Ok(false) => Ok(CancelOutcome::AlreadyFinished),
        Err(e) => {
            // The row could not be closed: still stop the process, and try to
            // leave the row `failed` rather than `running` for ever.
            state.suggestions.slots.cancel_run(session_id, run_id);
            fail_row(state, session_id, run_id, "could not record the cancel").await;
            Err(e.into())
        }
    }
}

fn failed_run(error: &str, files_not_sent: Vec<String>) -> FinishedSuggestionRun {
    FinishedSuggestionRun {
        status: RunStatus::Failed,
        error: Some(one_line(error)),
        dropped: 0,
        files_not_sent,
        summary: String::new(),
        comments: Vec::new(),
    }
}

/// Stores a run's outcome, frees the slot and announces it. A run that was
/// canceled (or whose session is gone) in the meantime keeps whatever that
/// decided: the store refuses the second ending.
async fn finish(
    state: &AppState,
    session_id: SessionId,
    run_id: i64,
    outcome: FinishedSuggestionRun,
) {
    let stored = crate::blocking_core(&state.service, move |s| {
        s.store().finish_suggestion_run(run_id, &outcome)
    })
    .await;
    state.suggestions.slots.release(session_id, run_id);
    match stored {
        Ok(true) => notify_run(state, session_id),
        Ok(false) => {}
        Err(e) => {
            tracing::error!(error = %e, run_id, "failed to store a suggestions run's outcome");
            fail_row(
                state,
                session_id,
                run_id,
                "could not store the run's outcome",
            )
            .await;
        }
    }
}

/// Last resort for a row that would otherwise stay `running` for ever: close
/// it as `failed`. Logged if even that cannot be written.
async fn fail_row(state: &AppState, session_id: SessionId, run_id: i64, error: &str) {
    let failed = failed_run(error, vec![]);
    match crate::blocking_core(&state.service, move |s| {
        s.store().finish_suggestion_run(run_id, &failed)
    })
    .await
    {
        Ok(true) => notify_run(state, session_id),
        Ok(false) => {}
        Err(e) => tracing::error!(error = %e, run_id, "could not even mark the run failed"),
    }
}

/// Closes every `running` row of `session` that has no live task (its slot is
/// gone): they would show as running for ever otherwise. Called by `GET`.
pub(crate) async fn close_orphans(state: &AppState, session_id: SessionId, run_ids: Vec<i64>) {
    if run_ids.is_empty() || state.suggestions.slots.has_slot(session_id) {
        return;
    }
    for run_id in run_ids {
        fail_row(
            state,
            session_id,
            run_id,
            "interrupted (the run's task is gone)",
        )
        .await;
    }
}

async fn run_task(
    state: AppState,
    session: SessionRecord,
    run_id: i64,
    req: RunRequest,
    cancel: CancellationToken,
) {
    // Dropping `execute` on cancel drops the `claude` child with it
    // (`kill_on_drop`). The canceler has already recorded the ending.
    let outcome = tokio::select! {
        biased;
        _ = cancel.cancelled() => return,
        outcome = execute(&state, &session, run_id, &req) => outcome,
    };
    finish(&state, session.id, run_id, outcome).await;
}

/// Everything one run does, up to (not including) storing it: read the
/// diff and the PR text, build the input, run `claude`, check the answer.
/// Every failure is a `Failed` outcome with a one-line error.
async fn execute(
    state: &AppState,
    session: &SessionRecord,
    run_id: i64,
    req: &RunRequest,
) -> FinishedSuggestionRun {
    let config = state.service.config().suggestions.clone();
    let id = session.id;

    // A Cancel that came before the slot was bound to this run could not stop
    // the task; it left the row `canceled`, which is the cue not to start.
    let row = crate::blocking_core(&state.service, move |s| {
        s.store().get_suggestion_run(id, run_id)
    })
    .await;
    match row {
        Ok(Some(r)) if r.status == RunStatus::Running => {}
        Ok(_) => return failed_run("the run is no longer running", vec![]),
        Err(e) => return failed_run(&format!("could not read the run: {e}"), vec![]),
    }

    let options = SuggestionDiffOptions::for_run(req.skip_unreviewed);
    let diff =
        match crate::blocking_core(&state.service, move |s| s.suggestion_diff_with(id, options))
            .await
        {
            Ok(d) => d,
            Err(e) => return failed_run(&format!("could not read the diff: {e}"), vec![]),
        };
    {
        let (head, merge_base) = (diff.head_sha.clone(), diff.merge_base_sha.clone());
        let stored = crate::blocking_core(&state.service, move |s| {
            s.store()
                .set_suggestion_run_base(run_id, &head, &merge_base)
        })
        .await;
        if let Err(e) = stored {
            return failed_run(&format!("could not record the run: {e}"), vec![]);
        }
    }

    let pr_text = match &session.kind {
        SessionKind::PullRequest { number } => {
            match pull_request_text(state, session, *number).await {
                Ok(t) => Some(t),
                Err(e) => {
                    return failed_run(
                        &format!("could not read the pull request from GitHub: {e}"),
                        vec![],
                    );
                }
            }
        }
        SessionKind::LocalBranch { .. } => None,
    };

    // What is already raised on this diff (docs/design.md §24 "入力"): the
    // session's own suggestions made against the same head and merge-base,
    // and (PR sessions) GitHub's review threads.
    let (suggestions, known) = match existing_suggestions(state, id, &diff).await {
        Ok(v) => v,
        Err(e) => return failed_run(&format!("could not read the suggestions: {e}"), vec![]),
    };
    let threads = match &session.kind {
        SessionKind::PullRequest { number } => {
            match review_threads(state, session, *number, &diff.head_sha).await {
                Ok(t) => t,
                Err(e) => {
                    return failed_run(
                        &format!("could not read the review threads from GitHub: {e}"),
                        vec![],
                    );
                }
            }
        }
        SessionKind::LocalBranch { .. } => Vec::new(),
    };
    let raised = Raised {
        suggestions,
        threads,
    };

    let nonce = new_nonce();
    let built = build_input(
        pr_text.as_ref().map(|(t, b)| (t.as_str(), b.as_str())),
        &diff.files,
        &raised,
        config.max_input_bytes,
        &nonce,
    );
    if built.files_sent.is_empty() {
        // Point at the option only when it actually left files out.
        let left_out = req.skip_unreviewed
            && diff
                .files
                .iter()
                .any(|f| f.skip.is_some_and(SkipReason::is_left_out_by_option));
        let error = if left_out {
            "no diff to send (every changed file is generated, matches the Viewed patterns, is binary, an image, too large or over the input limit); turn off \"Skip generated files and files matching the Viewed patterns\" to send generated and pattern files"
        } else {
            "no diff to send (every changed file is binary, an image, too large or over the input limit)"
        };
        return failed_run(error, built.files_not_sent);
    }

    let prompt = system_prompt(
        req.preset,
        req.custom_prompt.as_deref(),
        config.max_comments,
        config.max_body_chars,
        &tag_name(&nonce),
    );
    let schema = output_schema().to_string();
    let answer = run_claude(ClaudeRequest {
        command: &config.command,
        model: req.model,
        system_prompt: &prompt,
        schema: &schema,
        input: &built.text,
        timeout: Duration::from_secs(config.timeout_secs),
    })
    .await;
    let output = match answer {
        Ok(o) => o,
        Err(reason) => return failed_run(&reason, built.files_not_sent),
    };

    let sent: Vec<&DiffFile> = diff
        .files
        .iter()
        .filter(|f| built.files_sent.contains(&f.path))
        .collect();
    let reconciled = reconcile(output, &sent, &known, Limits::from_config(&config));
    FinishedSuggestionRun {
        status: RunStatus::Done,
        error: None,
        dropped: reconciled.dropped,
        files_not_sent: built.files_not_sent,
        summary: reconciled.summary,
        comments: reconciled.comments,
    }
}

/// The session's suggestions that were made against the very diff this run
/// read (same head **and** merge-base, like [`is_current`]), as the input
/// block wants them and as [`reconcile`] compares against.
async fn existing_suggestions(
    state: &AppState,
    id: SessionId,
    diff: &serpiff_core::session::SuggestionDiff,
) -> Result<(Vec<RaisedSuggestion>, Vec<KnownComment>), CoreError> {
    let (head, merge_base) = (diff.head_sha.clone(), diff.merge_base_sha.clone());
    crate::blocking_core(&state.service, move |s| {
        let started: HashMap<i64, String> = s
            .store()
            .list_suggestion_runs(id)?
            .into_iter()
            .map(|r| (r.id, r.started_at))
            .collect();
        let mut raised = Vec::new();
        let mut known = Vec::new();
        for sug in s.store().list_suggestions(id)? {
            if sug.head_sha != head || sug.merge_base_sha != merge_base {
                continue;
            }
            known.push(KnownComment {
                path: sug.path.clone(),
                side: sug.side,
                line: sug.line,
                body: sug.body.clone(),
            });
            raised.push(RaisedSuggestion {
                id: sug.id,
                state: sug.state,
                path: sug.path,
                side: sug.side,
                line: sug.line,
                start_line: sug.start_line,
                body: sug.body,
                run_started_at: started.get(&sug.run_id).cloned().unwrap_or_default(),
            });
        }
        Ok((raised, known))
    })
    .await
}

/// GitHub's review threads on the PR, as the input block wants them: the
/// ones anchored to a line of the current head. Empty when GitHub's head is
/// not `head` (the one this run's diff was read at): its line numbers would
/// not match the diff, and that is no reason to fail the run.
async fn review_threads(
    state: &AppState,
    session: &SessionRecord,
    number: u64,
    head: &serpiff_core::git::Sha,
) -> Result<Vec<RaisedThread>, CoreError> {
    let repo = load_repo(state, session).await?;
    let token = state.suggestions.token(state).await?;
    let threads = github::pull_request_threads_at(
        state.suggestions.graphql_url(),
        &token,
        &repo.owner,
        &repo.name,
        number,
    )
    .await?;
    if &threads.head_sha != head {
        return Ok(Vec::new());
    }
    Ok(threads
        .threads
        .into_iter()
        // Since #42 `assemble_threads` no longer drops published outdated
        // threads, so this is the only gate keeping them from the AI.
        .filter(|t| !t.outdated)
        // Suggestions only ever see LINE threads: a file thread has no
        // position to put in the input or to match a suggestion against
        // (docs/design.md §16 "ファイル単位のコメント"), so it is dropped
        // here explicitly rather than by the `?`s below happening to fail.
        .filter(|t| t.subject == CommentSubject::Line)
        .filter_map(|t| {
            let line = t.line?;
            Some(RaisedThread {
                path: t.path,
                side: t.side?,
                line,
                start_line: t.start_line,
                resolved: t.resolved,
                comments: t
                    .comments
                    .into_iter()
                    .map(|c| RaisedComment {
                        login: c.author.login,
                        body: c.body,
                        created_at: c.created_at,
                    })
                    .collect(),
            })
        })
        .collect())
}

pub(crate) async fn pull_request_text(
    state: &AppState,
    session: &SessionRecord,
    number: u64,
) -> Result<(String, String), CoreError> {
    let repo = load_repo(state, session).await?;
    let token = state.suggestions.token(state).await?;
    github::pull_request_title_body_at(
        state.suggestions.graphql_url(),
        &token,
        &repo.owner,
        &repo.name,
        number,
    )
    .await
}

async fn load_repo(state: &AppState, session: &SessionRecord) -> Result<RepoRecord, CoreError> {
    let repo_id = session.repo_id;
    crate::blocking_core(&state.service, move |s| {
        s.store()
            .get_repo(repo_id)?
            .ok_or(CoreError::NotFound("repo", repo_id.0))
    })
    .await
}

// == Accept ================================================================

/// What Accept needs from GitHub once per call (or once per Accept all):
/// the token, the PR's node id, and GitHub's current head.
pub(crate) struct AcceptContext {
    token: String,
    pr_node_id: String,
}

/// Reads GitHub's review state for `session`'s PR and checks its head still
/// is the session's (§16's head check: a comment's `line` is interpreted
/// against GitHub's current head). 409 `github_head_mismatch` if not.
pub(crate) async fn accept_context(
    state: &AppState,
    session: &SessionRecord,
    number: u64,
) -> Result<AcceptContext, ApiError> {
    let repo = load_repo(state, session).await?;
    let token = state.suggestions.token(state).await?;
    let review = github::pull_request_review_state_at(
        state.suggestions.graphql_url(),
        &token,
        &repo.owner,
        &repo.name,
        number,
    )
    .await?;
    if review.head_sha != session.head_sha {
        return Err(ApiError::from(CoreError::HeadMoved).with_code("github_head_mismatch"));
    }
    Ok(AcceptContext {
        token,
        pr_node_id: review.node_id,
    })
}

/// Whether `suggestion` still lines up with `session`: made against the
/// session's current head **and** merge-base (a `left` line number refers to
/// the merge-base, so a base that moved shifts it just as a new head shifts a
/// `right` one, docs/design.md §24 "実行の単位と head"). The one test behind
/// Accept, Accept all and the unprocessed count.
pub(crate) fn is_current(session: &SessionRecord, suggestion: &SuggestionRecord) -> bool {
    suggestion.head_sha == session.head_sha && suggestion.merge_base_sha == session.merge_base_sha
}

fn conflict(message: &str, code: &'static str) -> ApiError {
    ApiError::new(axum::http::StatusCode::CONFLICT, message).with_code(code)
}

/// 409 unless `suggestion` can be accepted against `session` now: not
/// already accepted, and [`is_current`].
pub(crate) fn check_acceptable(
    session: &SessionRecord,
    suggestion: &SuggestionRecord,
) -> Result<(), ApiError> {
    if suggestion.state == SuggestionState::Accepted {
        return Err(conflict(
            "the suggestion was already accepted",
            "already_accepted",
        ));
    }
    if !is_current(session, suggestion) {
        return Err(conflict(
            "the suggestion was made against an older head or base and cannot be accepted",
            "stale_head",
        ));
    }
    Ok(())
}

/// Posts `body` (the suggestion's own text, or the reader's edit) as a
/// pending-review line comment through the same `add_comment` the comments
/// route uses, then records the suggestion as accepted. GitHub's refusal is
/// 422 `github_rejected` (same mapping as `POST /comments`).
///
/// The suggestion is read again once this call holds its accept slot: the
/// state the caller looked at may be stale by now (a second Accept, or a
/// Deny, got there first), and a stale read is how a comment would be posted
/// twice. `require_open` (Accept all) additionally refuses anything that is
/// no longer `open`.
pub(crate) async fn accept_with(
    state: &AppState,
    ctx: &AcceptContext,
    session_id: SessionId,
    suggestion: &SuggestionRecord,
    body: &str,
    require_open: bool,
) -> Result<PendingComment, ApiError> {
    let Some(_guard) = state.suggestions.begin_accept(suggestion.id) else {
        return Err(conflict(
            "the suggestion is already being accepted",
            "accept_in_progress",
        ));
    };
    let suggestion_id = suggestion.id;
    let fresh = crate::blocking(&state.service, move |s| {
        s.store()
            .get_suggestion(session_id, suggestion_id)?
            .ok_or(CoreError::NotFound("suggestion", suggestion_id))
    })
    .await?;
    if fresh.state == SuggestionState::Accepted {
        return Err(conflict(
            "the suggestion was already accepted",
            "already_accepted",
        ));
    }
    if require_open && fresh.state != SuggestionState::Open {
        return Err(conflict("the suggestion is no longer open", "not_open"));
    }

    // The optional AI heading goes on what is posted only; the row keeps
    // the suggestion's own body (docs/design.md §24 "AI のコメントの見出し").
    let heading_on = crate::blocking_core(&state.service, |s| s.store().suggestion_ai_heading())
        .await
        .map_err(ApiError::from)?;
    let posted = if heading_on {
        with_heading(body)
    } else {
        body.to_string()
    };

    let comment = github::add_comment_at(
        state.suggestions.graphql_url(),
        &ctx.token,
        &ctx.pr_node_id,
        &fresh.path,
        github::CommentTarget::Line {
            side: fresh.side,
            line: fresh.line,
            start_line: fresh.start_line,
        },
        &posted,
    )
    .await
    .map_err(|e| {
        let rejected = matches!(e, CoreError::Github { status: 422, .. });
        let api = ApiError::from(e);
        if rejected {
            api.with_code("github_rejected")
        } else {
            api
        }
    })?;

    let comment_id = comment.id.clone();
    // The comment is on GitHub either way; failing to note that locally must
    // not turn into an error the reader would retry into a duplicate.
    if let Err(e) = crate::blocking_core(&state.service, move |s| {
        s.store()
            .mark_suggestion_accepted(suggestion_id, &comment_id)
    })
    .await
    {
        tracing::error!(error = %e, suggestion_id, "failed to record an accepted suggestion");
    }
    Ok(comment)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn an_accept_starting_while_the_accept_lock_is_held_waits_for_it() {
        let hub = Arc::new(SuggestionsHub::default());
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let holder = {
            let hub = Arc::clone(&hub);
            std::thread::spawn(move || {
                hub.with_accepting(|accepting| {
                    assert!(accepting.is_empty());
                    entered_tx.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(300));
                    Instant::now()
                })
            })
        };
        entered_rx.recv().unwrap();
        let guard = hub.begin_accept(1).expect("free");
        let got_slot = Instant::now();
        let released = holder.join().unwrap();
        assert!(
            got_slot >= released,
            "the slot was taken while the lock was held"
        );
        // With the slot taken, the set shows it.
        assert!(hub.with_accepting(|a| a.contains(&1)));
        drop(guard);
        assert!(hub.with_accepting(|a| a.is_empty()));
    }
}
