//! `/api/sessions/*` handlers.

use std::convert::Infallible;
use std::panic::AssertUnwindSafe;
use std::path::PathBuf;
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use tokio_stream::Stream;
use tokio_stream::StreamExt;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;

use serpiff_core::diff::FileDiff;
use serpiff_core::error::Error as CoreError;
use serpiff_core::git::Sha;
use serpiff_core::github::{self, PrState, ReviewDecision};
use serpiff_core::hash::content_hash;
use serpiff_core::session::{
    ChangesRange, CommitList, CreateSession, DevelopNote, DevelopRemoval, FileEntry,
    FileStateResponse, ImageBlobResolution, RefreshOutcome, RenderedDiffResponse, SessionFileDiff,
    SessionInfo, SessionProgress, SinceViewedResponse, WorktreeChangesInfo,
};
use serpiff_core::store::LatestSuggestionRun;
use serpiff_core::store::{RepoId, RepoRecord, SessionId, SessionKind, SessionRecord};
use serpiff_core::suggestions::RunStatus;

use crate::error::{ApiError, AppJson, AppPath, AppQuery};
use crate::state::{AppState, Event};
use crate::{blocking, blocking_core, publish_refresh};

/// How often the SSE stream sends a keep-alive comment when idle.
const SSE_KEEP_ALIVE: Duration = Duration::from_secs(15);

/// Body of `POST /api/sessions`.
#[derive(Debug, Deserialize)]
pub(crate) struct CreateSessionBody {
    /// The repository to create the session under.
    pub repo_id: RepoId,
    /// What to track: a PR number or a local branch name.
    pub kind: SessionKind,
    /// The base ref to diff against. If omitted, a `local_branch` session's
    /// defaults (in `SessionService`) to what `origin/HEAD` points at, else
    /// `origin/main` (docs/design.md §1 "ブランチのセッションの base の既定");
    /// a `pull_request` session's is looked up from GitHub (see [`create`]).
    #[serde(default)]
    pub base_ref: Option<String>,
    /// An existing worktree to use instead of a managed one.
    #[serde(default)]
    pub external_worktree: Option<PathBuf>,
    /// Set by the server only (never read from a request): the session is made
    /// for the review request at this time and is not opened yet
    /// (docs/design.md §45); written with the row.
    #[serde(skip)]
    pub auto_requested_at: Option<String>,
}

/// Body of `POST /api/sessions/:id/promote` and `.../promote/dismiss`: the
/// PR number the notice was shown for.
#[derive(Debug, Deserialize)]
pub(crate) struct PromoteBody {
    pub number: u64,
}

/// Body of `PUT /api/sessions/:id/state/*path`.
#[derive(Debug, Deserialize)]
pub(crate) struct StatePatchBody {
    /// New `viewed` value, if changing it.
    #[serde(default)]
    pub viewed: Option<bool>,
    /// New `collapsed` value, if changing it.
    #[serde(default)]
    pub collapsed: Option<bool>,
    /// A declaration's key within `path`, if this update targets one Go
    /// declaration unit rather than the whole file (see
    /// [`serpiff_core::session::SessionService::set_decl_state`]).
    #[serde(default)]
    pub decl: Option<String>,
    /// The head the user was looking at. Checked only for `viewed: true`;
    /// a different current head is `409 head_moved` (docs/design.md §6
    /// "見ていた head との照合"). An invalid sha is 400.
    #[serde(default)]
    pub head_sha: Option<String>,
}

/// One entry of `GET /api/sessions`: the session as stored, plus its latest
/// Suggestions run (docs/design.md §24 "ほかのセッションの実行の状態").
#[derive(Debug, Serialize)]
pub(crate) struct SessionListEntry {
    #[serde(flatten)]
    session: SessionRecord,
    /// `null` for a session that never ran Suggestions.
    suggestion_run: Option<SuggestionRunSummary>,
}

/// A session's latest Suggestions run, as the sessions list shows it.
#[derive(Debug, Serialize)]
pub(crate) struct SuggestionRunSummary {
    id: i64,
    status: RunStatus,
    /// Suggestions the run made, whatever their state.
    comments: u32,
}

/// What the list reports for a session's latest run.
///
/// `has_slot` is asked only for a row that reads `running`. Such a row
/// without a slot is a candidate orphan, but the run may simply have ended
/// between the list's read and the slot check (its row is written before its
/// slot is released), so `reread` fetches it again: still `running` means
/// `failed`, anything else is reported as stored now, with the count read at
/// the same time. `None` (the run is gone) reports no run.
fn listed_run<E>(
    stored: LatestSuggestionRun,
    has_slot: impl FnOnce() -> bool,
    reread: impl FnOnce() -> Result<Option<LatestSuggestionRun>, E>,
) -> Result<Option<SuggestionRunSummary>, E> {
    let mut run = stored;
    if run.status == RunStatus::Running && !has_slot() {
        match reread()? {
            None => return Ok(None),
            Some(fresh) => {
                run = fresh;
                if run.status == RunStatus::Running {
                    run.status = RunStatus::Failed;
                }
            }
        }
    }
    Ok(Some(SuggestionRunSummary {
        id: run.id,
        status: run.status,
        comments: run.comments,
    }))
}

/// `GET /api/sessions`: all sessions (no worktree status check), each with
/// its latest Suggestions run.
///
/// A `running` row only counts as running while the session has a live run
/// slot, exactly like `GET .../suggestions`; one without is reported as
/// `failed` (see [`listed_run`]). Unlike that route this never writes:
/// closing the row is left to `GET .../suggestions`.
pub(crate) async fn list(
    State(state): State<AppState>,
) -> Result<Json<Vec<SessionListEntry>>, ApiError> {
    let hub = std::sync::Arc::clone(&state.suggestions);
    let entries = blocking(&state.service, move |service| {
        let sessions = service.list_sessions()?;
        let mut latest = service.store().latest_suggestion_runs()?;
        let mut entries = Vec::with_capacity(sessions.len());
        for session in sessions {
            let suggestion_run = match latest.remove(&session.id) {
                None => None,
                Some(stored) => listed_run(
                    stored,
                    || hub.slots.has_slot(session.id),
                    || service.store().suggestion_run_summary(stored.id),
                )?,
            };
            entries.push(SessionListEntry {
                session,
                suggestion_run,
            });
        }
        Ok(entries)
    })
    .await?;
    Ok(Json(entries))
}

/// `POST /api/sessions`: creates a session. A managed session gets no
/// worktree here: it is assigned one from the repository's pool when it is
/// opened (docs/design.md §42); an external worktree, if given, is adopted.
///
/// For a `pull_request` session with no `base_ref` given, the base is first
/// looked up from GitHub (`origin/<pr.base.ref>`) — see
/// [`resolve_pr_base_ref`]. A GitHub/auth failure here is a real error
/// (401/502, via [`ApiError`]'s mapping of [`serpiff_core::Error`]): unlike
/// the manual-refresh route below, there is no local fallback to fall back
/// *to* yet (the session doesn't exist), so silently defaulting to
/// `origin/main` would risk reviewing the wrong diff without any indication
/// something went wrong.
pub(crate) async fn create(
    State(state): State<AppState>,
    AppJson(body): AppJson<CreateSessionBody>,
) -> Result<Json<SessionRecord>, ApiError> {
    Ok(Json(create_session_record(&state, body).await?))
}

/// `POST /api/sessions` on the outward listener (docs/design.md §93, §91): only a `pull_request`
/// session with the server's own base. A `local_branch` session, an `external_worktree` (a path on
/// the Mac) and an explicit `base_ref` are 400; `base_ref: null` is the same as leaving it out.
/// The creation itself is [`create_session_record`] (GitHub read and `git fetch`; the worktree is
/// assigned when the session is opened, on the Mac or from the phone with `?open=1`, §42, §96),
/// so 409 `existing_session_id` is as on the main router. §45's `assign_if_free` is not called.
pub(crate) async fn create_remote(
    State(state): State<AppState>,
    AppJson(body): AppJson<CreateSessionBody>,
) -> Result<Json<SessionRecord>, ApiError> {
    if !matches!(body.kind, SessionKind::PullRequest { .. }) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "only a pull_request session can be created from outside",
        ));
    }
    if body.external_worktree.is_some() || body.base_ref.is_some() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "external_worktree and base_ref cannot be set from outside",
        ));
    }
    Ok(Json(create_session_record(&state, body).await?))
}

