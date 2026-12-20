//! Push-follow poller: periodically checks every session's tracked head —
//! via the GitHub API for `PullRequest` sessions, locally (`branch_sha`) for
//! `LocalBranch` ones — and calls [`SessionService::refresh`] for whichever
//! ones moved, broadcasting [`Event::HeadUpdated`] (via
//! [`crate::publish_refresh`], the same helper the manual-refresh route
//! uses) exactly as a manual `POST /api/sessions/:id/refresh` would.
//!
//! For a `PullRequest` session specifically, a HEAD move (never a base-only
//! retarget — see [`should_hold`]'s own doc) first checks whether the
//! reviewer has a nonempty pending review on GitHub (a line comment —
//! docs/design.md §16 "行コメント"): if so, `refresh_planned` is skipped and
//! the new head is recorded in `remote_head` instead (`Store::
//! set_remote_head`), broadcasting [`Event::SessionUpdated`] so the web's
//! "New commits — Refresh" notice picks it up. See [`should_hold`] and
//! [`run_tick`]'s own body.
//!
//! After the head actions, each (repository, base branch) of the PR sessions
//! that had none is checked once: the base's tip on GitHub
//! (`git/ref/heads/{base}`) against the local `origin/<base>`, and when they
//! differ the base is fetched once and every session on it computes its
//! merge-base again ([`SessionService::refresh_base_tip`], docs/design.md §1
//! "base の tip の追従"). A base-only change never holds and never records a
//! poll error. See [`plan_base_tip_checks`] and [`follow_base_tips`].
//!
//! See docs/design.md §1 "worktree" and §3.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;

use serpiff_core::checks;
use serpiff_core::config::{Config, TokenSource};
use serpiff_core::git::Sha;
use serpiff_core::github::{self, PrState};
use serpiff_core::session::{PlannedRefresh, RefreshOutcome, SessionService};
use serpiff_core::store::{RepoId, RepoRecord, SessionId, SessionKind, SessionRecord};

use crate::state::{AppState, Event};
use crate::{blocking_core, publish_refresh};

/// Upper bound on the delay before the poller's very first tick.
///
/// A real `poll_interval_secs` (default 60) is long enough that a session
/// created right before shutdown would otherwise wait a full interval
/// before being checked at all, so the first tick runs sooner than that;
/// capping the wait (rather than always waiting a fixed 5s) also means a
/// short interval — as the integration test below uses — doesn't sit
/// behind that fixed delay before its own, much shorter interval would
/// have fired anyway.
const MAX_INITIAL_DELAY: Duration = Duration::from_secs(5);

/// Poller configuration, built from [`Config`] via [`PollerConfig::from_config`].
#[derive(Debug, Clone)]
pub struct PollerConfig {
    /// How often to re-check every session's tracked head.
    pub interval: Duration,
    /// Where to obtain a GitHub API token for `PullRequest` sessions.
    pub token_source: TokenSource,
}

impl PollerConfig {
    /// Builds a [`PollerConfig`] from `config`, or `None` if
    /// `poll_interval_secs == 0` (push-follow polling disabled).
    pub fn from_config(config: &Config) -> Option<PollerConfig> {
        if config.poll_interval_secs == 0 {
            return None;
        }
        Some(PollerConfig {
            interval: Duration::from_secs(config.poll_interval_secs),
            token_source: config.github_token,
        })
    }
}

/// Spawns the push-follow poller as a background task.
///
/// Ticks once after `min(config.interval, 5s)`, then every `config.interval`
/// thereafter, until `state.shutdown` is cancelled — at which point the
/// returned [`JoinHandle`] resolves. Every tick's core/GitHub work happens
/// via `spawn_blocking`/async calls with no lock held across an `.await`.
pub fn spawn_poller(state: AppState, config: PollerConfig) -> JoinHandle<()> {
    tokio::spawn(run_poller(state, config))
}

async fn run_poller(state: AppState, config: PollerConfig) {
    let initial_delay = config.interval.min(MAX_INITIAL_DELAY);
    tracing::info!(
        interval_secs = config.interval.as_secs_f64(),
        "push-follow poller starting"
    );

    tokio::select! {
        _ = state.shutdown.cancelled() => {
            tracing::info!("push-follow poller cancelled before its first tick");
            return;
        }
        _ = tokio::time::sleep(initial_delay) => {}
    }

    // A freshly-created `interval`'s first `tick()` resolves immediately,
    // so this loop's first iteration runs right after `initial_delay`
    // above, and every iteration after that waits a full `config.interval`.
    let mut ticker = tokio::time::interval(config.interval);
    // Default (`Burst`) behavior fires ticks back-to-back to "catch up" if
    // a tick was missed (e.g. a slow `run_tick` — a stalled GitHub call, a
    // slow `git fetch` — ran long past the next scheduled tick); `Delay`
    // instead just resumes the normal cadence from whenever the late tick
    // actually fires, which is what we want for a poller (there's nothing
    // to "catch up" on — the next tick already checks current state).
    ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);

    // Warned about a GitHub token failure already this "outage"? Set on the
    // first failure, cleared on the next success, so a token that's broken
    // for an extended period logs one `warn!` (actionable) followed by
    // `debug!` (still visible with `RUST_LOG=debug`, but not repeated noise
    // every tick) until it's fixed.
    let mut token_warned = false;
    // The same for a failed Checks read (Issue #1152): one `warn!`, then
    // `debug!` until a read succeeds again.
    let mut checks_warned = false;
    // The base-tip check's own memory and "warned this outage" flag (see
    // `follow_base_tips`).
    let mut base_tip_seen = BaseTipSeen::new();
    let mut base_tip_warned = false;
    // Warned about a REST pause (docs/design.md §100) already? One `warn!`
    // when it starts, `debug!` until REST resumes.
    let mut rest_pause_warned = false;
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = ticker.tick() => {}
        }
        // A second, independent `select!` (rather than folding `run_tick`
        // into the one above) so that a shutdown arriving *during* a tick
        // abandons it promptly instead of waiting for it to finish: this
        // drops `run_tick`'s future, which cancels whatever async work it
        // was waiting on (a GitHub HTTP call, an inter-await sleep). A core
        // call already inside `spawn_blocking` at that moment (e.g. a `git
        // fetch`) is a different story — that thread-pool task keeps
        // running regardless, since dropping the `.await` on its
        // `JoinHandle` doesn't cancel it. Nobody waits for it either: `serve`'s
        // `poller_handle.await` returns as soon as this loop does, and the CLI
        // abandons the thread with the runtime's `shutdown_timeout`.
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = run_tick(
                &state,
                config.token_source,
                &mut token_warned,
                &mut checks_warned,
                &mut base_tip_seen,
                &mut base_tip_warned,
                &mut rest_pause_warned,
            ) => {}
        }
    }
    tracing::info!("push-follow poller stopped");
}

/// One session [`plan_tick`] decided needs a `SessionService::refresh_planned`
/// call this tick, and what `new_head`/`new_base_ref` to pass it.
#[derive(Debug, PartialEq, Eq)]
struct Action {
    session_id: SessionId,
    new_head: Option<Sha>,
    new_base_ref: Option<String>,
    /// The `kind` and `head_sha` of the row this action was planned from.
    /// `SessionService::refresh_planned` writes nothing if the row differs
    /// once its lock is held (a promotion or a manual refresh got in between;
    /// docs/design.md §1 "refresh との直列化").
    planned: PlannedRefresh,
}

/// The row values an [`Action`] was planned from.
fn planned_from(session: &SessionRecord) -> PlannedRefresh {
    PlannedRefresh {
        kind: session.kind.clone(),
        head_sha: session.head_sha.clone(),
    }
}

/// Decides, for one tick, which sessions need `SessionService::refresh_planned`
/// called and with what `new_head`/`new_base_ref`. Pure and network/git-free,
/// so it's unit-testable on its own.
///
/// - `LocalBranch` sessions always get an action with `new_head: None` and
///   `new_base_ref: None`: `refresh` resolves the branch tip and compares it
///   itself, and that check is cheap (no network, just `git rev-parse`), so
///   there's nothing to gain by duplicating the comparison here. A local
///   branch's base ref is also never auto-detected/followed (only PR
///   sessions have one to learn from GitHub).
/// - `PullRequest` sessions only get an action when `pr_heads` has an entry
///   for `(repo_id, number)` *and* either its head differs from the
///   session's current `head_sha`, or [`crate::follow_base`] says the base
///   should be followed (which also gates it on the session's stored
///   `base_ref` already being `origin/`-prefixed — see that function's
///   doc). A PR with no entry (its GitHub API call failed this tick, its
///   repo couldn't be loaded, or no token was available at all) or with
///   both unchanged/not-followed is skipped entirely — calling
///   `refresh_planned` for it would just repeat the same checks already made
///   here. When an action does fire, `new_head` is always `Some` (the
///   GitHub-reported head, whether or not it actually moved) and
///   `new_base_ref` is whatever `follow_base` returned (`refresh_planned`'s
///   contract: `None` means "unchanged, don't touch the stored base_ref").
fn plan_tick(
    sessions: &[SessionRecord],
    pr_heads: &HashMap<(RepoId, u64), github::PullRequest>,
) -> Vec<Action> {
    let mut actions = Vec::new();
    for session in sessions {
        match &session.kind {
            SessionKind::LocalBranch { .. } => actions.push(Action {
                session_id: session.id,
                new_head: None,
                new_base_ref: None,
                planned: planned_from(session),
            }),
            SessionKind::PullRequest { number } => {
                let Some(pr) = pr_heads.get(&(session.repo_id, *number)) else {
                    continue;
                };
                let head_changed = pr.head_sha != session.head_sha;
                let new_base_ref = crate::follow_base(&session.base_ref, &pr.origin_base_ref());
                if head_changed || new_base_ref.is_some() {
                    actions.push(Action {
                        session_id: session.id,
                        new_head: Some(pr.head_sha.clone()),
                        new_base_ref,
                        planned: planned_from(session),
                    });
                }
            }
        }
    }
    actions
}

