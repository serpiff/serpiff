//! PR detection for `local_branch` sessions (Issue #47, docs/design.md §1
//! "ブランチセッションの PR への昇格"): looks for the open PR of a branch
//! session's branch and stores it as the session's `pr_candidate`. Shared by
//! the poller's every tick and the manual-refresh route.
//!
//! Also the automatic promotion that follows a detection (Issue #1168, §1
//! "自動の昇格": [`detect_and_promote`]) and the promotion itself
//! ([`promote_branch_session`]), shared with `POST /api/sessions/{id}/promote`.

use std::collections::HashSet;
use std::sync::Mutex;

use serpiff_core::checks;
use serpiff_core::git::Sha;
use serpiff_core::github::{self, BranchPrState, BranchPulls};
use serpiff_core::session::{
    PromoteToPullRequest, clone_branch_tip, clone_checked_out_branch, clone_git_dir_missing,
    default_base_ref,
};
use serpiff_core::store::{BranchPr, RepoRecord, SessionId, SessionKind, SessionRecord};

use crate::routes::sessions::repo_token_and_pull_request;
use crate::state::{AppState, Event};
use crate::{blocking_core, publish_refresh};

/// What one lookup means for the two stored values.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Detected {
    /// `sessions.pr_candidate` / `pr_candidate_title`: the open PR.
    pub candidate: Option<(u64, String)>,
    /// `sessions.branch_pr_*`: the PR the Develop badge shows (docs/design.md
    /// §59 "ブランチの PR の印"); always `None` for the repository's default
    /// branch, which has no PR of its own to show.
    pub branch_pr: Option<BranchPr>,
}

/// Turns the response of a branch lookup into the values to store. Pure, so
/// the rules are testable without GitHub.
///
/// `heads` are the session's `head_sha` and `remote_head`: a closed or merged
/// PR is shown only if its head is one of them ([`BranchPulls::shown`]).
/// `keep` is the stored `branch_pr` number when the session's `head_sha` is
/// still `branch_pr_local_head` (see [`kept_number`]); that PR is shown
/// without matching its head (Issue #1423).
pub(crate) fn detected_from(
    pulls: BranchPulls,
    is_default_branch: bool,
    heads: &[&Sha],
    keep: Option<u64>,
) -> Detected {
    let shown = pulls.shown(heads, keep);
    Detected {
        candidate: pulls.open.map(|pr| (pr.number, pr.title)),
        branch_pr: if is_default_branch {
            None
        } else {
            shown.map(|pr| BranchPr {
                state: pr.branch_pr_state(),
                number: pr.number,
                title: pr.title,
                head_sha: Some(pr.head_sha.to_string()),
            })
        },
    }
}

/// The stored `branch_pr` number a detection may keep without matching its
/// head: the session's `head_sha` is the one `branch_pr_local_head` recorded
/// (both set and equal). A row stored before v39 has none, so only the match
/// decides (Issue #1423, docs/design.md §59).
///
/// `stored_branch` is the branch the stored `branch_pr` was looked up for
/// (`sessions.branch_pr_branch`, the session's own branch when NULL) and
/// `drawn` the branch this lookup is for: a PR number found for another
/// branch is not carried over (Issue #1512).
pub(crate) fn kept_number(
    branch_pr: Option<&BranchPr>,
    head_sha: &Sha,
    local_head: Option<&Sha>,
    stored_branch: &str,
    drawn: &str,
) -> Option<u64> {
    let pr = branch_pr?;
    (stored_branch == drawn && local_head == Some(head_sha)).then_some(pr.number)
}

/// The branch a Develop clone's session is looked up by: the branch the clone
/// has checked out now, not the session's own branch (Issue #1512,
/// docs/design.md §59 "クローンの行は、行に出しているブランチで引く").
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CloneBranch {
    /// The clone's Develop session ([`serpiff_core::session::SessionService::clone_develop_session_id`]).
    pub session: SessionId,
    /// The clone's checked-out branch.
    pub branch: String,
    /// The tip of `branch`, read from the refs (no git). The session's own `head_sha` follows the
    /// session's branch, not this one, so a lookup for `branch` matches PR heads against this.
    /// `None` when it cannot be read.
    pub head: Option<Sha>,
}

