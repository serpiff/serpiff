//! The server's review-request search (docs/design.md §45): a patrol that runs
//! §34's search every two minutes and keeps the result in memory, which
//! `GET /api/review-requests` builds its answer from; and, after each search,
//! the sessions created automatically for review requests (§45 「対象」「作り方」)
//! and the tidying of those not opened (§45 「片付け」).
//!
//! The search itself ([`ReviewRequestHub::search`]) runs one at a time: a
//! caller that arrives while one is under way waits for its turn and then uses
//! the result of a search that STARTED after it arrived, so `?refresh=1` and
//! the patrol never ask GitHub twice for the same moment. Every search sweeps
//! the review-request marks as §34 says (a successful, uncut search only).
//! The creating and tidying ([`run_auto_pass`]) follow it, one pass at a time,
//! and a failure of either never touches the cached search.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;

use serpiff_core::git::Sha;
use serpiff_core::github::{self, ReviewRequests};
use serpiff_core::store::{
    RepoId, RepoRecord, ReviewRequestMark, SessionId, SessionKind, SessionRecord,
};
use serpiff_core::timestamp::{is_at_or_after, parse_rfc3339_nanos};

use crate::error::ApiError;
use crate::recent_reviews::RecentReviews;
use crate::routes::repos::{review_request_flags, sweep_review_request_marks};
use crate::routes::sessions::{
    CreateSessionBody, cleanup_storybook_after_delete, create_session_record, teardown_session,
};
use crate::state::{AppState, Event};
use crate::{blocking, blocking_core};

/// How often the patrol searches (docs/design.md §45 「巡回」).
pub const POLL_INTERVAL: Duration = Duration::from_secs(2 * 60);

/// How long after startup the first search runs.
pub const INITIAL_DELAY: Duration = Duration::from_secs(5);

/// How long a failed search is answered with its error to requests that did
/// not ask to refresh, while there is no result at all.
pub(crate) const FAILURE_REMEMBERED: Duration = Duration::from_secs(60);

/// The most sessions one pass creates (docs/design.md §45 「作り方」); the rest
/// wait for the next search.
pub(crate) const MAX_AUTO_CREATIONS: usize = 5;

/// One finished search: what GitHub answered, and the `owner/name`s it was
/// asked about (the rows' `repo_index` points into `searched`, not into the
/// repositories as they are now).
#[derive(Debug, Clone)]
pub(crate) struct CachedSearch {
    pub searched: Vec<(String, String)>,
    pub result: ReviewRequests,
    /// The order the search started in (see [`ReviewRequestHub::search`]).
    seq: u64,
    /// When the search started.
    started_at: Instant,
}

impl CachedSearch {
    /// `(owner, name)` of the repository a row was searched under.
    pub(crate) fn row_repo(&self, repo_index: usize) -> Option<&(String, String)> {
        self.searched.get(repo_index)
    }

    /// Whether the search asked about `owner/name` (ASCII case-insensitive).
    pub(crate) fn covers(&self, owner: &str, name: &str) -> bool {
        self.searched
            .iter()
            .any(|(o, n)| o.eq_ignore_ascii_case(owner) && n.eq_ignore_ascii_case(name))
    }

    /// A search result built by hand (tests).
    #[cfg(test)]
    pub(crate) fn for_test(searched: Vec<(String, String)>, result: ReviewRequests) -> Self {
        CachedSearch {
            searched,
            result,
            seq: 0,
            started_at: Instant::now(),
        }
    }
}

/// A test hook (see [`ReviewRequestHub::set_before_create_hook`]).
#[doc(hidden)]
pub type TestHook<T> = Arc<dyn Fn(T) + Send + Sync>;

/// What lives in memory for the review-request patrol: the last search, the
/// turn-taking of searches and of the passes that follow them.
#[derive(Default)]
pub struct ReviewRequestHub {
    /// Held for the whole of one search.
    search_turn: tokio::sync::Mutex<()>,
    /// How many searches have started.
    started: AtomicU64,
    latest: Mutex<Option<Arc<CachedSearch>>>,
    /// Held for the whole of one creating-and-tidying pass.
    pass_turn: tokio::sync::Mutex<()>,
    /// A pass is spawned and has not started yet: another search need not
    /// spawn one (the waiting pass reads the newest search when it runs).
    pass_queued: AtomicBool,
    /// The last search that failed and when ([`ReviewRequestHub::recent_failure`]).
    last_failure: Mutex<Option<(Instant, ApiError)>>,
    /// Sessions the patrol is deleting as unopened automatic ones. Opening
    /// ([`ReviewRequestHub::open_unless_tidying`]) and claiming for deletion
    /// ([`ReviewRequestHub::claim_for_tidy`]) take this lock, which is what
    /// keeps a session opened at the same moment from being deleted.
    tidying: Mutex<HashSet<SessionId>>,
    /// The registered `owner/name`s the last answer to a request had to search
    /// for on the spot because the cache did not cover them (see
    /// [`ReviewRequestHub::first_try_for`]).
    tried_unsearched: Mutex<Option<Vec<(String, String)>>>,
    /// Held while a prefetch runs ([`prefetch_after_search`]): a search that
    /// ends meanwhile skips its own (docs/design.md §50).
    prefetch_turn: tokio::sync::Mutex<()>,
    /// When a base could not be fetched by the prefetch, per repository
    /// (docs/design.md §50): left out for [`BASE_FAILURE_BACKOFF`]. Kept apart
    /// from the creation's table of fetches that succeeded.
    prefetch_base_failures: Mutex<BaseFailures>,
    /// The repositories whose last prefetch failed (the next failure is then
    /// logged at `debug!`, like the patrol's own); a success clears it.
    prefetch_warned: Mutex<HashSet<RepoId>>,
    before_create: Mutex<Option<TestHook<u64>>>,
    after_judged: Mutex<Option<TestHook<SessionId>>>,
    /// What the look for GitHub events keeps in memory (docs/design.md §81).
    pub github: crate::bot_github::GithubWatch,
}

impl ReviewRequestHub {
    /// The last successful search, if there was one.
    pub(crate) fn latest(&self) -> Option<Arc<CachedSearch>> {
        self.latest
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// A search made no earlier than this call: waits for the search under
    /// way (if any), then uses the result of one that started after the call
    /// began, else searches itself. A failed search is its caller's error; a
    /// caller waiting behind it searches for itself.
    pub(crate) async fn search(&self, state: &AppState) -> Result<Arc<CachedSearch>, ApiError> {
        let arrived = self.started.load(Ordering::SeqCst);
        let _turn = self.search_turn.lock().await;
        if let Some(latest) = self.latest()
            && latest.seq > arrived
        {
            return Ok(latest);
        }
        let seq = self.started.fetch_add(1, Ordering::SeqCst) + 1;
        let found = run_search(state, seq).await;
        *self.last_failure.lock().unwrap_or_else(|e| e.into_inner()) =
            found.as_ref().err().map(|e| (Instant::now(), e.clone()));
        let search = Arc::new(found?);
        *self.latest.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&search));
        // docs/design.md §50: the answer does not wait for the prefetch.
        let (state, found) = (state.clone(), Arc::clone(&search));
        tokio::spawn(async move { prefetch_after_search(&state, &found).await });
        Ok(search)
    }
}

