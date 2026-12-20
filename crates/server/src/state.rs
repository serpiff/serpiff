//! Shared application state and the event type broadcast over SSE.

use serde::Serialize;
use serpiff_core::git::Sha;
use serpiff_core::lsp::LspManager;
use serpiff_core::session::SessionService;
use serpiff_core::store::{RepoId, SessionId};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, broadcast};
use tokio_util::sync::CancellationToken;

/// The app's "an open request changed state; bring the window forward and tell
/// the web to fetch it" callback — see [`OpenRequests`]. Never blocks: it only
/// schedules the window work. Same shape as [`CliErrorsHook`] (notify only).
pub type OpenSessionHook = Arc<dyn Fn() + Send + Sync>;

/// Longest `target` / `message` of a `serp` failure, in bytes (`POST
/// /api/cli-errors`, and the `target` of `POST /api/open-requests`).
pub const MAX_FIELD_BYTES: usize = 8 * 1024;

/// Cuts `text` to at most `max` bytes at a UTF-8 character boundary.
pub fn truncate_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// How many finished `POST /api/open-requests` results are kept for
/// `GET /api/open-requests/{id}`; older ones are dropped first.
pub const OPEN_RESULTS_MAX: usize = 20;

/// What an open request opens the session for (docs/design.md §62): the
/// Review screen or the Develop mode (`POST /api/open-requests`' `mode`; the
/// window switches on it, `GET /api/open`'s `mode`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenMode {
    #[default]
    Review,
    Develop,
}

/// How far an open request got (`state` of `GET /api/open-requests/{id}`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OpenState {
    Running,
    Done,
    Failed,
}

/// `GET /api/open-requests/{id}`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OpenResult {
    pub state: OpenState,
    /// The session as `GET /api/sessions/{id}` reports it, once done.
    pub session: Option<serde_json::Value>,
    /// Whether the session existed before this request.
    pub existed: bool,
    /// Lines `serp` used to print to stderr (registered a repo, reused a
    /// worktree, ...).
    pub notes: Vec<String>,
    /// Why it failed (the line `serp` used to print to stderr).
    pub message: Option<String>,
}

/// The last request that succeeded, as `GET /api/open` reports it. Either a
/// session to open (`session_id`), or, for a Develop open of a PR that has no
/// Develop session (docs/design.md §37 "Review と Develop のどちらで開くか"),
/// the PR whose `New worktree` dialog the window opens (`develop_pr`, with
/// `session_id` `None`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LastOpen {
    /// The id of the request (`POST /api/open-requests`' `id`).
    pub seq: u64,
    pub session_id: Option<SessionId>,
    pub mode: OpenMode,
    /// `(repo, PR number)`.
    pub develop_pr: Option<(RepoId, u64)>,
}

impl LastOpen {
    /// A request that opened a session.
    pub fn session(seq: u64, session_id: SessionId, mode: OpenMode) -> Self {
        Self {
            seq,
            session_id: Some(session_id),
            mode,
            develop_pr: None,
        }
    }
}

#[derive(Default)]
struct OpenInner {
    next_id: u64,
    /// Ids accepted and not finished, with the mode each was asked for.
    running: std::collections::HashMap<u64, OpenMode>,
    /// The last request that succeeded; read (not emptied) by `GET /api/open`,
    /// replaced by the next success.
    last_opened: Option<LastOpen>,
    /// Finished requests, oldest first, at most [`OPEN_RESULTS_MAX`].
    finished: std::collections::VecDeque<(u64, OpenResult)>,
}

/// One accepted, unfinished request. Finishing consumes it; dropping it
/// unfinished (a panic anywhere, a runtime shutting down) ends the request as
/// failed so it never stays `running` and `opening` never sticks.
pub struct OpenTicket {
    requests: Arc<OpenRequests>,
    id: u64,
    done: bool,
}

impl OpenTicket {
    pub fn id(&self) -> u64 {
        self.id
    }

    /// Succeeded: `session_id` and `mode` (with this request's id) are what
    /// `GET /api/open` hands to the window.
    pub fn done(mut self, session_id: SessionId, mode: OpenMode, result: OpenResult) {
        self.done = true;
        self.requests.finish(
            self.id,
            result,
            Some(LastOpen::session(self.id, session_id, mode)),
        );
    }

    /// Succeeded by asking the window to open the `New worktree` dialog for
    /// PR `number` of `repo_id` (a Develop open that found no session;
    /// docs/design.md §37). `result` has no session.
    pub fn done_develop_pr(mut self, repo_id: RepoId, number: u64, result: OpenResult) {
        self.done = true;
        let last = LastOpen {
            seq: self.id,
            session_id: None,
            mode: OpenMode::Develop,
            develop_pr: Some((repo_id, number)),
        };
        self.requests.finish(self.id, result, Some(last));
    }

    /// Failed with `result` (state `Failed`).
    pub fn failed(mut self, result: OpenResult) {
        self.done = true;
        self.requests.finish(self.id, result, None);
    }
}

impl Drop for OpenTicket {
    /// This path (the runtime shutting down, a panic in `run_to_end` itself)
    /// queues no dialog: it only makes sure the overlay goes away.
    fn drop(&mut self) {
        if self.done {
            return;
        }
        self.requests.finish(
            self.id,
            OpenResult {
                state: OpenState::Failed,
                session: None,
                existed: false,
                notes: Vec::new(),
                message: Some("the request ended unexpectedly".to_string()),
            },
            None,
        );
    }
}