/// The body of [`create`], also run by `POST /api/open-requests` (the server
/// creates the session itself, docs/design.md §7 "セッションを開く間の表示").
pub(crate) async fn create_session_record(
    state: &AppState,
    body: CreateSessionBody,
) -> Result<SessionRecord, ApiError> {
    // docs/design.md §50: the creation's total for the timing log, from here
    // (before the duplicate check) to the return.
    let total_started = std::time::Instant::now();
    // A duplicate is a 409 with `existing_session_id`, so the existing session can be opened.
    {
        let (repo_id, kind) = (body.repo_id, body.kind.clone());
        blocking(&state.service, move |service| {
            service.ensure_session_absent(repo_id, &kind)
        })
        .await?;
    }
    // For a `pull_request` session with no explicit `base_ref`, this branch
    // also fetches the repo row and a token (`repo_token_and_pull_request`)
    // — kept around as `pr_context` so the review-state badge fetch below
    // can reuse them instead of repeating its own `repo_and_token` round
    // trip (Issue #80 review: that second one was otherwise wasted work —
    // `set_review_state` almost always ends up `None` — for the common
    // case where every `pull_request` session is created this way).
    let mut pr_context: Option<(RepoRecord, String)> = None;
    // Issue #433: the PR's state, from the same REST read (stored below).
    let mut pr_state_read: Option<(PrState, bool)> = None;
    // Issue #743: the PR's head label (branch, or `owner:branch` for a fork),
    // from the same read (stored below).
    let mut head_label_read: Option<String> = None;
    // docs/design.md §50: the PR's head as GitHub reports it (the creation
    // fetches the PR's ref only when it is not in the clone), and the
    // milliseconds of the token and the REST read for the timing log.
    let mut github_head: Option<Sha> = None;
    let (mut token_ms, mut pull_request_ms) = (0u64, 0u64);
    let (base_ref, title) = match (&body.kind, &body.base_ref) {
        (SessionKind::PullRequest { number }, None) => {
            let (repo, token, pr, timed) =
                repo_token_and_pull_request_timed(state, body.repo_id, *number).await?;
            (token_ms, pull_request_ms) = timed;
            github_head = Some(pr.head_sha.clone());
            pr_state_read = Some((pr.pr_state(), pr.draft));
            head_label_read = Some(pr.head_label.clone());
            let base_ref = Some(pr.origin_base_ref());
            let title = Some(pr.title);
            pr_context = Some((repo, token));
            (base_ref, title)
        }
        _ => (body.base_ref.clone(), None),
    };
    let (record, timings) = blocking(&state.service, move |service| {
        // A managed session has no worktree yet: it gets one from the
        // repository's pool when it is opened (docs/design.md §42).
        service.create_session_timed(
            CreateSession {
                repo_id: body.repo_id,
                kind: body.kind,
                title,
                base_ref,
                external_worktree: body.external_worktree,
            },
            body.auto_requested_at.as_deref(),
            github_head,
        )
    })
    .await?;
    // Issue #773: the repository's Viewed patterns run at creation when it
    // is set up to (docs/design.md §40 "作成時の自動実行"). The web does the
    // run when it opens the session, so only the mark is written here; a
    // bookkeeping failure must not fail the creation itself.
    {
        let id = record.id;
        if let Err(e) = blocking(&state.service, move |service| {
            service.mark_viewed_patterns_pending_if_auto(id)
        })
        .await
        {
            tracing::warn!(error = ?e, session_id = id.0, "create_session: failed to mark the Viewed patterns pending");
        }
    }
    // The store already inserted `github_sync = 'import'` for a
    // `pull_request` session (see `SessionService::create_session` ->
    // `Store::insert_session`); just wake the syncer so it doesn't wait for
    // its next periodic tick. A no-op notify for a `local_branch` session —
    // there's nothing in `list_github_sync_not_clean` for it to ever pick up.
    state.request_github_sync(record.id).await;

    // Issue #743: and with the PR's head label (branch name, or `owner:branch` for a fork; best-effort; the poller
    // fills it in otherwise).
    let record = match head_label_read {
        Some(head_label) => {
            let id = record.id;
            let name = head_label.clone();
            match blocking(&state.service, move |service| {
                service.set_head_label(id, Some(&name))
            })
            .await
            {
                Ok(_) => SessionRecord {
                    head_label: Some(head_label),
                    ..record
                },
                Err(e) => {
                    tracing::warn!(error = ?e, session_id = id.0, "create_session: failed to store the head label");
                    record
                }
            }
        }
        None => record,
    };

    // Issue #433: a new PR session starts with the PR's state it was
    // created from (a closed PR can be opened too).
    let record = match pr_state_read {
        Some((pr_state, draft)) => {
            crate::store_pr_state(state, record.id, pr_state, draft).await;
            SessionRecord {
                pr_state: Some(pr_state),
                pr_draft: Some(draft),
                ..record
            }
        }
        None => record,
    };

    // Issue #80: one of the three moments `sessions.review_state` is
    // written (see `SCHEMA_V6_SQL`'s doc) — best-effort, so a GitHub
    // hiccup here never fails session creation itself. docs/design.md §50:
    // it runs after the response (the response's `review_state` is null) and
    // a changed badge is announced with `session_updated`. Reuses
    // `pr_context`'s repo+token when the base-ref lookup above already
    // fetched them (the common case); an explicit `base_ref` skips that
    // lookup entirely, so the task falls back to its own `repo_and_token`
    // call in that case.
    if let SessionKind::PullRequest { number } = &record.kind {
        let (state, session_id, repo_id, number) =
            (state.clone(), record.id, record.repo_id, *number);
        tokio::spawn(async move {
            let badge_result = match pr_context {
                Some((repo, token)) => {
                    sync_viewer_review_state(&state, session_id, &token, &repo, number).await
                }
                None => match repo_and_token(&state, repo_id).await {
                    Ok((repo, token)) => {
                        sync_viewer_review_state(&state, session_id, &token, &repo, number).await
                    }
                    Err(e) => Err(e),
                },
            };
            match badge_result {
                Ok((true, _)) => {
                    let _ = state.events.send(Event::SessionUpdated { session_id });
                }
                Ok((false, _)) => {}
                // Deleted right after it was created: nothing to announce.
                Err(CoreError::NotFound("session", _)) => {
                    tracing::debug!(
                        session_id = session_id.0,
                        "create_session: the session is gone; skipping its review-state badge"
                    );
                }
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        session_id = session_id.0,
                        "create_session: failed to fetch the viewer's review-state badge"
                    );
                }
            }
        });
    }
    // docs/design.md §50: where the time of a creation goes. A stage that
    // did not run (no GitHub read for a branch session or an explicit base)
    // is 0. `pull_request_number` is there for a PR session
    // only, `branch` for a local branch's (an `Option` field is left out when
    // `None`).
    let (log_number, log_branch) = match &record.kind {
        SessionKind::PullRequest { number } => (Some(*number), None),
        SessionKind::LocalBranch { name } => (None, Some(name.as_str())),
    };
    tracing::info!(
        session_id = record.id.0,
        pull_request_number = log_number,
        branch = log_branch,
        token_ms,
        pull_request_ms,
        fetch_ms = timings.fetch_ms,
        fetch_route = timings.fetch_route.as_str(),
        merge_base_ms = timings.merge_base_ms,
        total_ms = total_started.elapsed().as_millis() as u64,
        "session created"
    );
    Ok(record)
}

/// Fetches the repo row `repo_id` refers to, and a fresh GitHub token for
/// it — the pair every GitHub call below needs before it can even name an
/// owner/repo. Shared by [`repo_token_and_pull_request`] and by [`create`]/
/// [`sync_viewer_review_state`] callers that already have one or the other
/// in hand and just need to avoid re-fetching both (Issue #80 review).
/// `pub(super)` so `routes::repos::pull_requests` (the PR-picker route,
/// Issue #81) can reuse it too, rather than repeating this lookup.
pub(super) async fn repo_and_token(
    state: &AppState,
    repo_id: RepoId,
) -> serpiff_core::Result<(RepoRecord, String)> {
    let repo = blocking_core(&state.service, move |service| {
        service
            .store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))
    })
    .await?;
    let token = match &state.github_api_override {
        Some(o) => o.token.clone(),
        None => github::token(state.service.config().github_token).await?,
    };
    Ok((repo, token))
}

/// Fetches the viewer's own review-state badge for pull request `number`
/// (`github::pull_request_review_state`'s `badge` — Issue #80,
/// docs/github-api.md §4) and persists it on session `session_id`'s
/// `review_state` column (`Store::set_review_state`). Shared by [`create`]
/// (right after creating a `pull_request` session) and [`refresh_session`]
/// (alongside its title reconciliation) — the other two of the three
/// moments `sessions.review_state` is written; `routes::review::post_review`
/// is the third, and computes the new value from the submission's own
/// result rather than calling this (see its own doc for why). Never called
/// from the poller or the GitHub syncer (`SCHEMA_V6_SQL`'s doc): a session
/// list read must not cost a GitHub call per session.
///
/// Takes `token`/`repo` already resolved (see [`repo_and_token`]) rather
/// than a bare `repo_id`, so a caller that already has them in hand (both
/// call sites do, in practice) never repeats that lookup just for this.
///
/// Returns whether the stored value actually changed (`Store::
/// set_review_state`'s own convention) alongside the new value itself, so a
/// caller that only cares about one or the other doesn't have to re-derive
/// it.
async fn sync_viewer_review_state(
    state: &AppState,
    session_id: SessionId,
    token: &str,
    repo: &RepoRecord,
    number: u64,
) -> serpiff_core::Result<(bool, Option<ReviewDecision>)> {
    let review = match &state.github_api_override {
        Some(o) => {
            github::pull_request_review_state_at(
                &o.graphql_url,
                token,
                &repo.owner,
                &repo.name,
                number,
            )
            .await?
        }
        None => github::pull_request_review_state(token, &repo.owner, &repo.name, number).await?,
    };
    let badge = review.badge;
    let changed = blocking_core(&state.service, move |service| {
        service.store().set_review_state(session_id, badge)
    })
    .await?;
    Ok((changed, badge))
}

/// Fetches pull request `number` (of the repo `repo_id` refers to) from the
/// real GitHub API, mapping any failure (repo not found, auth, upstream
/// error) through [`ApiError`].
///
/// Shared by [`create`] (which propagates a failure as a real error),
/// `refresh` (which instead logs it and falls back to a local-only
/// refresh), and `routes::repos::pull_request_preview` (the `GET
/// /api/repos/{id}/pulls/{number}` PR-preview route the new-session form
/// uses, which propagates a failure just like `create` does) — `pub(super)`
/// so that sibling route module can call it too. A thin wrapper over
/// [`repo_token_and_pull_request`] for callers that only want the PR
/// itself, not the repo/token it was fetched with.
pub(crate) async fn fetch_pull_request(
    state: &AppState,
    repo_id: RepoId,
    number: u64,
) -> serpiff_core::Result<github::PullRequest> {
    let (_repo, _token, pr) = repo_token_and_pull_request(state, repo_id, number).await?;
    Ok(pr)
}