impl ReviewRequestHub {
    /// Runs `open` (what makes a session opened: the touch) unless the patrol
    /// is deleting the session; `None` then. The lock is held while `open`
    /// runs, so a claim ([`claim_for_tidy`](Self::claim_for_tidy)) is either
    /// before it (and `open` is refused) or after it (and sees the session
    /// opened).
    pub(crate) fn open_unless_tidying<T>(
        &self,
        id: SessionId,
        open: impl FnOnce() -> T,
    ) -> Option<T> {
        let tidying = self.tidying.lock().unwrap_or_else(|e| e.into_inner());
        if tidying.contains(&id) {
            return None;
        }
        let opened = open();
        drop(tidying);
        Some(opened)
    }

    /// Takes the session for deletion when `still_unopened` (read under the
    /// lock) says nobody opened it; from then on opening it is refused until
    /// [`release_tidy`](Self::release_tidy).
    fn claim_for_tidy(&self, id: SessionId, still_unopened: impl FnOnce() -> bool) -> bool {
        let mut tidying = self.tidying.lock().unwrap_or_else(|e| e.into_inner());
        if !still_unopened() {
            return false;
        }
        tidying.insert(id);
        true
    }

    fn release_tidy(&self, id: SessionId) {
        self.tidying
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    /// Whether this is the first time the registered `repos` are searched for
    /// on the spot because the cache lacked some of them (case-insensitive,
    /// order ignored). A later request with the same repos leaves it to the
    /// patrol, so GitHub being down is not asked every 30 seconds.
    pub(crate) fn first_try_for(&self, repos: &[(String, String)]) -> bool {
        let mut key: Vec<(String, String)> = repos
            .iter()
            .map(|(o, n)| (o.to_ascii_lowercase(), n.to_ascii_lowercase()))
            .collect();
        key.sort();
        key.dedup();
        let mut tried = self
            .tried_unsearched
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if tried.as_ref() == Some(&key) {
            return false;
        }
        *tried = Some(key);
        true
    }

    /// The error of the last search when it failed less than
    /// [`FAILURE_REMEMBERED`] before `now` (cleared by a success). A request
    /// that has no result to answer with and did not ask to refresh gives this
    /// error instead of asking GitHub again.
    pub(crate) fn recent_failure(&self, now: Instant) -> Option<ApiError> {
        let failure = self.last_failure.lock().unwrap_or_else(|e| e.into_inner());
        let (at, error) = failure.as_ref()?;
        (now.saturating_duration_since(*at) < FAILURE_REMEMBERED).then(|| error.clone())
    }

    /// Test hook: called with the PR number just before a session is created.
    #[doc(hidden)]
    pub fn set_before_create_hook(&self, hook: Option<TestHook<u64>>) {
        *self.before_create.lock().unwrap_or_else(|e| e.into_inner()) = hook;
    }

    /// Test hook: called with a session the tidying judged unwanted, before it
    /// is claimed.
    #[doc(hidden)]
    pub fn set_after_judged_hook(&self, hook: Option<TestHook<SessionId>>) {
        *self.after_judged.lock().unwrap_or_else(|e| e.into_inner()) = hook;
    }
}

/// [`ReviewRequestHub::search`] followed by a pass of creating and tidying
/// (in the background; the caller does not wait for it). Not spawned while a
/// pass is waiting for its turn.
pub(crate) async fn search_and_follow(state: &AppState) -> Result<Arc<CachedSearch>, ApiError> {
    let search = state.review_requests.search(state).await?;
    if !state
        .review_requests
        .pass_queued
        .swap(true, Ordering::SeqCst)
    {
        let state = state.clone();
        tokio::spawn(async move { run_auto_pass(&state).await });
    }
    Ok(search)
}

/// One GitHub search over the registered repositories, with the sweep of the
/// marks (docs/design.md §34 「記録」). No registered repository: GitHub is not
/// called (and no token is needed).
async fn run_search(state: &AppState, seq: u64) -> Result<CachedSearch, ApiError> {
    let started_at = Instant::now();
    let repos = blocking(&state.service, |service| service.store().list_repos()).await?;
    let searched: Vec<(String, String)> = repos
        .iter()
        .map(|r| (r.owner.clone(), r.name.clone()))
        .collect();
    if searched.is_empty() {
        return Ok(CachedSearch {
            searched,
            result: ReviewRequests {
                items: Vec::new(),
                total: 0,
                truncated: false,
            },
            seq,
            started_at,
        });
    }
    let (token, graphql_url) = match &state.github_api_override {
        Some(o) => (o.token.clone(), Some(o.graphql_url.clone())),
        None => (
            github::token(state.service.config().github_token).await?,
            None,
        ),
    };
    // Taken BEFORE the fetch: the sweep spares marks written since, which a
    // slower, overlapping fetch could not have seen (docs/design.md §34).
    let fetch_started = blocking(&state.service, |service| service.store().now_for_marks()).await?;
    let result = match &graphql_url {
        Some(url) => github::review_requests_at(url, &token, &searched).await?,
        None => github::review_requests(&token, &searched).await?,
    };

    // The sweep's failure is logged, not returned: the list is still right,
    // and the next search sweeps again.
    let present = present_rows(&searched, &result);
    let (sweep_pairs, truncated) = (searched.clone(), result.truncated);
    if let Err(err) = blocking(&state.service, move |service| {
        sweep_review_request_marks(
            service.store(),
            &sweep_pairs,
            &present,
            truncated,
            &fetch_started,
        )
        .map(|_| ())
    })
    .await
    {
        tracing::warn!("sweeping review request marks failed: {err:?}");
    }
    Ok(CachedSearch {
        searched,
        result,
        seq,
        started_at,
    })
}

/// The `(owner, name, number)` of every row of `result` (`searched` is the
/// slice the rows' `repo_index` points into).
pub(crate) fn present_rows(
    searched: &[(String, String)],
    result: &ReviewRequests,
) -> Vec<(String, String, u64)> {
    result
        .items
        .iter()
        .filter_map(|row| {
            let (owner, name) = searched.get(row.repo_index)?;
            Some((owner.clone(), name.clone(), row.pull_request.number))
        })
        .collect()
}

/// Spawns the patrol: a first search after [`INITIAL_DELAY`], then one every
/// `interval`, until `state.shutdown` is cancelled (same shape as
/// [`crate::poller::spawn_poller`]). Failures are logged and the last result
/// is kept.
pub fn spawn(state: AppState, initial_delay: Duration, interval: Duration) -> JoinHandle<()> {
    tokio::spawn(run_patrol(state, initial_delay, interval))
}

async fn run_patrol(state: AppState, initial_delay: Duration, interval: Duration) {
    tracing::info!(
        interval_secs = interval.as_secs_f64(),
        "review request patrol starting"
    );
    tokio::select! {
        _ = state.shutdown.cancelled() => return,
        _ = tokio::time::sleep(initial_delay) => {}
    }
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // One `warn!` per outage, `debug!` after it (like the push-follow poller).
    let mut warned = false;
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = ticker.tick() => {}
        }
        // A request searched a moment ago (right after startup, the web's
        // first one): this round would ask for the same thing again.
        let searched_lately = state
            .review_requests
            .latest()
            .is_some_and(|last| last.started_at.elapsed() < interval / 2);
        // What went wrong with the search of review requests, for the bots that wait for them
        // (`None` when it went well, or when nothing asked yet).
        let mut search_failure: Option<String> = None;
        if !searched_lately {
            tokio::select! {
                _ = state.shutdown.cancelled() => break,
                found = search_and_follow(&state) => match found {
                    Ok(_) => warned = false,
                    Err(e) => {
                        search_failure = Some(e.message().to_string());
                        if !warned {
                            warned = true;
                            tracing::warn!(error = %e.message(), "review request search failed; keeping the last result");
                        } else {
                            tracing::debug!(error = %e.message(), "review request search failed again");
                        }
                    }
                },
            }
        } else {
            search_failure = state
                .review_requests
                .recent_failure(Instant::now())
                .map(|e| e.message().to_string());
        }
        // docs/design.md §81: the look for GitHub events rides on this round, with the search's
        // result (the last one when this round did not search). It calls nothing when no bot
        // asked for anything.
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = crate::bot_github::tick(&state, search_failure) => {}
        }
    }
    tracing::info!("review request patrol stopped");
}