/// The clone's session and checked-out branch of `repo`. Callers that loop
/// over sessions compute it once per repository, like [`default_branch_of`].
/// `None` when the clone has no Develop session or is detached (the
/// session's own branch is used then): reads `HEAD` and the refs, git is not started (only a
/// reftable repository asks it for the branch).
pub(crate) async fn clone_branch_of(state: &AppState, repo: &RepoRecord) -> Option<CloneBranch> {
    let repo = repo.clone();
    blocking_core(&state.service, move |s| {
        let Some(session) = s.clone_develop_session_id(&repo) else {
            return Ok(None);
        };
        Ok(clone_checked_out_branch(&repo.path).map(|branch| {
            let head = clone_branch_tip(&repo.path, &branch);
            CloneBranch {
                session,
                branch,
                head,
            }
        }))
    })
    .await
    .ok()
    .flatten()
}

/// The repository's default branch name: `default_base_ref` without its
/// `origin/` (one local `git rev-parse`, no network). Callers that loop over
/// sessions compute it once per repository. `None` when the clone's git
/// directory is missing (an unplugged drive): git is not started then, and
/// without a trustworthy default branch `branch_pr` is not written, so a
/// fallback `main` cannot make badges appear or vanish.
pub(crate) async fn default_branch_of(repo: &RepoRecord) -> Option<String> {
    let path = repo.path.clone();
    tokio::task::spawn_blocking(move || {
        if clone_git_dir_missing(&path) {
            return None;
        }
        let base = default_base_ref(&path).ref_name;
        Some(base.strip_prefix("origin/").unwrap_or(&base).to_string())
    })
    .await
    .ok()
    .flatten()
}

