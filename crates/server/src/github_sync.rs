//! GitHub Viewed-sync syncer: a background task that reconciles a PR
//! session's local Viewed state with GitHub's `viewerViewedState`, per
//! docs/design.md §16 "GitHub 連携". Structured like `crate::poller` (a
//! `tokio::spawn`ed loop, `select!`ed against `state.shutdown`), but woken
//! primarily by `state.github_sync` (a `Notify`) rather than purely on a
//! timer — every trigger in the design doc's table marks a session and
//! notifies, and this loop just processes whatever session(s) that leaves
//! `Pending`/`Import`.

use std::collections::HashSet;
use std::time::Duration;

use tokio::task::JoinHandle;
use tokio::time::{Interval, MissedTickBehavior};

use serpiff_core::config::{Config, TokenSource};
use serpiff_core::git::Sha;
use serpiff_core::github;
use serpiff_core::store::{GithubSyncState, GithubSyncStatus, SessionId, SessionKind};

use crate::blocking_core;
use crate::state::{AppState, Event};

/// GitHub Viewed syncer configuration, built from [`Config`] via
/// [`SyncerConfig::from_config`].
#[derive(Debug, Clone)]
pub struct SyncerConfig {
    /// Where to obtain a GitHub API token.
    pub token_source: TokenSource,
    /// Fallback periodic tick interval (same source as the poller's own —
    /// `config.poll_interval_secs` — since a session that missed its
    /// `Notify` wake for any reason should still get picked up eventually).
    /// `Duration::ZERO` disables the periodic tick entirely; the syncer
    /// still reacts to `Notify` wakes in that case.
    pub interval: Duration,
    /// Whether GitHub Viewed sync is on at all (`config.github_viewed_sync`).
    pub enabled: bool,
    /// How long a `Notify` wake waits before the reconcile actually runs,
    /// so a burst of Viewed toggles (a reviewer ticking files one after
    /// another) becomes one read + one aligned mutation instead of a
    /// request pair per tick (docs/design.md §16 "照合（syncer）"). Only
    /// `Notify` wakes wait; the periodic tick runs at once. `Duration::ZERO`
    /// for tests.
    pub debounce: Duration,
}

/// The default [`SyncerConfig::debounce`]: Viewed doesn't need to reach
/// GitHub the instant it's ticked, and 5 s is long enough to swallow a
/// run of consecutive ticks.
pub const SYNC_DEBOUNCE: Duration = Duration::from_secs(5);

impl SyncerConfig {
    /// Builds a [`SyncerConfig`] from `config`.
    pub fn from_config(config: &Config) -> SyncerConfig {
        SyncerConfig {
            token_source: config.github_token,
            interval: Duration::from_secs(config.poll_interval_secs),
            enabled: config.github_viewed_sync,
            debounce: SYNC_DEBOUNCE,
        }
    }
}

/// Spawns the GitHub Viewed-sync syncer as a background task. Returns
/// immediately (logging at `info`) without ever ticking if `config.enabled`
/// is `false` — callers always spawn this unconditionally (unlike the
/// poller, which itself decides whether to spawn at all) and let the task
/// self-terminate.
pub fn spawn_github_syncer(state: AppState, config: SyncerConfig) -> JoinHandle<()> {
    tokio::spawn(run_syncer(state, config))
}