// == Prefetching the heads of review requests (docs/design.md §50 「先取り」) ==

/// The most pull requests one repository's prefetch fetches.
pub(crate) const MAX_PREFETCH_PRS: usize = 30;

/// A review-requested PR the prefetch may fetch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PrefetchCandidate {
    pub number: u64,
    /// When the review was requested (RFC 3339): newest requests go first.
    pub requested_at: String,
    pub head: Sha,
    /// The base branch, no `origin/`.
    pub base: Option<String>,
}

/// What one repository's prefetch fetches.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct PrefetchPlan {
    pub numbers: Vec<u64>,
    pub bases: Vec<String>,
}

/// How long a base the prefetch could not fetch is left out of it.
pub(crate) const BASE_FAILURE_BACKOFF: Duration = Duration::from_secs(5 * 60);

/// How old the last fetch of a base may be before the prefetch fetches it:
/// the creation's freshness minus one patrol interval, so that no patrol sees
/// a base fresh that is stale by the time of the next (docs/design.md §50).
pub(crate) const PREFETCH_BASE_FRESH_FOR: Duration =
    serpiff_core::session::BASE_FETCH_FRESH_FOR.saturating_sub(POLL_INTERVAL);

/// The bases the prefetch could not fetch and when, per repository.
#[derive(Debug, Default)]
pub(crate) struct BaseFailures(HashMap<(RepoId, String), Instant>);

impl BaseFailures {
    pub(crate) fn record(&mut self, repo_id: RepoId, base: &str, at: Instant) {
        self.0.insert((repo_id, base.to_string()), at);
    }

    /// The bases of `repo_id` that failed less than [`BASE_FAILURE_BACKOFF`]
    /// before `now`. Expired entries are dropped.
    pub(crate) fn recent(&mut self, repo_id: RepoId, now: Instant) -> HashSet<String> {
        self.0
            .retain(|_, at| now.saturating_duration_since(*at) < BASE_FAILURE_BACKOFF);
        self.0
            .keys()
            .filter(|(id, _)| *id == repo_id)
            .map(|(_, base)| base.clone())
            .collect()
    }
}

/// The PRs to fetch and their bases: the candidates whose head is not in
/// `in_clone`, newest request first, at most [`MAX_PREFETCH_PRS`], with the
/// bases of those, and `stale_bases` (the bases of all the requested PRs
/// that were not fetched lately: fetched even when every head is here), without
/// repeats. A base that could be read as an option is dropped (its PR is still
/// fetched).
pub(crate) fn plan_prefetch(
    mut candidates: Vec<PrefetchCandidate>,
    in_clone: &HashSet<Sha>,
    stale_bases: &[String],
) -> PrefetchPlan {
    candidates.retain(|c| !in_clone.contains(&c.head));
    // Newest first; an unparsable time sorts last. Stable, so equal times keep
    // the search's order.
    candidates.sort_by_key(|c| std::cmp::Reverse(parse_rfc3339_nanos(&c.requested_at)));
    candidates.truncate(MAX_PREFETCH_PRS);
    let mut plan = PrefetchPlan::default();
    for c in candidates {
        plan.numbers.push(c.number);
        if let Some(base) = c.base
            && !base.is_empty()
            && !base.starts_with('-')
            && !plan.bases.contains(&base)
        {
            plan.bases.push(base);
        }
    }
    for base in stale_bases {
        if !base.is_empty() && !base.starts_with('-') && !plan.bases.contains(base) {
            plan.bases.push(base.clone());
        }
    }
    plan
}

/// The numbers whose prefetch refs stay: the rows' own, but only for an uncut
/// search, which lists everything that is wanted (§34's rule for sweeping the
/// marks); `None` (tidy nothing) otherwise.
pub(crate) fn prefetch_keep(
    numbers: impl Iterator<Item = u64>,
    truncated: bool,
) -> Option<HashSet<u64>> {
    (!truncated).then(|| numbers.collect())
}