/// Looks up the PRs of `session`'s branch (`owner:branch` of `repo`, as the
/// `repos` row names them — git is not read), stores the open one as the
/// candidate and the one to show as `branch_pr` (together, in one
/// transaction). Does not broadcast: [`BranchDetection::changed`] says
/// whether either value changed, and the caller sends
/// [`Event::SessionUpdated`] (the automatic promotion holds it back while a
/// promotion may follow, so the web does not flash the manual notice).
/// Returns the stored `branch_pr` afterwards and the open PR.
///
/// The lookup is made also for the default branch (the candidate is still
/// detected there); only `branch_pr` is then forced to `None`. With no
/// `default_branch` (the clone is missing) `branch_pr` is left as it is.
/// Errors (GitHub, a vanished session, `PromotionConflict` when a promotion
/// won the race) are returned: [`detect_pr_candidate`] is the silent version
/// for the poller and the manual refresh, `POST /api/sessions/{id}/branch-pr`
/// reports them. A session that is not a `local_branch` one is the default
/// [`BranchDetection`].
pub(crate) async fn detect_branch_prs(
    state: &AppState,
    token: &str,
    repo: &RepoRecord,
    session: &SessionRecord,
    default_branch: Option<&str>,
    clone: Option<&CloneBranch>,
) -> serpiff_core::Result<BranchDetection> {
    let SessionKind::LocalBranch {
        name: session_branch,
    } = &session.kind
    else {
        return Ok(BranchDetection::default());
    };
    // The clone's session is looked up by the branch the clone has checked out
    // (Issue #1512); every other session by its own branch.
    let clone = clone.filter(|c| c.session == session.id);
    let name = clone.map_or(session_branch, |c| &c.branch);
    let other_branch = name != session_branch;
    let pulls = match &state.github_api_override {
        Some(o) => {
            github::find_pull_requests_for_branch_at(
                &o.base_url,
                token,
                &repo.owner,
                &repo.name,
                name,
            )
            .await?
        }
        None => github::find_pull_requests_for_branch(token, &repo.owner, &repo.name, name).await?,
    };
    // The session's `head_sha` follows the session's branch. For the clone's other branch the tip of
    // that branch is what a closed or merged PR is matched against (nothing when unreadable).
    let branch_head: Option<&Sha> = match (other_branch, clone) {
        (true, Some(c)) => c.head.as_ref(),
        _ => Some(&session.head_sha),
    };
    let heads: Vec<&Sha> = if other_branch {
        branch_head.into_iter().collect()
    } else {
        std::iter::once(&session.head_sha)
            .chain(session.remote_head.as_ref())
            .collect()
    };
    // The open PR's number and head, for the automatic promotion.
    let open = if other_branch {
        None
    } else {
        pulls
            .open
            .as_ref()
            .map(|pr| (pr.number, pr.head_sha.clone()))
    };
    let detected = detected_from(
        pulls,
        default_branch == Some(name.as_str()),
        &heads,
        branch_head.and_then(|head| {
            kept_number(
                session.branch_pr.as_ref(),
                head,
                session.branch_pr_local_head.as_ref(),
                session
                    .branch_pr_branch
                    .as_deref()
                    .unwrap_or(session_branch),
                name,
            )
        }),
    );
    // A PR of another branch than the session's must not be offered as a
    // promotion for it (the same session opened in Review).
    let candidate = if name == session_branch {
        detected.candidate.clone()
    } else {
        None
    };
    let drawn_branch = name.clone();
    let stored_drawn = if default_branch.is_some() {
        Some(name.clone())
    } else {
        session.branch_pr_branch.clone()
    };
    let local_head = branch_head.cloned();
    let session_id = session.id;
    let write_branch_pr = default_branch.is_some();
    let shown = if write_branch_pr {
        detected.branch_pr.clone()
    } else {
        session.branch_pr.clone()
    };
    let changed = blocking_core(&state.service, move |s| {
        s.store().set_branch_detection_on(
            session_id,
            Some(candidate.as_ref().map(|(n, t)| (*n, t.as_str()))),
            write_branch_pr.then_some(detected.branch_pr.as_ref()),
            local_head.as_ref(),
            write_branch_pr.then_some(drawn_branch.as_str()),
        )
    })
    .await?;
    let Some(changed) = changed else {
        return Err(serpiff_core::Error::PromotionConflict(
            "the session is not a local branch session".to_string(),
        ));
    };
    Ok(BranchDetection {
        branch_pr: shown,
        branch_pr_branch: stored_drawn,
        open,
        changed,
    })
}

/// What [`detect_branch_prs`] found.
#[derive(Debug, Default)]
pub(crate) struct BranchDetection {
    /// The stored `branch_pr` afterwards.
    pub branch_pr: Option<BranchPr>,
    /// The branch `branch_pr` was looked up for, as stored afterwards (`None`: the session's own).
    pub branch_pr_branch: Option<String>,
    /// The open PR's number and head SHA (the candidate, as GitHub reported
    /// it just now).
    pub open: Option<(u64, Sha)>,
    /// Whether the candidate or `branch_pr` was changed by this lookup: the
    /// caller owes a [`Event::SessionUpdated`].
    pub changed: bool,
}

impl BranchDetection {
    /// Broadcasts [`Event::SessionUpdated`] if the lookup changed anything.
    pub(crate) fn announce(&self, state: &AppState, session_id: SessionId) {
        if self.changed {
            let _ = state.events.send(Event::SessionUpdated { session_id });
        }
    }
}

/// Reads the Checks state of the batch `commits` and the conflict state of
/// `pulls` (Issue #1202) in the same GraphQL queries (the test server's
/// endpoint when [`AppState::github_api_override`] is set).
pub(crate) async fn read_checks_and_conflicts(
    state: &AppState,
    token: &str,
    commits: &[checks::CommitToCheck],
    pulls: &[checks::PullToCheck],
) -> checks::ChecksAndConflicts {
    let url = state
        .github_api_override
        .as_ref()
        .map_or(serpiff_core::github::DEFAULT_GRAPHQL_URL, |o| {
            o.graphql_url.as_str()
        });
    checks::checks_and_conflicts_at(url, token, commits, pulls).await
}

