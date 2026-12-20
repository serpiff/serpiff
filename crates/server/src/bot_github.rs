//! Finding what happened on GitHub for the bots that asked to be told (docs/design.md §81). It
//! rides on the review-request patrol of §45 (every two minutes, [`tick`]): the review requests
//! come from that patrol's cached search; the owner's own open pull requests are searched (one
//! light search per ten repositories), and the comments of a pull request are read only when its
//! `updatedAt` is not what was seen. What is found is queued for each bot that wants it
//! ([`serpiff_core::store::Store::queue_github_events`]); [`crate::bot_github_events`] gives the
//! queue to the bot.
//!
//! With no bot asking for anything, a tick calls nothing and forgets what it had seen.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use jiff::{SignedDuration, Timestamp};
use serpiff_core::github::{
    self, Activity, ActivityKind, OWN_PR_REPOS_PER_SEARCH, OwnPullRequest, PullRequestActivity,
};
use serpiff_core::store::{
    BotId, GITHUB_BODY_CHARS, GITHUB_SEEN_DAYS, GithubEventKind, GithubSettings, GithubTarget,
    NewGithubEvent, PrObservation, PushTarget, clip_chars,
};
use serpiff_core::timestamp::parse_rfc3339_nanos;
use tokio::sync::Notify;

use crate::blocking_core;
use crate::review_request_poller::CachedSearch;
use crate::state::AppState;
use crate::web_push::PushBatch;

/// What the owner is told of the last look for one bot (`checked_at` and `error` of
/// `GET /api/bots/{id}/github`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BotStatus {
    /// UTC, RFC 3339: when the last look that found nothing wrong ended.
    pub checked_at: Option<String>,
    /// What went wrong in the last look (cleared by one that did not).
    pub error: Option<String>,
}

/// What lives in memory for the GitHub events: whether the last tick had to warn, what each bot
/// is told of its last look, and the wake of the one that gives events to bots.
#[derive(Default)]
pub struct GithubWatch {
    /// Held for the whole of one tick: ticks do not overlap.
    turn: tokio::sync::Mutex<()>,
    /// A failure was logged at `warn!` and has not been followed by a good tick.
    warned: AtomicBool,
    status: Mutex<HashMap<BotId, BotStatus>>,
    wake: Arc<Notify>,
    /// When each repository (lower case) last had a successful, whole search of the owner's own
    /// pull requests: a head seen for the first time with its checks over is told only if the
    /// repository was being watched just before ([`WATCH_CONTINUITY`]).
    searched: Mutex<HashMap<(String, String), Instant>>,
    /// The sending of what a tick found for the phones (docs/design.md §97).
    sends: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

/// How long after a repository's last whole search a pull request first seen with its checks
/// already over still counts as an event (docs/design.md §81 "調べ方"): the watcher was watching
/// without a gap (a few ticks of two minutes), so the checks finished while it watched. After a
/// longer gap (the app was stopped, or nothing was asked for) it cannot tell.
pub const WATCH_CONTINUITY: Duration = Duration::from_secs(10 * 60);

impl GithubWatch {
    /// Told (once, remembered until awaited) whenever events were queued for a bot.
    pub fn wake(&self) -> Arc<Notify> {
        Arc::clone(&self.wake)
    }

    /// The last look for `bot`.
    pub fn status(&self, bot: BotId) -> BotStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&bot)
            .cloned()
            .unwrap_or_default()
    }

    /// Waits until every sending to the phones that a tick started has ended (tests).
    #[cfg(any(test, feature = "test-util"))]
    pub async fn wait_for_pushes_for_test(&self) {
        let handles: Vec<_> =
            std::mem::take(&mut *self.sends.lock().unwrap_or_else(|e| e.into_inner()));
        for handle in handles {
            let _ = handle.await;
        }
    }

    /// Makes every repository's last whole search `by` older (tests: a gap in the watching).
    #[doc(hidden)]
    pub fn age_searches_for_test(&self, by: Duration) {
        for at in self
            .searched
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values_mut()
        {
            *at = at.checked_sub(by).unwrap_or(*at);
        }
    }

    fn set_status(&self, all: HashMap<BotId, BotStatus>) {
        *self.status.lock().unwrap_or_else(|e| e.into_inner()) = all;
    }
}

fn lower(owner: &str, name: &str) -> (String, String) {
    (owner.to_ascii_lowercase(), name.to_ascii_lowercase())
}

fn is_terminal(rollup: &str) -> bool {
    matches!(rollup, "SUCCESS" | "FAILURE" | "ERROR")
}