/// The PR sessions on one base branch of one repository, for the base-tip
/// check ([`plan_base_tip_checks`]).
#[derive(Debug, PartialEq, Eq)]
struct BaseGroup {
    repo_id: RepoId,
    /// `origin/<branch>`, as stored on the sessions.
    base_ref: String,
    /// The sessions to compute the merge-base of again, each with the row
    /// values the check was planned from.
    sessions: Vec<(SessionId, PlannedRefresh)>,
}

/// Groups the sessions that need their base's tip looked at this tick by
/// (repository, `base_ref`) (docs/design.md §1 "base の tip の追従"). Pure
/// and network/git-free, like [`plan_tick`].
///
/// A session is in a group when it is a `PullRequest` one whose `base_ref` is
/// an `origin/` one, GitHub's PR read of this tick is at hand and not merged,
/// the PR's base is still the stored `base_ref` (a retarget in progress is
/// the head action's business: it already fetches the new base), and
/// `refresh_planned` was not called for it this tick (`head_refreshed`: that
/// refresh fetched the base itself). A session whose head was held back (a
/// pending line comment) or whose review state could not be read is in a
/// group: a base-only change never holds. `LocalBranch` sessions are never in
/// one.
fn plan_base_tip_checks(
    sessions: &[SessionRecord],
    pr_heads: &HashMap<(RepoId, u64), github::PullRequest>,
    head_refreshed: &HashSet<SessionId>,
) -> Vec<BaseGroup> {
    let mut groups: Vec<BaseGroup> = Vec::new();
    for session in sessions {
        let SessionKind::PullRequest { number } = session.kind else {
            continue;
        };
        if head_refreshed.contains(&session.id) || !session.base_ref.starts_with("origin/") {
            continue;
        }
        let Some(pr) = pr_heads.get(&(session.repo_id, number)) else {
            continue;
        };
        if pr.merged || pr.origin_base_ref() != session.base_ref {
            continue;
        }
        let entry = (session.id, planned_from(session));
        match groups
            .iter_mut()
            .find(|g| g.repo_id == session.repo_id && g.base_ref == session.base_ref)
        {
            Some(group) => group.sessions.push(entry),
            None => groups.push(BaseGroup {
                repo_id: session.repo_id,
                base_ref: session.base_ref.clone(),
                sessions: vec![entry],
            }),
        }
    }
    groups
}

/// What the poller remembers of the base-tip check across ticks: for each
/// session, the `base_ref` and the GitHub tip its merge-base was last computed
/// at (docs/design.md §1 "base の tip の追従"). Memory only: after a restart
/// every session is checked once.
type BaseTipSeen = HashMap<SessionId, (String, Sha)>;

/// The sessions of `group` whose merge-base was not yet computed against
/// `github_tip` (not in `seen` with this `base_ref` and tip). The local
/// `origin/<base>` also moves by a push from the same clone, another session's
/// fetch or the user's `git fetch`, none of which compute the merge-base
/// again, so equality with the local ref says nothing about a session. Pure.
fn sessions_to_recompute<'a>(
    group: &'a BaseGroup,
    github_tip: &Sha,
    seen: &BaseTipSeen,
) -> Vec<&'a (SessionId, PlannedRefresh)> {
    group
        .sessions
        .iter()
        .filter(|(id, _)| {
            seen.get(id)
                .is_none_or(|(base, tip)| *base != group.base_ref || tip != github_tip)
        })
        .collect()
}

/// Logs a failure of the base-tip check: one `warn!`, then `debug!` until a
/// whole check goes without one (like `token_warned`). `failed` notes that
/// this check had one.
fn log_base_tip_failure(
    warned: &mut bool,
    failed: &mut bool,
    error: &dyn std::fmt::Display,
    base_ref: &str,
    what: &str,
) {
    *failed = true;
    if *warned {
        tracing::debug!(%error, base_ref, "poller: {what}");
    } else {
        tracing::warn!(
            %error,
            base_ref,
            "poller: {what} (repeated failures are logged at debug level until the check succeeds)"
        );
        *warned = true;
    }
}

/// The REST API base the poller talks to: the test override's, else GitHub's.
fn rest_base(state: &AppState) -> &str {
    match &state.github_api_override {
        Some(o) => &o.base_url,
        None => github::DEFAULT_API_BASE,
    }
}

fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// The `poll_error` text of a poll skipped because the REST allowance is
/// low or used up (docs/design.md §100): the resume time as local `HH:MM`,
/// rounded up to the minute so the time named is never before the resume.
fn rest_paused_message(until: i64, tz: &jiff::tz::TimeZone) -> String {
    let until = until.div_euclid(60) * 60 + if until.rem_euclid(60) == 0 { 0 } else { 60 };
    let at = jiff::Timestamp::from_second(until)
        .map(|t| t.to_zoned(tz.clone()).strftime("%H:%M").to_string())
        .unwrap_or_else(|_| "the reset".to_string());
    format!("GitHub REST API rate limit is low or exceeded; polling is paused until {at}")
}

/// Asks whether the poller's REST calls are paused right now (docs/design.md
/// §100: the REST allowance recorded by core is below
/// [`github::REST_PAUSE_BELOW`] and not yet reset, or a refusal's wait is not
/// over). Returns the `poll_error` text.
/// Logs the start of a pause once at `warn!` (`warned`), the rest at `debug!`;
/// a check that finds no pause re-arms the warning.
fn rest_pause(state: &AppState, warned: &mut bool, skipped: &str) -> Option<String> {
    let Some(until) = github::rest_paused_until(rest_base(state), now_unix()) else {
        *warned = false;
        return None;
    };
    let message = rest_paused_message(until, &jiff::tz::TimeZone::system());
    if *warned {
        tracing::debug!(skipped, "poller: {message}");
    } else {
        tracing::warn!(
            skipped,
            "poller: {message} (logged at debug level until it resumes)"
        );
        *warned = true;
    }
    Some(message)
}