/// Reads the Checks of the head commit of `pr` (the PR of `session_id`'s
/// branch, as [`detect_branch_prs`] returned it) and, for a Develop session
/// (`develop`), whether it conflicts with its base (Issue #1202), in one
/// GraphQL query, and stores them for the Develop list's marks (docs/design.md
/// §29 "Develop の一覧", §59 "コンフリクトの印"), broadcasting `SessionUpdated`
/// once on a change. Does nothing unless the PR is open or draft. Both need a
/// stored head (the web shows a mark against it). Best effort: a failure is logged
/// and leaves the stored values.
pub(crate) async fn read_branch_pr_marks(
    state: &AppState,
    token: &str,
    repo: &RepoRecord,
    session_id: serpiff_core::store::SessionId,
    develop: bool,
    pr: &BranchPr,
) {
    if !matches!(pr.state, BranchPrState::Open | BranchPrState::Draft) {
        return;
    }
    let sha = pr.head_sha.clone();
    let commits: Vec<checks::CommitToCheck> = sha
        .as_deref()
        .and_then(|sha| sha.parse::<Sha>().ok())
        .map(|parsed| checks::CommitToCheck {
            owner: repo.owner.clone(),
            repo: repo.name.clone(),
            sha: parsed,
        })
        .into_iter()
        .collect();
    // A PR without a stored head gets no mark (§59), like the poller's.
    let pulls: Vec<checks::PullToCheck> = (develop && sha.is_some())
        .then(|| checks::PullToCheck {
            owner: repo.owner.clone(),
            repo: repo.name.clone(),
            number: pr.number,
        })
        .into_iter()
        .collect();
    if commits.is_empty() && pulls.is_empty() {
        return;
    }
    let read = read_checks_and_conflicts(state, token, &commits, &pulls).await;
    if let Some(failure) = &read.failure {
        tracing::debug!(error = %failure, session_id = session_id.0, "could not read the checks of the branch's PR");
    }
    let checks_state = read.states.into_iter().next().flatten();
    let conflict = read.conflicts.into_iter().next().flatten();
    if checks_state.is_none() && conflict.is_none() {
        return;
    }
    match blocking_core(&state.service, move |s| {
        let mut changed = false;
        if let (Some(checks_state), Some(sha)) = (checks_state, &sha) {
            changed |= s
                .store()
                .set_branch_checks_state(session_id, checks_state, sha)?;
        }
        if let Some((conflict_state, head)) = &conflict {
            changed |= s
                .store()
                .set_conflict_state(session_id, *conflict_state, head.as_ref())?;
        }
        Ok(changed)
    })
    .await
    {
        Ok(true) => {
            let _ = state.events.send(Event::SessionUpdated { session_id });
        }
        Ok(false) => {}
        Err(e) => {
            tracing::debug!(error = %e, session_id = session_id.0, "could not store the marks of the branch's PR");
        }
    }
}

/// [`detect_branch_prs`] for [`detect_and_promote`]: a failure (network,
/// GitHub error, the session gone) is logged and leaves both values alone
/// (`None`). The caller announces the change.
pub(crate) async fn detect_pr_candidate(
    state: &AppState,
    token: &str,
    repo: &RepoRecord,
    session: &SessionRecord,
    default_branch: Option<&str>,
    clone: Option<&CloneBranch>,
) -> Option<BranchDetection> {
    let branch = match &session.kind {
        SessionKind::LocalBranch { name } => name.as_str(),
        _ => return None,
    };
    // The branch actually looked up (the clone's checked-out one for the clone's session).
    let drawn = clone
        .filter(|c| c.session == session.id)
        .map_or(branch, |c| c.branch.as_str());
    match detect_branch_prs(state, token, repo, session, default_branch, clone).await {
        Ok(detection) => return Some(detection),
        // Deleted between listing and writing: an expected race.
        // Or promoted to a PR session meanwhile.
        Err(
            e @ (serpiff_core::Error::NotFound(..) | serpiff_core::Error::PromotionConflict(_)),
        ) => {
            tracing::debug!(error = %e, session_id = session.id.0, "pr detection skipped, session no longer a branch session");
        }
        Err(e) => {
            tracing::warn!(
                error = %e,
                owner = %repo.owner,
                name = %repo.name,
                branch = %branch,
                drawn_branch = %drawn,
                session_id = session.id.0,
                "failed to look up the pull request of a branch session"
            );
        }
    }
    None
}