/// The event of the checks of a pull request finishing (docs/design.md §81 "調べ方"): the same
/// head was seen running (`PENDING` / `EXPECTED`) and is over now; or the head is seen for the
/// first time (a new pull request, a push, checks that had not appeared) with its checks already
/// over, and `watched`: the repository's previous whole search was lately (so the checks finished
/// while the watcher was looking, within one tick). Without `watched` a head first seen over is
/// no event, and neither is one seen over before.
pub(crate) fn ci_event(
    prev: Option<&PrObservation>,
    current: &OwnPullRequest,
    now: Timestamp,
    watched: bool,
) -> Option<NewGithubEvent> {
    let after = current.rollup.as_deref().filter(|r| is_terminal(r))?;
    let finished_while_seen = prev.is_some_and(|p| {
        p.head_sha == current.head_sha
            && matches!(p.rollup.as_deref(), Some("PENDING" | "EXPECTED"))
    });
    let first_seen = prev.is_none_or(|p| p.head_sha != current.head_sha || p.rollup.is_none());
    if !(finished_while_seen || (first_seen && watched)) {
        return None;
    }
    let (kind, word) = if after == "SUCCESS" {
        (GithubEventKind::CiPassed, "passed")
    } else {
        (GithubEventKind::CiFailed, "failed")
    };
    let repo = format!("{}/{}", current.owner, current.name);
    Some(NewGithubEvent {
        key: format!("ci:{repo}#{}:{}:{word}", current.number, current.head_sha),
        kind,
        number: current.number,
        title: current.title.clone(),
        url: current.url.clone(),
        author: None,
        author_is_bot: false,
        head: Some(current.head_sha.clone()),
        state: Some(after.to_string()),
        path: None,
        body: String::new(),
        body_truncated: false,
        occurred_at: now.to_string(),
        repo,
    })
}

/// The events of a pull request's comments, reviews and line comments that the owner may want
/// (docs/design.md §81 "調べ方"): not the owner's own (`viewer`), not older than the keys are
/// kept, a review that only says `COMMENTED` with no text is left to its line comments, and a
/// review that is neither of the three states is not an event. Which bot wants which is for the
/// caller: it filters by each kind's time.
pub(crate) fn activity_events(
    pr: &OwnPullRequest,
    activity: &PullRequestActivity,
    viewer: &str,
    now: Timestamp,
) -> Vec<NewGithubEvent> {
    let oldest = now
        .checked_sub(SignedDuration::from_hours(24 * GITHUB_SEEN_DAYS))
        .ok()
        .and_then(|t| parse_rfc3339_nanos(&t.to_string()));
    let repo = format!("{}/{}", pr.owner, pr.name);
    let title = if activity.title.is_empty() {
        pr.title.clone()
    } else {
        activity.title.clone()
    };
    activity
        .items
        .iter()
        .filter_map(|item: &Activity| {
            if item
                .author
                .as_deref()
                .is_some_and(|a| a.eq_ignore_ascii_case(viewer))
            {
                return None;
            }
            let at = parse_rfc3339_nanos(&item.at)?;
            if oldest.is_some_and(|oldest| at <= oldest) {
                return None;
            }
            let kind = match item.kind {
                ActivityKind::Comment => GithubEventKind::Comment,
                ActivityKind::ReviewComment => GithubEventKind::ReviewComment,
                ActivityKind::Review => {
                    match item.state.as_deref() {
                        Some("APPROVED" | "CHANGES_REQUESTED") => {}
                        Some("COMMENTED") if !item.body.trim().is_empty() => {}
                        _ => return None,
                    }
                    GithubEventKind::Review
                }
            };
            let (body, cut) = clip_chars(&item.body, GITHUB_BODY_CHARS);
            Some(NewGithubEvent {
                key: item.id.clone(),
                kind,
                repo: repo.clone(),
                number: pr.number,
                title: title.clone(),
                url: if item.url.is_empty() {
                    pr.url.clone()
                } else {
                    item.url.clone()
                },
                author: item.author.clone(),
                author_is_bot: item.author_is_bot,
                head: None,
                state: item.state.clone(),
                path: item.path.clone(),
                body,
                body_truncated: cut,
                occurred_at: item.at.clone(),
            })
        })
        .collect()
}

/// The review-request events of the cached search for every bot that wants them:
/// `(repo key, event)`. The time is the personal request's (a team's is not one, docs/design.md
/// §45 and §81).
pub(crate) fn review_requested_events(
    search: &CachedSearch,
    now: Timestamp,
) -> Vec<((String, String), NewGithubEvent)> {
    review_requested_events_with(search, now, false)
}

/// [`review_requested_events`] for the phones: the same events with the pull request's author
/// (docs/design.md §97 「中身」 says "from <author>"). The bots' events keep `author: None`
/// (§81: who asked is not known, and the author is not it).
pub(crate) fn review_requested_events_for_devices(
    search: &CachedSearch,
    now: Timestamp,
) -> Vec<((String, String), NewGithubEvent)> {
    review_requested_events_with(search, now, true)
}