async fn run_syncer(state: AppState, config: SyncerConfig) {
    if !config.enabled {
        tracing::info!("GitHub Viewed sync disabled (github_viewed_sync = false)");
        return;
    }
    tracing::info!(
        interval_secs = config.interval.as_secs_f64(),
        "GitHub Viewed syncer starting"
    );

    let mut ticker = if config.interval.is_zero() {
        None
    } else {
        let mut t = tokio::time::interval(config.interval);
        // Same reasoning as the poller's own ticker: nothing to "catch up"
        // on, the next tick already reflects current state.
        t.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Some(t)
    };

    // Same "warn once per outage" pattern as the poller: set on the first
    // token failure this run, cleared on the next success.
    let mut token_warned = false;
    loop {
        let woken_by_notify = tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = state.github_sync.notified() => true,
            _ = tick_or_pending(&mut ticker) => false,
        };
        if woken_by_notify && !config.debounce.is_zero() {
            tokio::select! {
                _ = state.shutdown.cancelled() => break,
                _ = tokio::time::sleep(config.debounce) => {}
            }
            // Marks that arrived while we slept are already covered by the
            // run below (it reads the store after the sleep), so consume
            // the permit they stored instead of letting it trigger a second,
            // read-only reconcile right after this one. A mark that lands
            // *during* the run still re-wakes us: its `notify_one` comes
            // after this point, and the `github_sync_seq` compare-and-set
            // keeps the run from claiming `clean` over it.
            tokio::select! {
                biased;
                _ = state.github_sync.notified() => {}
                _ = std::future::ready(()) => {}
            }
        }
        // A second, independent `select!` (mirroring the poller) so a
        // shutdown arriving mid-run abandons it promptly rather than
        // waiting out whatever GitHub call it's in the middle of.
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = run_once(&state, config.token_source, &mut token_warned) => {}
        }
    }
    tracing::info!("GitHub Viewed syncer stopped");
}

/// Resolves once `ticker`'s next tick fires, or never if `ticker` is `None`
/// (a zero `poll_interval_secs`) — lets the syncer's main `select!` treat
/// "no periodic tick configured" and "waiting for the next one" uniformly.
async fn tick_or_pending(ticker: &mut Option<Interval>) {
    match ticker {
        Some(t) => {
            t.tick().await;
        }
        None => std::future::pending::<()>().await,
    }
}

/// What [`sync_one`] should do next, given whether sync applies at all and
/// whether the freshly-fetched remote head matches the session's tracked
/// one — pure (no network/store access), so this decision is unit-testable
/// without mocking GraphQL. See docs/design.md §16 "照合（syncer）", step 3.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionSyncPlan {
    /// Not a `pull_request` session, or sync is disabled: mark `Clean` and
    /// stop.
    NotApplicable,
    /// `remote_head` doesn't match the session's tracked head: leave the
    /// stored sync state as-is, clear any `error`, and stop — a later
    /// refresh (the poller, or a manual one) will re-wake the syncer once
    /// the session catches up.
    WaitForHead,
    /// Heads match: go ahead and reconcile.
    Reconcile,
}

fn plan_session_sync(
    is_pull_request: bool,
    enabled: bool,
    session_head: &Sha,
    remote_head: &Sha,
) -> SessionSyncPlan {
    if !is_pull_request || !enabled {
        SessionSyncPlan::NotApplicable
    } else if session_head != remote_head {
        SessionSyncPlan::WaitForHead
    } else {
        SessionSyncPlan::Reconcile
    }
}

/// Runs one wake of the syncer: lists every session whose `github_sync` is
/// not `'clean'` and processes each in turn. A failure listing sessions is
/// logged and ends this run early (there's nothing to iterate); a failure
/// processing one session is contained to that session (logged inside
/// [`sync_one`]) and never stops the rest.
async fn run_once(state: &AppState, token_source: TokenSource, token_warned: &mut bool) {
    let session_ids =
        match blocking_core(&state.service, |s| s.store().list_github_sync_not_clean()).await {
            Ok(ids) => ids,
            Err(e) => {
                tracing::warn!(error = %e, "github sync: failed to list pending sessions");
                return;
            }
        };
    for id in session_ids {
        sync_one(state, id, token_source, token_warned).await;
    }
}