/// The base-tip check of one tick (docs/design.md §1 "base の tip の追従"): for
/// each group, reads the local `origin/<base>` (no network, so a group whose
/// clone is gone costs no API call) and the base's tip on GitHub. The
/// merge-base of each session not yet computed against that tip
/// ([`sessions_to_recompute`]) is computed again with
/// [`SessionService::refresh_base_tip`]; when the local ref differs from
/// GitHub's tip the base is fetched once for the group first. A session is
/// remembered in `seen` only when the refresh succeeded and the local ref then
/// equalled GitHub's tip, so a failed fetch is tried again next tick. (When
/// `refresh_base_tip` did nothing because the row differed from the plan, the
/// check is remembered all the same: whatever got in between, a manual Refresh
/// say, fetches the base and computes the merge-base again itself.)
///
/// Every failure is only logged ([`log_base_tip_failure`]), never a session's
/// `poll_error`: the PR itself was read fine, and the base's tip is looked at
/// again next tick. A branch that is gone on GitHub (404) is left to the
/// retarget following. A changed merge-base is announced as `HeadUpdated`
/// (`old_head == new_head`) and goes into `published_ids`; it never holds.
#[allow(clippy::too_many_arguments)]
async fn follow_base_tips(
    state: &AppState,
    token: &str,
    groups: Vec<BaseGroup>,
    repo_cache: &mut HashMap<RepoId, RepoRecord>,
    published_ids: &mut HashSet<SessionId>,
    seen: &mut BaseTipSeen,
    warned: &mut bool,
    rest_pause_warned: &mut bool,
) {
    let mut failed = false;
    let mut checked_any = false;
    for group in groups {
        let Some(branch) = group.base_ref.strip_prefix("origin/") else {
            continue;
        };
        let Some(repo) = get_repo_cached(&state.service, repo_cache, group.repo_id).await else {
            continue; // Already logged by `get_repo_cached`.
        };
        let (repo_id, base_ref) = (group.repo_id, group.base_ref.clone());
        let local_tip = match blocking_core(&state.service, move |s| {
            s.local_base_tip(repo_id, &base_ref)
        })
        .await
        {
            Ok(tip) => tip,
            Err(e @ (serpiff_core::Error::NotFound(..) | serpiff_core::Error::CloneMissing(_))) => {
                tracing::debug!(error = %e, base_ref = %group.base_ref, "poller: base-tip check skipped, no clone");
                continue;
            }
            Err(e) => {
                log_base_tip_failure(
                    warned,
                    &mut failed,
                    &e,
                    &group.base_ref,
                    "failed to read the local base tip",
                );
                continue;
            }
        };
        // Paused (docs/design.md §100): skip the group without touching
        // `seen`, so the check is made again once REST resumes. Never a
        // `poll_error`, like the other failures of this check.
        if rest_pause(state, rest_pause_warned, "base-tip check").is_some() {
            continue;
        }
        let github_tip = match &state.github_api_override {
            Some(o) => {
                github::get_branch_tip_at(&o.base_url, token, &repo.owner, &repo.name, branch).await
            }
            None => github::get_branch_tip(token, &repo.owner, &repo.name, branch).await,
        };
        let github_tip = match github_tip {
            Ok(Some(tip)) => tip,
            Ok(None) => {
                tracing::debug!(
                    base_ref = %group.base_ref,
                    "poller: base branch not found on GitHub; leaving it to the retarget following"
                );
                continue;
            }
            Err(e) => {
                log_base_tip_failure(
                    warned,
                    &mut failed,
                    &e,
                    &group.base_ref,
                    "failed to read the base branch's tip",
                );
                continue;
            }
        };
        checked_any = true;
        let pending = sessions_to_recompute(&group, &github_tip, seen);
        if pending.is_empty() {
            continue;
        }
        let mut local_matches = local_tip.as_ref() == Some(&github_tip);
        if !local_matches {
            let (repo_id, base_ref, quiet) = (group.repo_id, group.base_ref.clone(), *warned);
            match blocking_core(&state.service, move |s| {
                s.fetch_base(repo_id, &base_ref, quiet)
            })
            .await
            {
                Ok(true) => {}
                Ok(false) => {
                    // Core logged the failure itself (a `warn!` unless `quiet`):
                    // that was this outage's one warning, so the next ticks
                    // call `fetch_base` quiet.
                    failed = true;
                    *warned = true;
                    tracing::debug!(
                        base_ref = %group.base_ref,
                        "poller: fetching the moved base did not succeed; computing from what is local"
                    );
                }
                Err(e) => log_base_tip_failure(
                    warned,
                    &mut failed,
                    &e,
                    &group.base_ref,
                    "failed to fetch the moved base",
                ),
            }
            // What is local now decides whether the sessions count as checked.
            let (repo_id, base_ref) = (group.repo_id, group.base_ref.clone());
            local_matches = matches!(
                blocking_core(&state.service, move |s| s.local_base_tip(repo_id, &base_ref)).await,
                Ok(Some(ref tip)) if *tip == github_tip
            );
            if !local_matches {
                // A `--single-branch` clone that does not track this base, or
                // the base moved again since the tip was read.
                tracing::debug!(
                    base_ref = %group.base_ref,
                    "poller: the local base is not at GitHub's tip after the fetch; not remembering the check"
                );
            }
        }
        for (session_id, planned) in pending.into_iter().cloned() {
            match blocking_core(&state.service, move |s| {
                s.refresh_base_tip(session_id, planned)
            })
            .await
            {
                Ok(outcome) => {
                    if local_matches {
                        seen.insert(session_id, (group.base_ref.clone(), github_tip.clone()));
                    }
                    if matches!(outcome, RefreshOutcome::Updated { .. }) {
                        published_ids.insert(session_id);
                    }
                    publish_refresh(state, session_id, &outcome).await;
                }
                Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
                    error = %e,
                    session_id = session_id.0,
                    "poller: base-tip refresh skipped, session no longer exists"
                ),
                Err(e @ serpiff_core::Error::CloneMissing(_)) => tracing::debug!(
                    error = %e,
                    session_id = session_id.0,
                    "poller: base-tip refresh skipped, local clone not found"
                ),
                Err(e) => log_base_tip_failure(
                    warned,
                    &mut failed,
                    &e,
                    &group.base_ref,
                    "base-tip refresh failed",
                ),
            }
        }
    }
    if checked_any && !failed {
        *warned = false;
    }
}

/// Whether the poller should hold a `PullRequest` session's `head_sha` back
/// rather than refreshing it to a newly observed head: `head_changed` AND
/// the reviewer has a nonempty pending review on GitHub
/// (`github::PendingReview::comment_count`, `0` if there is no pending
/// review at all) — docs/design.md §16 "行コメント": a nonzero count means
/// refreshing would risk repositioning (or dropping) the diff a pending
/// line comment is anchored to.
///
/// **Never holds when only the base moved** (`head_changed: false` — the
/// action fired solely because [`crate::follow_base`] found a retarget, see
/// `plan_tick`'s own doc): a base retarget doesn't move any head-side line
/// a comment could be anchored to, and the refresh's own `head_updated`
/// broadcast makes the web re-read comments anyway, so there's nothing to
/// protect by holding. This also keeps `remote_head` from ever equaling
/// `head_sha` while genuinely held — [`plan_stale_hold_cleanup`] relies on
/// exactly that distinction ("held" vs. "caught up").
fn should_hold(head_changed: bool, pending_comment_count: u32) -> bool {
    head_changed && pending_comment_count > 0
}

/// Decides which `PullRequest` sessions' stale `remote_head` the poller's
/// cleanup pass should clear this tick: GitHub's current head already
/// matches the session's own tracked `head_sha` (the PR moved back, or a
/// previous tick's hold already got resolved some other way), `remote_head`
/// is still `Some`, and `plan_tick` did NOT already produce an `Action` for
/// this session this tick (docs/design.md §16 "行コメント"). A session WITH
/// an action doesn't need this: whatever the actions loop in [`run_tick`]
/// does for it (hold again, or refresh) already leaves `remote_head` in the
/// right state on its own.
///
/// Pure and network/git-free, so it's unit-testable the same way as
/// [`plan_tick`]. `LocalBranch` sessions never appear in the result
/// (`remote_head` is meaningless for one).
fn plan_stale_hold_cleanup(
    sessions: &[SessionRecord],
    pr_heads: &HashMap<(RepoId, u64), github::PullRequest>,
    action_ids: &HashSet<SessionId>,
) -> Vec<SessionId> {
    let mut ids = Vec::new();
    for session in sessions {
        let SessionKind::PullRequest { number } = session.kind else {
            continue;
        };
        if action_ids.contains(&session.id) || session.remote_head.is_none() {
            continue;
        }
        let Some(pr) = pr_heads.get(&(session.repo_id, number)) else {
            continue;
        };
        if pr.head_sha != session.head_sha {
            continue;
        }
        ids.push(session.id);
    }
    ids
}