fn review_requested_events_with(
    search: &CachedSearch,
    now: Timestamp,
    with_author: bool,
) -> Vec<((String, String), NewGithubEvent)> {
    let oldest = now
        .checked_sub(SignedDuration::from_hours(24 * GITHUB_SEEN_DAYS))
        .ok()
        .and_then(|t| parse_rfc3339_nanos(&t.to_string()));
    let mut events = Vec::new();
    for row in &search.result.items {
        let (Some((owner, name)), Some(asked)) = (
            search.row_repo(row.repo_index),
            row.personal_requested_at.as_ref(),
        ) else {
            continue;
        };
        if !parse_rfc3339_nanos(asked)
            .zip(oldest)
            .is_none_or(|(at, oldest)| at > oldest)
        {
            continue;
        }
        let repo = format!("{owner}/{name}");
        let number = row.pull_request.number;
        events.push((
            lower(owner, name),
            NewGithubEvent {
                key: format!("review:{repo}#{number}:{asked}"),
                kind: GithubEventKind::ReviewRequested,
                number,
                title: row.pull_request.title.clone(),
                url: format!("https://github.com/{repo}/pull/{number}"),
                // Who asked is not known from the search (the pull request's author is not it).
                author: if with_author {
                    row.pull_request.author.as_ref().map(|a| a.login.clone())
                } else {
                    None
                },
                author_is_bot: false,
                head: row.head_sha.as_ref().map(|s| s.to_string()),
                state: None,
                path: None,
                body: String::new(),
                body_truncated: false,
                occurred_at: asked.clone(),
                repo,
            },
        ));
    }
    events
}

/// Whether `target` wants `event` of the repository `repo` (lower case): the kind is on, the
/// repository is one of its own, and the event is later than the kind was turned on (a finished
/// check has no time of its own: it is seen now).
pub(crate) fn wants(
    target: &GithubTarget,
    repo: &(String, String),
    event: &NewGithubEvent,
) -> bool {
    wants_for(&target.settings, &target.repos, repo, event)
}

/// [`wants`] for anything that has settings and repositories: a bot, or a phone (docs/design.md
/// §97 「通知する出来事」: the same judgement, not a second one).
pub(crate) fn wants_for(
    settings: &GithubSettings,
    repos: &[(String, String)],
    repo: &(String, String),
    event: &NewGithubEvent,
) -> bool {
    let Some(since) = settings.since(event.kind) else {
        return false;
    };
    if !repos.iter().any(|(o, n)| &lower(o, n) == repo) {
        return false;
    }
    match event.kind {
        GithubEventKind::CiFailed | GithubEventKind::CiPassed => true,
        _ => parse_rfc3339_nanos(&event.occurred_at)
            .zip(parse_rfc3339_nanos(since))
            .is_some_and(|(at, since)| at > since),
    }
}

/// What a tick found out about its own trouble.
#[derive(Default)]
struct Trouble {
    /// The token could not be had: nothing own was looked at.
    all: Option<String>,
    /// The search of review requests failed (the patrol's own, which this tick does not make).
    review: Option<String>,
    /// What failed for a repository (lower case).
    repos: HashMap<(String, String), String>,
    /// What is worth telling about a repository although the look itself worked (a renamed
    /// one, lower case): said in `error`, but the time of the look still moves.
    notices: HashMap<(String, String), String>,
    /// What failed for the phones only (no bot looks at its own pull requests): warned of like
    /// the rest, but never in a bot's `error`.
    devices: Option<String>,
}

/// What queueing for the targets came to: how many events were queued, and the first error. A
/// failure for one bot does not keep the others from being queued (or woken).
#[derive(Default)]
struct Queued {
    count: usize,
    error: Option<String>,
}

/// Queues `candidates` (`(repo key, event)`) for every target that wants them.
async fn queue_for_targets(
    state: &AppState,
    targets: &[GithubTarget],
    candidates: &[((String, String), NewGithubEvent)],
) -> Queued {
    let mut done = Queued::default();
    for target in targets {
        let events: Vec<NewGithubEvent> = candidates
            .iter()
            .filter(|(repo, event)| wants(target, repo, event))
            .map(|(_, event)| event.clone())
            .collect();
        if events.is_empty() {
            continue;
        }
        let bot = target.bot;
        match blocking_core(&state.service, move |s| {
            s.store().queue_github_events(bot, &events)
        })
        .await
        {
            Ok(n) => done.count += n,
            Err(e) => {
                done.error.get_or_insert_with(|| e.to_string());
            }
        }
    }
    done
}