/// The in-memory state behind `POST /api/open-requests`, `GET
/// /api/open-requests/{id}` and `GET /api/open` (docs/design.md §7 "セッションを
/// 開く間の表示", §30 "`--open`"), plus the app's hook. The state is written
/// before the hook runs, so a hook can read it.
pub struct OpenRequests {
    inner: Mutex<OpenInner>,
    pub hook: OpenSessionHook,
}

impl OpenRequests {
    pub fn new(hook: OpenSessionHook) -> Self {
        Self {
            inner: Mutex::new(OpenInner::default()),
            hook,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, OpenInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A request was accepted. The hook is not run here: call [`Self::notify`]
    /// once the work is running. The ticket finishes the request as failed if
    /// it is dropped without being finished.
    pub fn begin(self: &Arc<Self>, mode: OpenMode) -> OpenTicket {
        let mut inner = self.lock();
        inner.next_id += 1;
        let id = inner.next_id;
        inner.running.insert(id, mode);
        OpenTicket {
            requests: Arc::clone(self),
            id,
            done: false,
        }
    }

    /// Runs the app's hook (the window fetches `GET /api/open`).
    pub fn notify(&self) {
        (self.hook)();
    }

    fn finish(&self, id: u64, result: OpenResult, opened: Option<LastOpen>) {
        {
            let mut inner = self.lock();
            inner.running.remove(&id);
            if opened.is_some() {
                inner.last_opened = opened;
            }
            inner.finished.push_back((id, result));
            while inner.finished.len() > OPEN_RESULTS_MAX {
                inner.finished.pop_front();
            }
        }
        self.notify();
    }

    /// `GET /api/open`: the modes of the requests that are running (each mode
    /// once, Review before Develop; empty when none is running, which is
    /// `opening: false`), and the last one that succeeded. Not emptied by
    /// reading: a new success replaces it, a failure leaves it.
    pub fn current(&self) -> (Vec<OpenMode>, Option<LastOpen>) {
        let inner = self.lock();
        let modes = [OpenMode::Review, OpenMode::Develop]
            .into_iter()
            .filter(|mode| inner.running.values().any(|m| m == mode))
            .collect();
        (modes, inner.last_opened)
    }

    /// `GET /api/open-requests/{id}`; `None` for an unknown or dropped id.
    pub fn result(&self, id: u64) -> Option<OpenResult> {
        let inner = self.lock();
        if inner.running.contains_key(&id) {
            return Some(OpenResult {
                state: OpenState::Running,
                session: None,
                existed: false,
                notes: Vec::new(),
                message: None,
            });
        }
        inner
            .finished
            .iter()
            .find(|(finished, _)| *finished == id)
            .map(|(_, result)| result.clone())
    }
}

/// The app's "a `serp` failure was queued; show it" callback — see
/// [`CliErrors`]. Never blocks: it only schedules the window work.
pub type CliErrorsHook = Arc<dyn Fn() + Send + Sync>;

/// The app's "take the version whose changelog to show" callback behind
/// `GET /api/whats-new` (docs/design.md §17 「更新の後の変更点の表示」): returns
/// the version once and leaves nothing behind, so the next call gives `None`.
pub type WhatsNewHook = Arc<dyn Fn() -> Option<String> + Send + Sync>;

/// Most failures kept in the queue; older ones are dropped first.
pub const CLI_ERRORS_MAX: usize = 5;

/// One failed `serp` invocation, as posted to `POST /api/cli-errors`.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct CliError {
    pub target: String,
    pub message: String,
}

/// The in-memory queue behind `POST` / `GET /api/cli-errors` (docs/design.md
/// §32 "`--open` の失敗をアプリに出す"), plus the app's hook.
pub struct CliErrors {
    pub queue: Mutex<std::collections::VecDeque<CliError>>,
    pub hook: CliErrorsHook,
}

impl CliErrors {
    pub fn new(hook: CliErrorsHook) -> Self {
        Self {
            queue: Mutex::new(Default::default()),
            hook,
        }
    }