/// Runs one poll cycle: lists sessions, resolves GitHub PR heads (skipping
/// PR sessions entirely if a token can't be obtained), plans which sessions
/// need refreshing and clears any stale `remote_head` hold
/// ([`plan_stale_hold_cleanup`], docs/design.md §16 "行コメント"), refreshes
/// each planned session — holding instead of refreshing a `PullRequest`
/// session with a nonempty pending review, publishing `Event::HeadUpdated`/
/// `Event::SessionUpdated` for whichever actually changed something — and
/// only THEN, last, reconciles each PR session's stored `title` against
/// GitHub's current one (publishing its own `Event::SessionUpdated` for a
/// title-only change, skipped for a session the refresh step already
/// published something for — see `published_ids`'s own doc on why this
/// runs after, not before). Every failure (listing sessions, obtaining a
/// token, fetching one PR, refreshing one session) is logged and does not
/// stop the rest of the tick or the poller loop. A
/// `serpiff_core::Error::NotFound` while refreshing or loading a repo (it
/// was deleted between listing it and acting on it — an expected race
/// under concurrent API use, not a failure) is logged at `debug!` rather
/// than `warn!`; every log site here uses `%e` (`Display`), not `Debug`.
///
/// Also records, per session, whether this tick's poll of it failed in a way
/// that stops its head from being followed (`sessions.poll_error`, Issue #48,
/// docs/design.md §1 "巡回の失敗の通知"): a missing token or a failed
/// `get_pull_request` / review-state check / `refresh_planned` for a
/// `PullRequest` session, a failed `refresh_planned` for a `LocalBranch`
/// one (a `NotFound` or `CloneMissing` is not one). Once the refresh and
/// title steps are done, every session listed at the start gets its new
/// value (`None` if nothing failed) via [`crate::record_poll_error`], which
/// writes and broadcasts only on a change; the extra failures it covers are
/// still logged exactly as before. A failure to list sessions writes nothing.
///
/// After the poll-error record and `Polled` (so the GitHub wait cannot delay
/// them) the tick announces a changed `pr_state` (`SessionUpdated`, unless
/// something else already did), then looks for branch sessions' PRs, and last
/// reads the Checks mark of every open PR session's current `head_sha` and of
/// every branch session's open / draft PR head (including the PRs found in this
/// very tick), and the conflict mark (Issue #1202, docs/design.md §59) of every
/// Develop session's open / draft PR, in one batched GraphQL
/// ([`read_checks_marks`], Issue #1152). A Checks or conflict change always
/// emits its own `SessionUpdated` (once per session), even if another event
/// was sent for the session in this tick: the events sent earlier predate the
/// write. `checks_warned` is the `token_warned` of that read's failures.
///
/// `token_warned` carries whether a GitHub token failure was already
/// `warn!`-logged this "outage" across ticks (see [`run_poller`]); a
/// successful token fetch resets it.
async fn run_tick(
    state: &AppState,
    token_source: TokenSource,
    token_warned: &mut bool,
    checks_warned: &mut bool,
    base_tip_seen: &mut BaseTipSeen,
    base_tip_warned: &mut bool,
    rest_pause_warned: &mut bool,
) {
    let sessions = match blocking_core(&state.service, |s| s.list_sessions()).await {
        Ok(sessions) => sessions,
        Err(e) => {
            tracing::warn!(error = %e, "poller: failed to list sessions; skipping this tick");
            return;
        }
    };
    // A merged pull request never changes again, so its session is left
    // alone (docs/design.md §16 "状態の保存"); a closed one can be reopened or
    // pushed to, so it stays.
    let sessions: Vec<SessionRecord> = sessions
        .into_iter()
        .filter(SessionRecord::is_polled)
        .collect();
    if sessions.is_empty() {
        return;
    }

    // Why each session's poll failed this tick (docs/design.md §1 "巡回の
    // 失敗の通知"); a session absent from the map gets its `poll_error`
    // cleared. `pr_fetch_errors` remembers a failed `get_pull_request` per
    // (repo, number), since one fetch serves every session tracking that PR.
    let mut poll_errors: HashMap<SessionId, String> = HashMap::new();
    let mut pr_fetch_errors: HashMap<(RepoId, u64), String> = HashMap::new();
    // PRs (repo, number) whose repo row could not be loaded, so this tick
    // could not tell whether their sessions' polls succeeded. Those sessions
    // keep their stored `poll_error` (see the write at the end): there is no
    // error text to record, and the load can also fail because the repo was
    // just deleted.
    let mut undecided_prs: HashSet<(RepoId, u64)> = HashSet::new();

    // Every session needs a token (`sessions` is not empty here): a
    // `PullRequest` one for its head, a `LocalBranch` one to look for its
    // branch's PR (docs/design.md §1 "ブランチセッションの PR への昇格").
    let token = match match &state.github_api_override {
        Some(o) => Ok(o.token.clone()),
        None => github::token(token_source).await,
    } {
        Ok(t) => {
            *token_warned = false;
            Some(t)
        }
        Err(e) => {
            for session in &sessions {
                if matches!(session.kind, SessionKind::PullRequest { .. }) {
                    poll_errors.insert(session.id, e.to_string());
                }
            }
            if *token_warned {
                tracing::debug!(
                    error = %e,
                    "poller: still failed to obtain a GitHub token this tick; \
                     PR sessions and branch PR detection are skipped, local-branch head following is unaffected"
                );
            } else {
                tracing::warn!(
                    error = %e,
                    "poller: failed to obtain a GitHub token this tick; \
                     PR sessions and branch PR detection are skipped, local-branch head following is unaffected \
                     (repeated failures are logged at debug level until one succeeds)"
                );
                *token_warned = true;
            }
            None
        }
    };

    let mut repo_cache: HashMap<RepoId, RepoRecord> = HashMap::new();
    let mut pr_heads: HashMap<(RepoId, u64), github::PullRequest> = HashMap::new();

    if let Some(token) = &token {
        for session in &sessions {
            let SessionKind::PullRequest { number } = session.kind else {
                continue;
            };
            let key = (session.repo_id, number);
            if pr_heads.contains_key(&key)
                || pr_fetch_errors.contains_key(&key)
                || undecided_prs.contains(&key)
            {
                continue; // Already handled for another session tracking the same PR.
            }
            let Some(repo) =
                get_repo_cached(&state.service, &mut repo_cache, session.repo_id).await
            else {
                undecided_prs.insert(key);
                continue; // Already logged by `get_repo_cached`.
            };
            // Paused (docs/design.md §100): no call; the pause is this PR's
            // error, so its sessions' `poll_error` says why nothing moved.
            // Checked right before each call, so a pause that starts in the
            // middle of the loop stops the PRs after it.
            if let Some(message) = rest_pause(state, rest_pause_warned, "pull request fetch") {
                pr_fetch_errors.insert(key, message);
                continue;
            }
            let fetched = match &state.github_api_override {
                Some(o) => {
                    github::get_pull_request_at(&o.base_url, token, &repo.owner, &repo.name, number)
                        .await
                }
                None => github::get_pull_request(token, &repo.owner, &repo.name, number).await,
            };
            match fetched {
                Ok(pr) => {
                    pr_heads.insert(key, pr);
                }
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        owner = %repo.owner,
                        name = %repo.name,
                        number,
                        "poller: failed to fetch pull request"
                    );
                    pr_fetch_errors.insert(key, e.to_string());
                }
            }
        }
        for session in &sessions {
            if let SessionKind::PullRequest { number } = session.kind
                && let Some(error) = pr_fetch_errors.get(&(session.repo_id, number))
            {
                poll_errors.insert(session.id, error.clone());
            }
        }
    }

    // Issue #433 / #1167: the pull request's open/closed/merged state and whether it is a draft, from the same
    // REST read as the head and the title. Written BEFORE the actions loop so
    // that whatever event that loop sends afterwards already carries it (a
    // merged session is never polled again, so a missed state would stay
    // missed). Compared-and-set against the value read at the start of the
    // tick: a route that wrote `merged` meanwhile is not overwritten.
    let mut pr_state_changed: Vec<SessionId> = Vec::new();
    for session in &sessions {
        let SessionKind::PullRequest { number } = session.kind else {
            continue;
        };
        let Some(pr) = pr_heads.get(&(session.repo_id, number)) else {
            continue;
        };
        let new_state = pr.pr_state();
        if !pr_state_differs(session, new_state, pr.draft) {
            continue;
        }
        if crate::store_pr_state_if(
            state,
            session.id,
            session.pr_state,
            session.pr_draft,
            new_state,
            pr.draft,
        )
        .await
        {
            pr_state_changed.push(session.id);
        }
    }

    let actions = plan_tick(&sessions, &pr_heads);
    // Used by `plan_stale_hold_cleanup` just below (a session with an
    // action this tick resolves its own `remote_head`, so the cleanup pass
    // must not also touch it) and by the actions loop (to look up a
    // `PullRequest` action's own session kind/number/tracked head for the
    // line-comment hold check).
    let action_ids: HashSet<SessionId> = actions.iter().map(|a| a.session_id).collect();
    let session_by_id: HashMap<SessionId, &SessionRecord> =
        sessions.iter().map(|s| (s.id, s)).collect();

    for session_id in plan_stale_hold_cleanup(&sessions, &pr_heads, &action_ids) {
        match blocking_core(&state.service, move |s| {
            s.store().set_remote_head(session_id, None)
        })
        .await
        {
            Ok(true) => {
                tracing::debug!(
                    session_id = session_id.0,
                    "poller: cleared a stale remote_head (GitHub's head matches ours again)"
                );
                let _ = state.events.send(Event::SessionUpdated { session_id });
            }
            Ok(false) => {}
            Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
                error = %e,
                session_id = session_id.0,
                "poller: remote_head cleanup skipped, session no longer exists"
            ),
            Err(e) => tracing::warn!(
                error = %e,
                session_id = session_id.0,
                "poller: failed to clear a stale remote_head"
            ),
        }
    }

    // Sessions the actions loop below actually broadcasts something for
    // this tick — a `HeadUpdated`/`SessionUpdated` via `publish_refresh`'s
    // `Updated`/held-`Unchanged` cases, or the hold's own `SessionUpdated`.
    // The title-reconcile loop runs AFTER the actions loop (so this set is
    // complete by the time it's checked) and skips its own `SessionUpdated`
    // for any session already in it — the subscriber refetches `SessionInfo`
    // either way. A session WITH an action that ends up broadcasting
    // NOTHING (e.g. the hold's `set_remote_head` returned `Ok(false)` —
    // re-observing the same already-held head, nothing new to say) is NOT
    // in this set, so a title change for it still gets its own broadcast.
    let mut published_ids: HashSet<SessionId> = HashSet::new();
    // Sessions `refresh_planned` is called for this tick: they fetched their
    // base themselves, so the base-tip check leaves them out (a held or failed
    // one is not here: a base-only change never holds).
    let mut head_refreshed: HashSet<SessionId> = HashSet::new();

    for action in actions {
        let session_id = action.session_id;
        let new_head = action.new_head;
        let new_base_ref = action.new_base_ref;
        let planned = action.planned;

        // Line-comment hold (docs/design.md §16 "行コメント"), only for a
        // `PullRequest` action whose head actually moved (never a
        // base-only retarget — see `should_hold`'s own doc on why).
        // `new_head` is always `Some` for a `PullRequest` action (see
        // `plan_tick`'s own doc), never for a `LocalBranch` one, which has
        // nothing to hold.
        if let Some(new_head_sha) = &new_head
            && let Some(session) = session_by_id.get(&session_id)
            && let SessionKind::PullRequest { number } = session.kind
            && *new_head_sha != session.head_sha
        {
            // `token` is guaranteed `Some` here: an `Action` for a
            // `PullRequest` session only exists because `pr_heads` had an
            // entry for it, and `pr_heads` is only ever populated inside
            // the `if let Some(token) = &token` block further up — but
            // logged-and-skipped rather than `expect`ed, like every other
            // failure in this function, in case that invariant is ever
            // violated some other way.
            let Some(review_token) = token.as_deref() else {
                tracing::warn!(
                    session_id = session_id.0,
                    "poller: no GitHub token available for a PullRequest action; skipping this session's refresh this tick"
                );
                continue;
            };
            let Some(repo) =
                get_repo_cached(&state.service, &mut repo_cache, session.repo_id).await
            else {
                // Same as the PR fetch loop above: the repo row could not be
                // loaded, so keep this session's stored `poll_error`.
                undecided_prs.insert((session.repo_id, number));
                continue; // Already logged by `get_repo_cached`.
            };
            let review = match &state.github_api_override {
                Some(o) => {
                    github::pull_request_review_state_at(
                        &o.graphql_url,
                        review_token,
                        &repo.owner,
                        &repo.name,
                        number,
                    )
                    .await
                }
                None => {
                    github::pull_request_review_state(review_token, &repo.owner, &repo.name, number)
                        .await
                }
            };
            match review {
                Ok(review) => {
                    let pending_count = review.pending.map(|p| p.comment_count).unwrap_or(0);
                    if should_hold(true, pending_count) {
                        let held_head = new_head_sha.clone();
                        let outcome = blocking_core(&state.service, move |s| {
                            s.store().set_remote_head(session_id, Some(&held_head))
                        })
                        .await;
                        match outcome {
                            Ok(true) => {
                                tracing::debug!(
                                    session_id = session_id.0,
                                    pending_count,
                                    "poller: holding refresh — pending line comments exist"
                                );
                                let _ = state.events.send(Event::SessionUpdated { session_id });
                                published_ids.insert(session_id);
                            }
                            Ok(false) => {}
                            Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
                                error = %e,
                                session_id = session_id.0,
                                "poller: remote_head hold skipped, session no longer exists"
                            ),
                            Err(e) => tracing::warn!(
                                error = %e,
                                session_id = session_id.0,
                                "poller: failed to record a held remote_head"
                            ),
                        }
                        continue; // Skip `refresh_planned` below entirely.
                    }
                }
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        session_id = session_id.0,
                        "poller: failed to check pending line comments; skipping this session's refresh this tick"
                    );
                    poll_errors.insert(session_id, e.to_string());
                    continue;
                }
            }
        }

        head_refreshed.insert(session_id);
        let outcome = blocking_core(&state.service, move |s| {
            s.refresh_planned(session_id, new_head, new_base_ref, planned)
        })
        .await;
        match outcome {
            Ok(outcome) => {
                // Mirrors exactly which outcomes make `publish_refresh`
                // actually broadcast something (see its own doc).
                match &outcome {
                    RefreshOutcome::Updated { .. } => {
                        published_ids.insert(session_id);
                    }
                    RefreshOutcome::Unchanged {
                        remote_head_cleared,
                        worktree_changed,
                        ..
                    } => {
                        if *remote_head_cleared || *worktree_changed {
                            published_ids.insert(session_id);
                        }
                    }
                }
                publish_refresh(state, session_id, &outcome).await;
            }
            // The session was deleted between `list_sessions` above and
            // this call — an expected race under concurrent API use, not a
            // failure worth a `warn!`.
            Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
                error = %e,
                session_id = session_id.0,
                "poller: refresh skipped, session no longer exists"
            ),
            // A moved / deleted clone (docs/design.md §1 "clone が見つからない
            // とき"): a Local branch session would warn on every tick.
            Err(e @ serpiff_core::Error::CloneMissing(_)) => tracing::debug!(
                error = %e,
                session_id = session_id.0,
                "poller: refresh skipped, local clone not found"
            ),
            Err(e) => {
                tracing::warn!(
                    error = %e,
                    session_id = session_id.0,
                    "poller: refresh failed"
                );
                poll_errors.insert(session_id, e.to_string());
            }
        }
    }

    // The base branches' tips (docs/design.md §1 "base の tip の追従"): after
    // the head refreshes, so a session that just refreshed (and fetched its
    // base) is left out, and before the title step so `published_ids` is
    // complete.
    // A refresh by head may have moved the base ref without a record of it.
    base_tip_seen.retain(|id, _| session_by_id.contains_key(id) && !head_refreshed.contains(id));
    if let Some(token) = &token {
        let groups = plan_base_tip_checks(&sessions, &pr_heads, &head_refreshed);
        follow_base_tips(
            state,
            token,
            groups,
            &mut repo_cache,
            &mut published_ids,
            base_tip_seen,
            base_tip_warned,
            rest_pause_warned,
        )
        .await;
    }

    for session in &sessions {
        let SessionKind::PullRequest { number } = session.kind else {
            continue;
        };
        let Some(pr) = pr_heads.get(&(session.repo_id, number)) else {
            continue;
        };
        let (title_differs, head_label_differs) = pr_metadata_differs(session, pr);
        if !title_differs && !head_label_differs {
            continue;
        }
        let session_id = session.id;
        let mut changed = false;
        if title_differs {
            let new_title = pr.title.clone();
            match blocking_core(&state.service, move |s| {
                s.set_title(session_id, Some(&new_title))
            })
            .await
            {
                Ok(c) => changed |= c,
                // Same expected race as elsewhere in this function: the
                // session was deleted between `list_sessions` and this call.
                Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
                    error = %e,
                    session_id = session_id.0,
                    "poller: title update skipped, session no longer exists"
                ),
                Err(e) => tracing::warn!(
                    error = %e,
                    session_id = session_id.0,
                    "poller: failed to update session title"
                ),
            }
        }
        if head_label_differs {
            let new_head_label = pr.head_label.clone();
            match blocking_core(&state.service, move |s| {
                s.set_head_label(session_id, Some(&new_head_label))
            })
            .await
            {
                Ok(c) => changed |= c,
                Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
                    error = %e,
                    session_id = session_id.0,
                    "poller: head label update skipped, session no longer exists"
                ),
                Err(e) => tracing::warn!(
                    error = %e,
                    session_id = session_id.0,
                    "poller: failed to update session head label"
                ),
            }
        }
        if changed && published_ids.insert(session_id) {
            let _ = state.events.send(Event::SessionUpdated { session_id });
        }
    }

    // Issue #48: record this tick's outcome for every session listed above.
    // Skips the call when it would store what the session already holds
    // (the usual case), so a quiet tick writes nothing.
    // A race with a manual refresh (which writes `poll_error` too) can leave
    // a value up to one interval stale: it is compared against the value read
    // at the start of the tick, and the next tick settles it.
    let mut polled_ids: Vec<SessionId> = Vec::new();
    for session in &sessions {
        if let SessionKind::PullRequest { number } = session.kind
            && undecided_prs.contains(&(session.repo_id, number))
        {
            continue; // Could not be judged this tick: keep the stored value.
        }
        let new_error = poll_errors.remove(&session.id);
        // Finished without a failure: the same condition that clears
        // `poll_error` (docs/design.md §38 "同期した時刻").
        if new_error.is_none() {
            polled_ids.push(session.id);
        }
        if new_error != session.poll_error {
            // A route may have merged the PR during this tick: such a session
            // is never polled again, so an error written now would keep its
            // banner for good (docs/design.md §16 "状態の保存").
            if new_error.is_some() && is_merged_now(state, session.id).await {
                continue;
            }
            crate::record_poll_error(state, session.id, new_error).await;
        }
    }

    // One `Polled` for the whole tick. A session deleted meanwhile (the
    // refresh ended in `NotFound`, which is not an error above) is left out,
    // so its mark does not come back into the map.
    if !polled_ids.is_empty() {
        let candidates = polled_ids.clone();
        let alive = blocking_core(&state.service, move |s| {
            let mut alive = HashSet::new();
            for id in candidates {
                if s.store().get_session(id)?.is_some() {
                    alive.insert(id);
                }
            }
            Ok(alive)
        })
        .await
        .unwrap_or_else(|e| {
            tracing::warn!(error = %e, "poller: could not check which polled sessions still exist");
            HashSet::new()
        });
        polled_ids.retain(|id| alive.contains(id));
        crate::mark_polled(state, polled_ids);
    }

    // Issue #433: tell subscribers about a changed `pr_state` that no other
    // event of this tick announced (the write itself happened before the
    // actions loop, so any later `SessionUpdated`/`HeadUpdated` already
    // carries it). Before the Checks read below: a session that just became
    // merged / closed is no Checks target, so there is little to merge, and
    // the news must not wait for GitHub. A reopened PR whose Checks also
    // change gets a second event from the read, which is fine.
    for session_id in &pr_state_changed {
        if !published_ids.contains(session_id) {
            let _ = state.events.send(Event::SessionUpdated {
                session_id: *session_id,
            });
        }
    }

    // Issue #47: look for the PR of each branch session's branch, and
    // (Issue #1168) promote the session to it when docs/design.md §1 "自動の昇格"
    // allows. After the head following above, so a slow GitHub call here never
    // delays it. The promotion runs inside this serial loop, `git fetch`
    // included, so it also delays the sessions after it in this tick.
    if let Some(token) = &token {
        let mut default_branches: HashMap<RepoId, Option<String>> = HashMap::new();
        let mut clone_branches: HashMap<RepoId, Option<crate::promotion::CloneBranch>> =
            HashMap::new();
        for session in &sessions {
            if !matches!(session.kind, SessionKind::LocalBranch { .. }) {
                continue;
            }
            // Paused (docs/design.md §100): skip this session's detection,
            // with no `poll_error` (a detection failure never has one).
            if rest_pause(state, rest_pause_warned, "branch PR detection").is_some() {
                continue;
            }
            let Some(repo) =
                get_repo_cached(&state.service, &mut repo_cache, session.repo_id).await
            else {
                continue; // Already logged by `get_repo_cached`.
            };
            // One `git rev-parse` per repository per tick, not per session.
            let default_branch = match default_branches.get(&session.repo_id) {
                Some(name) => name.clone(),
                None => {
                    let name = crate::promotion::default_branch_of(&repo).await;
                    default_branches.insert(session.repo_id, name.clone());
                    name
                }
            };
            // Likewise the clone's checked-out branch (Issue #1512; reads `HEAD` only).
            let clone_branch = match clone_branches.get(&session.repo_id) {
                Some(c) => c.clone(),
                None => {
                    let c = crate::promotion::clone_branch_of(state, &repo).await;
                    clone_branches.insert(session.repo_id, c.clone());
                    c
                }
            };
            crate::promotion::detect_and_promote(
                state,
                token,
                &repo,
                session,
                default_branch.as_deref(),
                clone_branch.as_ref(),
            )
            .await;
        }
    }

    // Issue #1152: the Checks mark of the session list, read for every open
    // pull request session's (fresh) `head_sha` and every branch session's
    // PR head (just detected above) in one batched GraphQL, after the heads
    // were followed and the tick's outcome and `Polled` were recorded (the
    // GitHub wait must not delay those). Issue #1202: the same query reads
    // the conflict state of each Develop session's open / draft PR. A failed
    // read leaves the old value; a changed one is announced (once per session,
    // even if an event for it was sent earlier in the tick).
    if let Some(token) = &token {
        read_checks_marks(state, token, &sessions, &mut repo_cache, checks_warned).await;
    }
}