/// Puts `candidates` (`(repo key, event)`) into `batch` for every phone that wants them and has
/// not been sent them (docs/design.md §97 「送り方」). The key is remembered here, when the event
/// is going to be sent: a failed delivery is not tried again. A phone whose key cannot be
/// remembered gets nothing of it (it would be sent again at the next tick).
async fn collect_for_devices(
    state: &AppState,
    devices: &[PushTarget],
    candidates: &[((String, String), NewGithubEvent)],
    batch: &mut PushBatch,
) {
    for device in devices {
        for (repo, event) in candidates {
            if !wants_for(&device.settings, &device.repos, repo, event) {
                continue;
            }
            let (id, key) = (device.device_id, event.key.clone());
            match blocking_core(&state.service, move |s| {
                s.store().remember_push_key(id, &key)
            })
            .await
            {
                Ok(true) => batch.add(id, &device.subscription, event.clone()),
                Ok(false) => {}
                Err(e) => tracing::debug!(error = %e, "could not remember a push key"),
            }
        }
    }
}

/// One look for the events of GitHub, as the review-request patrol ends a round (docs/design.md
/// §81 "調べ方"). Never fails: what goes wrong is logged (`warn!` once per outage, then
/// `debug!`), kept for the bots' `error`, and tried again by the next tick with the state as it
/// was.
pub async fn tick(state: &AppState, review_search_failure: Option<String>) {
    let watch = &state.review_requests.github;
    let _turn = watch.turn.lock().await;
    if state.shutdown.is_cancelled() {
        return;
    }
    let targets = match blocking_core(&state.service, |s| s.store().github_targets()).await {
        Ok(targets) => targets,
        Err(e) => {
            tracing::warn!(error = %e, "could not read what the bots want of GitHub");
            return;
        }
    };
    // The phones that are told next to the bots (docs/design.md §97): none while the remote
    // access is off (a tap on the notification could not open anything).
    let devices = match blocking_core(&state.service, |s| {
        if s.store().remote_settings()?.enabled {
            s.store().push_targets()
        } else {
            Ok(Vec::new())
        }
    })
    .await
    {
        Ok(devices) => devices,
        Err(e) => {
            tracing::warn!(error = %e, "could not read which phones want GitHub events");
            Vec::new()
        }
    };
    if targets.is_empty() && devices.is_empty() {
        // Nothing is wanted: nothing is kept (a kind turned on later starts from what is seen
        // then, not from what was seen long ago).
        watch.set_status(HashMap::new());
        watch
            .searched
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        let _ = blocking_core(&state.service, |s| {
            s.store()
                .prune_pr_observations(&HashSet::new(), &HashSet::new(), &HashSet::new())
        })
        .await;
        return;
    }
    let now = Timestamp::now();
    let mut trouble = Trouble::default();
    let mut queued = 0;
    let mut batch = PushBatch::default();

    // Review requests: from the patrol's own search, no call. A search that failed (or was never
    // made) is the trouble of the bots that wait for it.
    let bots_want_review = targets
        .iter()
        .any(|t| t.settings.review_requested_since.is_some());
    let devices_want_review = devices
        .iter()
        .any(|d| d.settings.review_requested_since.is_some());
    if bots_want_review {
        trouble.review = review_search_failure;
    }
    if (bots_want_review || devices_want_review)
        && let Some(search) = state.review_requests.latest()
    {
        let candidates = review_requested_events(&search, now);
        let done = queue_for_targets(state, &targets, &candidates).await;
        queued += done.count;
        trouble.all = done.error;
        if devices_want_review {
            let for_devices = review_requested_events_for_devices(&search, now);
            collect_for_devices(state, &devices, &for_devices, &mut batch).await;
        }
    }

    // The owner's own open pull requests: CI and comments.
    let own: Vec<GithubTarget> = targets
        .iter()
        .filter(|t| t.settings.needs_own_pull_requests())
        .cloned()
        .collect();
    let own_devices: Vec<PushTarget> = devices
        .iter()
        .filter(|d| d.settings.needs_own_pull_requests())
        .cloned()
        .collect();
    queued +=
        look_at_own_pull_requests(state, &own, &own_devices, now, &mut trouble, &mut batch).await;

    // What the bots are told of this look.
    let mut status = HashMap::new();
    // When the look ended, not when it began.
    let checked_at = Timestamp::now().to_string();
    for target in &targets {
        let review_trouble = target
            .settings
            .review_requested_since
            .is_some()
            .then(|| trouble.review.clone())
            .flatten();
        let (error, notice) = if let Some(all) = &trouble.all {
            (Some(all.clone()), None)
        } else if let Some(review) = review_trouble {
            (Some(review), None)
        } else if target.settings.needs_own_pull_requests() {
            let find = |map: &HashMap<(String, String), String>| {
                target
                    .repos
                    .iter()
                    .find_map(|(o, n)| map.get(&lower(o, n)))
                    .cloned()
            };
            (find(&trouble.repos), find(&trouble.notices))
        } else {
            (None, None)
        };
        status.insert(
            target.bot,
            BotStatus {
                // A notice does not stop the time: the searches went well.
                checked_at: error.is_none().then(|| checked_at.clone()),
                error: error.or(notice),
            },
        );
    }
    // A failed look keeps the time of the last good one.
    {
        let old = watch.status.lock().unwrap_or_else(|e| e.into_inner());
        for (bot, new) in status.iter_mut() {
            if new.checked_at.is_none() {
                new.checked_at = old.get(bot).and_then(|s| s.checked_at.clone());
            }
        }
    }
    watch.set_status(status);

    let failure = trouble
        .all
        .clone()
        // (The search of review requests is the patrol's to warn of.)
        .or_else(|| trouble.repos.values().next().cloned())
        .or_else(|| trouble.notices.values().next().cloned())
        .or_else(|| trouble.devices.clone());
    match failure {
        Some(message) if !watch.warned.swap(true, Ordering::SeqCst) => {
            tracing::warn!(error = %message, "looking for GitHub events failed; trying again at the next round");
        }
        Some(message) => {
            tracing::debug!(error = %message, "looking for GitHub events failed again");
        }
        None => watch.warned.store(false, Ordering::SeqCst),
    }
    if let Err(e) = blocking_core(&state.service, |s| {
        s.store().prune_github_seen()?;
        s.store().prune_push_seen()
    })
    .await
    {
        tracing::debug!(error = %e, "could not forget old GitHub event keys");
    }
    if queued > 0 {
        tracing::debug!(events = queued, "GitHub events were queued for bots");
        watch.wake.notify_one();
    }
    // What was found for the phones is sent apart from the tick (the keys are remembered
    // already, so nothing is sent twice): a slow delivery service delays neither the bots nor
    // the next tick (docs/design.md §97 「送り方」, at most five a phone).
    if !batch.is_empty() {
        let state = state.clone();
        let handle = tokio::spawn(async move {
            // A shutdown ends the sending, as it ends the rest of the tick.
            tokio::select! {
                _ = state.shutdown.cancelled() => {}
                _ = crate::web_push::send_batch(&state, batch) => {}
            }
        });
        let mut sends = watch.sends.lock().unwrap_or_else(|e| e.into_inner());
        sends.retain(|h| !h.is_finished());
        sends.push(handle);
    }
}