/// Whether an automatic promotion applies (docs/design.md §1 "自動の昇格"),
/// given the freshly read row. Pure: `existing` is whether the PR already has
/// a session, `(candidate, dismissed)` the stored detection.
pub(crate) fn should_auto_promote(
    kind: &SessionKind,
    develop: bool,
    head_sha: &Sha,
    default_branch: Option<&str>,
    open: (u64, &Sha),
    (candidate, dismissed): (Option<u64>, Option<u64>),
    existing: bool,
) -> bool {
    let SessionKind::LocalBranch { name } = kind else {
        return false;
    };
    let (number, pr_head) = open;
    !develop
        // An unknown default branch (the clone is missing) is not promoted.
        && default_branch.is_some_and(|d| d != name)
        && candidate == Some(number)
        && dismissed != Some(number)
        && !existing
        && head_sha == pr_head
}

/// Sessions whose automatic promotion to a PR failed and was already logged at
/// `warn`: later failures for the same pair are `debug`, so a persistent
/// failure does not warn on every tick. Cleared by a success and when the
/// pair is no longer a promotion target (the PR changed, closed or got a
/// session, the filters turned it down, the session is gone), so the set does
/// not grow.
static AUTO_PROMOTE_WARNED: Mutex<Option<HashSet<(i64, u64)>>> = Mutex::new(None);

fn forget_warned(id: SessionId, number: u64) {
    if let Some(set) = AUTO_PROMOTE_WARNED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_mut()
    {
        set.remove(&(id.0, number));
    }
}

/// Forgets every warned pair of session `id`.
fn forget_warned_session(id: SessionId) {
    if let Some(set) = AUTO_PROMOTE_WARNED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_mut()
    {
        set.retain(|(s, _)| *s != id.0);
    }
}

/// [`detect_pr_candidate`] followed by the automatic promotion
/// (docs/design.md §1 "自動の昇格") when [`should_auto_promote`] allows it.
/// Called by the poller's patrol and the manual refresh. A failure is logged
/// and leaves the candidate for the manual notice; the next patrol retries.
///
/// The `SessionUpdated` for the detection's own change is sent only when no
/// promotion happens (decided against, or failed, or nothing done because the
/// head moved): on success the promotion's events carry it, so this
/// detection's own `SessionUpdated` does not show the manual notice for a
/// session that is being promoted (another refetch in between may still show
/// it for a moment; docs/design.md §7, the promotion row).
pub(crate) async fn detect_and_promote(
    state: &AppState,
    token: &str,
    repo: &RepoRecord,
    session: &SessionRecord,
    default_branch: Option<&str>,
    clone: Option<&CloneBranch>,
) {
    let Some(detection) =
        detect_pr_candidate(state, token, repo, session, default_branch, clone).await
    else {
        return;
    };
    let id = session.id;
    let Some((number, pr_head)) = detection.open.clone() else {
        forget_warned_session(id);
        detection.announce(state, id);
        return;
    };
    // A cheap pre-filter on what cannot change within a patrol (`develop`, the
    // default branch). Not the head: the caller's copy of the row predates
    // the head following of this very refresh, so a commit that the refresh
    // just brought to the PR's head must still get through. The head is
    // compared on the re-read row below and inside the promotion's lock.
    let is_default_or_unknown = match (&session.kind, default_branch) {
        (SessionKind::LocalBranch { name }, Some(d)) => d == name,
        _ => true,
    };
    if session.develop || is_default_or_unknown {
        forget_warned_session(id);
        detection.announce(state, id);
        return;
    }
    // `session` may predate this tick's head following: read the row again.
    let fresh = blocking_core(&state.service, move |s| {
        let Some(row) = s.store().get_session(id)? else {
            return Ok(None);
        };
        let stored = s.store().get_pr_candidate(id)?;
        let existing = s
            .store()
            .find_session_by_kind(row.repo_id, &SessionKind::PullRequest { number })?
            .is_some();
        Ok(Some((row, stored, existing)))
    })
    .await;
    let (row, stored, existing) = match fresh {
        Ok(Some(v)) => v,
        Ok(None) => {
            forget_warned_session(id);
            return;
        }
        Err(e) => {
            tracing::debug!(error = %e, session_id = id.0, "auto promote: could not read the session");
            detection.announce(state, id);
            return;
        }
    };
    if !should_auto_promote(
        &row.kind,
        row.develop,
        &row.head_sha,
        default_branch,
        (number, &pr_head),
        (stored.candidate.map(|c| c.number), stored.dismissed),
        existing,
    ) {
        forget_warned_session(id);
        detection.announce(state, id);
        return;
    }
    match promote_branch_session(state, id, number, Some(pr_head)).await {
        Ok(()) => {
            forget_warned(id, number);
            tracing::info!(
                session_id = id.0,
                number,
                "promoted a branch session to its pull request session"
            );
        }
        // Races and states that are expected: the branch moved, the PR was
        // dismissed, closed or got a session meanwhile, the session is gone.
        Err(
            e @ (serpiff_core::Error::PromotionSkipped(_)
            | serpiff_core::Error::PromotionConflict(_)
            | serpiff_core::Error::SessionAlreadyExists { .. }
            | serpiff_core::Error::NotFound(..)),
        ) => {
            forget_warned(id, number);
            tracing::debug!(error = %e, session_id = id.0, number, "auto promote skipped");
            detection.announce(state, id);
        }
        Err(e) => {
            let first = AUTO_PROMOTE_WARNED
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_or_insert_with(HashSet::new)
                .insert((id.0, number));
            if first {
                tracing::warn!(error = %e, session_id = id.0, number, "could not promote a branch session to its pull request; the manual notice stays, the next patrol retries");
            } else {
                tracing::debug!(error = %e, session_id = id.0, number, "could not promote a branch session to its pull request (again)");
            }
            detection.announce(state, id);
        }
    }
}