    /// Queues `error` (dropping the oldest beyond [`CLI_ERRORS_MAX`]), then
    /// runs the hook.
    pub fn push(&self, error: CliError) {
        {
            let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            queue.push_back(error);
            while queue.len() > CLI_ERRORS_MAX {
                queue.pop_front();
            }
        }
        (self.hook)();
    }
}

/// State handed to every route handler.
///
/// Cheap to clone (an `Arc`, a channel sender, and a `CancellationToken`,
/// which is itself an `Arc` internally), as axum requires for
/// `State<AppState>` extraction on every request.
#[derive(Clone)]
pub struct AppState {
    /// The core session service. Every call into it happens inside
    /// `tokio::task::spawn_blocking` (see [`crate::blocking`]), since it
    /// shells out to `git` and hits SQLite.
    pub service: Arc<SessionService>,
    /// Per-session `gopls` clients. Unlike `service`, `lsp` is async
    /// itself (see docs/design.md §1 "共通ルール（Rust）"), so routes call it
    /// directly rather than through `spawn_blocking` — only the
    /// declaration-resolution step around an LSP response (`serpiff_core::refs::resolve`,
    /// which touches git/SQLite) goes through `blocking_core`.
    pub lsp: Arc<LspManager>,
    /// Broadcast sender for push-follow notifications.
    ///
    /// Both `POST /api/sessions/:id/refresh` and the push-follow poller
    /// (`crate::poller`) publish on it. Each session's `GET
    /// /api/sessions/:id/events` route subscribes and filters the stream
    /// down to events for that one session.
    pub events: broadcast::Sender<Event>,
    /// Cancelled once the server starts shutting down (ctrl-c).
    ///
    /// An SSE response body is an unbounded stream: without this,
    /// `axum::serve`'s graceful shutdown would wait forever for an open
    /// `GET /api/sessions/:id/events` connection to finish on its own. Every
    /// such stream ends itself via `.take_until(shutdown.cancelled_owned())`
    /// so the connection closes and shutdown can complete. Also readable by
    /// the push-follow poller (`crate::poller`) to `select!` its polling
    /// loop against.
    pub shutdown: CancellationToken,
    /// Wakes the GitHub Viewed-sync syncer (`crate::github_sync`) promptly
    /// instead of leaving it to its next periodic tick. Notified by
    /// [`AppState::request_github_sync`] — every one of docs/design.md
    /// §16's ("GitHub 連携") triggers (a Viewed toggle, a session refresh,
    /// session creation, server startup) goes through that one method
    /// rather than notifying `github_sync` directly.
    pub github_sync: Arc<Notify>,
    /// The startup token `crates/app`'s embedded server requires on every
    /// `/api/*` request (docs/design.md §17 "起動トークン"), checked by
    /// `crate::auth::require_token`. `None` (the CLI's `serve` today, and
    /// `serve --token` omitted) means no check at all — static files and
    /// the SPA fallback are never checked either way, token set or not.
    /// `Arc<str>` rather than `String` so cloning `AppState` per-request
    /// (axum's `State<AppState>` extraction) is cheap.
    pub auth_token: Option<Arc<str>>,
    /// The CLI open requests and the app's window hook (`/api/open-requests`,
    /// `/api/open`, docs/design.md §7 "セッションを開く間の表示", §30
    /// "`--open`"). `Some` only in `crates/app`; `None` for `serpiffd serve`,
    /// which has no window, so those routes 404 there.
    pub open_session: Option<Arc<OpenRequests>>,
    /// `serp`'s `--open` failures to show in the app (`/api/cli-errors`,
    /// docs/design.md §32). `Some` only in `crates/app`; `None` for
    /// `serpiffd serve`, where both routes 404.
    pub cli_errors: Option<Arc<CliErrors>>,
    /// The version to show the changelog of (`/api/whats-new`, docs/design.md
    /// §17). `Some` only in `crates/app`; `None` for `serpiffd serve`, where
    /// the route 404s.
    pub whats_new: Option<WhatsNewHook>,
    /// The chats a Quit interrupted (`/api/chat-resumes`, docs/design.md §67). `Some` only in
    /// `crates/app`; `None` for `serpiffd serve`, where the routes answer with nothing.
    pub chat_resume: Option<Arc<crate::ChatResumeControl>>,
    /// Test-only override of the base URL `routes::sessions::resolve_lfs_blob_via_github`
    /// uses for GitHub's LFS batch API (docs/design.md §2 "画像" LFS
    /// section) — `None` in every production path (`app`/`app_with`,
    /// `serve_with`), which uses the real `https://github.com`
    /// (`serpiff_core::github::lfs_batch_download`'s own default). Set via
    /// [`crate::app_with_lfs_base_url`], so `tests/blob.rs` can point a
    /// `pull_request` session's LFS resolution at a local mock server
    /// instead of the network. Not part of this crate's real public API —
    /// hidden from generated docs (review N2), same as
    /// [`crate::app_with_lfs_base_url`] itself, the only way to set this.
    #[doc(hidden)]
    pub lfs_batch_base_url: Option<Arc<str>>,
    /// Test-only override of the GitHub token `routes::sessions::resolve_lfs_blob_via_github`
    /// sends to the (mocked) LFS batch API — `None` in every production
    /// path, which calls `serpiff_core::github::token(state.service.config().github_token)`
    /// same as every other GitHub call in this crate. Set via
    /// [`crate::app_with_lfs_base_url`] alongside `lfs_batch_base_url`, so
    /// `tests/blob.rs` can assert on the exact token a mock server's Basic
    /// auth header carries WITHOUT mutating the process's real
    /// `GITHUB_TOKEN`/running `gh auth token` (review N1 — an earlier
    /// version of these tests did the former via an `unsafe`
    /// `std::env::set_var`, serialized behind a test-only `Mutex`; this
    /// avoids the whole-process side effect and the `unsafe` entirely).
    /// Hidden from generated docs, same reasoning as `lfs_batch_base_url`.
    #[doc(hidden)]
    pub lfs_github_token_override: Option<Arc<str>>,
    /// In-memory cache of whether a `pull_request` session's author is the
    /// viewer, for `routes::lsp::session_lsp_trusted`'s auto-trust check
    /// (docs/design.md §8 "信頼", Issue #164) — keyed by session id. See
    /// [`TrustCacheEntry`]'s own doc for the two kinds of entry (a real,
    /// permanent verdict vs. a short-lived "GitHub didn't answer" marker,
    /// Issue #164 review "b2"). Never persisted (a server restart forgets
    /// it — cheap to recompute) and never touched for a session whose
    /// language doesn't `requires_trust()` at all. Cleared per-session on
    /// `DELETE /api/sessions/:id` (`routes::sessions::delete`, review
    /// "b3"). Not shared with `poller`/`github_sync`'s own private
    /// `AppState`s (see their construction in `lib.rs`) — they never serve
    /// `lsp/*` requests, so an independent, always-empty cache there is
    /// harmless.
    ///
    /// Issue #164 stage 2 (docs/design.md §8 "web: 信頼のチップとポップ
    /// オーバー"): [`TrustCacheEntry::Known`] also keeps the PR author's
    /// login `routes::lsp::status` needs for the trust popover's own
    /// `Author` row (`GET lsp/status`'s `pr_author`) — the SAME
    /// `core::github::pull_request_review_state` call already answers it,
    /// so surfacing it here costs no extra GitHub round trip.
    pub lsp_trust_cache: Arc<Mutex<HashMap<SessionId, TrustCacheEntry>>>,
    /// The diff's call marks resolved so far (docs/design.md §72): per session,
    /// for one (head, merge-base); memory only. Cleared on a head update, where
    /// the language servers restart, and on `DELETE /api/sessions/:id`. One
    /// instance, shared with the poller's `AppState` (its head updates clear it).
    pub call_marks: Arc<crate::call_marks::CallMarkCache>,
    /// The Storybook build queue + in-memory build registry (docs/design.md
    /// §21 "Storybook", Issue #161) — shared by `routes::storybook` (checks/
    /// enqueues builds) and `serve_with` (starts the second, API-less
    /// listener that actually serves a ready build's output, and records
    /// its bound address here via
    /// [`crate::storybook::StorybookRegistry::set_listen_addr`]). One
    /// instance per running server; not shared with the poller/GitHub-sync
    /// tasks' own private `AppState`s (same reasoning as `lsp_trust_cache`
    /// — they never serve `storybook/*` requests, so an independent,
    /// always-empty registry there is harmless), except that ALL of them
    /// must share the ability to see [`crate::storybook::StorybookRegistry::set_listen_addr`]'s
    /// write — `serve_with` builds exactly one instance and clones the
    /// `Arc` into every `AppState` it constructs, the same pattern `lsp`
    /// itself already uses.
    pub storybook: Arc<crate::storybook::StorybookRegistry>,
    /// Suggestions' run slots and Accept bookkeeping (docs/design.md §24,
    /// Issue #347) — shared by `routes::suggestions` and session deletion
    /// (which stops a run in flight). Not shared with the poller/GitHub-sync
    /// tasks' private `AppState`s (they never serve `suggestions/*`).
    pub suggestions: Arc<crate::suggestions::SuggestionsHub>,
    /// Question's run slots (docs/design.md §41, Issue #774): the same
    /// bookkeeping as Suggestions' but a slot of its own, so one session can
    /// have a Suggestions run and a Question turn going at once. Its GitHub
    /// calls use [`AppState::suggestions`]' (and its test override).
    pub questions: Arc<crate::run_slots::RunSlots>,
    /// The embedded terminal's shells (docs/design.md §27, Issue #415) —
    /// shared by `routes::terminal`, session deletion (which stops the
    /// shell before the worktree goes) and `serve_with`'s shutdown. Not
    /// shared with the poller/GitHub-sync tasks' private `AppState`s.
    pub terminal: Arc<crate::terminal::TerminalHub>,
    /// The Claude chat's `claude` processes (docs/design.md §47, Issue
    /// #960) — shared by `routes::claude_chat`, session deletion, the pool
    /// (`PoolHook`) and `serve_with`'s shutdown. Not shared with the
    /// poller/GitHub-sync tasks' private `AppState`s.
    pub claude_chat: Arc<crate::claude_chat::ClaudeChatHub>,
    /// The Commits view's commit worktrees (docs/design.md §28 "LSP"):
    /// `lsp/*` / `source` requests with `commit=<sha>` read through it, and
    /// session deletion removes a session's. Not shared with the
    /// poller/GitHub-sync tasks' private `AppState`s (they never serve
    /// those requests).
    pub commit_worktrees: Arc<serpiff_core::commit_worktree::CommitWorktrees>,
    /// The runs of the repositories' setup scripts (docs/design.md §39, Issue
    /// #416): started when a managed worktree is made, read by `lsp/*` (no
    /// language server starts while one runs), stopped by session deletion and
    /// by shutdown. Shared with the poller's private `AppState` (its refresh
    /// can make a worktree again); the GitHub-sync task's has its own, empty one.
    pub setup: Arc<crate::setup_script::SetupHub>,
    /// The jobs cloning a repository from a URL (docs/design.md §78, Issue
    /// #1372), read by `routes::repos`. Not shared with the poller/GitHub-sync
    /// tasks' private `AppState`s.
    pub clones: Arc<crate::clone_job::CloneHub>,
    /// Test-only: points the GitHub REST calls session creation makes (the PR
    /// lookup) at a mock server with a fixed token. `None` in every
    /// production path. Set via [`crate::app_with_github_api`]; hidden from
    /// generated docs, like `lfs_batch_base_url`.
    #[doc(hidden)]
    pub github_api_override: Option<Arc<GithubApiOverride>>,
    /// Whether the EULA and the privacy policy are agreed to, kept in memory so
    /// `crate::consent_gate` need not read the DB per request. `Some` only where the
    /// gate is on (`serve_with`, [`crate::app_with_consent_gate`]); `None` lets every
    /// request through. `POST /api/consent` sets it on success and `DELETE /api/consent` clears it, both under one lock (docs/design.md §22
    /// 「使用許諾契約書とプライバシーポリシーへの同意」 「止め方」). The DB is written
    /// by this process only, so it cannot go stale.
    #[doc(hidden)]
    pub consent: Option<Arc<std::sync::atomic::AtomicBool>>,
    /// The newest-version findings of the installed language servers (docs/design.md §8
    /// 「入っている言語サーバーの更新」), in memory.
    pub lsp_updates: Arc<crate::lsp_updates::LspUpdateState>,
    /// The voice input's model files, download and loaded model (docs/design.md §82), read by
    /// `routes::voice`. Not shared with the poller/GitHub-sync tasks' private `AppState`s.
    pub voice: Arc<crate::voice::VoiceHub>,
    /// Whether the Mac is kept awake (docs/design.md §86), read by `routes::keep_awake`. One for
    /// the whole process, memory only. `serve_with` shares this one with the poller's and the
    /// GitHub-sync task's `AppState`s; the other hand-built states keep their own (never used).
    pub keep_awake: Arc<crate::keep_awake::KeepAwake>,
    /// The remote access from a phone (docs/design.md §91): the outward listener, the pairing
    /// code. One for the whole process; the poller's and the sync task's states keep their own
    /// (never used).
    pub remote: Arc<crate::remote::RemoteHub>,
    /// How the `tailscale` CLI is found and its actions serialised (docs/design.md §91 「tailscale
    /// serve の実行」), read by `routes::remote`. Tests give it a fake CLI.
    pub tailscale: Arc<crate::tailscale::TailscaleCli>,
    /// When each session's poll (or manual refresh) last finished without a
    /// failure (docs/design.md §38 "同期した時刻"). Memory only: a restart
    /// forgets it. Written by [`crate::mark_polled`], which the poller (each
    /// tick) and the manual refresh route call; the promote route and the
    /// open-requests path do not write it themselves (a promotion's refresh
    /// is followed by the poller's next tick). Dropped with the
    /// session (`routes::sessions::teardown_session`), read by
    /// `GET /api/sessions/{id}`. Shared by `serve_with` with the poller's
    /// private `AppState`.
    pub polled_at: Arc<Mutex<HashMap<SessionId, i64>>>,
    /// Reviews sent from serpiff in the last 10 minutes, so the review-request
    /// list and the PR picker drop those PRs at once (docs/design.md §34
    /// 「対象」, Issue #797). Memory only. Written by `post_review`, read by
    /// `GET /api/review-requests`, `GET /api/repos/{id}/pulls` and the
    /// automatic creating of sessions (§45); `serve_with` hands the same one
    /// to the poller's private `AppState`, the GitHub-sync task's has its own.
    pub recent_reviews: Arc<crate::recent_reviews::RecentReviews>,
    /// The last review-request search and the turn-taking around it
    /// (docs/design.md §45): written by the patrol task and `?refresh=1`, read
    /// by `GET /api/review-requests`. The patrol runs on the router's own
    /// state, so this is the one the routes see; the other tasks' private
    /// `AppState`s carry an empty one.
    pub review_requests: Arc<crate::review_request_poller::ReviewRequestHub>,
    /// The Develop sessions whose worktree is being removed in the background
    /// (docs/design.md §59 "削除を裏で進める"), for `removing` of `GET /api/develop/status`.
    /// Memory only. Shared by every `AppState` clone of the router.
    pub removing_sessions: RemovingSessions,
}

/// The sessions a `DELETE /api/sessions/{id}?remove_worktree=1` is tearing down
/// (docs/design.md §59 "削除を裏で進める"): in from the moment its pre-check passes until the
/// teardown ends, whatever way it ends. Counted, so that overlapping deletions of one session
/// keep it marked until the last one is done.
#[derive(Debug, Clone, Default)]
pub struct RemovingSessions(
    Arc<Mutex<HashMap<SessionId, usize>>>,
    // The message of the last `worktree_remove_refused` a deletion of the session ended with.
    Arc<Mutex<HashMap<SessionId, String>>>,
);

impl RemovingSessions {
    /// Marks `id` as being removed until the returned guard is dropped. The guard goes into the
    /// task that does the teardown, so a dropped connection does not end the mark early and a
    /// failure or a panic cannot leave it behind.
    pub fn begin(&self, id: SessionId) -> RemovingGuard {
        *self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(id)
            .or_insert(0) += 1;
        RemovingGuard {
            set: self.clone(),
            id,
        }
    }