/// Fetches the heads of the review-requested PRs that are not in the clone yet,
/// per registered repository, and tidies the prefetched refs (docs/design.md
/// §50). Runs in the background after a successful search; a failure is only
/// logged and never reaches the search's result. One at a time: a search that
/// ends while a prefetch runs does not start another.
async fn prefetch_after_search(state: &AppState, search: &CachedSearch) {
    let hub = &state.review_requests;
    let Ok(_turn) = hub.prefetch_turn.try_lock() else {
        return;
    };
    if state.shutdown.is_cancelled() {
        return;
    }
    let repos = match blocking(&state.service, |service| service.store().list_repos()).await {
        Ok(repos) => repos,
        Err(e) => {
            tracing::debug!(error = %e.message(), "prefetch: listing the repositories failed");
            return;
        }
    };
    for repo in &repos {
        if state.shutdown.is_cancelled() {
            return;
        }
        // The repository a PR belongs to is the lowest id among the same
        // `owner/name`, as for the automatic creation (`plan_auto_actions`).
        let lowest = repos
            .iter()
            .filter(|r| {
                r.owner.eq_ignore_ascii_case(&repo.owner) && r.name.eq_ignore_ascii_case(&repo.name)
            })
            .map(|r| r.id.0)
            .min();
        if lowest != Some(repo.id.0) || !search.covers(&repo.owner, &repo.name) {
            continue;
        }
        let rows: Vec<&github::ReviewRequestRow> = search
            .result
            .items
            .iter()
            .filter(|row| {
                search.row_repo(row.repo_index).is_some_and(|(o, n)| {
                    o.eq_ignore_ascii_case(&repo.owner) && n.eq_ignore_ascii_case(&repo.name)
                })
            })
            .collect();
        let candidates: Vec<PrefetchCandidate> = rows
            .iter()
            .filter_map(|row| {
                Some(PrefetchCandidate {
                    number: row.pull_request.number,
                    requested_at: row.requested_at.clone(),
                    head: row.head_sha.clone()?,
                    base: row.base_ref_name.clone(),
                })
            })
            .collect();
        // The base of every requested PR, with or without a head to fetch.
        let mut row_bases: Vec<String> = Vec::new();
        for base in rows.iter().filter_map(|r| r.base_ref_name.clone()) {
            if !row_bases.contains(&base) {
                row_bases.push(base);
            }
        }
        let keep = prefetch_keep(
            rows.iter().map(|r| r.pull_request.number),
            search.result.truncated,
        );
        let repo_id = repo.id;
        let recently_failed = hub
            .prefetch_base_failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .recent(repo_id, Instant::now());
        let outcome = blocking_core(&state.service, move |service| {
            if let Some(keep) = &keep {
                service.prune_prefetch_refs(repo_id, keep)?;
            }
            let heads: Vec<Sha> = candidates.iter().map(|c| c.head.clone()).collect();
            let stale: Vec<String> = service
                .stale_bases(repo_id, &row_bases, PREFETCH_BASE_FRESH_FOR)
                .into_iter()
                .filter(|b| !recently_failed.contains(b))
                .collect();
            let mut plan = plan_prefetch(
                candidates,
                &service.heads_in_clone(repo_id, &heads)?,
                &stale,
            );
            plan.bases.retain(|b| !recently_failed.contains(b));
            let failed = service.prefetch_pull_requests(repo_id, &plan.numbers, &plan.bases)?;
            Ok((plan.numbers.len(), plan.bases.len(), failed))
        })
        .await;
        match outcome {
            Ok((fetched, bases, failed)) => {
                // A base that could not be fetched is not an outage of the
                // prefetch (no warning): it is only left out for a while.
                if !failed.is_empty() {
                    let now = Instant::now();
                    let mut table = hub
                        .prefetch_base_failures
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    for base in &failed {
                        table.record(repo_id, base, now);
                    }
                }
                // Any success (also a round with nothing to fetch) clears it.
                hub.prefetch_warned
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&repo_id);
                if fetched > 0 || bases > 0 {
                    tracing::debug!(
                        repo = repo_id.0,
                        heads = fetched,
                        bases,
                        failed_bases = failed.len(),
                        "prefetched review-requested heads and bases"
                    );
                }
            }
            // A clone that cannot be opened is skipped quietly.
            Err(serpiff_core::Error::CloneMissing(_) | serpiff_core::Error::NotARepo(_)) => {}
            Err(e)
                if hub
                    .prefetch_warned
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(repo_id) =>
            {
                tracing::warn!(repo = repo_id.0, error = %e, "prefetching review-requested heads failed");
            }
            Err(e) => {
                tracing::debug!(repo = repo_id.0, error = %e, "prefetching review-requested heads failed again");
            }
        }
    }
}

// == Creating sessions (docs/design.md §45 「対象」「作り方」) ==================

/// What one pass does for a review request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AutoAction {
    /// The PR has a session already: record the request as handled.
    ///
    /// `raise`: its sessions that were created automatically and not opened
    /// yet; their `auto_requested_at` goes up to the new request, so opening
    /// one afterwards reads the re-request as seen.
    Record {
        owner: String,
        name: String,
        number: u64,
        requested_at: String,
        raise: Vec<SessionId>,
    },
    /// Create the PR's session under `repo_id`; `fork`: no slot is handed over.
    Create {
        repo_id: RepoId,
        owner: String,
        name: String,
        number: u64,
        requested_at: String,
        fork: bool,
    },
}

/// What a pass does for the rows of `snapshot` (docs/design.md §45 「対象」), as
/// of now. `enabled` maps a repository to the time its setting was turned on
/// (`auto_review_sessions_since`) — only repositories with it on are in it.
/// A row counts when all of these hold:
///
/// - the repository it corresponds to NOW (the lowest id among the same
///   `owner/name`, like [`crate::routes::repos`]'s rows) is in `enabled`;
/// - the viewer was asked personally ([`serpiff_core::github::ReviewRequestRow::personal_requested_at`])
///   and after the setting was turned on;
/// - the PR is not a draft, the request is not dismissed ([`review_request_flags`],
///   by the row's `requested_at` like the list) and not answered by a review
///   sent from serpiff ([`RecentReviews::answers_request`]);
/// - the mark's `auto_created_requested_at` is not at or after the personal
///   request (one request, one creation).
///
/// A PR with a session in any repository of the same `owner/name` is only
/// recorded. Creations stop at [`MAX_AUTO_CREATIONS`], counted when planned: one
/// that then fails still used one of the five; recording is free.
pub(crate) fn plan_auto_actions(
    repos: &[RepoRecord],
    enabled: &HashMap<RepoId, String>,
    sessions: &[SessionRecord],
    marks: &[ReviewRequestMark],
    snapshot: &CachedSearch,
    recent: &RecentReviews,
    now: Instant,
) -> Vec<AutoAction> {
    let mut actions = Vec::new();
    let mut creations = 0;
    for row in &snapshot.result.items {
        let Some((owner, name)) = snapshot.row_repo(row.repo_index) else {
            continue;
        };
        let same = |r: &&RepoRecord| {
            r.owner.eq_ignore_ascii_case(owner) && r.name.eq_ignore_ascii_case(name)
        };
        let Some(target) = repos.iter().filter(same).min_by_key(|r| r.id.0) else {
            continue;
        };
        let Some(since) = enabled.get(&target.id) else {
            continue;
        };
        let Some(personal) = &row.personal_requested_at else {
            continue;
        };
        let (Some(asked), Some(since)) =
            (parse_rfc3339_nanos(personal), parse_rfc3339_nanos(since))
        else {
            continue;
        };
        if asked <= since || row.pull_request.draft {
            continue;
        }
        let number = row.pull_request.number;
        let (_new, dismissed) = review_request_flags(
            marks,
            sessions,
            repos,
            (&target.owner, &target.name),
            number,
            &row.requested_at,
        );
        if dismissed
            || recent.answers_request(&target.owner, &target.name, number, &row.requested_at, now)
        {
            continue;
        }
        let handled = marks.iter().any(|m| {
            m.number == number
                && m.owner.eq_ignore_ascii_case(&target.owner)
                && m.name.eq_ignore_ascii_case(&target.name)
                && m.auto_created_requested_at
                    .as_deref()
                    .is_some_and(|at| is_at_or_after(at, personal))
        });
        if handled {
            continue;
        }
        let existing: Vec<&SessionRecord> = sessions
            .iter()
            .filter(|s| {
                matches!(&s.kind, SessionKind::PullRequest { number: n } if *n == number)
                    && repos.iter().any(|r| r.id == s.repo_id && same(&r))
            })
            .collect();
        if !existing.is_empty() {
            actions.push(AutoAction::Record {
                owner: target.owner.clone(),
                name: target.name.clone(),
                number,
                requested_at: personal.clone(),
                raise: existing
                    .iter()
                    .filter(|s| s.auto_requested_at.is_some())
                    .map(|s| s.id)
                    .collect(),
            });
        } else if creations < MAX_AUTO_CREATIONS {
            creations += 1;
            actions.push(AutoAction::Create {
                repo_id: target.id,
                owner: target.owner.clone(),
                name: target.name.clone(),
                number,
                requested_at: personal.clone(),
                fork: row.is_cross_repository,
            });
        }
    }
    actions
}