/// A failure of the look at the owner's own pull requests that is not about a repository: it is
/// the bots' `error` only when a bot is looking (`own`); a phone's failure goes to
/// `Trouble::devices` (warned of once per outage) and leaves the bots' status alone.
fn device_trouble(trouble: &mut Trouble, own: &[GithubTarget], message: &str) {
    if own.is_empty() {
        trouble.devices.get_or_insert_with(|| message.to_string());
    } else {
        trouble.all = Some(message.to_string());
    }
}

/// CI and comments of the owner's open pull requests in the repositories of `own` (the bots that
/// want either). Returns how many events were queued.
async fn look_at_own_pull_requests(
    state: &AppState,
    own: &[GithubTarget],
    own_devices: &[PushTarget],
    now: Timestamp,
    trouble: &mut Trouble,
    batch: &mut PushBatch,
) -> usize {
    // The repositories, without repeats, in an order that does not change between ticks.
    let mut repos: Vec<(String, String)> = Vec::new();
    let mut seen = HashSet::new();
    for (o, n) in own
        .iter()
        .flat_map(|t| &t.repos)
        .chain(own_devices.iter().flat_map(|d| &d.repos))
    {
        if seen.insert(lower(o, n)) {
            repos.push((o.clone(), n.clone()));
        }
    }
    repos.sort_by_key(|(o, n)| lower(o, n));
    let wanted: HashSet<(String, String)> = repos.iter().map(|(o, n)| lower(o, n)).collect();
    // A repository nobody looks at any more is not "watched" when somebody asks again.
    state
        .review_requests
        .github
        .searched
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|repo, _| wanted.contains(repo));
    if repos.is_empty() {
        let _ = blocking_core(&state.service, |s| {
            s.store()
                .prune_pr_observations(&HashSet::new(), &HashSet::new(), &HashSet::new())
        })
        .await;
        return 0;
    }
    let (token, url) = match &state.github_api_override {
        Some(o) => (o.token.clone(), Some(o.graphql_url.clone())),
        None => match github::token(state.service.config().github_token).await {
            Ok(token) => (token, None),
            Err(e) => {
                device_trouble(trouble, own, &e.to_string());
                return 0;
            }
        },
    };
    let mut observed: HashMap<(String, String, u64), PrObservation> =
        match blocking_core(&state.service, |s| s.store().list_pr_observations()).await {
            Ok(rows) => rows
                .into_iter()
                .map(|o| ((o.owner.clone(), o.repo.clone(), o.number), o))
                .collect(),
            Err(e) => {
                device_trouble(trouble, own, &e.to_string());
                return 0;
            }
        };
    let mut live: HashSet<(String, String, u64)> = HashSet::new();
    let mut complete: HashSet<(String, String)> = HashSet::new();
    let mut queued = 0;
    for chunk in repos.chunks(OWN_PR_REPOS_PER_SEARCH) {
        if state.shutdown.is_cancelled() {
            return queued;
        }
        let found = match &url {
            Some(url) => github::own_open_pull_requests_at(url, &token, chunk).await,
            None => github::own_open_pull_requests(&token, chunk).await,
        };
        let found = match found {
            Ok(found) => found,
            Err(e) => {
                for (o, n) in chunk {
                    trouble.repos.insert(lower(o, n), e.to_string());
                }
                continue;
            }
        };
        // Which of the repositories had a whole search just before this one.
        let watched: HashSet<(String, String)> = {
            let searched = state
                .review_requests
                .github
                .searched
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            chunk
                .iter()
                .map(|(o, n)| lower(o, n))
                .filter(|repo| {
                    searched
                        .get(repo)
                        .is_some_and(|at| at.elapsed() < WATCH_CONTINUITY)
                })
                .collect()
        };
        // GitHub names a renamed or transferred repository by its new name: its rows cannot be
        // told apart from the searched ones and are left out, which would go on unseen. Said.
        if !found.unmatched.is_empty() {
            let message = format!(
                "GitHub answered with {}, which is not a registered repository (renamed or transferred?)",
                found.unmatched.join(", ")
            );
            for (o, n) in chunk {
                trouble.notices.insert(lower(o, n), message.clone());
            }
        }
        let mut chunk_ok = true;
        for pr in &found.items {
            let key = (
                pr.owner.to_ascii_lowercase(),
                pr.name.to_ascii_lowercase(),
                pr.number,
            );
            live.insert(key.clone());
            let repo_key = (key.0.clone(), key.1.clone());
            let interested: Vec<&GithubTarget> = own
                .iter()
                .filter(|t| t.repos.iter().any(|(o, n)| lower(o, n) == repo_key))
                .collect();
            let devices_interested = own_devices
                .iter()
                .any(|d| d.repos.iter().any(|(o, n)| lower(o, n) == repo_key));
            let prev = observed.get(&key);
            let mut candidates: Vec<((String, String), NewGithubEvent)> = Vec::new();
            if let Some(event) = ci_event(prev, pr, now, watched.contains(&repo_key)) {
                candidates.push((repo_key.clone(), event));
            }
            // What was read of the comments stays as it was (empty for a pull request not seen
            // before) unless they are read now: a comment that comes while nobody watches them
            // is then found by the first read after somebody does.
            let mut read_until = prev.map(|p| p.updated_at.clone()).unwrap_or_default();
            let wants_comments = interested
                .iter()
                .any(|t| t.settings.comment_since.is_some())
                || (devices_interested
                    && own_devices
                        .iter()
                        .any(|d| d.settings.comment_since.is_some()));
            if wants_comments && prev.is_none_or(|p| p.updated_at != pr.updated_at) {
                let activity = match &url {
                    Some(url) => {
                        github::pull_request_activity_at(
                            url, &token, &pr.owner, &pr.name, pr.number,
                        )
                        .await
                    }
                    None => {
                        github::pull_request_activity(&token, &pr.owner, &pr.name, pr.number).await
                    }
                };
                match activity {
                    Ok(activity) => {
                        candidates.extend(
                            activity_events(pr, &activity, &found.viewer, now)
                                .into_iter()
                                .map(|e| (repo_key.clone(), e)),
                        );
                        read_until = pr.updated_at.clone();
                    }
                    Err(e) => {
                        // Read again at the next tick; the checks below are still written.
                        // Only a bot that wants the comments of this repository is told of it.
                        if interested
                            .iter()
                            .any(|t| t.settings.comment_since.is_some())
                        {
                            trouble.repos.insert(repo_key.clone(), e.to_string());
                        } else {
                            tracing::debug!(error = %e, "could not read the comments for the phones");
                        }
                        chunk_ok = false;
                    }
                }
            }
            // The events first, then what was seen: a failure in between finds the same events
            // again, and their keys keep them from being queued twice.
            let done = queue_for_targets(state, own, &candidates).await;
            queued += done.count;
            collect_for_devices(state, own_devices, &candidates, batch).await;
            if let Some(e) = done.error {
                trouble.repos.insert(repo_key, e);
                chunk_ok = false;
                continue;
            }
            let obs = PrObservation {
                owner: key.0.clone(),
                repo: key.1.clone(),
                number: pr.number,
                head_sha: pr.head_sha.clone(),
                rollup: pr.rollup.clone(),
                updated_at: read_until,
            };
            match blocking_core(&state.service, {
                let obs = obs.clone();
                move |s| s.store().put_pr_observation(&obs)
            })
            .await
            {
                Ok(()) => {
                    observed.insert(key, obs);
                }
                Err(e) => {
                    trouble.repos.insert(repo_key, e.to_string());
                    chunk_ok = false;
                }
            }
        }
        // A search that did not show everything cannot say a pull request is gone.
        if !found.truncated && chunk_ok {
            complete.extend(chunk.iter().map(|(o, n)| lower(o, n)));
            let at = Instant::now();
            let mut searched = state
                .review_requests
                .github
                .searched
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            for (o, n) in chunk {
                searched.insert(lower(o, n), at);
            }
        }
    }
    if let Err(e) = blocking_core(&state.service, move |s| {
        s.store().prune_pr_observations(&wanted, &complete, &live)
    })
    .await
    {
        tracing::debug!(error = %e, "could not forget closed pull requests");
    }
    queued
}