/// Fetches the repo row `repo_id` refers to, a fresh token, and pull
/// request `number` itself (`github::get_pull_request`) via the real
/// GitHub REST API — all three together, so [`create`]/[`refresh_session`]
/// can hold onto the repo/token afterward and reuse them for
/// [`sync_viewer_review_state`] rather than fetching that pair twice
/// (Issue #80 review).
pub(crate) async fn repo_token_and_pull_request(
    state: &AppState,
    repo_id: RepoId,
    number: u64,
) -> serpiff_core::Result<(RepoRecord, String, github::PullRequest)> {
    let (repo, token, pr, _) = repo_token_and_pull_request_timed(state, repo_id, number).await?;
    Ok((repo, token, pr))
}

/// [`repo_token_and_pull_request`] that also returns the milliseconds the
/// token and the REST read took, as `(token_ms, pull_request_ms)`
/// (docs/design.md §50).
async fn repo_token_and_pull_request_timed(
    state: &AppState,
    repo_id: RepoId,
    number: u64,
) -> serpiff_core::Result<(RepoRecord, String, github::PullRequest, (u64, u64))> {
    let started = std::time::Instant::now();
    let (repo, token) = repo_and_token(state, repo_id).await?;
    let token_ms = started.elapsed().as_millis() as u64;
    let started = std::time::Instant::now();
    let pr = match &state.github_api_override {
        Some(o) => {
            github::get_pull_request_at(&o.base_url, &token, &repo.owner, &repo.name, number)
                .await?
        }
        None => github::get_pull_request(&token, &repo.owner, &repo.name, number).await?,
    };
    Ok((
        repo,
        token,
        pr,
        (token_ms, started.elapsed().as_millis() as u64),
    ))
}

/// `GET /api/sessions/:id`: the session's stored record flattened together
/// with a live worktree status check. Also marks the session as just
/// opened (`last_opened_at`).
///
/// Both steps run inside the same `spawn_blocking` closure (one hop to the
/// blocking pool, not two), since `touch` must happen before the
/// `session_info` read it's meant to be reflected in.
///
/// By default this is a plain read: it neither touches the session nor starts
/// the assignment of its worktree (docs/design.md §42 "割り当て"), so a refetch
/// (an event, an old tab, the CLI) cannot make open windows take slots from
/// each other. `?open=1` is the user opening the session: it touches it and
/// starts the assignment. The outward listener serves this handler too (§96), so a phone's
/// `?open=1` does the same.
pub(crate) async fn get_one(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<OpenQuery>,
) -> Result<Json<SessionInfo>, ApiError> {
    let id = SessionId(id);
    let info = if q.open.as_deref() == Some("1") {
        // A managed session without a worktree starts getting one now; the
        // answer already says `preparing`.
        crate::slot_assignment::touch_and_info(&state, id)
            .await
            .map_err(ApiError::from)?
    } else {
        blocking(&state.service, move |service| service.session_info(id)).await?
    };
    Ok(Json(state.with_polled_at(info)))
}

/// Query of [`get_one`].
#[derive(Debug, Default, Deserialize)]
pub(crate) struct OpenQuery {
    #[serde(default)]
    open: Option<String>,
}

/// `GET /api/sessions/:id/worktree-dirty`: `{"dirty": bool}` for the delete
/// confirmation (docs/design.md §27). Unlike [`get_one`] it does not touch
/// `last_opened_at`, so cancelling the confirmation leaves the session list's
/// order alone.
pub(crate) async fn worktree_dirty(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let id = SessionId(id);
    let dirty = blocking(&state.service, move |service| service.worktree_dirty(id)).await?;
    Ok(Json(serde_json::json!({ "dirty": dirty })))
}

/// `GET /api/sessions/:id/develop/removal-check`: `{ "blocker": null | <code>, "message": null |
/// <text> }`, what a `DELETE ?remove_worktree=1` without `force` would answer with a 409
/// (docs/design.md §59 "削除を裏で進める"). The code and the message are the 409's own. Any other
/// error (a session that is not there) is answered as it is.
pub(crate) async fn develop_removal_check(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let id = SessionId(id);
    match blocking_core(&state.service, move |service| {
        service.check_develop_removable(id, false)
    })
    .await
    {
        // Git's own refusal shows only when `git worktree remove` runs: a deletion that ended with it
        // left the message behind, so that `Delete anyway` is offered from the dialog (§59).
        Ok(()) => Ok(Json(match state.removing_sessions.refused(id) {
            Some(message) => {
                serde_json::json!({ "blocker": "worktree_remove_refused", "message": message })
            }
            None => serde_json::json!({ "blocker": null, "message": null }),
        })),
        Err(e) => match crate::error::removal_blocker_code(&e) {
            Some(code) => Ok(Json(
                serde_json::json!({ "blocker": code, "message": e.to_string() }),
            )),
            None => Err(ApiError::from(e)),
        },
    }
}

/// Query of [`delete`].
#[derive(Debug, Default, Deserialize)]
pub(crate) struct DeleteQuery {
    /// `remove_worktree=1`: a Develop worktree is removed from the disk too
    /// (docs/design.md §59 "削除"). Without it nothing on the disk is touched.
    #[serde(default)]
    remove_worktree: Option<String>,
    /// `force=1`: with `remove_worktree=1`, also a worktree with uncommitted
    /// changes. Means nothing without it.
    #[serde(default)]
    force: Option<String>,
}

/// `DELETE /api/sessions/:id`: deletes the session (see
/// [`teardown_session`]) and then cleans the Storybook cache.
///
/// Only the session goes, whatever its worktree is (a Develop one is left
/// on the disk like an External one). The Develop mode's delete dialog adds
/// `?remove_worktree=1`: the worktree is then removed, and its branch when
/// all of its commits are pushed (docs/design.md §59 "削除"); 409
/// `worktree_dirty` / `detached_commits` / `worktree_remove_refused` when that would lose work,
/// unless `&force=1`, and `worktree_locked` even with it — checked before anything is stopped,
/// so a refused deletion leaves the terminal and the Claude process alone. The answer is `204`,
/// or `200` with `{"notes": [...]}` when there is something to tell.
///
/// The cleanup runs in a task of its own (§59 "削除を裏で進める") and the answer waits for its
/// end, so a dropped connection does not stop it. With `remove_worktree=1` the session is
/// `removing` in `GET /api/develop/status` from the pre-check's pass until then.
pub(crate) async fn delete(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppQuery(q): AppQuery<DeleteQuery>,
) -> Result<Response, ApiError> {
    let id = SessionId(id);
    let remove = q.remove_worktree.as_deref() == Some("1");
    let force = remove && q.force.as_deref() == Some("1");
    let develop = if remove {
        DevelopRemoval::Remove { force }
    } else {
        DevelopRemoval::Keep
    };
    // Before anything is stopped: a locked worktree (even with `force`), and without it what
    // `git worktree remove` would lose.
    if remove {
        blocking(&state.service, move |service| {
            service.check_develop_removable(id, force)
        })
        .await?;
    }
    // The teardown runs in a task of its own (docs/design.md §59 "削除を裏で進める"): a dropped
    // connection drops this handler's future, and the removal of a big worktree must not stop
    // halfway. The `removing` mark and the recovery from a panic live in that task for the same
    // reason.
    let removing = remove.then(|| state.removing_sessions.begin(id));
    let task_state = state.clone();
    let task = tokio::spawn(async move {
        let _removing = removing;
        let run = async {
            let notes = teardown_session_with(&task_state, id, develop).await?;
            cleanup_storybook_after_delete(&task_state, Some(id)).await;
            Ok::<_, serpiff_core::Error>(notes)
        };
        match AssertUnwindSafe(run).catch_unwind().await {
            Ok(result) => {
                match &result {
                    Ok(_) => task_state.removing_sessions.forget_refused(id),
                    Err(e @ serpiff_core::Error::WorktreeRemoveRefused { .. }) => {
                        task_state.removing_sessions.note_refused(id, e.to_string());
                    }
                    Err(_) => {}
                }
                result
            }
            Err(_) => {
                // A panic skipped the failure path of `teardown_session_with`: the session, if it
                // is still there, must be usable again (one that is gone stays refused).
                let gone = blocking_core(&task_state.service, move |service| {
                    service.store().get_session(id)
                })
                .await
                .is_ok_and(|session| session.is_none());
                if !gone {
                    allow_session_processes(&task_state, id);
                }
                Err(serpiff_core::Error::Internal(
                    "the deletion task panicked".to_string(),
                ))
            }
        }
    });
    let notes = match task.await {
        Ok(result) => result?,
        Err(join_err) => {
            return Err(ApiError::from(serpiff_core::Error::Internal(format!(
                "the deletion task ended unexpectedly: {join_err}"
            ))));
        }
    };
    if notes.is_empty() {
        Ok(StatusCode::NO_CONTENT.into_response())
    } else {
        Ok(Json(serde_json::json!({ "notes": notes })).into_response())
    }
}

/// Tears down one session: stops its gopls and terminal shell, removes its commit worktree and cancels its Suggestions run,
/// deletes the session (its managed worktree goes back to the pool, §42; only
/// a worktree from before the pool is removed) and drops its trust-cache
/// entry. Shared by `DELETE /api/sessions/:id` and `DELETE /api/repos/:id`
/// (docs/design.md §1 "リポジトリの削除"); the Storybook cache cleanup is
/// [`cleanup_storybook_after_delete`], run once by the caller.
///
/// Stops the session's gopls (if one is running — otherwise a no-op; see
/// [`serpiff_core::lsp::LspManager::stop`]) so it doesn't linger pointed at
/// a worktree that is about to go back to the pool (or disappear).
///
/// Race window: an `lsp/*` request for this same session that lands
/// between `lsp.stop(id)` and `service.delete_session(id)` below re-creates
/// the `LspManager` entry (via its own `LspManager::get`), pointed at a
/// worktree that's either about to be removed or already gone. That
/// spurious entry isn't actively harmful (the respawned gopls just fails
/// to start against a missing directory, landing in `LspState::Failed`,
/// or — if it wins the race and starts just before removal — becomes a
/// process with nothing left to point at), but it does linger, uncleaned,
/// until [`serpiff_core::lsp::LspManager`]'s own LRU eviction or the
/// server's `stop_all` at shutdown reclaims it. Narrow enough (this
/// function's own two awaits) not to be worth closing with, say, a
/// per-session lock shared with every `lsp/*` route.
pub(crate) async fn teardown_session(state: &AppState, id: SessionId) -> serpiff_core::Result<()> {
    // A deleted repository (and the review-request poller's own sessions)
    // never removes a Develop worktree from the disk (docs/design.md §59).
    teardown_session_with(state, id, DevelopRemoval::Keep)
        .await
        .map(|_| ())
}