/// Processes one session's GitHub Viewed sync, per docs/design.md §16's
/// numbered steps: load the session (skip/Clean if not applicable), obtain
/// a token, read GitHub's current Viewed state, bail if the head doesn't
/// match yet, import GitHub's Viewed marks if this is the session's first
/// sync (`Import`), then reconcile local -> GitHub. Every early return
/// persists whatever `(state, error)` the step reached via [`finish`],
/// which also broadcasts `Event::SessionUpdated` if that pair actually
/// changed.
async fn sync_one(
    state: &AppState,
    id: SessionId,
    token_source: TokenSource,
    token_warned: &mut bool,
) {
    let session = match blocking_core(&state.service, move |s| s.store().get_session(id)).await {
        Ok(Some(session)) => session,
        Ok(None) => return, // Deleted between listing and now.
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to load session");
            return;
        }
    };

    let is_pull_request = matches!(session.kind, SessionKind::PullRequest { .. });
    let enabled = is_pull_request && state.service.config().github_viewed_sync;

    let current = match blocking_core(&state.service, move |s| s.store().get_github_sync(id)).await
    {
        Ok(status) => status,
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to load sync status");
            return;
        }
    };

    if !enabled {
        finish(state, id, &current, GithubSyncState::Clean, None).await;
        return;
    }
    let SessionKind::PullRequest { number } = session.kind else {
        unreachable!("checked by `enabled` above");
    };

    let repo_id = session.repo_id;
    let repo = match blocking_core(&state.service, move |s| {
        s.store()
            .get_repo(repo_id)?
            .ok_or(serpiff_core::Error::NotFound("repo", repo_id.0))
    })
    .await
    {
        Ok(repo) => repo,
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to load repo");
            return;
        }
    };

    let token = match github::token(token_source).await {
        Ok(t) => {
            *token_warned = false;
            t
        }
        Err(e) => {
            if *token_warned {
                tracing::debug!(
                    error = %e,
                    session_id = id.0,
                    "github sync: still failed to obtain a GitHub token"
                );
            } else {
                tracing::warn!(
                    error = %e,
                    session_id = id.0,
                    "github sync: failed to obtain a GitHub token \
                     (repeated failures are logged at debug level until one succeeds)"
                );
                *token_warned = true;
            }
            finish(state, id, &current, current.state, Some(e.to_string())).await;
            return;
        }
    };

    let remote = match github::pull_request_viewed_state(&token, &repo.owner, &repo.name, number)
        .await
    {
        Ok(remote) => remote,
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to read PR Viewed state");
            finish(state, id, &current, current.state, Some(e.to_string())).await;
            return;
        }
    };

    match plan_session_sync(true, true, &session.head_sha, &remote.head_sha) {
        SessionSyncPlan::WaitForHead => {
            tracing::debug!(
                session_id = id.0,
                "github sync: waiting for the session to catch up with the PR's new head"
            );
            finish(state, id, &current, current.state, None).await;
            return;
        }
        SessionSyncPlan::NotApplicable | SessionSyncPlan::Reconcile => {}
    }

    // docs/design.md §23: the files that are auto-viewed right now. Computed
    // once per run: importing (below) only touches other files, so the same
    // set serves both the import filter and the reconcile.
    let auto_paths: HashSet<String> = match blocking_core(&state.service, move |s| {
        s.auto_viewed_paths(id)
    })
    .await
    {
        Ok(paths) => paths,
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to list auto-viewed paths");
            finish(state, id, &current, current.state, Some(e.to_string())).await;
            return;
        }
    };

    if current.state == GithubSyncState::Import
        && !import_viewed(
            state,
            id,
            &current,
            &session.head_sha,
            // An auto-viewed file is not imported (it would become a
            // hand-made Viewed and stop being auto).
            paths_to_import(&remote.files, &auto_paths),
        )
        .await
    {
        return;
    }

    let local_viewed: HashSet<String> = match blocking_core(&state.service, move |s| {
        s.store().list_viewed_paths(id)
    })
    .await
    {
        Ok(mut paths) => {
            paths.extend(auto_paths);
            paths
        }
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to list local Viewed paths");
            finish(state, id, &current, current.state, Some(e.to_string())).await;
            return;
        }
    };
    let plan = github::plan_viewed_sync(&local_viewed, &remote.files);

    match github::set_files_viewed(&token, &remote.node_id, &plan.marks, &plan.unmarks).await {
        Ok(failures) if failures.is_empty() => {
            finish(state, id, &current, GithubSyncState::Clean, None).await;
        }
        Ok(failures) => {
            let first = &failures[0];
            let message = format!(
                "{} files failed: {}: {}",
                failures.len(),
                first.path,
                first.message
            );
            tracing::warn!(session_id = id.0, %message, "github sync: some files failed to sync");
            finish(state, id, &current, GithubSyncState::Pending, Some(message)).await;
        }
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to send Viewed mutations");
            finish(state, id, &current, current.state, Some(e.to_string())).await;
        }
    }
}