/// Reads and stores the Checks state (`sessions.checks_state`, docs/design.md
/// §29 "セッション一覧の印" and "Develop の一覧") and the conflict state
/// (`sessions.conflict_state`, §59 "コンフリクトの印") in one batched GraphQL.
/// Checks: every session in `sessions` that [`SessionRecord::checks_mark_sha`]
/// names a commit for (an open `pull_request` session's `head_sha` or a
/// `local_branch` session's open / draft PR head, only a Develop one:
/// `develop = true`). Conflicts: every one that
/// [`SessionRecord::conflict_mark_pull`] names a PR for (Develop sessions
/// only); a session may have either or both. Sessions are re-read from the
/// store, since the head or the PR may have moved this tick. A result that
/// could not be read (or `UNKNOWN`) writes nothing. Writes only a changed
/// value and, for a change, broadcasts `SessionUpdated` once per session even
/// if an event was sent for another reason earlier in the tick (those predate
/// the write and do not carry it).
async fn read_checks_marks(
    state: &AppState,
    token: &str,
    sessions: &[SessionRecord],
    repo_cache: &mut HashMap<RepoId, RepoRecord>,
    checks_warned: &mut bool,
) {
    let ids: Vec<SessionId> = sessions.iter().map(|s| s.id).collect();
    if ids.is_empty() {
        return;
    }
    let fresh = match blocking_core(&state.service, move |s| {
        ids.iter()
            .map(|id| s.store().get_session(*id))
            .collect::<serpiff_core::Result<Vec<_>>>()
    })
    .await
    {
        Ok(fresh) => fresh,
        Err(e) => {
            tracing::warn!(error = %e, "poller: could not re-read sessions for the checks mark");
            return;
        }
    };
    // (session, whether it is a branch session, the commit whose Checks are
    // read, the pull request whose conflict state is read)
    let mut targets: Vec<(
        SessionId,
        bool,
        Option<checks::CommitToCheck>,
        Option<checks::PullToCheck>,
    )> = Vec::new();
    for session in fresh.into_iter().flatten() {
        // A branch session's mark is shown only in the Develop list (the Review
        // list shows none for `local_branch`), so only Develop's are read.
        if matches!(session.kind, SessionKind::LocalBranch { .. }) && !session.develop {
            continue;
        }
        // The conflict mark is for Develop sessions only (§59 "コンフリクトの印").
        let pull_number = session.conflict_mark_pull();
        let sha = session
            .checks_mark_sha()
            .and_then(|sha| sha.parse::<Sha>().ok());
        if sha.is_none() && pull_number.is_none() {
            continue;
        }
        let Some(repo) = get_repo_cached(&state.service, repo_cache, session.repo_id).await else {
            continue; // Already logged by `get_repo_cached`.
        };
        targets.push((
            session.id,
            matches!(session.kind, SessionKind::LocalBranch { .. }),
            sha.map(|sha| checks::CommitToCheck {
                owner: repo.owner.clone(),
                repo: repo.name.clone(),
                sha,
            }),
            pull_number.map(|number| checks::PullToCheck {
                owner: repo.owner.clone(),
                repo: repo.name.clone(),
                number,
            }),
        ));
    }
    if targets.is_empty() {
        return;
    }
    let commits: Vec<checks::CommitToCheck> = targets.iter().filter_map(|t| t.2.clone()).collect();
    let pulls: Vec<checks::PullToCheck> = targets.iter().filter_map(|t| t.3.clone()).collect();
    let read = crate::promotion::read_checks_and_conflicts(state, token, &commits, &pulls).await;
    match &read.failure {
        Some(failure) if !*checks_warned => {
            tracing::warn!(
                error = %failure,
                "poller: failed to read the checks marks \
                 (repeated failures are logged at debug level until one succeeds)"
            );
            *checks_warned = true;
        }
        Some(failure) => {
            tracing::debug!(error = %failure, "poller: still failing to read the checks marks");
        }
        None => *checks_warned = false,
    }
    let mut states = read.states.into_iter();
    let mut conflicts = read.conflicts.into_iter();
    for (session_id, is_branch, commit, pull) in targets {
        // Each read answers only the targets that asked, in order.
        let checks_write = match commit {
            Some(commit) => states
                .next()
                .flatten()
                .map(|state| (state, commit.sha.to_string())),
            None => None,
        };
        let conflict_write = match pull {
            Some(_) => conflicts
                .next()
                .flatten()
                .map(|(state, head)| (state, head.to_string())),
            None => None,
        };
        if checks_write.is_none() && conflict_write.is_none() {
            tracing::debug!(
                session_id = session_id.0,
                "poller: checks state and conflict state not read; keeping the stored ones"
            );
            continue;
        }
        match blocking_core(&state.service, move |s| {
            let mut changed = false;
            if let Some((checks_state, sha)) = &checks_write {
                changed |= if is_branch {
                    s.store()
                        .set_branch_checks_state(session_id, *checks_state, sha)?
                } else {
                    s.store().set_checks_state(session_id, *checks_state, sha)?
                };
            }
            if let Some((conflict_state, head)) = &conflict_write {
                changed |= s
                    .store()
                    .set_conflict_state(session_id, *conflict_state, head)?;
            }
            Ok(changed)
        })
        .await
        {
            Ok(true) => {
                let _ = state.events.send(Event::SessionUpdated { session_id });
            }
            Ok(false) => {}
            Err(e @ serpiff_core::Error::NotFound(..)) => tracing::debug!(
                error = %e,
                session_id = session_id.0,
                "poller: checks mark skipped, session no longer exists"
            ),
            Err(e) => tracing::warn!(
                error = %e,
                session_id = session_id.0,
                "poller: failed to store the checks mark"
            ),
        }
    }
}