/// Stops everything that has the session's worktree as its cwd or works on it: the setup script,
/// the commit worktree and the language servers, a Suggestions / Questions run in flight, the
/// terminal's shells and the Claude chats. Run before the worktree is removed or the session's
/// slot goes back to the pool (docs/design.md §27 "寿命"), and before a session moves to the
/// Develop mode's worktree (§59). The terminal, the chats and the setup script refuse new starts
/// until [`allow_session_processes`].
pub(crate) async fn stop_session_processes(state: &AppState, id: SessionId) {
    // docs/design.md §39: the setup script has the worktree as its cwd, like
    // the terminal's shell below, so it goes first (and its process tree with it).
    state.terminal.assignments.forget(id);
    state.setup.stop_session(id).await;
    // The commit worktree (docs/design.md §28 "LSP") goes first, with its
    // commit-scope servers: it sits under `<root>/<repo name>/`, which
    // deleting the repository removes only while empty.
    state.commit_worktrees.remove(&state.lsp, id).await;
    // Dropped before the servers stop (docs/design.md §72): a call marks job
    // waiting its turn would otherwise get one and start a server again.
    state.call_marks.clear(id);
    state.lsp.stop(id).await;
    // docs/design.md §24 "呼び方": a Suggestions run in flight dies with its
    // session (the `claude` process is killed; its rows go with the session).
    state.suggestions.slots.cancel_session(id);
    state.questions.cancel_session(id);
    // docs/design.md §27 "寿命": the terminal's shell (and its descendants)
    // must be gone BEFORE the worktree is removed — it has the worktree as
    // its cwd, which Windows cannot delete. A managed session's slot
    // directory is kept now (§42) and goes to the next session, which must
    // not find a shell of this one in it, so the order matters all the same.
    state.terminal.stop_session(id).await;
    // docs/design.md §47: the Claude chat's `claude` runs in the worktree too.
    state.claude_chat.stop_session(id).await;
}

/// Undoes the refusal [`stop_session_processes`] leaves behind, for a session that stays (a failed
/// deletion, a move to the Develop mode).
pub(crate) fn allow_session_processes(state: &AppState, id: SessionId) {
    state.terminal.allow_session(id);
    state.claude_chat.allow_session(id);
    state.setup.allow_session(id);
}

/// [`teardown_session`] that also decides what happens to a Develop
/// session's worktree, and returns the notes for the user.
pub(crate) async fn teardown_session_with(
    state: &AppState,
    id: SessionId,
    develop: DevelopRemoval,
) -> serpiff_core::Result<Vec<DevelopNote>> {
    stop_session_processes(state, id).await;
    let notes = match blocking_core(&state.service, move |service| {
        service.delete_session_with(id, develop)
    })
    .await
    {
        Ok(notes) => notes,
        Err(e) => {
            // The session (and its worktree) may still exist: its terminal
            // must be usable again. A session that is already gone stays
            // refused.
            if !matches!(e, CoreError::NotFound("session", _)) {
                allow_session_processes(state, id);
            }
            return Err(e);
        }
    };
    // Issue #164 review "b3": drop this session's entry (if any) from the
    // in-memory trust cache (docs/design.md §8 "信頼") — otherwise a NEW
    // session later reusing the same row id (SQLite's `AUTOINCREMENT`
    // never actually reuses a deleted row's id in practice, but nothing
    // here depends on that not happening) would inherit a stale
    // trust/distrust verdict computed for a completely different session.
    state.lsp_trust_cache.lock().unwrap().remove(&id);
    state.call_marks.clear(id);
    state.polled_at.lock().unwrap().remove(&id);
    crate::setup_script::remove_log(&state.service.config().setup_logs_root, id);
    Ok(notes)
}

/// docs/design.md §21 "片付け"'s "セッションの削除時": the deleted
/// session(s) may have been the last ones referencing some cached Storybook
/// build(s) — best-effort, logged rather than failing the delete itself
/// over a cache-cleanup hiccup (the deletion already succeeded).
/// `in_flight_repo_shas` (review "n2") protects a key this same server
/// might be actively building into right now, so this can never yank a
/// cache directory out from under it.
pub(crate) async fn cleanup_storybook_after_delete(
    state: &AppState,
    session_id: Option<SessionId>,
) {
    let in_flight = state.storybook.in_flight_repo_shas();
    if let Err(e) = blocking_core(&state.service, move |service| {
        service.cleanup_storybook_builds(&in_flight)
    })
    .await
    {
        tracing::warn!(
            error = %e,
            session_id = session_id.map(|id| id.0),
            "failed to clean up cached storybook builds after a deletion"
        );
    }
}