#[cfg(test)]
mod tests {
    use super::*;
    use serpiff_core::store::{GithubRepos, GithubSettings};

    fn pr(head: &str, rollup: Option<&str>) -> OwnPullRequest {
        OwnPullRequest {
            owner: "Noi".into(),
            name: "serpiff".into(),
            number: 5,
            title: "T".into(),
            url: "https://github.com/noi/serpiff/pull/5".into(),
            updated_at: "2026-11-28T00:00:00Z".into(),
            head_sha: head.into(),
            rollup: rollup.map(str::to_string),
        }
    }

    fn seen(head: &str, rollup: Option<&str>) -> PrObservation {
        PrObservation {
            owner: "noi".into(),
            repo: "serpiff".into(),
            number: 5,
            head_sha: head.into(),
            rollup: rollup.map(str::to_string),
            updated_at: "x".into(),
        }
    }

    #[test]
    fn ci_is_an_event_only_when_a_running_head_is_seen_to_finish() {
        let now = Timestamp::now();
        let ev = |p: Option<&PrObservation>, c: &OwnPullRequest| ci_event(p, c, now, false);
        // Running, then over: passed / failed / error, with a key of the head.
        let passed = ev(
            Some(&seen("h1", Some("PENDING"))),
            &pr("h1", Some("SUCCESS")),
        )
        .unwrap();
        assert_eq!(passed.kind, GithubEventKind::CiPassed);
        assert_eq!(passed.key, "ci:Noi/serpiff#5:h1:passed");
        assert_eq!(passed.head.as_deref(), Some("h1"));
        for (before, after, kind) in [
            ("PENDING", "FAILURE", GithubEventKind::CiFailed),
            ("EXPECTED", "ERROR", GithubEventKind::CiFailed),
            ("EXPECTED", "SUCCESS", GithubEventKind::CiPassed),
        ] {
            let e = ev(Some(&seen("h1", Some(before))), &pr("h1", Some(after))).unwrap();
            assert_eq!(e.kind, kind);
        }
        // Never seen, seen only over, a new head, still running, no checks: nothing.
        assert!(ev(None, &pr("h1", Some("FAILURE"))).is_none());
        assert!(
            ev(
                Some(&seen("h1", Some("SUCCESS"))),
                &pr("h1", Some("FAILURE"))
            )
            .is_none()
        );
        assert!(
            ev(
                Some(&seen("h1", Some("PENDING"))),
                &pr("h2", Some("SUCCESS"))
            )
            .is_none()
        );
        assert!(
            ev(
                Some(&seen("h1", Some("PENDING"))),
                &pr("h1", Some("PENDING"))
            )
            .is_none()
        );
        assert!(ev(Some(&seen("h1", None)), &pr("h1", Some("SUCCESS"))).is_none());
        assert!(ev(Some(&seen("h1", Some("PENDING"))), &pr("h1", None)).is_none());
    }