/// Promotes `LocalBranch` session `id` to the session of its open PR
/// `number`: shared by `POST /api/sessions/{id}/promote` and the automatic
/// promotion (docs/design.md §1). The checks that need no GitHub call run
/// first; then the PR is fetched (409 `PromotionConflict` if not open), the
/// viewer's review state read best-effort, the row rewritten and refreshed by
/// [`serpiff_core::session::SessionService::promote_to_pull_request`], and the
/// events and the GitHub sync request sent. `expected_head` is the automatic
/// promotion's head check (see [`PromoteToPullRequest::expected_head`]).
pub(crate) async fn promote_branch_session(
    state: &AppState,
    id: SessionId,
    number: u64,
    expected_head: Option<Sha>,
) -> serpiff_core::Result<()> {
    use serpiff_core::Error as CoreError;
    let session = blocking_core(&state.service, move |service| {
        let session = service
            .store()
            .get_session(id)?
            .ok_or(CoreError::NotFound("session", id.0))?;
        if !matches!(session.kind, SessionKind::LocalBranch { .. }) {
            return Err(CoreError::PromotionConflict(
                "the session is not a local branch session".to_string(),
            ));
        }
        let stored = service.store().get_pr_candidate(id)?;
        if stored.candidate.as_ref().map(|c| c.number) != Some(number) {
            return Err(CoreError::PromotionConflict(format!(
                "PR #{number} is not this branch's current pull request"
            )));
        }
        let kind = SessionKind::PullRequest { number };
        if let Some(existing) = service
            .store()
            .find_session_by_kind(session.repo_id, &kind)?
        {
            return Err(CoreError::SessionAlreadyExists {
                existing: existing.id,
                kind,
            });
        }
        Ok(session)
    })
    .await?;

    let (repo, token, pr) = repo_token_and_pull_request(state, session.repo_id, number).await?;
    if !pr.open {
        return Err(CoreError::PromotionConflict(format!(
            "PR #{number} is not open"
        )));
    }
    // Automatic only: the PR moved on GitHub since the detection, so the
    // branch is no longer at its head; that is left to the manual notice.
    if let Some(expected) = &expected_head
        && &pr.head_sha != expected
    {
        return Err(CoreError::PromotionSkipped(
            "the pull request's head moved since it was detected".to_string(),
        ));
    }
    // Best-effort, like on creation: a GitHub hiccup must not fail the switch.
    let review = match &state.github_api_override {
        Some(o) => {
            github::pull_request_review_state_at(
                &o.graphql_url,
                &token,
                &repo.owner,
                &repo.name,
                number,
            )
            .await
        }
        None => github::pull_request_review_state(&token, &repo.owner, &repo.name, number).await,
    };
    let review_state = match review {
        Ok(review) => review.badge,
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "promote: failed to fetch the viewer's review-state badge");
            None
        }
    };

    let to = PromoteToPullRequest {
        number,
        title: pr.title.clone(),
        head_label: pr.head_label.clone(),
        base_ref: pr.origin_base_ref(),
        review_state,
        head: Some(pr.head_sha.clone()),
        expected_head,
    };
    let outcome = blocking_core(&state.service, move |service| {
        service.promote_to_pull_request(id, to)
    })
    .await?;

    // `Updated` announces the new head (and wakes the syncer); the kind
    // changed either way, so subscribers always refetch the session.
    publish_refresh(state, id, &outcome).await;
    let _ = state.events.send(Event::SessionUpdated { session_id: id });
    state.request_github_sync(id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serpiff_core::github::{BranchPrState, PullRequest};

    fn pr(number: u64, title: &str, open: bool, draft: bool, merged: bool) -> PullRequest {
        PullRequest {
            number,
            title: title.to_string(),
            head_sha: "a".repeat(40).parse().unwrap(),
            base_ref: "main".to_string(),
            head_ref: "feat".to_string(),
            head_label: "feat".to_string(),
            cross_repository: false,
            open,
            merged,
            draft,
        }
    }

    fn sha(c: char) -> Sha {
        c.to_string().repeat(40).parse().unwrap()
    }

    fn pulls(open: Option<PullRequest>, closed: Vec<PullRequest>) -> BranchPulls {
        BranchPulls { open, closed }
    }

    #[test]
    fn an_open_pr_is_both_the_candidate_and_the_branch_pr_whatever_its_head() {
        let p = pr(7, "Add x", true, false, false);
        let d = detected_from(pulls(Some(p), vec![]), false, &[&sha('b')], None);
        assert_eq!(d.candidate, Some((7, "Add x".to_string())));
        assert_eq!(
            d.branch_pr,
            Some(BranchPr {
                number: 7,
                title: "Add x".to_string(),
                state: BranchPrState::Open,
                head_sha: Some("a".repeat(40)),
            })
        );
    }

    #[test]
    fn a_merged_pr_of_this_head_is_only_the_branch_pr() {
        // `pr()` heads at 'a'.
        let p = pr(7, "Add x", false, false, true);
        let d = detected_from(pulls(None, vec![p]), false, &[&sha('b'), &sha('a')], None);
        assert_eq!(d.candidate, None);
        assert_eq!(d.branch_pr.map(|b| b.state), Some(BranchPrState::Merged));
    }

    #[test]
    fn a_merged_pr_of_an_older_branch_of_the_same_name_is_not_shown() {
        let p = pr(7, "Add x", false, false, true);
        let d = detected_from(pulls(None, vec![p]), false, &[&sha('b')], None);
        assert_eq!(d.branch_pr, None);
    }

    #[test]
    fn a_kept_merged_pr_stays_when_its_head_was_rewritten() {
        // The PR's head is 'a'; the worktree is still at 'b' (t1).
        let p = pr(7, "Add x", false, false, true);
        let d = detected_from(pulls(None, vec![p.clone()]), false, &[&sha('b')], Some(7));
        assert_eq!(d.branch_pr.map(|b| b.number), Some(7));
        // Another number is not kept.
        let d = detected_from(pulls(None, vec![p]), false, &[&sha('b')], Some(8));
        assert_eq!(d.branch_pr, None);
    }

    fn kept(number: Option<u64>, head: char, local_head: Option<char>) -> Option<u64> {
        let stored = number.map(|number| BranchPr {
            number,
            title: "t".to_string(),
            state: BranchPrState::Merged,
            head_sha: None,
        });
        let local = local_head.map(sha);
        kept_number(stored.as_ref(), &sha(head), local.as_ref(), "b", "b")
    }

    #[test]
    fn the_number_is_not_kept_for_another_branch_than_it_was_found_for() {
        // Issue #1512: the clone switched branches, so the stored number is another branch's.
        let stored = BranchPr {
            number: 7,
            title: "t".to_string(),
            state: BranchPrState::Merged,
            head_sha: None,
        };
        let head = sha('b');
        let kept = |stored_branch, drawn| {
            kept_number(Some(&stored), &head, Some(&head), stored_branch, drawn)
        };
        assert_eq!(kept("b", "b"), Some(7));
        assert_eq!(kept("b", "other"), None);
        assert_eq!(kept("other", "b"), None);
    }

    #[test]
    fn the_number_is_kept_only_while_the_worktree_head_has_not_moved() {
        // Same head as when chosen: kept (t1).
        assert_eq!(kept(Some(7), 'b', Some('b')), Some(7));
        // The head moved: only the match decides (t2).
        assert_eq!(kept(Some(7), 'c', Some('b')), None);
        // A row stored before v39: only the match decides (t3).
        assert_eq!(kept(Some(7), 'b', None), None);
        // Nothing stored: nothing to keep.
        assert_eq!(kept(None, 'b', Some('b')), None);
    }

    #[test]
    fn no_pr_clears_both() {
        let d = detected_from(BranchPulls::default(), false, &[&sha('a')], None);
        assert_eq!(
            d,
            Detected {
                candidate: None,
                branch_pr: None
            }
        );
    }

    #[test]
    fn the_default_branch_keeps_its_candidate_but_has_no_branch_pr() {
        let p = pr(7, "Add x", true, true, false);
        let d = detected_from(pulls(Some(p), vec![]), true, &[&sha('a')], None);
        assert_eq!(d.candidate, Some((7, "Add x".to_string())));
        assert_eq!(d.branch_pr, None);
    }

    fn branch(name: &str) -> SessionKind {
        SessionKind::LocalBranch {
            name: name.to_string(),
        }
    }

    #[test]
    fn auto_promote_needs_every_condition() {
        let head = sha('a');
        let go = |kind: &SessionKind,
                  develop: bool,
                  row_head: &Sha,
                  default: Option<&str>,
                  cand,
                  dismissed,
                  existing| {
            should_auto_promote(
                kind,
                develop,
                row_head,
                default,
                (7, &head),
                (cand, dismissed),
                existing,
            )
        };
        let feat = branch("feat");
        let main = Some("main");
        assert!(go(&feat, false, &head, main, Some(7), None, false));
        // Dismissing another PR's number does not matter.
        assert!(go(&feat, false, &head, main, Some(7), Some(6), false));
        assert!(
            !go(&feat, false, &head, main, Some(7), Some(7), false),
            "dismissed"
        );
        assert!(
            !go(&feat, false, &head, main, Some(8), None, false),
            "other candidate"
        );
        assert!(
            !go(&feat, false, &head, main, None, None, false),
            "no candidate"
        );
        assert!(
            !go(&feat, false, &head, main, Some(7), None, true),
            "has a session"
        );
        assert!(
            !go(&feat, false, &head, None, Some(7), None, false),
            "unknown default"
        );
        assert!(!go(
            &branch("main"),
            false,
            &head,
            main,
            Some(7),
            None,
            false
        ));
        assert!(
            !go(&feat, true, &head, main, Some(7), None, false),
            "develop"
        );
        assert!(
            !go(&feat, false, &sha('b'), main, Some(7), None, false),
            "diverged"
        );
        let pr = SessionKind::PullRequest { number: 7 };
        assert!(!go(&pr, false, &head, main, Some(7), None, false));
    }
}