/// The paths an `Import` run brings over from GitHub: the ones GitHub has
/// as Viewed, except the files that are auto-viewed right now
/// (docs/design.md §23) — importing one would turn it into a hand-made
/// Viewed and end its auto status.
fn paths_to_import(files: &[github::FileViewedState], auto_paths: &HashSet<String>) -> Vec<String> {
    files
        .iter()
        .filter(|f| f.state == github::ViewedState::Viewed && !auto_paths.contains(&f.path))
        .map(|f| f.path.clone())
        .collect()
}

/// The import step (docs/design.md §16 "照合（syncer）" 4.): marks `paths`
/// Viewed and collapsed (like the file header's checkbox), each checked
/// against `head`, the head the remote state was matched with. A file that
/// was already Viewed locally before this run is not written again, so its
/// file row and declarations keep their open/closed state: an import is
/// retried after a `head_moved` or an error, and the user may have opened
/// the file in between. Returns `false` when the run is over (already
/// finished here): a `head_moved` is not an error, the state stays `import`
/// and a later sync imports again; any other error is recorded. `true`
/// means go on.
async fn import_viewed(
    state: &AppState,
    id: SessionId,
    current: &GithubSyncStatus,
    head: &Sha,
    paths: Vec<String>,
) -> bool {
    // Read once, before the first write: the files Viewed before this run.
    let already_viewed: HashSet<String> = match blocking_core(&state.service, move |s| {
        s.store().list_viewed_paths(id)
    })
    .await
    {
        Ok(paths) => paths,
        Err(e) => {
            tracing::warn!(error = %e, session_id = id.0, "github sync: failed to list local Viewed paths before the import");
            finish(state, id, current, current.state, Some(e.to_string())).await;
            return false;
        }
    };
    for path in paths {
        let head = head.clone();
        // Fully Viewed already (every changed unit viewed, hashes matching):
        // writing again would only fold its declarations again.
        if already_viewed.contains(&path) {
            continue;
        }
        match blocking_core(&state.service, move |s| {
            s.set_file_state(id, &path, Some(true), Some(true), Some(&head))
        })
        .await
        {
            Ok(_) => {}
            // Same as `WaitForHead`: not an error. The state stays `Import`,
            // so the sync after the session caught up imports again.
            Err(serpiff_core::Error::ViewedHeadMoved) => {
                tracing::debug!(
                    session_id = id.0,
                    "github sync: the session's head moved during the import, waiting for it to catch up"
                );
                finish(state, id, current, current.state, None).await;
                return false;
            }
            Err(serpiff_core::Error::FileNotInDiff(path)) => {
                tracing::debug!(
                    session_id = id.0,
                    path,
                    "github sync: imported Viewed path is not in the diff, skipping"
                );
            }
            Err(e) => {
                tracing::warn!(error = %e, session_id = id.0, "github sync: import failed");
                finish(state, id, current, current.state, Some(e.to_string())).await;
                return false;
            }
        }
    }
    true
}