/// The auto-created, never opened sessions whose PR the search no longer lists
/// (docs/design.md §45 「片付け」): nothing when the search was `truncated`,
/// and only sessions of repositories the search covered.
pub(crate) fn sessions_to_tidy(
    repos: &[RepoRecord],
    sessions: &[SessionRecord],
    snapshot: &CachedSearch,
) -> Vec<SessionId> {
    if snapshot.result.truncated {
        return Vec::new();
    }
    let present: HashSet<(String, String, u64)> =
        present_rows(&snapshot.searched, &snapshot.result)
            .into_iter()
            .map(|(o, n, num)| (o.to_ascii_lowercase(), n.to_ascii_lowercase(), num))
            .collect();
    sessions
        .iter()
        .filter(|s| s.auto_requested_at.is_some())
        .filter_map(|s| {
            let SessionKind::PullRequest { number } = s.kind else {
                return None;
            };
            let repo = repos.iter().find(|r| r.id == s.repo_id)?;
            if !snapshot.covers(&repo.owner, &repo.name) {
                return None;
            }
            let key = (
                repo.owner.to_ascii_lowercase(),
                repo.name.to_ascii_lowercase(),
                number,
            );
            (!present.contains(&key)).then_some(s.id)
        })
        .collect()
}

/// One pass over the latest search: creates the sessions that are due and
/// tidies the ones that are not wanted any more. One pass at a time. Every
/// failure is logged and leaves the search as it is.
pub(crate) async fn run_auto_pass(state: &AppState) {
    let hub = &state.review_requests;
    let _turn = hub.pass_turn.lock().await;
    // This pass is running: a search from now on may spawn the next one.
    hub.pass_queued.store(false, Ordering::SeqCst);
    if state.shutdown.is_cancelled() {
        return;
    }
    // The newest, not the one this pass was started for: a pass that waited
    // for another works from what is known now.
    let Some(snapshot) = hub.latest() else {
        return;
    };
    create_due_sessions(state, &snapshot).await;
    tidy_sessions(state, &snapshot).await;
}

async fn create_due_sessions(state: &AppState, snapshot: &CachedSearch) {
    let read = blocking(&state.service, |service| {
        let store = service.store();
        let repos = store.list_repos()?;
        let mut enabled = HashMap::new();
        for repo in &repos {
            let settings = store.get_repo_settings(repo.id)?;
            if let (true, Some(since)) = (
                settings.auto_review_sessions,
                settings.auto_review_sessions_since,
            ) {
                enabled.insert(repo.id, since);
            }
        }
        if enabled.is_empty() {
            return Ok(None);
        }
        Ok(Some((
            repos,
            enabled,
            store.list_sessions()?,
            store.list_review_request_marks()?,
        )))
    })
    .await;
    let (repos, enabled, sessions, marks) = match read {
        Ok(Some(read)) => read,
        Ok(None) => return,
        Err(e) => {
            tracing::warn!(error = %e.message(), "reading what auto-created sessions need failed");
            return;
        }
    };
    let actions = plan_auto_actions(
        &repos,
        &enabled,
        &sessions,
        &marks,
        snapshot,
        &state.recent_reviews,
        Instant::now(),
    );
    for action in actions {
        if state.shutdown.is_cancelled() {
            return;
        }
        match action {
            AutoAction::Record {
                owner,
                name,
                number,
                requested_at,
                raise,
            } => {
                record_created(state, &owner, &name, number, &requested_at).await;
                for id in raise {
                    let at = requested_at.clone();
                    if let Err(e) = blocking(&state.service, move |service| {
                        service.store().raise_auto_requested_at(id, &at)
                    })
                    .await
                    {
                        tracing::warn!(error = %e.message(), session_id = id.0, "raising an auto-created session's request time failed");
                    }
                }
            }
            AutoAction::Create {
                repo_id,
                owner,
                name,
                number,
                requested_at,
                fork,
            } => {
                create_one(state, repo_id, (&owner, &name), number, &requested_at, fork).await;
            }
        }
    }
}

/// Writes `auto_created_requested_at` of the PR (logged on failure: the next
/// pass finds the session and records it again).
async fn record_created(
    state: &AppState,
    owner: &str,
    name: &str,
    number: u64,
    requested_at: &str,
) {
    let (o, n, at) = (
        owner.to_string(),
        name.to_string(),
        requested_at.to_string(),
    );
    if let Err(e) = blocking(&state.service, move |service| {
        service
            .store()
            .mark_review_request_auto_created(&o, &n, number, &at)
    })
    .await
    {
        tracing::warn!(error = %e.message(), owner, name, number, "recording an auto-created session failed");
    }
}

/// A session claimed for deletion; released when dropped.
struct TidyClaim<'a> {
    hub: &'a ReviewRequestHub,
    id: SessionId,
}

impl Drop for TidyClaim<'_> {
    fn drop(&mut self) {
        self.hub.release_tidy(self.id);
    }
}

/// Creates the session for one request (docs/design.md §45 「作り方」) and, when
/// the PR is not from a fork, hands it a slot if that takes none from anyone.
async fn create_one(
    state: &AppState,
    repo_id: RepoId,
    (owner, name): (&str, &str),
    number: u64,
    requested_at: &str,
    fork: bool,
) {
    let hook = state
        .review_requests
        .before_create
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(hook) = hook {
        hook(number);
    }
    let body = CreateSessionBody {
        repo_id,
        kind: SessionKind::PullRequest { number },
        base_ref: None,
        external_worktree: None,
        // Written with the row, so it never reads as opened in between.
        auto_requested_at: Some(requested_at.to_string()),
    };
    match create_session_record(state, body).await {
        Ok(record) => {
            tracing::info!(
                session_id = record.id.0,
                owner,
                name,
                number,
                "created a session for a review request"
            );
            record_created(state, owner, name, number, requested_at).await;
            let id = record.id;
            let _ = state.events.send(Event::SessionUpdated { session_id: id });
            if !fork {
                crate::slot_assignment::assign_if_free(state, id).await;
            }
        }
        // Somebody made it in the meantime: nothing to create, nothing to retry.
        Err(e) if e.existing_session_id().is_some() => {
            record_created(state, owner, name, number, requested_at).await;
        }
        Err(e) => {
            tracing::warn!(error = %e.message(), owner, name, number, "creating a session for a review request failed; trying again at the next search");
        }
    }
}