/// Whether the PR state read from GitHub (`state` and `draft`) differs from
/// what `session` stores, i.e. whether the tick writes it (Issue #1167).
fn pr_state_differs(session: &SessionRecord, state: PrState, draft: bool) -> bool {
    session.pr_state != Some(state) || session.pr_draft != Some(draft)
}

/// Whether the stored `pr_state` of `id` is merged right now (not as read at
/// the start of the tick). A failed read counts as not merged.
async fn is_merged_now(state: &AppState, id: SessionId) -> bool {
    matches!(
        blocking_core(&state.service, move |s| s.store().get_session(id)).await,
        Ok(Some(record)) if record.pr_state == Some(PrState::Merged)
    )
}

/// Fetches a [`RepoRecord`] by id, memoizing it in `cache` for the rest of
/// the tick (multiple `PullRequest` sessions commonly share a repo). Logs
/// and returns `None` on any failure (not found, or a store error) rather
/// than propagating, since one bad repo lookup shouldn't stop the tick.
async fn get_repo_cached(
    service: &Arc<SessionService>,
    cache: &mut HashMap<RepoId, RepoRecord>,
    repo_id: RepoId,
) -> Option<RepoRecord> {
    if let Some(repo) = cache.get(&repo_id) {
        return Some(repo.clone());
    }
    match blocking_core(service, move |s| s.store().get_repo(repo_id)).await {
        Ok(Some(repo)) => {
            cache.insert(repo_id, repo.clone());
            Some(repo)
        }
        Ok(None) => {
            tracing::warn!(
                repo_id = repo_id.0,
                "poller: repo not found; skipping its PR sessions this tick"
            );
            None
        }
        // The repo row was deleted between `list_sessions` above and this
        // call — same expected race as the `refresh` call above.
        Err(e @ serpiff_core::Error::NotFound(..)) => {
            tracing::debug!(
                error = %e,
                repo_id = repo_id.0,
                "poller: repo no longer exists; skipping its PR sessions this tick"
            );
            None
        }
        Err(e) => {
            tracing::warn!(error = %e, repo_id = repo_id.0, "poller: failed to load repo");
            None
        }
    }
}