    pub fn contains(&self, id: SessionId) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(&id)
    }
}

impl RemovingSessions {
    /// Remembers that git refused to remove the session's worktree (a submodule, say) with `message`.
    /// That refusal only shows when `git worktree remove` actually runs, so the removal check
    /// (docs/design.md §59 "削除を裏で進める") reads it from here: a deletion that has already gone
    /// to the background must still lead to `Delete anyway`. Memory only.
    pub fn note_refused(&self, id: SessionId, message: String) {
        self.1
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id, message);
    }

    /// The message of the refusal [`Self::note_refused`] kept, if any.
    pub fn refused(&self, id: SessionId) -> Option<String> {
        self.1
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&id)
            .cloned()
    }

    /// Forgets the refusal (the session is gone).
    pub fn forget_refused(&self, id: SessionId) {
        self.1
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&id);
    }
}

/// See [`RemovingSessions::begin`].
#[derive(Debug)]
pub struct RemovingGuard {
    set: RemovingSessions,
    id: SessionId,
}

impl Drop for RemovingGuard {
    fn drop(&mut self) {
        let mut map = self
            .set
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = map.get_mut(&self.id) {
            *count -= 1;
            if *count == 0 {
                map.remove(&self.id);
            }
        }
    }
}

/// See [`AppState::github_api_override`].
#[derive(Debug)]
pub struct GithubApiOverride {
    /// REST base, no trailing slash.
    pub base_url: String,
    /// GraphQL endpoint (the best-effort review-state badge after creation).
    pub graphql_url: String,
    pub token: String,
    /// How long `POST merge` waits for GitHub's asynchronous merge (tests
    /// shorten it; docs/design.md §16 "stack の PR と非同期のマージ").
    pub merge_wait: serpiff_core::github::MergeWait,
}