async fn tidy_sessions(state: &AppState, snapshot: &CachedSearch) {
    if snapshot.result.truncated {
        return;
    }
    let ids = match blocking(&state.service, {
        let snapshot = snapshot.clone();
        move |service| {
            let store = service.store();
            Ok(sessions_to_tidy(
                &store.list_repos()?,
                &store.list_sessions()?,
                &snapshot,
            ))
        }
    })
    .await
    {
        Ok(ids) => ids,
        Err(e) => {
            tracing::warn!(error = %e.message(), "reading the auto-created sessions to tidy failed");
            return;
        }
    };
    if ids.is_empty() {
        return;
    }
    let hub = &state.review_requests;
    for id in ids {
        let judged = hub
            .after_judged
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(hook) = judged {
            hook(id);
        }
        // Between the judgement and the deletion the reader may have opened
        // it: claimed under the lock opening takes too, so it is either
        // opened first (and left alone) or refused from now on.
        let claimed = {
            let hub = Arc::clone(hub);
            blocking(&state.service, move |service| {
                Ok(hub.claim_for_tidy(id, || {
                    service
                        .store()
                        .get_session(id)
                        .ok()
                        .flatten()
                        .is_some_and(|s| s.auto_requested_at.is_some())
                }))
            })
            .await
        };
        if !matches!(claimed, Ok(true)) {
            continue;
        }
        // Released however this ends, a panic in the teardown included.
        let _claim = TidyClaim { hub, id };
        let torn = teardown_session(state, id).await;
        match torn {
            Ok(()) => {
                tracing::info!(
                    session_id = id.0,
                    "deleted an unopened auto-created session whose review request is gone"
                );
            }
            Err(e) => {
                tracing::warn!(error = %e, session_id = id.0, "deleting an unopened auto-created session failed");
            }
        }
    }
    cleanup_storybook_after_delete(state, None).await;
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serpiff_core::git::Sha;
    use serpiff_core::github::{PullRequestListState, PullRequestSummary, ReviewRequestRow};
    use serpiff_core::store::{NewRepo, NewSession, Store, WorktreeMode};

    use super::*;

    const SINCE: &str = "2026-10-10T00:00:00.000Z";
    const ASKED: &str = "2026-10-11T00:00:00Z";

    fn sha(prefix: &str) -> Sha {
        format!("{prefix:0<40}").parse().expect("sha")
    }

    /// Repos `o/a` (1), `o/b` (2) and `O/A` (3, the same GitHub repo as 1).
    struct World {
        store: Store,
        repos: Vec<RepoRecord>,
    }

    fn world() -> World {
        let store = Store::open_in_memory().expect("store");
        for (path, owner, name) in [("/a", "o", "a"), ("/b", "o", "b"), ("/a2", "O", "A")] {
            store
                .insert_repo(&NewRepo {
                    path: PathBuf::from(path),
                    owner: owner.to_string(),
                    name: name.to_string(),
                    worktree_root: None,
                })
                .expect("repo");
        }
        let repos = store.list_repos().expect("repos");
        World { store, repos }
    }

    impl World {
        fn session(&self, repo: usize, number: u64, auto: Option<&str>) -> SessionRecord {
            let id = self
                .store
                .insert_session_auto(
                    &NewSession {
                        repo_id: self.repos[repo].id,
                        kind: SessionKind::PullRequest { number },
                        title: None,
                        base_ref: "origin/main".to_string(),
                        head_sha: sha("1"),
                        merge_base_sha: sha("0"),
                        worktree_path: PathBuf::new(),
                        worktree_mode: WorktreeMode::Managed,
                    },
                    auto,
                )
                .expect("session");
            self.store.get_session(id).expect("get").expect("some")
        }
    }

    fn row(repo_index: usize, number: u64, personal: Option<&str>) -> ReviewRequestRow {
        ReviewRequestRow {
            repo_index,
            requested_at: personal.unwrap_or(ASKED).to_string(),
            personal_requested_at: personal.map(str::to_string),
            is_cross_repository: false,
            head_sha: None,
            base_ref_name: None,
            pull_request: PullRequestSummary {
                number,
                title: format!("PR {number}"),
                draft: false,
                updated_at: "2026-10-11T00:00:00Z".to_string(),
                author: None,
                state: PullRequestListState::Open,
                labels: Vec::new(),
                labels_total: 0,
                review_decision: None,
            },
        }
    }

    fn candidate(
        number: u64,
        requested_at: &str,
        head: &str,
        base: Option<&str>,
    ) -> PrefetchCandidate {
        PrefetchCandidate {
            number,
            requested_at: requested_at.to_string(),
            head: sha(head),
            base: base.map(str::to_string),
        }
    }

    #[test]
    fn a_base_that_failed_is_left_out_for_five_minutes_and_per_repository() {
        let t0 = Instant::now();
        let mut failures = BaseFailures::default();
        failures.record(RepoId(1), "gone", t0);
        let at = |secs| t0 + Duration::from_secs(secs);
        assert_eq!(
            failures.recent(RepoId(1), at(10)),
            HashSet::from(["gone".to_string()])
        );
        assert!(failures.recent(RepoId(2), at(10)).is_empty());
        assert!(failures.recent(RepoId(1), at(300)).is_empty());
        // Expired: dropped for good, and a new failure starts again.
        failures.record(RepoId(1), "gone", at(301));
        assert_eq!(failures.recent(RepoId(1), at(310)).len(), 1);
    }

    #[test]
    fn the_prefetch_treats_a_base_as_stale_three_minutes_after_its_fetch() {
        assert_eq!(PREFETCH_BASE_FRESH_FOR, Duration::from_secs(3 * 60));
    }

    #[test]
    fn a_cut_search_tidies_no_prefetch_refs_and_an_uncut_one_keeps_its_rows() {
        assert_eq!(prefetch_keep([3, 4].into_iter(), true), None);
        assert_eq!(
            prefetch_keep([3, 4].into_iter(), false),
            Some(HashSet::from([3, 4]))
        );
        assert_eq!(
            prefetch_keep(std::iter::empty(), false),
            Some(HashSet::new())
        );
    }

    #[test]
    fn the_prefetch_skips_heads_in_the_clone_and_fetches_the_newest_first() {
        let plan = plan_prefetch(
            vec![
                candidate(1, "2026-10-01T00:00:00Z", "1", Some("main")),
                candidate(2, "2026-10-03T00:00:00Z", "2", Some("main")),
                candidate(3, "2026-10-02T00:00:00Z", "3", Some("dev")),
            ],
            &HashSet::from([sha("3")]),
            &[],
        );
        assert_eq!(plan.numbers, vec![2, 1]);
        assert_eq!(plan.bases, vec!["main".to_string()]);
    }

    #[test]
    fn the_prefetch_takes_at_most_thirty_and_dedups_the_bases_of_those() {
        let candidates: Vec<PrefetchCandidate> = (1..=40u64)
            .map(|n| {
                candidate(
                    n,
                    &format!("2026-10-{:02}T00:00:00Z", n.min(28)),
                    &format!("{n:x}"),
                    Some(if n > 35 { "late" } else { "main" }),
                )
            })
            .collect();
        let plan = plan_prefetch(candidates, &HashSet::new(), &[]);
        assert_eq!(plan.numbers.len(), MAX_PREFETCH_PRS);
        assert!(plan.numbers.contains(&40) && !plan.numbers.contains(&1));
        assert_eq!(plan.bases.iter().filter(|b| *b == "main").count(), 1);
        assert_eq!(plan.bases.iter().filter(|b| *b == "late").count(), 1);
    }

    #[test]
    fn the_prefetch_fetches_a_pr_without_a_usable_base_and_nothing_when_all_are_here() {
        let plan = plan_prefetch(
            vec![
                candidate(1, "2026-10-01T00:00:00Z", "1", None),
                candidate(2, "2026-10-01T00:00:00Z", "2", Some("-x")),
            ],
            &HashSet::new(),
            &[],
        );
        assert_eq!(plan.numbers, vec![1, 2]);
        assert!(plan.bases.is_empty());
        let none = plan_prefetch(
            vec![candidate(1, "2026-10-01T00:00:00Z", "1", Some("main"))],
            &HashSet::from([sha("1")]),
            &[],
        );
        assert_eq!(none, PrefetchPlan::default());
    }

    #[test]
    fn the_prefetch_also_fetches_stale_bases_when_every_head_is_here() {
        let plan = plan_prefetch(
            vec![candidate(1, "2026-10-01T00:00:00Z", "1", Some("main"))],
            &HashSet::from([sha("1")]),
            &["main".to_string(), "dev".to_string(), "-x".to_string()],
        );
        assert!(plan.numbers.is_empty());
        assert_eq!(plan.bases, vec!["main".to_string(), "dev".to_string()]);
        // A base the PRs bring is not repeated.
        let both = plan_prefetch(
            vec![candidate(2, "2026-10-01T00:00:00Z", "2", Some("main"))],
            &HashSet::new(),
            &["main".to_string()],
        );
        assert_eq!(both.bases, vec!["main".to_string()]);
    }

    fn snapshot(rows: Vec<ReviewRequestRow>) -> CachedSearch {
        let total = rows.len() as u32;
        CachedSearch::for_test(
            vec![
                ("o".to_string(), "a".to_string()),
                ("o".to_string(), "b".to_string()),
            ],
            ReviewRequests {
                items: rows,
                total,
                truncated: false,
            },
        )
    }

    fn plan(
        w: &World,
        enabled: &[(usize, &str)],
        sessions: &[SessionRecord],
        marks: &[ReviewRequestMark],
        snap: &CachedSearch,
    ) -> Vec<AutoAction> {
        let enabled = enabled
            .iter()
            .map(|(i, since)| (w.repos[*i].id, since.to_string()))
            .collect();
        plan_auto_actions(
            &w.repos,
            &enabled,
            sessions,
            marks,
            snap,
            &RecentReviews::default(),
            Instant::now(),
        )
    }

    fn creates(actions: &[AutoAction]) -> Vec<(u64, bool)> {
        actions
            .iter()
            .filter_map(|a| match a {
                AutoAction::Create { number, fork, .. } => Some((*number, *fork)),
                AutoAction::Record { .. } => None,
            })
            .collect()
    }

    fn mark(
        number: u64,
        seen: Option<&str>,
        dismissed: Option<&str>,
        auto: Option<&str>,
    ) -> ReviewRequestMark {
        ReviewRequestMark {
            owner: "o".to_string(),
            name: "a".to_string(),
            number,
            seen_requested_at: seen.map(str::to_string),
            dismissed_requested_at: dismissed.map(str::to_string),
            auto_created_requested_at: auto.map(str::to_string),
        }
    }

    #[test]
    fn a_personal_request_after_the_setting_was_turned_on_creates() {
        let w = world();
        let snap = snapshot(vec![row(0, 1, Some(ASKED))]);
        let actions = plan(&w, &[(0, SINCE)], &[], &[], &snap);
        assert_eq!(
            actions,
            vec![AutoAction::Create {
                // The lowest id among o/a, O/A.
                repo_id: w.repos[0].id,
                owner: "o".to_string(),
                name: "a".to_string(),
                number: 1,
                requested_at: ASKED.to_string(),
                fork: false,
            }]
        );
    }

    #[test]
    fn a_team_only_request_is_not_personal() {
        let w = world();
        // `personal_requested_at: None` is how a team-only request parses;
        // the list's `requested_at` is set all the same.
        let snap = snapshot(vec![row(0, 1, None)]);
        assert_eq!(plan(&w, &[(0, SINCE)], &[], &[], &snap), vec![]);
    }

    #[test]
    fn only_requests_after_the_setting_was_turned_on_count() {
        let w = world();
        let snap = snapshot(vec![
            row(0, 1, Some("2026-10-09T23:59:59Z")),
            row(0, 2, Some("2026-10-10T00:00:00Z")),
            row(0, 3, Some("2026-10-10T00:00:00.001Z")),
            row(0, 4, Some("garbage")),
        ]);
        let actions = plan(&w, &[(0, SINCE)], &[], &[], &snap);
        assert_eq!(creates(&actions), vec![(3, false)]);
        // An unreadable `since` creates nothing.
        assert_eq!(plan(&w, &[(0, "garbage")], &[], &[], &snap), vec![]);
    }

    #[test]
    fn drafts_and_dismissed_requests_are_left() {
        let w = world();
        let mut draft = row(0, 1, Some(ASKED));
        draft.pull_request.draft = true;
        let dismissed = row(0, 2, Some(ASKED));
        let re_requested = row(0, 3, Some("2026-10-12T00:00:00Z"));
        let snap = snapshot(vec![draft, dismissed, re_requested]);
        let marks = [
            // Dismissed as of this request.
            mark(2, None, Some(ASKED), None),
            // Dismissed before a re-request: undone.
            mark(3, None, Some(ASKED), None),
        ];
        let actions = plan(&w, &[(0, SINCE)], &[], &marks, &snap);
        assert_eq!(creates(&actions), vec![(3, false)]);
        // Seen is not dismissed.
        let seen = [mark(2, Some(ASKED), None, None)];
        let actions = plan(
            &w,
            &[(0, SINCE)],
            &[],
            &seen,
            &snapshot(vec![row(0, 2, Some(ASKED))]),
        );
        assert_eq!(creates(&actions), vec![(2, false)]);
    }

    #[test]
    fn one_request_creates_once() {
        let w = world();
        let snap = snapshot(vec![row(0, 1, Some(ASKED))]);
        // Created for this very request (or a later one): not again.
        for at in [ASKED, "2026-10-12T00:00:00Z"] {
            assert_eq!(
                plan(
                    &w,
                    &[(0, SINCE)],
                    &[],
                    &[mark(1, None, None, Some(at))],
                    &snap
                ),
                vec![]
            );
        }
        // An older creation: this is a new request.
        let older = [mark(1, None, None, Some("2026-10-10T12:00:00Z"))];
        assert_eq!(
            creates(&plan(&w, &[(0, SINCE)], &[], &older, &snap)),
            vec![(1, false)]
        );
    }

    #[test]
    fn an_existing_session_is_recorded_not_created_and_costs_no_creation() {
        let w = world();
        // A session of the PR under the SAME GitHub repo's other registration.
        let existing = w.session(2, 1, None);
        let mut rows = vec![row(0, 1, Some(ASKED))];
        rows.extend((10..16).map(|n| row(0, n, Some(ASKED))));
        let snap = snapshot(rows);
        let actions = plan(&w, &[(0, SINCE)], &[existing], &[], &snap);
        assert_eq!(
            actions[0],
            AutoAction::Record {
                owner: "o".to_string(),
                name: "a".to_string(),
                number: 1,
                requested_at: ASKED.to_string(),
                raise: vec![],
            }
        );
        // Six more due, five made.
        assert_eq!(creates(&actions).len(), MAX_AUTO_CREATIONS);
        assert_eq!(actions.len(), 1 + MAX_AUTO_CREATIONS);
    }

    #[test]
    fn a_re_request_raises_an_unopened_automatic_session_only() {
        let w = world();
        let unopened = w.session(0, 1, Some("2026-10-10T12:00:00Z"));
        let opened = w.session(0, 2, None);
        let snap = snapshot(vec![row(0, 1, Some(ASKED)), row(0, 2, Some(ASKED))]);
        let actions = plan(&w, &[(0, SINCE)], &[unopened.clone(), opened], &[], &snap);
        let raises: Vec<Vec<SessionId>> = actions
            .iter()
            .map(|a| match a {
                AutoAction::Record { raise, .. } => raise.clone(),
                AutoAction::Create { .. } => panic!("both have sessions"),
            })
            .collect();
        assert_eq!(raises, vec![vec![unopened.id], vec![]]);
    }

    #[test]
    fn a_fork_is_created_without_a_slot() {
        let w = world();
        let mut fork = row(0, 1, Some(ASKED));
        fork.is_cross_repository = true;
        let actions = plan(&w, &[(0, SINCE)], &[], &[], &snapshot(vec![fork]));
        assert_eq!(creates(&actions), vec![(1, true)]);
    }

    #[test]
    fn a_repository_with_the_setting_off_is_left_alone() {
        let w = world();
        // o/b is on, o/a is off; the row of o/a is skipped.
        let snap = snapshot(vec![row(0, 1, Some(ASKED)), row(1, 2, Some(ASKED))]);
        let actions = plan(&w, &[(1, SINCE)], &[], &[], &snap);
        assert_eq!(creates(&actions), vec![(2, false)]);
        assert_eq!(plan(&w, &[], &[], &[], &snap), vec![]);
        // The setting of a duplicate registration (O/A, id 3) does not count:
        // the row goes to the lowest id.
        assert_eq!(plan(&w, &[(2, SINCE)], &[], &[], &snap), vec![]);
        // A repository removed since the search is skipped.
        let mut repos = w.repos.clone();
        repos.retain(|r| r.name != "b");
        let enabled = HashMap::from([(w.repos[1].id, SINCE.to_string())]);
        assert_eq!(
            plan_auto_actions(
                &repos,
                &enabled,
                &[],
                &[],
                &snap,
                &RecentReviews::default(),
                Instant::now()
            ),
            vec![]
        );
    }

    #[test]
    fn a_review_sent_from_serpiff_after_the_request_is_not_created_for() {
        let w = world();
        let snap = snapshot(vec![row(0, 1, Some(ASKED)), row(0, 2, Some(ASKED))]);
        let recent = RecentReviews::default();
        let now = Instant::now();
        // Answered at or after the request: left. A review before it: not.
        recent.record("o", "a", 1, "2026-10-11T00:00:05Z", now);
        recent.record("o", "a", 2, "2026-10-10T23:00:00Z", now);
        let enabled = HashMap::from([(w.repos[0].id, SINCE.to_string())]);
        let actions = plan_auto_actions(&w.repos, &enabled, &[], &[], &snap, &recent, now);
        assert_eq!(creates(&actions), vec![(2, false)]);
    }

    #[test]
    fn at_most_five_are_created_in_a_pass() {
        let w = world();
        let snap = snapshot((1..=8).map(|n| row(0, n, Some(ASKED))).collect());
        let actions = plan(&w, &[(0, SINCE)], &[], &[], &snap);
        assert_eq!(
            creates(&actions),
            (1..=5).map(|n| (n, false)).collect::<Vec<_>>()
        );
    }

    #[test]
    fn tidying_deletes_unopened_auto_sessions_whose_pr_left_the_search() {
        let w = world();
        let auto_gone = w.session(0, 1, Some(ASKED));
        let auto_still = w.session(0, 2, Some(ASKED));
        let opened_gone = w.session(0, 3, None);
        let other_repo = w.session(1, 1, Some(ASKED));
        // A registration of the same GitHub repo as `o/a` (O/A): covered.
        let uncovered = w.session(2, 7, Some(ASKED));
        let sessions = [
            auto_gone.clone(),
            auto_still,
            opened_gone,
            other_repo.clone(),
            uncovered,
        ];
        let snap = snapshot(vec![row(0, 2, Some(ASKED))]);
        // `O/A` (id 3) is the same GitHub repo as `o/a`, which the search covered:
        // its session of PR 7 goes too.
        let ids = sessions_to_tidy(&w.repos, &sessions, &snap);
        assert_eq!(ids, vec![auto_gone.id, other_repo.id, sessions[4].id]);

        // A cut search tidies nothing.
        let mut cut = snapshot(vec![]);
        cut.result.truncated = true;
        assert_eq!(sessions_to_tidy(&w.repos, &sessions, &cut), vec![]);

        // A repo that was not searched (not in `searched`) keeps its sessions.
        let narrow = CachedSearch::for_test(
            vec![("o".to_string(), "b".to_string())],
            ReviewRequests {
                items: vec![],
                total: 0,
                truncated: false,
            },
        );
        assert_eq!(
            sessions_to_tidy(&w.repos, &sessions, &narrow),
            vec![other_repo.id]
        );
    }

    #[test]
    fn opening_and_claiming_for_deletion_exclude_each_other() {
        let hub = ReviewRequestHub::default();
        let id = SessionId(1);
        // Opened first: the claim finds it opened and does not take it.
        let mut opened = false;
        assert_eq!(hub.open_unless_tidying(id, || opened = true), Some(()));
        assert!(!hub.claim_for_tidy(id, || !opened));
        // Claimed first: opening is refused until released.
        assert!(hub.claim_for_tidy(id, || true));
        let mut ran = false;
        assert_eq!(hub.open_unless_tidying(id, || ran = true), None);
        assert!(!ran);
        // Other sessions are not held back.
        assert_eq!(hub.open_unless_tidying(SessionId(2), || 7), Some(7));
        hub.release_tidy(id);
        assert_eq!(hub.open_unless_tidying(id, || 1), Some(1));
    }

    #[test]
    fn the_same_unsearched_repos_are_tried_once() {
        let hub = ReviewRequestHub::default();
        let a = vec![("o".to_string(), "a".to_string())];
        let ab = vec![
            ("O".to_string(), "B".to_string()),
            ("o".to_string(), "a".to_string()),
        ];
        let ba = vec![ab[1].clone(), ab[0].clone()];
        assert!(hub.first_try_for(&a));
        assert!(!hub.first_try_for(&a));
        assert!(hub.first_try_for(&ab));
        assert!(!hub.first_try_for(&ba));
    }

    #[test]
    fn a_failure_is_remembered_for_a_minute() {
        let hub = ReviewRequestHub::default();
        let now = Instant::now();
        assert!(hub.recent_failure(now).is_none());
        *hub.last_failure.lock().unwrap() = Some((
            now,
            ApiError::new(axum::http::StatusCode::BAD_GATEWAY, "down"),
        ));
        let e = hub.recent_failure(now + Duration::from_secs(59)).unwrap();
        assert_eq!(e.message(), "down");
        assert!(hub.recent_failure(now + FAILURE_REMEMBERED).is_none());
    }
}