    #[test]
    fn ci_first_seen_over_is_an_event_only_when_the_repo_was_watched_just_before() {
        let now = Timestamp::now();
        let fail = pr("h1", Some("FAILURE"));
        // A new pull request, or a push, seen with its checks over: told when watched.
        assert!(ci_event(None, &fail, now, false).is_none());
        let e = ci_event(None, &fail, now, true).unwrap();
        assert_eq!(e.kind, GithubEventKind::CiFailed);
        assert!(ci_event(Some(&seen("h0", Some("SUCCESS"))), &fail, now, true).is_some());
        assert!(ci_event(Some(&seen("h0", Some("SUCCESS"))), &fail, now, false).is_none());
        // Checks that had not appeared and are over now.
        assert!(ci_event(Some(&seen("h1", None)), &fail, now, true).is_some());
        // A head seen over before is not told again, watched or not; nor is one still running.
        assert!(ci_event(Some(&seen("h1", Some("SUCCESS"))), &fail, now, true).is_none());
        assert!(ci_event(None, &pr("h1", Some("PENDING")), now, true).is_none());
        assert!(ci_event(None, &pr("h1", None), now, true).is_none());
    }

    fn activity(items: Vec<Activity>) -> PullRequestActivity {
        PullRequestActivity {
            title: "Real title".into(),
            url: "u".into(),
            items,
        }
    }