/// Whether the PR's title and head label (Issue #743; `owner:branch` for a fork) read from GitHub
/// differ from what the session stores: `(title, head_label)`. Each is written
/// only when it differs.
fn pr_metadata_differs(session: &SessionRecord, pr: &github::PullRequest) -> (bool, bool) {
    (
        session.title.as_deref() != Some(pr.title.as_str()),
        session.head_label.as_deref() != Some(pr.head_label.as_str()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_rest_pause_message_names_the_local_resume_time_rounded_up() {
        // 2026-12-09 15:04:30 UTC.
        let until = 1_796_828_670;
        assert_eq!(
            rest_paused_message(until, &jiff::tz::TimeZone::UTC),
            "GitHub REST API rate limit is low or exceeded; polling is paused until 15:05"
        );
        // Exactly on a minute stays.
        assert!(rest_paused_message(until - 30, &jiff::tz::TimeZone::UTC).ends_with("until 15:04"));
        let tokyo = jiff::tz::TimeZone::fixed(jiff::tz::offset(9));
        assert!(rest_paused_message(until, &tokyo).ends_with("until 00:05"));
    }

    use serpiff_core::store::WorktreeMode;
    use std::path::PathBuf;

    /// Builds a syntactically valid (but not necessarily reachable) sha,
    /// for tests that only need a distinct, stable value.
    fn sha(hex_prefix: &str) -> Sha {
        let full = format!("{hex_prefix:0<40}");
        full.parse().expect("valid test sha")
    }

    fn local_branch_session(id: i64, repo_id: i64, name: &str, head: &str) -> SessionRecord {
        SessionRecord {
            id: SessionId(id),
            repo_id: RepoId(repo_id),
            kind: SessionKind::LocalBranch {
                name: name.to_string(),
            },
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha(head),
            merge_base_sha: sha("dead"),
            worktree_path: PathBuf::from("/wt"),
            worktree_mode: WorktreeMode::Managed,
            created_at: "2024-01-01T00:00:00.000Z".to_string(),
            updated_at: "2024-01-01T00:00:00.000Z".to_string(),
            last_opened_at: "2024-01-01T00:00:00.000Z".to_string(),
            remote_head: None,
            review_state: None,
            lsp_trusted: false,
            poll_error: None,
            pr_state: None,
            pr_draft: None,
            head_label: None,
            setup: None,
            auto_requested_at: None,
            develop: false,
            branch_pr: None,
            develop_owns_branch: false,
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

    fn pr_session(id: i64, repo_id: i64, number: u64, head: &str) -> SessionRecord {
        SessionRecord {
            id: SessionId(id),
            repo_id: RepoId(repo_id),
            kind: SessionKind::PullRequest { number },
            title: None,
            base_ref: "origin/main".to_string(),
            head_sha: sha(head),
            merge_base_sha: sha("dead"),
            worktree_path: PathBuf::from("/wt"),
            worktree_mode: WorktreeMode::Managed,
            created_at: "2024-01-01T00:00:00.000Z".to_string(),
            updated_at: "2024-01-01T00:00:00.000Z".to_string(),
            last_opened_at: "2024-01-01T00:00:00.000Z".to_string(),
            remote_head: None,
            review_state: None,
            lsp_trusted: false,
            poll_error: None,
            pr_state: None,
            pr_draft: None,
            head_label: None,
            setup: None,
            auto_requested_at: None,
            develop: false,
            branch_pr: None,
            develop_owns_branch: false,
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

    /// A GitHub `PullRequest` with just the fields `plan_tick` reads
    /// populated (`number`/`title`/`head_label` are irrelevant to it).
    fn pr(number: u64, head: &str, base_ref: &str) -> github::PullRequest {
        github::PullRequest {
            number,
            title: String::new(),
            head_sha: sha(head),
            base_ref: base_ref.to_string(),
            head_ref: String::new(),
            head_label: String::new(),
            cross_repository: false,
            open: true,
            merged: false,
            draft: false,
        }
    }

    #[test]
    fn a_changed_head_label_or_title_is_written_and_an_unchanged_one_is_not() {
        let mut session = pr_session(1, 1, 7, "aaa");
        let mut github_pr = pr(7, "aaa", "main");
        github_pr.title = "T".to_string();
        github_pr.head_label = "feat/x".to_string();
        // A session never read from GitHub (an existing one before this
        // version, or one created with an explicit base) has neither.
        assert_eq!(pr_metadata_differs(&session, &github_pr), (true, true));
        session.title = Some("T".to_string());
        assert_eq!(pr_metadata_differs(&session, &github_pr), (false, true));
        session.head_label = Some("feat/x".to_string());
        assert_eq!(pr_metadata_differs(&session, &github_pr), (false, false));
        // The PR's branch was renamed on GitHub.
        github_pr.head_label = "feat/y".to_string();
        assert_eq!(pr_metadata_differs(&session, &github_pr), (false, true));
    }

    #[test]
    fn base_tip_checks_group_sessions_by_repo_and_base() {
        let mut other_base = pr_session(3, 1, 9, "ccc");
        other_base.base_ref = "origin/develop".to_string();
        let sessions = vec![
            pr_session(1, 1, 7, "aaa"),
            pr_session(2, 1, 8, "bbb"),
            other_base,
            pr_session(4, 2, 7, "ddd"),
        ];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 7), pr(7, "aaa", "main"));
        pr_heads.insert((RepoId(1), 8), pr(8, "bbb", "main"));
        pr_heads.insert((RepoId(1), 9), pr(9, "ccc", "develop"));
        pr_heads.insert((RepoId(2), 7), pr(7, "ddd", "main"));
        let groups = plan_base_tip_checks(&sessions, &pr_heads, &HashSet::new());
        let shape: Vec<(i64, &str, Vec<i64>)> = groups
            .iter()
            .map(|g| {
                (
                    g.repo_id.0,
                    g.base_ref.as_str(),
                    g.sessions.iter().map(|(id, _)| id.0).collect(),
                )
            })
            .collect();
        assert_eq!(
            shape,
            vec![
                (1, "origin/main", vec![1, 2]),
                (1, "origin/develop", vec![3]),
                (2, "origin/main", vec![4]),
            ]
        );
        assert_eq!(groups[0].sessions[0].1, planned_from(&sessions[0]));
    }

    #[test]
    fn base_tip_checks_skip_what_the_head_actions_or_the_retarget_cover() {
        let mut not_origin = pr_session(5, 1, 11, "eee");
        not_origin.base_ref = "main".to_string();
        let mut merged = pr_session(6, 1, 12, "fff");
        merged.pr_state = Some(PrState::Merged);
        let sessions = vec![
            pr_session(1, 1, 7, "aaa"),                 // acted on this tick
            pr_session(2, 1, 8, "bbb"),                 // retargeted on GitHub
            local_branch_session(3, 1, "feature", "c"), // not a PR
            pr_session(4, 1, 10, "ddd"),                // no GitHub read
            not_origin,
            merged,
            pr_session(7, 1, 13, "111"), // the one that stays
        ];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 7), pr(7, "aaa", "main"));
        pr_heads.insert((RepoId(1), 8), pr(8, "bbb", "release"));
        pr_heads.insert((RepoId(1), 11), pr(11, "eee", "main"));
        let mut merged_pr = pr(12, "fff", "main");
        merged_pr.merged = true;
        pr_heads.insert((RepoId(1), 12), merged_pr);
        pr_heads.insert((RepoId(1), 13), pr(13, "111", "main"));
        // Session 1 is the one `refresh_planned` was called for.
        let head_refreshed: HashSet<SessionId> = [SessionId(1)].into_iter().collect();
        let groups = plan_base_tip_checks(&sessions, &pr_heads, &head_refreshed);
        assert_eq!(groups.len(), 1);
        assert_eq!(
            groups[0]
                .sessions
                .iter()
                .map(|(id, _)| id.0)
                .collect::<Vec<_>>(),
            vec![7]
        );
    }

    #[test]
    fn a_session_with_a_head_action_but_no_refresh_still_gets_its_base_checked() {
        // GitHub's head moved, so the session has an action, but a pending
        // line comment held it (or the review state could not be read):
        // `refresh_planned` was not called, so it is not in `head_refreshed`.
        let sessions = vec![pr_session(1, 1, 7, "aaa")];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 7), pr(7, "bbb", "main"));
        assert_eq!(plan_tick(&sessions, &pr_heads).len(), 1);
        let groups = plan_base_tip_checks(&sessions, &pr_heads, &HashSet::new());
        assert_eq!(groups.len(), 1);
        // Once `refresh_planned` was called for it, it is left out.
        let refreshed: HashSet<SessionId> = [SessionId(1)].into_iter().collect();
        assert!(plan_base_tip_checks(&sessions, &pr_heads, &refreshed).is_empty());
    }

    #[test]
    fn sessions_to_recompute_are_those_not_yet_checked_at_this_tip() {
        let group = BaseGroup {
            repo_id: RepoId(1),
            base_ref: "origin/main".to_string(),
            sessions: vec![
                (SessionId(1), planned_from(&pr_session(1, 1, 7, "aaa"))),
                (SessionId(2), planned_from(&pr_session(2, 1, 8, "bbb"))),
                (SessionId(3), planned_from(&pr_session(3, 1, 9, "ccc"))),
                (SessionId(4), planned_from(&pr_session(4, 1, 10, "ddd"))),
            ],
        };
        let tip = sha("111");
        let ids = |seen: &BaseTipSeen| -> Vec<i64> {
            sessions_to_recompute(&group, &tip, seen)
                .iter()
                .map(|(id, _)| id.0)
                .collect()
        };
        // Nothing remembered (just started): all of them, even though the
        // local `origin/main` may already be at the tip.
        assert_eq!(ids(&BaseTipSeen::new()), vec![1, 2, 3, 4]);
        let mut seen = BaseTipSeen::new();
        seen.insert(SessionId(1), ("origin/main".to_string(), tip.clone()));
        // The base moved on again since session 2 was checked.
        seen.insert(SessionId(2), ("origin/main".to_string(), sha("222")));
        // Session 3's base_ref was another one then.
        seen.insert(SessionId(3), ("origin/develop".to_string(), tip.clone()));
        assert_eq!(ids(&seen), vec![2, 3, 4]);
    }

    #[test]
    fn local_branch_sessions_always_get_an_action_with_no_new_head() {
        let sessions = vec![local_branch_session(1, 1, "feature", "aaa")];
        let actions = plan_tick(&sessions, &HashMap::new());
        assert_eq!(
            actions,
            vec![Action {
                session_id: SessionId(1),
                new_head: None,
                new_base_ref: None,
                planned: PlannedRefresh {
                    kind: SessionKind::LocalBranch {
                        name: "feature".to_string()
                    },
                    head_sha: sha("aaa"),
                },
            }]
        );
    }

    #[test]
    fn pull_request_session_with_changed_head_gets_an_action() {
        let sessions = vec![pr_session(1, 1, 42, "aaa")];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "bbb", "main"));

        let actions = plan_tick(&sessions, &pr_heads);
        assert_eq!(
            actions,
            vec![Action {
                session_id: SessionId(1),
                new_head: Some(sha("bbb")),
                new_base_ref: None,
                // The row's own head ("aaa"), not GitHub's.
                planned: PlannedRefresh {
                    kind: SessionKind::PullRequest { number: 42 },
                    head_sha: sha("aaa"),
                },
            }]
        );
    }

    #[test]
    fn pull_request_session_with_unchanged_head_and_base_gets_no_action() {
        let sessions = vec![pr_session(1, 1, 42, "aaa")];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "aaa", "main"));

        assert_eq!(plan_tick(&sessions, &pr_heads), vec![]);
    }

    #[test]
    fn pull_request_session_missing_from_pr_heads_gets_no_action() {
        // No entry at all: the GitHub call failed, no token was available,
        // or the repo lookup failed — either way, nothing to compare
        // against, so no action (not a call with a guessed `new_head`).
        let sessions = vec![pr_session(1, 1, 42, "aaa")];
        assert_eq!(plan_tick(&sessions, &HashMap::new()), vec![]);
    }

    #[test]
    fn pull_request_session_with_changed_base_ref_gets_an_action_even_with_unchanged_head() {
        // GitHub reports the PR was retargeted to a different base branch
        // (`develop` instead of the session's stored `origin/main`), but
        // the head commit itself hasn't moved: this must still get an
        // action, carrying `new_base_ref` (`refresh_planned` needs it to
        // persist the change and recompute the merge-base) but with the
        // *unchanged* head, per `plan_tick`'s contract of always passing
        // the GitHub-reported head when an action fires.
        let sessions = vec![pr_session(1, 1, 42, "aaa")];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "aaa", "develop"));

        let actions = plan_tick(&sessions, &pr_heads);
        assert_eq!(
            actions,
            vec![Action {
                session_id: SessionId(1),
                new_head: Some(sha("aaa")),
                new_base_ref: Some("origin/develop".to_string()),
                planned: planned_from(&sessions[0]),
            }]
        );
    }

    #[test]
    fn pull_request_session_with_a_non_origin_base_ref_never_follows_a_changed_base() {
        // The session's stored `base_ref` is an explicit override that
        // doesn't even look like serpiff's own `origin/<branch>`
        // convention (a different remote, here) — `follow_base` never
        // touches it, no matter what GitHub reports as the PR's base. The
        // head is unchanged too, so this must produce no action at all.
        let mut session = pr_session(1, 1, 42, "aaa");
        session.base_ref = "upstream/main".to_string();
        let sessions = vec![session];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "aaa", "develop"));

        assert_eq!(plan_tick(&sessions, &pr_heads), vec![]);
    }

    #[test]
    fn mixed_sessions_produce_independent_actions() {
        let sessions = vec![
            local_branch_session(1, 1, "feature", "aaa"),
            pr_session(2, 1, 7, "ccc"),
            pr_session(3, 2, 7, "ccc"), // Same PR number, different repo.
        ];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 7), pr(7, "ddd", "main")); // Head changed.
        pr_heads.insert((RepoId(2), 7), pr(7, "ccc", "main")); // Unchanged.

        let actions = plan_tick(&sessions, &pr_heads);
        assert_eq!(
            actions,
            vec![
                Action {
                    session_id: SessionId(1),
                    new_head: None,
                    new_base_ref: None,
                    planned: planned_from(&sessions[0]),
                },
                Action {
                    session_id: SessionId(2),
                    new_head: Some(sha("ddd")),
                    new_base_ref: None,
                    planned: planned_from(&sessions[1]),
                },
            ]
        );
    }

    // -- should_hold (M4 段階 3, docs/design.md §16 "行コメント") -----------

    #[test]
    fn should_hold_is_false_with_no_pending_comments_even_if_head_changed() {
        assert!(!should_hold(true, 0));
    }

    #[test]
    fn should_hold_is_true_when_the_head_changed_and_comments_are_pending() {
        assert!(should_hold(true, 1));
        assert!(should_hold(true, 42));
    }

    #[test]
    fn should_hold_is_false_when_only_the_base_moved_even_with_pending_comments() {
        // A base-only retarget (`head_changed: false`) never holds — see
        // `should_hold`'s own doc on why.
        assert!(!should_hold(false, 1));
        assert!(!should_hold(false, 42));
    }

    // -- plan_stale_hold_cleanup (M4 段階 3, docs/design.md §16 "行コメント") --

    #[test]
    fn plan_stale_hold_cleanup_clears_a_session_whose_head_matches_and_has_no_action() {
        let mut session = pr_session(1, 1, 42, "aaa");
        session.remote_head = Some(sha("eeed"));
        let sessions = vec![session];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "aaa", "main")); // Matches head_sha.

        let ids = plan_stale_hold_cleanup(&sessions, &pr_heads, &HashSet::new());
        assert_eq!(ids, vec![SessionId(1)]);
    }

    #[test]
    fn plan_stale_hold_cleanup_leaves_a_session_with_an_action_this_tick_alone() {
        let mut session = pr_session(1, 1, 42, "aaa");
        session.remote_head = Some(sha("eeed"));
        let sessions = vec![session];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "aaa", "main"));
        let action_ids: HashSet<SessionId> = [SessionId(1)].into_iter().collect();

        assert_eq!(
            plan_stale_hold_cleanup(&sessions, &pr_heads, &action_ids),
            Vec::<SessionId>::new()
        );
    }

    #[test]
    fn plan_stale_hold_cleanup_leaves_an_unheld_session_alone() {
        let sessions = vec![pr_session(1, 1, 42, "aaa")]; // remote_head: None
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "aaa", "main"));

        assert_eq!(
            plan_stale_hold_cleanup(&sessions, &pr_heads, &HashSet::new()),
            Vec::<SessionId>::new()
        );
    }

    #[test]
    fn plan_stale_hold_cleanup_leaves_a_still_held_session_alone() {
        // GitHub's head hasn't caught back up to `head_sha` yet — still
        // genuinely held, nothing to clear (and `plan_tick` would in fact
        // still be producing an action for this session every tick, but
        // the pure predicate doesn't depend on that to make the right call
        // here).
        let mut session = pr_session(1, 1, 42, "aaa");
        session.remote_head = Some(sha("eeed"));
        let sessions = vec![session];
        let mut pr_heads = HashMap::new();
        pr_heads.insert((RepoId(1), 42), pr(42, "bbb", "main")); // Still ahead.

        assert_eq!(
            plan_stale_hold_cleanup(&sessions, &pr_heads, &HashSet::new()),
            Vec::<SessionId>::new()
        );
    }

    #[test]
    fn plan_stale_hold_cleanup_ignores_local_branch_sessions() {
        let mut session = local_branch_session(1, 1, "feature", "aaa");
        session.remote_head = Some(sha("eeed")); // Shouldn't happen in practice, but even so:
        let sessions = vec![session];

        assert_eq!(
            plan_stale_hold_cleanup(&sessions, &HashMap::new(), &HashSet::new()),
            Vec::<SessionId>::new()
        );
    }

    #[test]
    fn a_draft_switch_alone_is_a_pr_state_change_and_an_unchanged_read_is_not() {
        let mut s = pr_session(1, 1, 1, "aaa");
        // Nothing stored yet: any read is a change.
        assert!(pr_state_differs(&s, PrState::Open, false));
        s.pr_state = Some(PrState::Open);
        s.pr_draft = Some(false);
        assert!(!pr_state_differs(&s, PrState::Open, false));
        // Became a draft / ready again with the state unchanged.
        assert!(pr_state_differs(&s, PrState::Open, true));
        s.pr_draft = Some(true);
        assert!(!pr_state_differs(&s, PrState::Open, true));
        assert!(pr_state_differs(&s, PrState::Open, false));
        // A row stored before v27 has the state but no draft flag.
        s.pr_draft = None;
        assert!(pr_state_differs(&s, PrState::Open, false));
        // Closing while a draft keeps GitHub's flag.
        s.pr_draft = Some(true);
        assert!(pr_state_differs(&s, PrState::Closed, true));
    }

    #[test]
    fn a_merged_pull_request_session_is_not_polled_but_closed_and_unknown_ones_are() {
        let mut s = pr_session(1, 1, 1, "aaa");
        assert!(s.is_polled());
        s.pr_state = Some(PrState::Open);
        assert!(s.is_polled());
        s.pr_state = Some(PrState::Closed);
        assert!(s.is_polled());
        s.pr_state = Some(PrState::Merged);
        assert!(!s.is_polled());
        // A local branch session has no pr_state to skip on.
        assert!(local_branch_session(2, 1, "b", "aaa").is_polled());
    }
}