/// One [`AppState::lsp_trust_cache`] entry — Issue #164 review "b2".
#[derive(Debug, Clone)]
pub enum TrustCacheEntry {
    /// A `core::github::pull_request_review_state` call for this session
    /// actually succeeded — permanent (never re-checked) for the rest of
    /// this process's lifetime, same as before review "b2" introduced the
    /// other variant. `author` is that same call's own `review.author`
    /// (Issue #164 stage 2) — kept regardless of `trusted`, since it's the
    /// PR's author either way; `routes::lsp::status` only ever surfaces it
    /// while some language is actually `untrusted`, per that route's own
    /// doc.
    Known { trusted: bool, author: String },
    /// The last attempt failed (network, rate limit, no token, timed out
    /// — see `routes::lsp::pull_request_author_is_viewer`'s own doc) at
    /// this instant. Docs/design.md §8's own "GitHub に届かないときは
    /// 信頼しない側に倒す" still holds — reads as untrusted — but WITHOUT
    /// this variant, every single `lsp/status` poll (every 30s, per the
    /// web's own polling interval) while GitHub is unreachable would retry
    /// the same doomed call. `routes::lsp::TRUST_NEGATIVE_CACHE_TTL` bounds
    /// how long this is honored before the next request tries again.
    RecentFailure(std::time::Instant),
}