/// `GET /api/sessions/:id/files`: the session's changed files, joined with
/// line counts and review state.
pub(crate) async fn files(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<Vec<FileEntry>>, ApiError> {
    let id = SessionId(id);
    let files = blocking(&state.service, move |service| service.list_files(id)).await?;
    Ok(Json(files))
}

/// `GET /api/sessions/:id/progress`: how many of the session's review units
/// are Viewed (docs/design.md §35 "Viewed の進み具合"). Counted from the same
/// computation as [`files`], in one blocking call with the `head_sha` it
/// reports. Like [`worktree_dirty`] it does not touch `last_opened_at`: a
/// status line polling this must not reorder the session list.
pub(crate) async fn progress(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<SessionProgress>, ApiError> {
    let id = SessionId(id);
    let progress = blocking(&state.service, move |service| service.progress(id)).await?;
    Ok(Json(progress))
}

/// The optional `force=true` of the two diff routes (docs/design.md §2
/// "強制表示"): skip the size caps for this one file.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct DiffQuery {
    #[serde(default)]
    pub force: bool,
}

/// `GET /api/sessions/:id/diff/*path`: one file's split diff.
pub(crate) async fn diff(
    State(state): State<AppState>,
    AppPath((id, path)): AppPath<(i64, String)>,
    AppQuery(q): AppQuery<DiffQuery>,
) -> Result<Json<FileDiff>, ApiError> {
    let id = SessionId(id);
    let diff = blocking(&state.service, move |service| {
        service.file_diff(id, &path, q.force)
    })
    .await?;
    Ok(Json(diff))
}

/// `GET /api/sessions/:id/rendered/*path`: one Markdown file's rendered
/// (block-level) split diff — the k3 counterpart to [`diff`] above
/// (docs/design.md §19 "レンダー差分"). 404s for a path not in the diff, or
/// one that isn't Markdown (both via [`serpiff_core::Error::FileNotInDiff`]/
/// [`serpiff_core::Error::NotMarkdown`], mapped by [`ApiError`]'s
/// `From<serpiff_core::Error>`).
pub(crate) async fn rendered(
    State(state): State<AppState>,
    AppPath((id, path)): AppPath<(i64, String)>,
) -> Result<Json<RenderedDiffResponse>, ApiError> {
    let id = SessionId(id);
    let rendered = blocking(&state.service, move |service| {
        service.rendered_diff(id, &path)
    })
    .await?;
    Ok(Json(rendered))
}

/// `Content-Security-Policy` served on every blob response (docs/design.md
/// §2 "画像"/§3, Issue #108). A malicious SVG committed to a reviewed
/// branch and opened directly by URL (a browser's "open image in new tab",
/// or the Tauri app itself — `crates/app/src/main.rs`'s `on_navigation`
/// allows same-origin navigation, and this route is on serpiff's own
/// origin) can contain `<script>`; without this header that script would
/// run with serpiff's own origin and could call its local API using
/// whatever the browser/app already has (the startup token, docs/design.md
/// §17 "起動トークン" — an unauthenticated `curl` from outside the app/browser
/// wouldn't have it, but a script running ON this origin, e.g. in an
/// `<iframe>` or a plain tab navigation, does). `sandbox` (no `allow-scripts`
/// token) plus `default-src 'none'` block every active/network capability
/// including script execution; `style-src 'unsafe-inline'` is kept only
/// because that's what lets an SVG's own inline `<style>` still render
/// visually (an SVG rendered inline via `<img>` in the diff view is
/// entirely unaffected either way — the browser never executes scripts or
/// applies a fetched document's CSP for an `<img>`, only for a top-level/
/// frame navigation).
const BLOB_CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'";

/// `GET /api/sessions/:id/since-viewed/*path`: one file's `since_viewed`
/// declarations' diff against their saved `viewed_text` — the Issue #113
/// counterpart to [`diff`]/[`rendered`] above (docs/design.md §6 "前回
/// Viewed 時点との差分"). 404s for a path not in the diff, same as [`diff`]
/// (via [`serpiff_core::Error::FileNotInDiff`]); never 404s for a
/// non-declaration-aware/too_large/binary file or one with no
/// `since_viewed` unit — those just answer `decls: []`.
pub(crate) async fn since_viewed(
    State(state): State<AppState>,
    AppPath((id, path)): AppPath<(i64, String)>,
) -> Result<Json<SinceViewedResponse>, ApiError> {
    let id = SessionId(id);
    let resp = blocking(&state.service, move |service| {
        service.since_viewed_diff(id, &path)
    })
    .await?;
    Ok(Json(resp))
}

/// `GET /api/sessions/:id/blob/:side/{*path}`: the raw bytes of an image
/// file at `side` (`base`/`head`) — the diff view's 2-up/Swipe/Onion-skin
/// image comparison, and (Issue #109) a future Markdown `<img>` renderer,
/// both point at this route rather than `diff`/`rendered` (docs/design.md §2
/// "画像"/§3).
///
/// `path` isn't restricted to this session's changed-file list — see
/// [`serpiff_core::session::SessionService::image_blob`]'s own doc. 404
/// (`Error::BlobNotFound`) for an unknown `side`, an unsafe or non-image
/// `path`, or a blob that doesn't exist there; 413 (`Error::ImageTooLarge`)
/// over `max_image_bytes`.
///
/// Response headers, beyond the usual `Content-Type`: `X-Content-Type-Options:
/// nosniff` (the allowlisted `Content-Type` is the only type this route
/// ever claims — see [`serpiff_core::image::image_mime`] — so there's
/// nothing for the browser to usefully "sniff" instead, and nosniff is what
/// makes that claim actually binding); [`BLOB_CSP`] (see its own doc);
/// `Cache-Control: no-cache` (a blob's bytes never change for a given
/// `(session, side, path)` — `side` pins an immutable commit — but a
/// managed worktree's session can still be deleted/recreated with a new id,
/// and there's no version-in-the-URL scheme here the way Vite's hashed
/// asset filenames give `static_files`'s `ASSETS_CACHE_CONTROL`, so this
/// revalidates every time instead of caching indefinitely); `ETag` (a
/// quoted [`content_hash`] of the bytes) with `If-None-Match` honored as a
/// bodyless 304 — worth it here specifically because the 2-up/Swipe/Onion
/// views can re-request the same blob across a session's own re-renders. If
/// [`content_hash`]'s output somehow can't become a valid `HeaderValue` (not
/// reachable today — it's a hex digest — but not guaranteed by the type
/// system either), the `ETag` header is left out of the response entirely
/// rather than sent empty (Issue #108 review n8): an empty `ETag` is itself
/// a valid-looking (if unusual) value a client could cache and later echo
/// back in `If-None-Match`, which this route would then wrongly treat as a
/// match against any other response that also failed to produce an `ETag`.
pub(crate) async fn blob(
    State(state): State<AppState>,
    AppPath((id, side, path)): AppPath<(i64, String, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let id = SessionId(id);
    let resolution = blocking(&state.service, move |service| {
        service.image_blob(id, &side, &path)
    })
    .await?;
    blob_response(&state, resolution, &headers).await
}

/// `GET /api/sessions/:id/commits`: the session's commits (docs/design.md §28).
pub(crate) async fn commits(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<CommitList>, ApiError> {
    let id = SessionId(id);
    let list = blocking(&state.service, move |service| service.commit_list(id)).await?;
    Ok(Json(list))
}

/// `GET /api/sessions/:id/commits/:sha/files` (docs/design.md §28).
pub(crate) async fn commit_files(
    State(state): State<AppState>,
    AppPath((id, sha)): AppPath<(i64, String)>,
) -> Result<Json<Vec<FileEntry>>, ApiError> {
    let id = SessionId(id);
    let files = blocking(&state.service, move |service| {
        service.commit_files(id, &sha)
    })
    .await?;
    Ok(Json(files))
}

/// `GET /api/sessions/:id/commits/:sha/diff/*path` (docs/design.md §28).
pub(crate) async fn commit_diff(
    State(state): State<AppState>,
    AppPath((id, sha, path)): AppPath<(i64, String, String)>,
    AppQuery(q): AppQuery<DiffQuery>,
) -> Result<Json<FileDiff>, ApiError> {
    let id = SessionId(id);
    let diff = blocking(&state.service, move |service| {
        service.commit_file_diff(id, &sha, &path, q.force)
    })
    .await?;
    Ok(Json(diff))
}

/// `GET /api/sessions/:id/commits/:sha/rendered/*path` (docs/design.md §28).
pub(crate) async fn commit_rendered(
    State(state): State<AppState>,
    AppPath((id, sha, path)): AppPath<(i64, String, String)>,
) -> Result<Json<RenderedDiffResponse>, ApiError> {
    let id = SessionId(id);
    let rendered = blocking(&state.service, move |service| {
        service.commit_rendered_diff(id, &sha, &path)
    })
    .await?;
    Ok(Json(rendered))
}

/// `GET /api/sessions/:id/commits/:sha/blob/:side/*path` (docs/design.md §28):
/// the same response as [`blob`], `side` being `parent` / `commit`.
pub(crate) async fn commit_blob(
    State(state): State<AppState>,
    AppPath((id, sha, side, path)): AppPath<(i64, String, String, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let id = SessionId(id);
    let resolution = blocking(&state.service, move |service| {
        service.commit_image_blob(id, &sha, &side, &path)
    })
    .await?;
    blob_response(&state, resolution, &headers).await
}

/// The response half shared by [`blob`] and [`commit_blob`]: resolves an LFS
/// pointer through GitHub if needed, then answers the bytes with the blob
/// headers (ETag, CSP, ...).
async fn blob_response(
    state: &AppState,
    resolution: ImageBlobResolution,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    let blob = match resolution {
        ImageBlobResolution::Ready(blob) => blob,
        ImageBlobResolution::NeedsGithubFetch(request) => {
            resolve_lfs_blob_via_github(state, request).await?
        }
    };

    Ok(bytes_response(blob.bytes, blob.mime, headers))
}

/// The bytes of an image answered with the blob headers: the ETag (a hash of the content),
/// `If-None-Match` answered with 304, `nosniff`, [`BLOB_CSP`] and `no-cache`. Shared by the blob
/// routes and a bot's own image (docs/design.md §88).
pub(super) fn bytes_response(bytes: Vec<u8>, mime: &'static str, headers: &HeaderMap) -> Response {
    let etag = format!("\"{}\"", content_hash(&bytes));
    let etag_value = HeaderValue::from_str(&etag).ok();

    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if if_none_match == Some(etag.as_str()) {
        let mut resp_headers = HeaderMap::new();
        resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        if let Some(etag_value) = etag_value {
            resp_headers.insert(header::ETAG, etag_value);
        }
        return (StatusCode::NOT_MODIFIED, resp_headers).into_response();
    }

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    resp_headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    resp_headers.insert(
        HeaderName::from_static("content-security-policy"),
        HeaderValue::from_static(BLOB_CSP),
    );
    resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    if let Some(etag_value) = etag_value {
        resp_headers.insert(header::ETAG, etag_value);
    }
    (resp_headers, bytes).into_response()
}

/// The network leg of [`blob`]'s `ImageBlobResolution::NeedsGithubFetch`
/// case (docs/design.md §2 "画像" LFS section): `SessionService::image_blob`
/// itself never touches the network (core stays synchronous — GitHub access
/// is `serpiff_core::github`'s own async exception), so this is where a
/// `pull_request` session's unresolved LFS pointer actually gets fetched —
/// GitHub's LFS batch API for a presigned download URL, then that URL
/// itself, verified (`serpiff_core::lfs::verify_object`) before it's
/// trusted at all.
///
/// A missing object (the batch API's per-object 404) or a failed
/// verification (a length/sha256 mismatch — a corrupted or tampered
/// download, never cached or served) both become
/// `serpiff_core::Error::LfsObjectUnavailable`, the same 404
/// `image_blob` itself answers when there's nothing left locally to try —
/// from the client's perspective, "GitHub doesn't have it either" and
/// "nothing to try at all" are the same outcome. Any other failure (a bad/
/// missing token, a transport error, a non-2xx from the download URL)
/// propagates as whatever `serpiff_core::github`'s own error mapping
/// already gives it (401/502/500 — `ApiError`'s `From<serpiff_core::Error>`).
///
/// On success, the verified bytes are cached (`SessionService::cache_lfs_object`,
/// best-effort — a caching failure is logged, not returned, since the
/// object itself already resolved fine for this request) so a later
/// request for the same object never has to ask GitHub again.
///
/// Concurrent requests for the SAME object aren't collapsed into one
/// upstream fetch (review n7) — two requests racing to resolve the same
/// unresolved oid both hit GitHub and both write the cache (the second
/// write simply overwrites the first with identical bytes, since
/// `write_cache_object` is atomic either way). Left as a known gap rather
/// than added speculatively: the common case this route exists for (a
/// reviewer's own browser loading one image diff) never has two requests
/// in flight for the same oid at once.
async fn resolve_lfs_blob_via_github(
    state: &AppState,
    request: serpiff_core::session::LfsFetchRequest,
) -> Result<serpiff_core::session::ImageBlob, ApiError> {
    let serpiff_core::session::LfsFetchRequest {
        oid,
        size,
        mime,
        owner,
        name,
    } = request;

    // `AppState::lfs_github_token_override` is `None` in every production
    // path — see that field's own doc — so this only ever takes the
    // `Some` branch under `tests/blob.rs`, which needs a known token value
    // to assert on (the mock batch server's own recorded Basic auth
    // header) without mutating the process's real `GITHUB_TOKEN` (review
    // N1).
    let token = match &state.lfs_github_token_override {
        Some(token) => token.to_string(),
        None => github::token(state.service.config().github_token).await?,
    };
    // `AppState::lfs_batch_base_url` is `None` in every production path —
    // see that field's own doc — so this only ever takes the `_at` branch
    // under `tests/blob.rs`, pointed at a local mock server.
    let action = match &state.lfs_batch_base_url {
        Some(base) => {
            github::lfs_batch_download_at(base, &token, &owner, &name, oid.as_str(), size).await?
        }
        None => github::lfs_batch_download(&token, &owner, &name, oid.as_str(), size).await?,
    };
    let Some(action) = action else {
        return Err(CoreError::LfsObjectUnavailable(oid.to_string()).into());
    };
    let bytes = github::download_lfs_object(&action, size).await?;

    // sha256 over up to `max_image_bytes` worth of bytes, off the async
    // executor thread (review n7) — `bytes` moves in and back out through
    // the closure's own return value, so verifying doesn't need to clone
    // the (possibly several-MB) buffer just to keep a copy on this side.
    let verify_oid = oid.clone();
    let (verified, bytes) = tokio::task::spawn_blocking(move || {
        let verified = serpiff_core::lfs::verify_object(&bytes, &verify_oid, size);
        (verified, bytes)
    })
    .await
    // A panicked verification task is treated as "not verified" — the
    // bytes are simply discarded (never served/cached) rather than this
    // route itself panicking.
    .unwrap_or((false, Vec::new()));
    if !verified {
        return Err(CoreError::LfsObjectUnavailable(oid.to_string()).into());
    }

    let cache_oid = oid.clone();
    let cache_bytes = bytes.clone();
    if let Err(e) = blocking(&state.service, move |service| {
        service.cache_lfs_object(&cache_oid, &cache_bytes)
    })
    .await
    {
        tracing::warn!(error = ?e, oid = %oid, "failed to cache a downloaded LFS object");
    }

    Ok(serpiff_core::session::ImageBlob { bytes, mime })
}

/// `GET /api/sessions/:id/diffs`: every changed file's [`FileDiff`] (and,
/// for Markdown, its rendered diff) in one call — the batched counterpart
/// to [`diff`]/[`rendered`] above (docs/design.md §20 "検索").
/// Web feeds each element straight into its `/diff`/`/rendered` query
/// caches, so `AllDiffsResponse::files[i].diff`/`.rendered` are exactly
/// what [`diff`]/[`rendered`] would return for that same `path`
/// ([`serpiff_core::session::SessionService::all_diffs`]'s own doc
/// comment).
pub(crate) async fn diffs(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<AllDiffsResponse>, ApiError> {
    let id = SessionId(id);
    let files = blocking(&state.service, move |service| service.all_diffs(id)).await?;
    Ok(Json(AllDiffsResponse { files }))
}

/// `GET /api/sessions/:id/commits/:sha/diffs` (docs/design.md §28): [`diffs`]
/// for a commit against its first parent, with no Viewed state.
pub(crate) async fn commit_diffs(
    State(state): State<AppState>,
    AppPath((id, sha)): AppPath<(i64, String)>,
) -> Result<Json<AllDiffsResponse>, ApiError> {
    let id = SessionId(id);
    let files = blocking(&state.service, move |service| {
        service.commit_all_diffs(id, &sha)
    })
    .await?;
    Ok(Json(AllDiffsResponse { files }))
}

/// Response body of [`diffs`]: [`SessionFileDiff`] wrapped in an object
/// (rather than a bare array), matching [`RenderedDiffResponse`]'s own
/// `{ rows: [...] }` convention of leaving room to add fields later without
/// a breaking wire-shape change.
#[derive(Debug, serde::Serialize)]
pub(crate) struct AllDiffsResponse {
    pub files: Vec<SessionFileDiff>,
}

/// `PUT /api/sessions/:id/state/*path`: updates a file's `viewed`/
/// `collapsed` state, or — when `body.decl` is given — one Go declaration
/// unit's, propagating to the file as
/// [`serpiff_core::session::SessionService::set_decl_state`] documents.
/// 404s (via [`serpiff_core::Error::DeclNotFound`]) if `decl` isn't one of
/// `path`'s current declaration keys.
pub(crate) async fn set_state(
    State(state): State<AppState>,
    AppPath((id, path)): AppPath<(i64, String)>,
    AppJson(body): AppJson<StatePatchBody>,
) -> Result<Json<FileStateResponse>, ApiError> {
    let id = SessionId(id);
    let expected_head = body
        .head_sha
        .as_deref()
        .map(str::parse::<serpiff_core::git::Sha>)
        .transpose()?;
    let state_row = blocking(&state.service, move |service| {
        let expected = expected_head.as_ref();
        match &body.decl {
            Some(key) => {
                service.set_decl_state(id, &path, key, body.viewed, body.collapsed, expected)
            }
            None => service.set_file_state(id, &path, body.viewed, body.collapsed, expected),
        }
    })
    .await?;
    // See docs/design.md §16 "GitHub 連携": a Viewed toggle that actually
    // flipped the FILE's own derived `viewed` (not merely a `collapsed`
    // patch, or a declaration toggle that left the file's summary alone)
    // is one of the three triggers that marks the session for GitHub
    // Viewed sync.
    if state_row.file_viewed_changed {
        state.request_github_sync(id).await;
    }
    Ok(Json(state_row))
}

/// `POST /api/sessions/:id/promote` (Issue #47, docs/design.md §1
/// "ブランチセッションの PR への昇格"): rewrites a `local_branch` session into
/// the `pull_request` session of PR `number` — the same row, so Viewed marks
/// and Suggestions stay — then refreshes it to the PR's head.
///
/// 409 for: a session that is not a `local_branch` one, a `number` that is
/// not the session's current candidate (it changed after the notice was
/// shown), a PR that is no longer open, or a PR that already has a session
/// (`existing_session_id`, like a duplicate create). The checks that need no
/// GitHub call run first, so those answers do not depend on the network.
pub(crate) async fn promote(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<PromoteBody>,
) -> Result<Json<SessionInfo>, ApiError> {
    let id = SessionId(id);
    crate::promotion::promote_branch_session(&state, id, body.number, None).await?;

    let info = blocking(&state.service, move |service| service.session_info(id)).await?;
    Ok(Json(state.with_polled_at(info)))
}

/// `POST /api/sessions/:id/promote/dismiss` (Issue #47): "Keep as branch" —
/// remembers that PR `number` need not be asked about again. Stored even
/// when `number` is not the current candidate (it only means "do not ask
/// about this number"). 409 for a session that is not a `local_branch` one.
pub(crate) async fn dismiss_promotion(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<PromoteBody>,
) -> Result<StatusCode, ApiError> {
    let id = SessionId(id);
    let number = body.number;
    let changed = blocking(&state.service, move |service| {
        let session = service
            .store()
            .get_session(id)?
            .ok_or(CoreError::NotFound("session", id.0))?;
        if !matches!(session.kind, SessionKind::LocalBranch { .. }) {
            return Err(CoreError::PromotionConflict(
                "the session is not a local branch session".to_string(),
            ));
        }
        service.store().set_pr_candidate_dismissed(id, number)
    })
    .await?;
    if changed {
        let _ = state.events.send(Event::SessionUpdated { session_id: id });
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Response of `POST /api/sessions/:id/branch-pr`.
#[derive(Debug, Serialize)]
pub(crate) struct BranchPrResponse {
    pub branch_pr: Option<serpiff_core::store::BranchPr>,
    /// The branch `branch_pr` was looked up for (`null`: the session's own branch, Issue #1512).
    pub branch_pr_branch: Option<String>,
}

/// `POST /api/sessions/:id/branch-pr` (Issue #1130, docs/design.md §59
/// "ブランチの PR の印"): looks up the PR of a `local_branch` session's branch
/// now (the same detection as the poller's, [`crate::promotion`]) and answers
/// the stored `branch_pr`; a change also arrives as `SessionUpdated`. 404 for
/// no such session, 409 for a session that is not a `local_branch` one, and the
/// token and GitHub failures map as everywhere else (401 / 502) — unlike the
/// poller, this does not swallow them.
pub(crate) async fn branch_pr(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<BranchPrResponse>, ApiError> {
    let id = SessionId(id);
    let session = blocking(&state.service, move |service| {
        let session = service
            .store()
            .get_session(id)?
            .ok_or(CoreError::NotFound("session", id.0))?;
        if !matches!(session.kind, SessionKind::LocalBranch { .. }) {
            return Err(CoreError::PromotionConflict(
                "the session is not a local branch session".to_string(),
            ));
        }
        Ok(session)
    })
    .await?;
    let (repo, token) = repo_and_token(&state, session.repo_id).await?;
    let default_branch = crate::promotion::default_branch_of(&repo).await;
    let clone_branch = crate::promotion::clone_branch_of(&state, &repo).await;
    let detection = crate::promotion::detect_branch_prs(
        &state,
        &token,
        &repo,
        &session,
        default_branch.as_deref(),
        clone_branch.as_ref(),
    )
    .await?;
    detection.announce(&state, id);
    let branch_pr = detection.branch_pr;
    let branch_pr_branch = detection.branch_pr_branch;
    // Issues #1152 and #1202: so the Develop list's Checks and conflict marks are there without waiting
    // for the poller. Best effort: a failure never fails this response.
    if let Some(pr) = &branch_pr {
        crate::promotion::read_branch_pr_marks(&state, &token, &repo, id, session.develop, pr)
            .await;
    }
    Ok(Json(BranchPrResponse {
        branch_pr,
        branch_pr_branch,
    }))
}

/// `POST /api/sessions/:id/refresh`: re-resolves the tracked head (and, for
/// a `pull_request` session, the base) via GitHub first, falling back to a
/// local-only refresh if that fails. If anything moved, broadcasts
/// [`Event::HeadUpdated`] to any subscribed SSE streams.
pub(crate) async fn refresh(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<RefreshOutcome>, ApiError> {
    let id = SessionId(id);
    let outcome = refresh_session(&state, id).await?;
    publish_refresh(&state, id, &outcome).await;
    // A manual refresh always wakes the syncer, even for `Unchanged` (see
    // docs/design.md §16 "GitHub 連携"): this doubles as the retry button
    // for a failed sync — pressing Refresh with nothing new to pull should
    // still give a stuck `github_sync` another attempt. An `Updated`
    // outcome would also trigger via `publish_refresh` below, but calling
    // this unconditionally here is simpler than special-casing which path
    // already covered it.
    state.request_github_sync(id).await;
    Ok(Json(outcome))
}

/// Does the actual work behind [`refresh`]: for a `pull_request` session,
/// tries GitHub first (head, and — via [`crate::follow_base`] — base, so a
/// manual refresh follows a retargeted base just like the poller does, see
/// `crate::poller`), falling back to a plain local `refresh` (previously
/// fetched ref only) if the GitHub call fails for any reason (network,
/// auth, rate limit — logged at `warn!`, not propagated: a manual refresh
/// should still do *something* useful rather than fail outright just
/// because GitHub is unreachable). A `local_branch` session's head never
/// touches GitHub; only its PR detection (Issue #47) does, in a background task
/// after this returns.
///
/// Also reconciles the session's stored `title` against the PR's current
/// one on GitHub, and (Issue #80) re-fetches the viewer's `review_state`
/// badge via [`sync_viewer_review_state`]: if either differs, updates it,
/// and — since `RefreshOutcome` only reports head/merge-base movement,
/// which a title-/review-state-only change is not — publishes
/// [`Event::SessionUpdated`] itself when either changed but nothing else
/// did (a head/base change already gets its own `HeadUpdated`, which is
/// enough to make the subscriber refetch).
///
/// Also writes `sessions.poll_error` by the poller's rule (Issue #48,
/// docs/design.md §1 "巡回の失敗の通知"; via [`crate::record_poll_error`]):
/// cleared when the refresh finishes without a failure, set to the failure's
/// text otherwise — a failed local refresh (its error is returned either way,
/// but `NotFound` and `CloneMissing` are not stored), or, for a `pull_request` session, a
/// failed GitHub lookup, which stays recorded even though the local-only
/// fallback then succeeds. The title and review-state badge failures are not
/// part of it. So this doubles as the retry of a failed poll.
pub(crate) async fn refresh_session(
    state: &AppState,
    id: SessionId,
) -> Result<RefreshOutcome, ApiError> {
    let session = blocking(&state.service, move |service| {
        service
            .store()
            .get_session(id)?
            .ok_or(serpiff_core::Error::NotFound("session", id.0))
    })
    .await?;

    let SessionKind::PullRequest { number } = session.kind else {
        let result = blocking_core(&state.service, move |service| {
            service.refresh_manual(id, None, None)
        })
        .await;
        let poll_error = poll_error_of(&result, None);
        crate::record_poll_error(state, id, poll_error.clone()).await;
        mark_polled_if_ok(state, id, &result, &poll_error);
        let outcome = result?;
        // Issue #47: a manual refresh also looks for the branch's PR (the
        // poller does the same every tick), but behind the response: the
        // token and the GitHub call must not delay it. It also promotes the
        // session to the PR when the conditions hold (Issue #1168, docs/design.md
        // §1 "自動の昇格"; `git fetch` included). A change arrives as
        // `SessionUpdated`; no token or a GitHub failure leaves the stored
        // candidate as it was.
        let state = state.clone();
        tokio::spawn(async move {
            match repo_and_token(&state, session.repo_id).await {
                Ok((repo, token)) => {
                    let default_branch = crate::promotion::default_branch_of(&repo).await;
                    let clone_branch = crate::promotion::clone_branch_of(&state, &repo).await;
                    crate::promotion::detect_and_promote(
                        &state,
                        &token,
                        &repo,
                        &session,
                        default_branch.as_deref(),
                        clone_branch.as_ref(),
                    )
                    .await;
                }
                Err(e) => tracing::debug!(
                    error = %e,
                    session_id = id.0,
                    "manual refresh: could not look up the branch's pull request"
                ),
            }
        });
        return Ok(outcome);
    };

    match repo_token_and_pull_request(state, session.repo_id, number).await {
        Ok((repo, token, pr)) => {
            // Only follows the base if `session.base_ref` is itself
            // `origin/`-prefixed — see `crate::follow_base`'s doc for why
            // (and its documented limitation: an explicit `origin/<other>`
            // override is still replaced).
            let new_base_ref = crate::follow_base(&session.base_ref, &pr.origin_base_ref());
            let head_sha = pr.head_sha.clone();
            let new_pr_state = pr.pr_state();
            let new_pr_draft = pr.draft;
            let new_title = pr.title;
            let stored_title = session.title;
            let new_head_label = pr.head_label;
            let stored_head_label = session.head_label;
            let refreshed = blocking_core(&state.service, move |service| {
                service.refresh_manual(id, Some(head_sha), new_base_ref)
            })
            .await;
            let poll_error = poll_error_of(&refreshed, None);
            crate::record_poll_error(state, id, poll_error.clone()).await;
            mark_polled_if_ok(state, id, &refreshed, &poll_error);
            let outcome = refreshed?;
            let title_changed = if stored_title.as_deref() != Some(new_title.as_str()) {
                blocking(&state.service, move |service| {
                    service.set_title(id, Some(&new_title))
                })
                .await?
            } else {
                false
            };
            // Issue #743: the head label, reconciled like the title.
            let head_label_changed =
                if stored_head_label.as_deref() != Some(new_head_label.as_str()) {
                    blocking(&state.service, move |service| {
                        service.set_head_label(id, Some(&new_head_label))
                    })
                    .await?
                } else {
                    false
                };

            // Issue #80: one of the three moments `sessions.review_state`
            // is written (see `SCHEMA_V6_SQL`'s doc) — a manual refresh,
            // alongside the title reconciliation above. Reuses the
            // repo/token the PR read above already fetched (Issue #80
            // review) rather than fetching them again. Best-effort: a
            // GitHub hiccup here just leaves the badge stale until the
            // next refresh/submit, same as the title reconciliation's own
            // failure mode (this whole `Ok(..)` arm already assumes the PR
            // read above succeeded, so only the second, separate GraphQL
            // call below can fail here).
            let review_state_changed =
                match sync_viewer_review_state(state, id, &token, &repo, number).await {
                    Ok((changed, _badge)) => changed,
                    Err(e) => {
                        tracing::warn!(
                            error = %e,
                            session_id = id.0,
                            "manual refresh: failed to fetch the viewer's review-state badge"
                        );
                        false
                    }
                };

            // Issue #433: the PR's open/closed/merged state, from the same
            // REST read (docs/design.md §16 "状態の保存").
            let pr_state_changed = crate::store_pr_state_if(
                state,
                id,
                session.pr_state,
                session.pr_draft,
                new_pr_state,
                new_pr_draft,
            )
            .await;

            // `RefreshOutcome` only reports head/merge-base movement, which
            // a title-, review-state- or pr-state-only change is not, so an
            // `Unchanged` outcome needs its own `SessionUpdated` push here —
            // an `Updated` outcome already gets one via `publish_refresh`
            // regardless of these flags.
            if (title_changed || head_label_changed || review_state_changed || pr_state_changed)
                && matches!(outcome, RefreshOutcome::Unchanged { .. })
            {
                let _ = state.events.send(Event::SessionUpdated { session_id: id });
            }
            Ok(outcome)
        }
        Err(e) => {
            tracing::warn!(
                error = %e,
                session_id = id.0,
                "manual refresh: GitHub lookup failed, falling back to a local-only refresh"
            );
            let github_error = Some(e.to_string());
            let result = blocking_core(&state.service, move |service| {
                service.refresh_manual(id, None, None)
            })
            .await;
            let poll_error = poll_error_of(&result, github_error);
            crate::record_poll_error(state, id, poll_error.clone()).await;
            mark_polled_if_ok(state, id, &result, &poll_error);
            result.map_err(ApiError::from)
        }
    }
}

/// Marks the session as just polled (docs/design.md §38 "同期した時刻") when
/// a manual refresh succeeded: its local refresh returned `Ok` and nothing is
/// stored in `poll_error` (a failed GitHub lookup that fell back to the
/// local refresh leaves one, and then it is not a sync).
fn mark_polled_if_ok<T>(
    state: &AppState,
    id: SessionId,
    result: &serpiff_core::Result<T>,
    poll_error: &Option<String>,
) {
    if result.is_ok() && poll_error.is_none() {
        crate::mark_polled(state, vec![id]);
    }
}

/// The `poll_error` a manual refresh stores for its local refresh `result`
/// (docs/design.md §1 "巡回の失敗の通知"): the failure's text, unless it is a
/// `NotFound` (the session was deleted meanwhile) or `CloneMissing` (the
/// screen shows its own 409 state), in which case, and on success,
/// `earlier_error` — what the GitHub lookup before it already failed with, if
/// anything.
fn poll_error_of<T>(
    result: &serpiff_core::Result<T>,
    earlier_error: Option<String>,
) -> Option<String> {
    match result {
        Err(e)
            if !matches!(
                e,
                serpiff_core::Error::NotFound(..) | serpiff_core::Error::CloneMissing(_)
            ) =>
        {
            Some(e.to_string())
        }
        _ => earlier_error,
    }
}

/// What one broadcast item resolves to for a given SSE subscriber, before
/// it's turned into a wire [`SseEvent`].
enum Step {
    /// A `HeadUpdated`/`SessionUpdated` event for this subscriber's session,
    /// carrying the wire event name to send it under.
    Send(&'static str, String),
    /// An event for a different session: nothing to emit, keep going.
    Skip,
    /// The subscriber fell far enough behind the broadcast channel that it
    /// missed events; rather than silently skip an unknown number of
    /// updates, end the stream here so the client reconnects and refetches
    /// current state.
    Lagged,
}

/// `GET /api/sessions/:id/events`: an SSE stream over the shared broadcast
/// channel, with a 15s keep-alive. `head_updated`, `session_updated` and
/// `suggestions_updated` and `questions_updated` are filtered down to this session's own events, and
/// `polled` (`{type, session_id, at}`, docs/design.md §38) is sent when the
/// broadcast `Polled` lists this session;
/// `settings_updated` and `suggestion_run_updated` are
/// not filtered by `session_id` and go to every connection.
/// 404s if the session doesn't exist. Ends (closing the connection) once the
/// server starts shutting down, or once the subscriber lags.
pub(crate) async fn events(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>, ApiError> {
    let session_id = SessionId(id);
    let exists = blocking(&state.service, move |service| {
        service.store().get_session(session_id)
    })
    .await?;
    if exists.is_none() {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            format!("session not found: {}", session_id.0),
        ));
    }

    let steps = BroadcastStream::new(state.events.subscribe()).map(move |msg| match msg {
        Ok(event) => match &event {
            Event::HeadUpdated {
                session_id: sid, ..
            } if *sid == session_id => Step::Send(
                "head_updated",
                serde_json::to_string(&event).unwrap_or_default(),
            ),
            Event::HeadUpdated { .. } => Step::Skip,
            Event::SessionUpdated { session_id: sid } if *sid == session_id => Step::Send(
                "session_updated",
                serde_json::to_string(&event).unwrap_or_default(),
            ),
            Event::SessionUpdated { .. } => Step::Skip,
            Event::SettingsUpdated => Step::Send(
                "settings_updated",
                serde_json::to_string(&event).unwrap_or_default(),
            ),
            Event::LspUpdatesUpdated => Step::Send(
                "lsp_updates_updated",
                serde_json::to_string(&event).unwrap_or_default(),
            ),
            Event::SuggestionsUpdated { session_id: sid } if *sid == session_id => Step::Send(
                "suggestions_updated",
                serde_json::to_string(&event).unwrap_or_default(),
            ),
            Event::SuggestionsUpdated { .. } => Step::Skip,
            Event::QuestionsUpdated { session_id: sid } if *sid == session_id => Step::Send(
                "questions_updated",
                serde_json::to_string(&event).unwrap_or_default(),
            ),
            Event::QuestionsUpdated { .. } => Step::Skip,
            // Like `settings_updated`: every connection, whichever session
            // it follows — the point is to hear about the others.
            Event::SuggestionRunUpdated { .. } => Step::Send(
                "suggestion_run_updated",
                serde_json::to_string(&event).unwrap_or_default(),
            ),
            // One event covers a whole poll tick; this connection gets its
            // own session's `polled`.
            Event::Polled { session_ids, at } if session_ids.contains(&session_id) => Step::Send(
                "polled",
                serde_json::json!({ "type": "polled", "session_id": session_id, "at": at })
                    .to_string(),
            ),
            Event::Polled { .. } => Step::Skip,
        },
        Err(BroadcastStreamRecvError::Lagged(_)) => Step::Lagged,
    });
    // `take_while` (not `filter_map` alone) so a `Step::Lagged` genuinely
    // ends the stream rather than just being skipped like a `Step::Skip`.
    let steps = steps.take_while(|step| !matches!(step, Step::Lagged));
    let filtered = steps.filter_map(|step| match step {
        Step::Send(name, data) => Some(Ok(SseEvent::default().event(name).data(data))),
        Step::Skip | Step::Lagged => None,
    });
    // An SSE response body is an unbounded stream; without this, a
    // connection left open past a server shutdown would keep
    // `axum::serve`'s graceful shutdown waiting on it forever. See
    // `AppState::shutdown`.
    let stream =
        futures_util::StreamExt::take_until(filtered, state.shutdown.clone().cancelled_owned());

    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(SSE_KEEP_ALIVE)))
}

#[cfg(test)]
mod listed_run_tests {
    use super::*;

    fn run(status: RunStatus, comments: u32) -> LatestSuggestionRun {
        LatestSuggestionRun {
            id: 7,
            status,
            comments,
        }
    }

    fn listed(
        stored: LatestSuggestionRun,
        slot: bool,
        fresh: Option<LatestSuggestionRun>,
    ) -> Option<(RunStatus, u32)> {
        listed_run::<()>(stored, || slot, || Ok(fresh))
            .unwrap()
            .map(|r| (r.status, r.comments))
    }

    #[test]
    fn a_running_row_with_a_slot_is_running_without_a_reread() {
        let got = listed_run::<()>(run(RunStatus::Running, 0), || true, || panic!("no reread"))
            .unwrap()
            .unwrap();
        assert_eq!((got.status, got.comments), (RunStatus::Running, 0));
    }

    #[test]
    fn a_row_that_is_not_running_is_neither_checked_nor_reread() {
        let got = listed_run::<()>(
            run(RunStatus::Done, 2),
            || panic!("no slot check"),
            || panic!("no reread"),
        )
        .unwrap()
        .unwrap();
        assert_eq!((got.status, got.comments), (RunStatus::Done, 2));
    }

    #[test]
    fn a_running_row_without_a_slot_that_is_still_running_is_failed() {
        let fresh = Some(run(RunStatus::Running, 0));
        assert_eq!(
            listed(run(RunStatus::Running, 0), false, fresh),
            Some((RunStatus::Failed, 0))
        );
    }

    #[test]
    fn a_run_that_ended_after_the_snapshot_is_reported_as_stored_now() {
        let fresh = Some(run(RunStatus::Done, 3));
        assert_eq!(
            listed(run(RunStatus::Running, 0), false, fresh),
            Some((RunStatus::Done, 3))
        );
    }

    #[test]
    fn a_run_that_is_gone_is_not_reported() {
        assert_eq!(listed(run(RunStatus::Running, 0), false, None), None);
    }
}

/// Body of `POST /api/sessions/:id/worktree-changes`.
#[derive(Debug, Deserialize)]
pub(crate) struct WorktreeChangesBody {
    pub range: ChangesRange,
}

/// `POST /api/sessions/:id/worktree-changes` (docs/design.md §69): writes the
/// worktree into a git tree and answers what the range compares. A POST
/// because it writes git objects. 409 `no_pull_request` for `unpushed` on a
/// branch with no pull request; the other refusals are the service's
/// ([`CoreError::ChangesUnavailable`]).
pub(crate) async fn worktree_changes(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<WorktreeChangesBody>,
) -> Result<Json<WorktreeChangesInfo>, ApiError> {
    let id = SessionId(id);
    let info = blocking(&state.service, move |service| {
        let session = service
            .store()
            .get_session(id)?
            .ok_or(CoreError::NotFound("session", id.0))?;
        let pr = match body.range {
            ChangesRange::Branch => None,
            ChangesRange::Unpushed => {
                let target =
                    super::pr_target(id, &session).map_err(|_| CoreError::ChangesUnavailable {
                        code: "no_pull_request",
                        message: "the branch has no pull request".to_string(),
                    })?;
                Some(serpiff_core::session::PrHead {
                    number: target.number,
                    head_sha: target.head_sha,
                })
            }
        };
        service.worktree_changes(id, body.range, pr)
    })
    .await?;
    Ok(Json(info))
}

/// `GET /api/sessions/:id/worktree-changes/:base/:tree/files` (docs/design.md §69).
pub(crate) async fn snapshot_files(
    State(state): State<AppState>,
    AppPath((id, base, tree)): AppPath<(i64, String, String)>,
) -> Result<Json<Vec<FileEntry>>, ApiError> {
    let id = SessionId(id);
    let files = blocking(&state.service, move |service| {
        service.snapshot_files(id, &base, &tree)
    })
    .await?;
    Ok(Json(files))
}

/// `GET /api/sessions/:id/worktree-changes/:base/:tree/tree-files`
/// (docs/design.md §103).
pub(crate) async fn snapshot_tree_files(
    State(state): State<AppState>,
    AppPath((id, base, tree)): AppPath<(i64, String, String)>,
) -> Result<Json<serpiff_core::git::TreeFiles>, ApiError> {
    let id = SessionId(id);
    let files = blocking(&state.service, move |service| {
        service.snapshot_tree_files(id, &base, &tree)
    })
    .await?;
    Ok(Json(files))
}

/// `GET /api/sessions/:id/worktree-changes/:base/:tree/diff/*path`.
pub(crate) async fn snapshot_diff(
    State(state): State<AppState>,
    AppPath((id, base, tree, path)): AppPath<(i64, String, String, String)>,
    AppQuery(q): AppQuery<DiffQuery>,
) -> Result<Json<FileDiff>, ApiError> {
    let id = SessionId(id);
    let diff = blocking(&state.service, move |service| {
        service.snapshot_file_diff(id, &base, &tree, &path, q.force)
    })
    .await?;
    Ok(Json(diff))
}

/// `GET /api/sessions/:id/worktree-changes/:base/:tree/rendered/*path`.
pub(crate) async fn snapshot_rendered(
    State(state): State<AppState>,
    AppPath((id, base, tree, path)): AppPath<(i64, String, String, String)>,
) -> Result<Json<RenderedDiffResponse>, ApiError> {
    let id = SessionId(id);
    let rendered = blocking(&state.service, move |service| {
        service.snapshot_rendered_diff(id, &base, &tree, &path)
    })
    .await?;
    Ok(Json(rendered))
}

/// `GET /api/sessions/:id/worktree-changes/:base/:tree/blob/:side/*path`:
/// the same response as [`blob`], `side` being `base` / `head`.
pub(crate) async fn snapshot_blob(
    State(state): State<AppState>,
    AppPath((id, base, tree, side, path)): AppPath<(i64, String, String, String, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let id = SessionId(id);
    let resolution = blocking(&state.service, move |service| {
        service.snapshot_image_blob(id, &base, &tree, &side, &path)
    })
    .await?;
    blob_response(&state, resolution, &headers).await
}

/// `GET /api/sessions/:id/worktree-changes/:base/:tree/diffs`.
pub(crate) async fn snapshot_diffs(
    State(state): State<AppState>,
    AppPath((id, base, tree)): AppPath<(i64, String, String)>,
) -> Result<Json<AllDiffsResponse>, ApiError> {
    let id = SessionId(id);
    let files = blocking(&state.service, move |service| {
        service.snapshot_all_diffs(id, &base, &tree)
    })
    .await?;
    Ok(Json(AllDiffsResponse { files }))
}