    fn item(
        kind: ActivityKind,
        id: &str,
        author: &str,
        state: Option<&str>,
        body: &str,
    ) -> Activity {
        Activity {
            kind,
            id: id.into(),
            at: Timestamp::now().to_string(),
            url: format!("https://x/{id}"),
            body: body.into(),
            author: Some(author.into()),
            author_is_bot: author == "copilot",
            state: state.map(str::to_string),
            path: None,
        }
    }

    #[test]
    fn activity_leaves_the_owners_own_words_and_empty_commented_reviews() {
        let now = Timestamp::now();
        let items = vec![
            item(ActivityKind::Comment, "C1", "alice", None, "hi"),
            item(ActivityKind::Comment, "C2", "Noi", None, "mine"),
            item(ActivityKind::Comment, "C3", "copilot", None, "bot"),
            item(ActivityKind::Review, "R1", "bob", Some("COMMENTED"), ""),
            item(
                ActivityKind::Review,
                "R2",
                "bob",
                Some("COMMENTED"),
                " text ",
            ),
            item(ActivityKind::Review, "R3", "bob", Some("APPROVED"), ""),
            item(
                ActivityKind::Review,
                "R4",
                "bob",
                Some("CHANGES_REQUESTED"),
                "",
            ),
            item(ActivityKind::Review, "R5", "bob", Some("DISMISSED"), "x"),
            item(ActivityKind::Review, "R6", "noi", Some("APPROVED"), ""),
            item(
                ActivityKind::ReviewComment,
                "L1",
                "bob",
                None,
                &"x".repeat(2500),
            ),
        ];
        let events = activity_events(&pr("h", None), &activity(items), "noi", now);
        let ids: Vec<&str> = events.iter().map(|e| e.key.as_str()).collect();
        assert_eq!(ids, vec!["C1", "C3", "R2", "R3", "R4", "L1"]);
        assert_eq!(events[0].title, "Real title");
        assert!(events[1].author_is_bot);
        assert_eq!(events[5].body.chars().count(), 2000);
        assert!(events[5].body_truncated);
        assert_eq!(events[5].repo, "Noi/serpiff");
    }

    #[test]
    fn activity_older_than_the_keys_are_kept_is_not_an_event() {
        let now = Timestamp::now();
        let mut old = item(ActivityKind::Comment, "C1", "alice", None, "old");
        old.at = now
            .checked_sub(SignedDuration::from_hours(24 * 31))
            .unwrap()
            .to_string();
        let mut bad = item(ActivityKind::Comment, "C2", "alice", None, "bad time");
        bad.at = "yesterday".into();
        assert!(activity_events(&pr("h", None), &activity(vec![old, bad]), "noi", now).is_empty());
    }

    #[test]
    fn a_target_wants_what_its_kind_and_repos_and_time_allow() {
        let target =
            |ci: Option<&str>, comment: Option<&str>, repos: &[(&str, &str)]| GithubTarget {
                bot: BotId(1),
                settings: GithubSettings {
                    review_requested_since: None,
                    ci_failed_since: ci.map(str::to_string),
                    ci_passed_since: None,
                    comment_since: comment.map(str::to_string),
                    repos: GithubRepos::All,
                },
                repos: repos
                    .iter()
                    .map(|(o, n)| (o.to_string(), n.to_string()))
                    .collect(),
            };
        let repo = ("noi".to_string(), "serpiff".to_string());
        let mk = |kind, at: &str| NewGithubEvent {
            key: "k".into(),
            kind,
            repo: "noi/serpiff".into(),
            number: 1,
            title: String::new(),
            url: String::new(),
            author: None,
            author_is_bot: false,
            head: None,
            state: None,
            path: None,
            body: String::new(),
            body_truncated: false,
            occurred_at: at.into(),
        };
        let t = target(
            Some("2026-11-28T10:00:00Z"),
            Some("2026-11-28T10:00:00Z"),
            &[("Noi", "Serpiff")],
        );
        // A finished check has no time of its own; only a failure is on.
        assert!(wants(
            &t,
            &repo,
            &mk(GithubEventKind::CiFailed, "2000-01-01T00:00:00Z")
        ));
        assert!(!wants(
            &t,
            &repo,
            &mk(GithubEventKind::CiPassed, "2999-01-01T00:00:00Z")
        ));
        // Comments: strictly after the time of turning on, in every kind of it.
        assert!(wants(
            &t,
            &repo,
            &mk(GithubEventKind::Review, "2026-11-28T10:00:01Z")
        ));
        assert!(!wants(
            &t,
            &repo,
            &mk(GithubEventKind::Comment, "2026-11-28T10:00:00Z")
        ));
        assert!(!wants(
            &t,
            &repo,
            &mk(GithubEventKind::ReviewComment, "2026-11-28T09:59:59Z")
        ));
        // Another repository.
        let other = ("noi".to_string(), "other".to_string());
        assert!(!wants(&t, &other, &mk(GithubEventKind::CiFailed, "x")));
    }
}