impl AppState {
    /// Fills in `info.polled_at` from the in-memory map (docs/design.md §38) and
    /// `info.worktree_error`;
    /// every place that returns a `SessionInfo` goes through this.
    pub(crate) fn with_polled_at(
        &self,
        mut info: serpiff_core::session::SessionInfo,
    ) -> serpiff_core::session::SessionInfo {
        info.polled_at = self
            .polled_at
            .lock()
            .unwrap()
            .get(&info.record.id)
            .map(|secs| serpiff_core::timestamp::format_rfc3339(*secs));
        // The last failed worktree assignment (docs/design.md §42), memory only too.
        info.worktree_error = self.terminal.assignments.error(info.record.id);
        info
    }

    /// Marks a `pull_request` session's GitHub Viewed-sync bookkeeping
    /// `Pending` (or leaves it `Import` — see
    /// `SessionService::request_github_sync`, which this calls) and wakes
    /// the syncer. A no-op for a `local_branch` session or when
    /// `github_viewed_sync` is disabled in config (the core call handles
    /// that itself).
    ///
    /// Swallows (logs) a bookkeeping write failure rather than propagating
    /// it: whatever route triggered this (a Viewed toggle, a refresh, ...)
    /// must succeed or fail on its own merits, never because the GitHub
    /// Viewed sync mark itself couldn't be written — the syncer's next
    /// periodic tick would pick the session up on its own regardless. See
    /// docs/design.md §16 "GitHub 連携".
    pub async fn request_github_sync(&self, id: SessionId) {
        if let Err(e) =
            crate::blocking_core(&self.service, move |s| s.request_github_sync(id)).await
        {
            tracing::warn!(
                error = %e,
                session_id = id.0,
                "failed to mark session for GitHub Viewed sync"
            );
        }
        self.github_sync.notify_one();
    }
}