/// Persists `(new_state, new_error)` for `id` and, if that pair actually
/// differs from `before`, broadcasts `Event::SessionUpdated` — the syncer's
/// one write path, shared by every step of [`sync_one`] that concludes a
/// session's processing for this wake. A failure to persist is logged and
/// swallowed (there is nothing more this run can do about it; the session
/// stays in `list_github_sync_not_clean` and gets retried on the next
/// wake).
///
/// A write to `(Clean, None)` — the one write that claims the session is
/// fully caught up — goes through [`serpiff_core::store::Store::finish_github_sync_clean`]'s
/// compare-and-set against `before.seq` instead of the plain unconditional
/// write every other outcome uses: docs/design.md §16's `github_sync_seq`
/// rule exists exactly so a toggle that lands while this reconcile's
/// GraphQL round trip was in flight (bumping the seq via
/// `SessionService::request_github_sync`, and re-notifying `state.github_sync`
/// in the process) isn't silently overwritten back to `Clean` by this now-stale
/// success. When the compare-and-set doesn't apply, the session is simply
/// left as it is (already `Pending`/`Import` from that concurrent bump) —
/// no further action needed here, since that bump's own `Notify` permit is
/// already what re-runs the syncer's loop for it.
async fn finish(
    state: &AppState,
    id: SessionId,
    before: &GithubSyncStatus,
    new_state: GithubSyncState,
    new_error: Option<String>,
) {
    if new_state == GithubSyncState::Clean && new_error.is_none() {
        let expected_seq = before.seq;
        let applied = match blocking_core(&state.service, move |s| {
            s.store().finish_github_sync_clean(id, expected_seq)
        })
        .await
        {
            Ok(applied) => applied,
            Err(e) => {
                tracing::warn!(error = %e, session_id = id.0, "github sync: failed to persist sync result");
                return;
            }
        };
        if !applied {
            tracing::debug!(
                session_id = id.0,
                "github sync: skipped a stale Clean write — a newer re-sync request is already pending"
            );
            return;
        }
        if before.state != GithubSyncState::Clean || before.error.is_some() {
            let _ = state.events.send(Event::SessionUpdated { session_id: id });
        }
        return;
    }

    let changed = before.state != new_state || before.error != new_error;
    let write_error = new_error.clone();
    if let Err(e) = blocking_core(&state.service, move |s| {
        s.store().set_github_sync(id, new_state, write_error)
    })
    .await
    {
        tracing::warn!(error = %e, session_id = id.0, "github sync: failed to persist sync result");
        return;
    }
    if changed {
        let _ = state.events.send(Event::SessionUpdated { session_id: id });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha(hex_prefix: &str) -> Sha {
        let full = format!("{hex_prefix:0<40}");
        full.parse().expect("valid test sha")
    }

    #[test]
    fn plan_session_sync_not_applicable_when_not_a_pull_request() {
        assert_eq!(
            plan_session_sync(false, true, &sha("a"), &sha("a")),
            SessionSyncPlan::NotApplicable
        );
    }

    #[test]
    fn plan_session_sync_not_applicable_when_disabled() {
        assert_eq!(
            plan_session_sync(true, false, &sha("a"), &sha("a")),
            SessionSyncPlan::NotApplicable
        );
    }

    #[test]
    fn plan_session_sync_waits_for_a_mismatched_head() {
        assert_eq!(
            plan_session_sync(true, true, &sha("a"), &sha("b")),
            SessionSyncPlan::WaitForHead
        );
    }

    #[test]
    fn import_skips_auto_viewed_paths_and_non_viewed_files() {
        let file = |path: &str, state| github::FileViewedState {
            path: path.to_string(),
            state,
        };
        let files = vec![
            file("gen.go", github::ViewedState::Viewed),
            file("a.go", github::ViewedState::Viewed),
            file("b.go", github::ViewedState::Unviewed),
            file("c.go", github::ViewedState::Dismissed),
        ];
        let auto: HashSet<String> = ["gen.go".to_string()].into();
        assert_eq!(paths_to_import(&files, &auto), vec!["a.go".to_string()]);
        assert_eq!(
            paths_to_import(&files, &HashSet::new()),
            vec!["gen.go".to_string(), "a.go".to_string()]
        );
    }

    #[test]
    fn plan_session_sync_reconciles_on_a_matching_head() {
        assert_eq!(
            plan_session_sync(true, true, &sha("a"), &sha("a")),
            SessionSyncPlan::Reconcile
        );
    }

    // -- `finish`'s compare-and-set (docs/design.md §16) -------------------
    //
    // `finish` never touches GraphQL/the network at all — it's a pure
    // store-write-plus-broadcast — so these run against a real `AppState`
    // (an in-memory `Store`, a session inserted directly, no git repo or
    // GitHub call needed) rather than a token/mocked-server setup.

    use std::path::PathBuf;
    use std::sync::Arc;

    use serpiff_core::config::{Config, LspConfigToml, TokenSource};
    use serpiff_core::lsp::{LspManager, LspManagerConfig};
    use serpiff_core::session::SessionService;
    use serpiff_core::store::{NewRepo, NewSession, Store, WorktreeMode};
    use tokio::sync::{Notify, broadcast};
    use tokio_util::sync::CancellationToken;

    /// Builds an `AppState` over a fresh in-memory store with one
    /// `pull_request` session already inserted (no git repo, no worktree —
    /// `finish` never touches either), plus a broadcast subscriber to
    /// assert on `Event::SessionUpdated`.
    fn a_pr_app_state() -> (AppState, SessionId, broadcast::Receiver<Event>) {
        let store = Store::open_in_memory().expect("open store");
        let repo_id = store
            .insert_repo(&NewRepo {
                path: PathBuf::from("/repo"),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .expect("insert repo");
        let session_id = store
            .insert_session(&NewSession {
                repo_id,
                kind: SessionKind::PullRequest { number: 1 },
                title: None,
                base_ref: "origin/main".to_string(),
                head_sha: sha("aaa"),
                merge_base_sha: sha("bbb"),
                worktree_path: PathBuf::from("/wt"),
                worktree_mode: WorktreeMode::Managed,
            })
            .expect("insert session");

        let (state, sub) = app_state_over(store, test_config());
        (state, session_id, sub)
    }

    fn test_config() -> Config {
        Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: PathBuf::from("/worktrees"),
            github_token: TokenSource::Env,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: PathBuf::from("/lfs-cache"),
            cargo_target_root: PathBuf::from("/cargo-target"),
            kotlin_lsp_root: PathBuf::from("/kotlin-lsp"),
            swiftpm_scratch_root: PathBuf::from("/swiftpm-scratch"),
            jdtls_data_root: PathBuf::from("/jdtls"),
            roslyn_artifacts_root: PathBuf::from("/csharp"),
            clangd_data_root: PathBuf::from("/cpp"),
            xcode_data_root: PathBuf::from("/xcode"),
            lsp_orphans_root: PathBuf::from("/lsp-orphans"),
            setup_logs_root: PathBuf::from("/setup-logs"),
            storybook_root: PathBuf::from("/storybook"),
            bot_avatars_root: PathBuf::from("/bot-avatars"),
            lsp: LspConfigToml::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: std::path::PathBuf::from("/nonexistent/serpiff-develop"),
            suggestions: Default::default(),
        }
    }

    /// An `AppState` over `store`. `config` is usually [`test_config`], adjusted
    /// by the caller (e.g. a real `worktree_root`).
    fn app_state_over(store: Store, config: Config) -> (AppState, broadcast::Receiver<Event>) {
        let lsp_config = LspManagerConfig {
            enabled: false,
            ..crate::lsp_manager_config(&config)
        };
        let service = Arc::new(SessionService::new(store, config));
        let (events, sub) = broadcast::channel(8);
        let state = AppState {
            storybook: crate::storybook::StorybookRegistry::new(Arc::clone(&service)),
            suggestions: Default::default(),
            questions: Default::default(),
            terminal: Default::default(),
            claude_chat: Default::default(),
            commit_worktrees: Default::default(),
            setup: Default::default(),
            clones: Default::default(),
            service,
            lsp: Arc::new(LspManager::new(lsp_config)),
            events,
            shutdown: CancellationToken::new(),
            github_sync: Arc::new(Notify::new()),
            auth_token: None,
            open_session: None,
            cli_errors: None,
            whats_new: None,
            chat_resume: None,
            lfs_batch_base_url: None,
            lfs_github_token_override: None,
            lsp_trust_cache: Default::default(),
            call_marks: Default::default(),
            polled_at: Default::default(),
            recent_reviews: Default::default(),
            review_requests: Default::default(),
            removing_sessions: Default::default(),
            github_api_override: None,
            consent: None,
            lsp_updates: Default::default(),
            voice: Default::default(),
            keep_awake: Default::default(),
            remote: Default::default(),
            tailscale: Default::default(),
        };
        (state, sub)
    }

    #[tokio::test]
    async fn finish_skips_a_stale_clean_write_and_does_not_broadcast() {
        let (state, session_id, mut sub) = a_pr_app_state();
        let before = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");
        // Simulate a concurrent toggle (`request_github_sync`) bumping the
        // seq while this reconcile's (imaginary) GraphQL round trip was in
        // flight.
        state
            .service
            .store()
            .bump_github_sync(session_id, GithubSyncState::Pending, None)
            .expect("concurrent bump");

        finish(&state, session_id, &before, GithubSyncState::Clean, None).await;

        let status = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");
        assert_eq!(
            status.state,
            GithubSyncState::Pending,
            "the stale Clean write must not apply"
        );
        assert!(
            sub.try_recv().is_err(),
            "no SessionUpdated for a write that didn't apply"
        );
    }

    #[tokio::test]
    async fn finish_applies_a_fresh_clean_write_and_broadcasts() {
        let (state, session_id, mut sub) = a_pr_app_state();
        let before = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");

        finish(&state, session_id, &before, GithubSyncState::Clean, None).await;

        let status = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");
        assert_eq!(status.state, GithubSyncState::Clean);
        assert_eq!(status.error, None);
        match sub.try_recv() {
            Ok(Event::SessionUpdated { session_id: sid }) => assert_eq!(sid, session_id),
            other => panic!("expected SessionUpdated, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn finish_a_non_clean_write_is_unconditional_and_survives_a_concurrent_bump() {
        let (state, session_id, mut sub) = a_pr_app_state();
        let before = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");
        state
            .service
            .store()
            .bump_github_sync(session_id, GithubSyncState::Pending, None)
            .expect("concurrent bump");

        finish(
            &state,
            session_id,
            &before,
            GithubSyncState::Pending,
            Some("boom".to_string()),
        )
        .await;

        let status = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");
        assert_eq!(status.state, GithubSyncState::Pending);
        assert_eq!(status.error, Some("boom".to_string()));
        assert!(sub.try_recv().is_ok(), "state/error pair did change");
    }

    #[tokio::test]
    async fn import_stops_without_an_error_when_the_head_moved() {
        let (state, session_id, _sub) = a_pr_app_state();
        state
            .service
            .store()
            .bump_github_sync(session_id, GithubSyncState::Import, None)
            .expect("mark import");
        let current = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");
        assert_eq!(current.state, GithubSyncState::Import);

        // The session's head is `aaa…`; the import matched `bbb…`. This
        // relies on `set_file_state` checking the head before it looks at the
        // repo (the fixture's `/repo` does not exist), and `error == None`
        // below tells this apart from the run stopping on some other error.
        let proceed = import_viewed(
            &state,
            session_id,
            &current,
            &sha("bbb"),
            vec!["a.txt".to_string()],
        )
        .await;

        assert!(!proceed, "the run is over");
        let status = state
            .service
            .store()
            .get_github_sync(session_id)
            .expect("get");
        assert_eq!(status.state, GithubSyncState::Import, "stays import");
        assert_eq!(status.error, None, "head_moved is not recorded as an error");
    }

    // -- import_viewed (docs/design.md §16 "照合（syncer）" 4.) -------------
    //
    // These use a real git repo and a local-branch session, since the import
    // writes file and declaration states from the actual diff.

    /// A real repo (`main` and `feature`) with a local-branch session on it:
    /// `a.go` and `d.go` have `Foo` changed, `b.txt` and `c.txt` are changed. `import_viewed`
    /// only needs the session's id and head, not a pull request.
    fn a_real_session() -> (
        AppState,
        SessionId,
        Sha,
        tempfile::TempDir,
        tempfile::TempDir,
    ) {
        use serpiff_core::session::{CreateSession, SessionKind};
        use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

        let (repo_dir, _repo) = init_repo();
        let base_go = "package foo\n\nfunc Foo() {\n\treturn 1\n}\n\nfunc Bar() {\n\treturn 2\n}\n";
        write_file(repo_dir.path(), "a.go", base_go);
        write_file(repo_dir.path(), "d.go", base_go);
        write_file(repo_dir.path(), "b.txt", "b\n");
        write_file(repo_dir.path(), "c.txt", "c\n");
        commit_all(repo_dir.path(), "base");
        run(repo_dir.path(), &["checkout", "-q", "-b", "feature"]);
        write_file(
            repo_dir.path(),
            "a.go",
            &base_go.replace("return 1", "return 100"),
        );
        write_file(
            repo_dir.path(),
            "d.go",
            &base_go.replace("return 1", "return 100"),
        );
        write_file(repo_dir.path(), "b.txt", "b2\n");
        write_file(repo_dir.path(), "c.txt", "c2\n");
        commit_all(repo_dir.path(), "feature work");
        run(repo_dir.path(), &["checkout", "-q", "main"]);

        let wt_dir = tempfile::TempDir::new().expect("worktrees tempdir");
        let store = Store::open_in_memory().expect("open store");
        let repo_id = store
            .insert_repo(&NewRepo {
                path: repo_dir.path().to_path_buf(),
                owner: "o".to_string(),
                name: "r".to_string(),
                worktree_root: None,
            })
            .expect("insert repo");
        let mut config = test_config();
        config.worktree_root = wt_dir.path().to_path_buf();
        let (state, _sub) = app_state_over(store, config);
        let session = state
            .service
            .create_session(CreateSession {
                repo_id,
                kind: SessionKind::LocalBranch {
                    name: "feature".to_string(),
                },
                title: None,
                base_ref: Some("main".to_string()),
                external_worktree: None,
            })
            .expect("create session");
        (state, session.id, session.head_sha, repo_dir, wt_dir)
    }

    #[tokio::test]
    async fn import_collapses_newly_viewed_files_and_keeps_an_open_one_open() {
        let (state, id, head, _repo, _wt) = a_real_session();
        // `b.txt` was Viewed and open before the import (the user opened it
        // during an earlier, interrupted run).
        state
            .service
            .store()
            .upsert_file_state(
                id,
                "b.txt",
                serpiff_core::store::FileStatePatch {
                    viewed: Some(true),
                    collapsed: Some(false),
                    ..Default::default()
                },
            )
            .expect("viewed and open");
        // `d.go` was Viewed with its changed declaration open.
        state
            .service
            .set_file_state(id, "d.go", Some(true), Some(true), Some(&head))
            .expect("view d.go");
        state
            .service
            .store()
            .upsert_file_state(
                id,
                "d.go",
                serpiff_core::store::FileStatePatch {
                    collapsed: Some(false),
                    ..Default::default()
                },
            )
            .expect("open d.go");
        state
            .service
            .store()
            .upsert_decl_state(
                id,
                "d.go",
                "func:Foo",
                serpiff_core::store::DeclStatePatch {
                    collapsed: Some(false),
                    ..Default::default()
                },
            )
            .expect("open Foo");
        let d_before = state.service.store().list_decl_states(id, "d.go").unwrap();
        assert!(
            d_before.iter().all(|d| d.viewed && !d.collapsed),
            "precondition: {d_before:?}"
        );
        let current = state.service.store().get_github_sync(id).expect("get");

        let proceed = import_viewed(
            &state,
            id,
            &current,
            &head,
            vec![
                "a.go".to_string(),
                "b.txt".to_string(),
                "c.txt".to_string(),
                "d.go".to_string(),
            ],
        )
        .await;
        assert!(proceed);

        let store = state.service.store();
        for path in ["a.go", "c.txt"] {
            let f = store.get_file_state(id, path).unwrap().expect("row");
            assert!(f.viewed && f.collapsed, "{path}: {f:?}");
        }
        let b = store.get_file_state(id, "b.txt").unwrap().expect("row");
        assert!(b.viewed && !b.collapsed, "b.txt stays open: {b:?}");
        // The changed declaration of the Go file is folded too; the
        // unchanged one is not.
        let decls = store.list_decl_states(id, "a.go").unwrap();
        let collapsed_of = |key: &str| decls.iter().find(|d| d.key == key).map(|d| d.collapsed);
        assert_eq!(collapsed_of("func:Foo"), Some(true));
        assert_eq!(collapsed_of("func:Bar"), Some(false));
        // The already Viewed Go file is not written again: file row and
        // declarations stay open.
        let d = store.get_file_state(id, "d.go").unwrap().expect("row");
        assert!(d.viewed && !d.collapsed, "d.go stays open: {d:?}");
        assert_eq!(store.list_decl_states(id, "d.go").unwrap(), d_before);
    }
}