/// An event pushed to SSE subscribers.
///
/// Internally tagged (`{"type": "head_updated", ...}`), per this crate's
/// serde convention for data-carrying enums.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    /// A session's tracked head moved, e.g. because a `refresh` (manual or,
    /// later, poller-triggered) observed a new commit. Also sent when only the
    /// merge-base changed because the base branch moved (`old_head ==
    /// new_head`, docs/design.md §1 "base の tip の追従"): the diff changed
    /// even though the head did not.
    HeadUpdated {
        /// Which session changed.
        session_id: SessionId,
        /// The head it was tracking before.
        old_head: Sha,
        /// The head it tracks now.
        new_head: Sha,
    },
    /// Something about a session changed that isn't a `head_sha`/
    /// `merge_base_sha` move (which gets its own `HeadUpdated`): a PR was
    /// retitled on GitHub, or — see docs/design.md §16 "GitHub 連携" — its
    /// `github_sync` state/error changed (the GitHub Viewed syncer,
    /// `crate::github_sync`, broadcasts this whenever either actually
    /// changes). Either way, just enough for a subscriber to know its
    /// cached `SessionInfo` is stale and should be refetched — never a
    /// reason to drop cached files/diffs too, unlike `HeadUpdated`.
    SessionUpdated {
        /// Which session changed.
        session_id: SessionId,
    },
    /// The server-wide settings changed (`PUT /api/settings`, docs/design.md
    /// §23): every session's SSE stream gets it (`settings_updated`, no
    /// payload), and a subscriber drops its cached file lists and diffs,
    /// since `auto_viewed` depends on the setting.
    SettingsUpdated,
    /// The language server update findings changed or a check started or ended (docs/design.md
    /// §8 「入っている言語サーバーの更新」): every session's SSE stream gets it
    /// (`lsp_updates_updated`, no payload) and the web fetches `GET /api/lsp/updates` again.
    LspUpdatesUpdated,
    /// A session's Suggestions changed (docs/design.md §24, Issue #347): a
    /// run started or ended (done, failed, canceled), or a suggestion's state
    /// changed. A subscriber refetches
    /// `GET /api/sessions/{id}/suggestions`; nothing else it has cached is
    /// stale.
    SuggestionsUpdated {
        /// Which session changed.
        session_id: SessionId,
    },
    /// A session's Question threads changed (docs/design.md §41, Issue #774):
    /// a turn started or ended (done, failed, canceled, closed as an
    /// orphan), or a thread was deleted. A subscriber refetches
    /// `GET /api/sessions/{id}/questions`.
    QuestionsUpdated {
        /// Which session changed.
        session_id: SessionId,
    },
    /// A session's latest Suggestions run changed state (docs/design.md
    /// §24 "ほかのセッションの実行の状態", Issue #380): started, finished,
    /// failed, canceled, or closed as an orphan. Sent to every connection
    /// whichever session it follows (like `SettingsUpdated`), so a viewer of
    /// one session hears about the others; a subscriber refetches
    /// `GET /api/sessions`. Accept / Deny / Restore do not send it.
    SuggestionRunUpdated {
        /// Which session's run changed.
        session_id: SessionId,
    },
    /// Sessions whose poll (or manual refresh) finished without a failure
    /// (docs/design.md §38 "同期した時刻"). One event per poller tick, naming
    /// every session it covered, so a tick over many sessions cannot fill the
    /// broadcast channel. Each SSE connection turns it into its own
    /// `polled { session_id, at }` when its session is listed; the web keeps
    /// `at` in a small store of its own (`polledAt`) that the footer reads,
    /// neither refetching nor rewriting the session's cached info, which is
    /// why this is not a `SessionUpdated`.
    Polled {
        /// Which sessions were polled.
        session_ids: Vec<SessionId>,
        /// When, as an RFC 3339 UTC time.
        at: String,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn done(requests: &Arc<OpenRequests>, n: i64) -> u64 {
        let ticket = requests.begin(OpenMode::Review);
        let id = ticket.id();
        ticket.done(
            SessionId(n),
            OpenMode::Review,
            OpenResult {
                state: OpenState::Done,
                session: Some(serde_json::json!({ "id": n })),
                existed: false,
                notes: Vec::new(),
                message: None,
            },
        );
        id
    }

    #[test]
    fn truncates_at_a_character_boundary() {
        assert_eq!(truncate_utf8("abc", MAX_FIELD_BYTES), "abc");
        assert_eq!(truncate_utf8("abcdef", 3), "abc");
        // "あ" is 3 bytes: a cut inside it backs up to the previous boundary.
        assert_eq!(truncate_utf8("あいう", 7), "あい");
        assert_eq!(truncate_utf8("あいう", 6), "あい");
        assert_eq!(truncate_utf8("あいう", 2), "");
        let long = "😀".repeat(3000);
        let cut = truncate_utf8(&long, MAX_FIELD_BYTES);
        assert!(cut.len() <= MAX_FIELD_BYTES && cut.len() > MAX_FIELD_BYTES - 4);
    }

    #[test]
    fn the_state_is_written_before_the_hook_runs() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = Arc::new_cyclic(|weak: &std::sync::Weak<OpenRequests>| {
            let (weak, seen) = (weak.clone(), Arc::clone(&seen));
            OpenRequests::new(Arc::new(move || {
                let requests = weak.upgrade().expect("alive");
                let running = !requests.lock().running.is_empty();
                seen.lock().unwrap().push(running);
            }))
        });
        let ticket = requests.begin(OpenMode::Review);
        requests.notify();
        ticket.done(
            SessionId(7),
            OpenMode::Review,
            OpenResult {
                state: OpenState::Done,
                session: None,
                existed: false,
                notes: Vec::new(),
                message: None,
            },
        );
        assert_eq!(*seen.lock().unwrap(), vec![true, false]);
    }

    fn ok_result() -> OpenResult {
        OpenResult {
            state: OpenState::Done,
            session: None,
            existed: false,
            notes: Vec::new(),
            message: None,
        }
    }

    fn failed_result() -> OpenResult {
        OpenResult {
            state: OpenState::Failed,
            message: Some("no".to_string()),
            ..ok_result()
        }
    }

    #[test]
    fn current_keeps_the_session_and_keeps_opening_while_running() {
        let requests = Arc::new(OpenRequests::new(Arc::new(|| {})));
        let (a, b) = (
            requests.begin(OpenMode::Review),
            requests.begin(OpenMode::Review),
        );
        let a_id = a.id();
        assert_eq!(requests.current(), (vec![OpenMode::Review], None));
        a.done(SessionId(3), OpenMode::Review, ok_result());
        assert_eq!(
            requests.current(),
            (
                vec![OpenMode::Review],
                Some(LastOpen::session(a_id, SessionId(3), OpenMode::Review))
            )
        );
        assert_eq!(
            requests.current(),
            (
                vec![OpenMode::Review],
                Some(LastOpen::session(a_id, SessionId(3), OpenMode::Review))
            )
        );
        drop(b);
        assert_eq!(
            requests.current(),
            (
                Vec::new(),
                Some(LastOpen::session(a_id, SessionId(3), OpenMode::Review))
            )
        );
    }

    #[test]
    fn a_new_success_replaces_and_a_failure_keeps() {
        let requests = Arc::new(OpenRequests::new(Arc::new(|| {})));
        let first = requests.begin(OpenMode::Review);
        let first_id = first.id();
        first.done(SessionId(1), OpenMode::Review, ok_result());
        // Failed and dropped requests leave the last success alone.
        requests.begin(OpenMode::Review).failed(failed_result());
        drop(requests.begin(OpenMode::Review));
        assert_eq!(
            requests.current(),
            (
                Vec::new(),
                Some(LastOpen::session(first_id, SessionId(1), OpenMode::Review))
            )
        );
        let second = requests.begin(OpenMode::Review);
        let second_id = second.id();
        second.done(SessionId(2), OpenMode::Review, ok_result());
        assert!(second_id > first_id);
        assert_eq!(
            requests.current(),
            (
                Vec::new(),
                Some(LastOpen::session(second_id, SessionId(2), OpenMode::Review))
            )
        );
    }

    #[test]
    fn the_last_success_is_the_one_that_finished_last() {
        let requests = Arc::new(OpenRequests::new(Arc::new(|| {})));
        let (a, b) = (
            requests.begin(OpenMode::Review),
            requests.begin(OpenMode::Review),
        );
        let (a_id, b_id) = (a.id(), b.id());
        b.done(SessionId(2), OpenMode::Review, ok_result());
        a.done(SessionId(1), OpenMode::Review, ok_result());
        // "Last" is the order of finishing, not of acceptance, so the seq can
        // go down. The web only compares it for equality, so that is fine.
        assert!(a_id < b_id);
        assert_eq!(
            requests.current(),
            (
                Vec::new(),
                Some(LastOpen::session(a_id, SessionId(1), OpenMode::Review))
            )
        );
    }

    #[test]
    fn opening_modes_lists_each_running_mode_once_in_a_stable_order() {
        let requests = Arc::new(OpenRequests::new(Arc::new(|| {})));
        let dev1 = requests.begin(OpenMode::Develop);
        let rev1 = requests.begin(OpenMode::Review);
        let dev2 = requests.begin(OpenMode::Develop);
        // Review first however the requests came, and Develop only once.
        assert_eq!(
            requests.current().0,
            vec![OpenMode::Review, OpenMode::Develop]
        );
        // One of two Develop requests ending leaves Develop running.
        dev1.failed(failed_result());
        assert_eq!(
            requests.current().0,
            vec![OpenMode::Review, OpenMode::Develop]
        );
        dev2.done(SessionId(1), OpenMode::Develop, ok_result());
        assert_eq!(requests.current().0, vec![OpenMode::Review]);
        drop(rev1);
        assert_eq!(requests.current().0, Vec::<OpenMode>::new());
        let only_dev = requests.begin(OpenMode::Develop);
        assert_eq!(requests.current().0, vec![OpenMode::Develop]);
        drop(only_dev);
        assert!(requests.current().0.is_empty());
    }

    #[test]
    fn a_dropped_ticket_ends_the_request_as_failed() {
        let requests = Arc::new(OpenRequests::new(Arc::new(|| {})));
        let ticket = requests.begin(OpenMode::Review);
        let id = ticket.id();
        assert_eq!(requests.result(id).unwrap().state, OpenState::Running);
        drop(ticket);
        let result = requests.result(id).unwrap();
        assert_eq!(result.state, OpenState::Failed);
        assert!(result.message.is_some());
        assert_eq!(requests.current(), (Vec::new(), None));
    }

    #[test]
    fn only_the_newest_results_are_kept() {
        let requests = Arc::new(OpenRequests::new(Arc::new(|| {})));
        let ids: Vec<u64> = (0..OPEN_RESULTS_MAX as i64 + 2)
            .map(|n| done(&requests, n))
            .collect();
        assert!(requests.result(ids[0]).is_none());
        assert!(requests.result(ids[1]).is_none());
        assert!(requests.result(ids[2]).is_some());
        assert!(requests.result(*ids.last().unwrap()).is_some());
    }
}
