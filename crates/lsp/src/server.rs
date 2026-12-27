//! [`LspServer`]: one language-server session (gopls, `tsc --lsp --stdio`,
//! whatever [`LspConfig::command`] names), started lazily and shared across
//! concurrent callers.
//!
//! # Startup and concurrency
//!
//! `LspServer::new` does not spawn anything — the first call to `hover`,
//! `definition`, or `outgoing_calls` does (see docs/design.md §8
//! "プロセス", "遅延起動"). All three take `&self` and are meant to be called
//! from several tasks at once (e.g. two browser tabs hovering at the same
//! time); the coordination that makes that safe is
//! [`LspServer::ensure_session`]: `start_lock` is a `tokio::sync::Mutex`
//! held for the entire spawn + `initialize` handshake, so a second caller
//! arriving while the first is still starting simply waits on the lock
//! instead of spawning its own gopls, and picks up the session the first
//! caller already stored once it gets the lock. Once a session is
//! `Ready`, the three request methods don't touch `start_lock` at all —
//! they clone the session's `Arc` and issue their request directly, so
//! concurrent requests run concurrently, not queued behind each other.
//!
//! # Failure and restart
//!
//! A failed `initialize` (bad binary, timeout, gopls exiting immediately)
//! resets to [`LspState::Off`] and is retried on the next call — only the
//! `MAX_CONSECUTIVE_START_FAILURES`-th such failure *in a row* moves to
//! [`LspState::Failed`] and *stays* there: further calls fail immediately
//! with [`Error::Unavailable`] rather than retrying and blocking on the
//! same timeout again. [`LspServer::restart`] is the way out: it always
//! resets to `Off` (see its doc comment for why that's resolved as
//! "always", not just "if something was running").
//!
//! A session that goes `Ready` and then has its process die (crash, or the
//! host killing it) is noticed lazily, via
//! [`transport::Client::is_closed`]: both `state()` and `ensure_session`
//! check it (see [`LspServer::reap_closed_session`]) rather than waiting
//! for some request to actually fail against it, so `state()` doesn't keep
//! reporting `Ready` for a session that's already gone, and so a caller
//! calling `hover`/`definition`/`outgoing_calls` next gets a respawn
//! instead of a guaranteed-to-fail request against a dead connection. Only
//! a failure during that (re)spawn's own `initialize` increments the
//! consecutive-failure counter that can land in `Failed` — a process that
//! ran fine for an hour and then died isn't "3 failures", the 3 has to be 3
//! failed restart attempts in a row.
//!
//! # `restart`/`stop` racing an in-flight startup
//!
//! `restart()`/`stop()` can be called while another task's `ensure_session`
//! is in the middle of spawning (they don't take `start_lock`, deliberately
//! — see their doc comments: a hung `initialize` must not block a
//! push-follow restart for up to `initialize_timeout`). Without more care
//! this races: `ensure_session` only stores its new session into
//! `self.session` *after* `spawn_and_initialize` returns, so a
//! `restart()`/`stop()` that ran (and found nothing to tear down) *before*
//! that store would be silently overwritten by it — exactly the session the
//! restart/stop was meant to get rid of.
//!
//! `generation` (an `AtomicU64`, bumped by both `restart` and `stop`) closes
//! this: `ensure_session` snapshots it before spawning, and re-checks it
//! after `spawn_and_initialize` returns (success or failure) but before
//! acting on the result. If it moved, this attempt has been superseded —
//! a successful session is shut down instead of installed, and neither a
//! success nor a failure touches `state`/the failure counter, since
//! whatever `restart`/`stop` already set is what should stick.
//!
//! # A long preparation before the spawn
//!
//! [`LspConfig::prelaunch_check`] runs under `start_lock`, so every request
//! that arrives meanwhile waits for it. That is fine for copying a file, not
//! for Swift's Xcode mode, whose `xcodebuild` takes up to 30 minutes
//! (docs/design.md §8 "Swift" → "Xcode のプロジェクト"). A
//! [`LspConfig::launch_resolver`] that answers [`Launch::AfterPreparation`]
//! therefore moves the preparation, and the spawn that follows it, onto a
//! detached task ([`LspServer::begin_preparation`]); the request that found
//! nothing running only marks the entry `Starting`, starts that task and
//! answers [`Error::Unavailable`] at once, like every later request while
//! `preparing` is set. `restart` / `stop` cancel the task if it is still
//! preparing (dropping the future, which kills what it started), and the
//! `generation` check after the preparation keeps a superseded run from
//! installing a session, exactly as for an ordinary start.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tracing::Instrument as _;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Child;

use crate::convert::{self, parse_response};
use crate::error::{Error, Result};
use crate::progress::{WorkList, progress_token_key};
use crate::transport::Client;
use crate::types::{
    CallTarget, ExitInfo, Hover, Launch, Location, LspConfig, LspProgress, LspState, LspWarning,
    LspWarningKind, Position, Preparation, ProjectOpen, ReadinessRequest, ReadinessSignal,
};
use crate::widen::FileCache;

/// How many consecutive (re)spawn failures in a row move the server to
/// [`LspState::Failed`] instead of leaving it `Off` for the next request to
/// try again. See the module doc's "Failure and restart" section.
///
/// Public so the server crate's post-trust background start can give up at
/// the same number of failures (failed starts and deaths before `ready`
/// together) instead of keeping its own copy (Issue #602, #632).
pub const MAX_CONSECUTIVE_START_FAILURES: u32 = 3;

/// How long [`LspServer::cancel_preparation`] waits for the cancelled
/// preparation's future to be dropped.
const PREPARATION_CANCEL_WAIT: Duration = Duration::from_secs(5);

/// How long [`spawn_and_initialize`] gives `child.wait()` to catch up once
/// `initialize` has already failed because the connection closed — see that
/// function's own doc for why this exists at all (review fix r1,
/// 2026-09-26).
const EXIT_CHECK_WAIT: Duration = Duration::from_millis(200);

/// The Roslyn counterpart of [`LspConfig::ready_escape_hatch`] (the general
/// wait of Issue #164 review "a1": how long [`LspServer::ensure_session`]
/// waits after a successful spawn for an ACTUAL readiness notification before
/// treating the entry as [`LspState::Ready`] anyway — see
/// [`LspServer::spawn_ready_escape_hatch`]), for
/// [`ReadinessSignal::RoslynProjectInitialization`] (Issue #335): Roslyn
/// sends nothing until the projects it was told to open
/// are loaded and restored, which took 8–10 seconds for a 21-project solution
/// (docs/design.md §8 "C#") — the 10 seconds of the others would give a big
/// solution's hover an unloaded answer to cache. Only a server that never
/// sends `workspace/projectInitializationComplete` at all reaches it.
const ROSLYN_READY_ESCAPE_HATCH: Duration = Duration::from_secs(5 * 60);

/// How long a Roslyn entry may stay `Starting` after
/// `workspace/projectInitializationComplete`, waiting for the log line that
/// says the reload after a restore is done (docs/design.md §8 "C#" →
/// "準備中"): the wait depends on a log message's wording, so it gets a
/// safety net.
const ROSLYN_RELOAD_GUARD: Duration = Duration::from_secs(60);

/// How long [`RoslynFileLoads`] waits for a file's load to be reported before
/// treating the file as loaded (docs/design.md §8 "C#" → "準備中" → "c-c では
/// ファイルごとに準備中にする", Issue #567): the wait depends on log wording, so
/// it gets a safety net. Measured: 0.1-2.3 s without a package download.
const ROSLYN_FILE_LOAD_GUARD: Duration = Duration::from_secs(10);

/// [`ROSLYN_FILE_LOAD_GUARD`] while a restore is running (`Running dotnet
/// restore on` until `Restore complete`): a package download took about 6 s
/// and a failing restore 17 s.
const ROSLYN_FILE_RESTORE_GUARD: Duration = Duration::from_secs(3 * 60);

/// How long a clangd entry may stay `Starting` after the
/// `backgroundIndexProgress` `begin`, waiting for its `end` (Issue #334,
/// docs/design.md §8 "C++" → "準備中"): protobuf (466 translation units) took
/// 23-25 seconds to index, so 5 minutes is far past any real run. Before the
/// `begin`, the ordinary [`LspConfig::ready_escape_hatch`] (default 10 seconds) applies.
const CLANGD_INDEX_ESCAPE_HATCH: Duration = Duration::from_secs(5 * 60);

/// The `$/progress` token clangd reports its background index under.
const CLANGD_INDEX_PROGRESS_TOKEN: &str = "backgroundIndexProgress";

/// How long [`apply_jdtls_language_status`]'s `ServiceReady` waits for a
/// `Searching...` `begin` when none is running yet (Issue #317, docs/design.md
/// §8 "Java" → "準備中"): jdtls starts the index-waiting search 15-41 ms
/// after `ServiceReady` (measured), so 2 seconds is far past it. A repository
/// with no build file (an invisible project) never sends one and is `Ready`
/// after this wait.
const JDTLS_SEARCH_BEGIN_GRACE: Duration = Duration::from_secs(2);

/// How long a jdtls entry may stay `Starting` after a `Searching...` `begin`,
/// waiting for its `end` (Issue #317): the search ran 2.4-17 seconds in the
/// measurements, so 5 minutes is far past any real run.
const JDTLS_SEARCH_ESCAPE_HATCH: Duration = Duration::from_secs(5 * 60);

/// The `$/progress` `title` jdtls reports its index-waiting search under.
const JDTLS_SEARCH_PROGRESS_TITLE: &str = "Searching...";

/// One session's worth of a running gopls: the JSON-RPC connection and the
/// child process, plus the canonicalized root used to turn absolute paths
/// from gopls into `root`-relative ones (see [`Location`]'s doc comment).
///
/// Shared as an `Arc` between however many `hover`/`definition`/
/// `outgoing_calls` calls are in flight; `child` is behind its own async
/// mutex because only [`LspServer::stop`]/[`LspServer::restart`] need
/// exclusive access to it (to wait/kill), never the request methods.
struct Session {
    client: Client,
    child: tokio::sync::Mutex<Child>,
    canonical_root: PathBuf,
    /// The documents this session has already sent `textDocument/didOpen`
    /// for ([`LspConfig::open_documents_language_id`], docs/design.md §8
    /// "起動の設定" — Kotlin, Issue #245, and Swift, Issue #246), by the
    /// exact absolute path used to build their URI
    /// ([`resolve_absolute_path`]). Per session — i.e. per spawned process —
    /// so a restart/respawn starts over with nothing open. An async mutex,
    /// held across the `didOpen` write itself (review fix m1 of Issue #245,
    /// kept in this form for Issue #246): `hover`/`definition` are asked of
    /// the SAME path concurrently (`routes::lsp::hover`'s own
    /// `tokio::join!`), so two concurrent requests into the same file can't
    /// both send it, and neither can send its request before the `didOpen`
    /// is on the wire — kotlin-lsp answers `null` for a `jvmMain`-rooted
    /// file until it has actually received `didOpen`, and sourcekit-lsp
    /// answers nothing at all. The value is what the document was opened
    /// with (Issue #246 review "b3"): when the file on disk no longer
    /// matches it, [`LspServer::ensure_document_open`] closes and reopens it
    /// with the next version.
    opened_documents: tokio::sync::Mutex<HashMap<PathBuf, OpenedDocument>>,
    /// The files [`warm_projects`] opened (TypeScript; never closed, tsc
    /// would drop a project with no open file), with what they were opened
    /// with. tsc stops watching a file it has open and answers from the text
    /// it was given, so [`LspServer::sync_warm_documents`] compares these
    /// against the disk before every request and sends a full-text
    /// `textDocument/didChange` for a changed one. Per session; the async
    /// mutex is held across the writes (this `didChange`, and the warm-up's
    /// `didOpen`) so a request never overtakes the `didChange` of another,
    /// nor a `didChange` the `didOpen` it follows.
    warm_documents: tokio::sync::Mutex<HashMap<PathBuf, OpenedDocument>>,
    /// The spawned process's whole tree ([`LspConfig::kill_process_tree`],
    /// Issue #246 review "a2"): `None` unless the language asked for it.
    /// Killed at the end of [`shutdown_session`] (and, on Unix, whenever
    /// this `Session` is dropped — the guard's own `Drop`), so descendants
    /// the language server started (sourcekit-lsp's `swift-build` /
    /// `swift-frontend`) never outlive it. A `std::sync::Mutex` only to
    /// make the Windows guard (a raw Job Object handle, `Send` but not
    /// `Sync`) shareable through the `Arc<Session>`.
    tree: Mutex<Option<crate::process_tree::ProcessTreeGuard>>,
    /// [`LspConfig::kill_descendants`] (Issue #277).
    kill_descendants: bool,
    /// The ledger and this process's entry in it ([`LspConfig::orphan_ledger`],
    /// Issue #622): only with `kill_descendants`, and `None` where the
    /// process could not be registered.
    orphan: Option<(Arc<crate::orphans::OrphanLedger>, crate::orphans::ProcId)>,
    /// Whether this process's [`LspConfig::readiness_request`] is still
    /// unanswered (Issue #246 review "a3"): sourcekit-lsp doesn't answer
    /// `shutdown` until its `workspace/synchronize` does (measured 6.9s),
    /// so [`shutdown_session`] kills such a process outright instead of
    /// waiting on a graceful shutdown.
    readiness_pending: Arc<AtomicBool>,
    /// Where [`LspServer::ensure_warmed`]'s warm-up of this process is.
    warm: Mutex<WarmState>,
    /// The executable this process was started from, as resolved at the
    /// spawn ([`crate::resolve::resolve_command_with_fallback_dir`], which
    /// includes the Windows npm shim resolution). [`warm_projects`] runs
    /// `tsc -p <config> --showConfig` with the very same one.
    command: PathBuf,
}

/// The progress of [`LspServer::ensure_warmed`] for one [`Session`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WarmState {
    NotStarted,
    /// tsc doesn't answer `shutdown` (nor SIGTERM, nor EOF on stdin) while
    /// it is loading a project, so [`shutdown_session`] skips the graceful
    /// stop for a process in this state (docs/design.md §12 "温めの途中の停止は
    /// kill する", Issue #323).
    Running,
    Done,
}

/// The whole warm-up gives up after this long ([`warm_projects`]), so a
/// language server that answers slowly can't keep `callers` at `starting`
/// indefinitely.
const WARM_DEADLINE: Duration = Duration::from_secs(60);

/// What a document was last opened with — see [`Session::opened_documents`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OpenedDocument {
    /// The file's modification time and length when it was read.
    stamp: (Option<std::time::SystemTime>, u64),
    /// The `version` it was opened with.
    version: i64,
}

/// The bits of [`LspServer`]'s state that need to be read synchronously
/// from [`LspServer::state`]/[`LspServer::failure`] (which aren't `async`,
/// per the plan, so they can't take the `start_lock`).
struct StateInner {
    state: LspState,
    failure: Option<String>,
    /// Whether AT LEAST ONE `experimental/serverStatus` notification has
    /// been received for the CURRENT spawn attempt — Issue #164 review
    /// "a1": [`LspServer::spawn_ready_escape_hatch`] only fires when this
    /// is still `false` after [`LspConfig::ready_escape_hatch`], so a language server
    /// that's genuinely just slow to reach `quiescent` (a real
    /// notification already arrived, saying so) is never force-`Ready`d
    /// out from under it — only a server that never sends the
    /// notification at all despite the capability being requested is.
    /// Reset to `false` at the start of every fresh spawn attempt (see
    /// [`LspServer::ensure_session`]); set to `true` by
    /// [`apply_server_status`] on every notification, regardless of what
    /// it says.
    notification_received: bool,
    /// A per-spawn-ATTEMPT counter, incremented by [`LspServer::begin_starting`]
    /// — Issue #164 review "m1". `generation` alone (bumped only by
    /// `restart`/`stop`/[`LspServer::reap_failed_session`]) isn't enough to
    /// protect [`LspServer::spawn_ready_escape_hatch`]'s timer from a
    /// STALE attempt: [`LspServer::reap_closed_session`] deliberately does
    /// NOT bump `generation` when it silently notices a dead connection
    /// (that's not a `restart()`/`stop()`, just "the next request
    /// respawns transparently" — see its own doc), so a spawn #1 that
    /// dies within `LspConfig::ready_escape_hatch` and gets silently respawned as #2
    /// (same generation) would otherwise let spawn #1's own escape-hatch
    /// timer fire, see `notification_received` freshly reset to `false`
    /// for #2 (nothing has answered YET), and wrongly promote #2 to
    /// `Ready` before it's actually indexed anything. The timer captures
    /// this value at spawn time and only acts if it still matches.
    attempt: u64,
    /// [`ReadinessSignal::RoslynProjectInitialization`] only: whether a
    /// restore was seen in this spawn attempt ([`apply_roslyn_notification`]).
    /// Reset by [`LspServer::begin_starting`].
    roslyn_restore_seen: bool,
    /// [`ReadinessSignal::RoslynProjectInitialization`] only: the initial
    /// load is announced complete, but a restore was seen, so the entry stays
    /// `Starting` until the reload that applies it finishes (or
    /// [`ROSLYN_RELOAD_GUARD`] passes). Reset by [`LspServer::begin_starting`].
    roslyn_awaiting_reload: bool,
    /// [`ReadinessSignal::RoslynProjectInitialization`] without a solution or
    /// project to open (c-c) only: which files Roslyn has finished loading
    /// as file-based programs. Reset by [`LspServer::begin_starting`].
    roslyn_files: RoslynFileLoads,
    /// [`ReadinessSignal::ClangdBackgroundIndex`] only: the
    /// `backgroundIndexProgress` `begin` was seen in this spawn attempt (the
    /// `end` is what makes the entry ready; [`CLANGD_INDEX_ESCAPE_HATCH`] is
    /// the net). Reset by [`LspServer::begin_starting`].
    clangd_indexing: bool,
    /// [`ReadinessSignal::JdtlsLanguageStatus`] only: `language/status`
    /// `ServiceReady` was seen in this spawn attempt (Issue #317). Reset by
    /// [`LspServer::begin_starting`].
    jdtls_service_ready: bool,
    /// [`ReadinessSignal::JdtlsLanguageStatus`] only: the progress tokens
    /// (normalized by [`progress_token_key`]) of the `Searching...` runs that
    /// have begun and not ended (Issue #317). Reset by
    /// [`LspServer::begin_starting`].
    jdtls_searches: Vec<String>,
    /// [`ReadinessSignal::JdtlsLanguageStatus`] only: the last
    /// `ProjectStatus` of this spawn attempt was `WARNING` (the import had a
    /// problem; Issue #316). Cleared by `OK` and [`LspServer::begin_starting`].
    jdtls_import_failed: bool,
    /// [`ReadinessSignal::JdtlsLanguageStatus`] only: `message` and
    /// `highestJavaVersion` of the last `language/eventNotification` with
    /// `eventType: 300` (it precedes `ProjectStatus`; Issue #316). Cleared by
    /// `ProjectStatus: OK` and [`LspServer::begin_starting`].
    jdtls_import_event: Option<(Option<String>, Option<String>)>,
    /// [`ReadinessSignal::RoslynProjectInitialization`] only: the projects
    /// Roslyn failed to load in this spawn attempt, in the order the errors
    /// came (Issue #281, [`apply_roslyn_load_log`]). Cleared by
    /// [`LspServer::begin_starting`].
    roslyn_load_failures: Vec<RoslynLoadFailure>,
    /// The warning [`LspConfig::project_open_resolver`] attached to this
    /// spawn attempt's choice (Issue #715). Cleared by
    /// [`LspServer::begin_starting`].
    launch_warning: Option<LspWarning>,
    /// The server's `$/progress` works still running in this spawn attempt
    /// (Issue #1691, [`LspServer::progress`]). Cleared by
    /// [`LspServer::begin_starting`].
    works: WorkList,
}

/// One `[LanguageServerProjectSystem] Error while loading <csproj>: <reason>`
/// log line (Issue #281).
#[derive(Debug, Clone, PartialEq, Eq)]
struct RoslynLoadFailure {
    /// The project's path relative to the worktree (`/`-separated), or as
    /// logged when it is outside it. Also the key: a project is the same
    /// whichever way (symlink) its path is spelled.
    shown: String,
    /// The first line of the reason, cut to [`ROSLYN_LOAD_REASON_MAX_CHARS`].
    reason: String,
}

impl StateInner {
    /// [`LspServer::warning`]'s value.
    fn import_warning(&self) -> Option<LspWarning> {
        // One `LspServer` is one language, so the jdtls and Roslyn marks are
        // never both set; the order is only for completeness.
        if self.jdtls_import_failed {
            let (reason, java_version) = self.jdtls_import_event.clone().unwrap_or_default();
            return Some(LspWarning {
                kind: LspWarningKind::ImportFailed,
                reason,
                java_version,
            });
        }
        // A failed load is the wider problem (docs/design.md §8 "C#" →
        // "Unity のプロジェクト": `import_failed` wins).
        self.roslyn_load_warning()
            .or_else(|| self.launch_warning.clone())
    }

    /// Roslyn's project-load failures as a warning (docs/design.md §8
    /// "出ない理由を見せる" → "C# のプロジェクトの読み込みの失敗", Issue #281).
    fn roslyn_load_warning(&self) -> Option<LspWarning> {
        let first = self.roslyn_load_failures.first()?;
        let mut reason = if first.reason.is_empty() {
            format!("Couldn't load {}", first.shown)
        } else {
            format!("Couldn't load {}: {}", first.shown, first.reason)
        };
        match self.roslyn_load_failures.len() - 1 {
            0 => {}
            1 => reason.push_str(" (and 1 more project)"),
            more => reason.push_str(&format!(" (and {more} more projects)")),
        }
        Some(LspWarning {
            kind: LspWarningKind::ImportFailed,
            reason: Some(reason),
            java_version: None,
        })
    }
}

/// One session's worth of a language server, talking to `gopls` over
/// stdio. See the module doc for the concurrency and failure model.
pub struct LspServer {
    config: LspConfig,
    /// `Arc`, not a plain `Mutex<StateInner>` (Issue #164 review): the
    /// `experimental/serverStatus` notification handler registered with
    /// [`transport::Client`] in [`spawn_and_initialize`] runs on a
    /// background task with no access to `&LspServer` itself (only to
    /// whatever it was handed at spawn time), so it needs an owned handle
    /// to this that outlives any one `hover`/`definition`/`outgoing_calls`
    /// call — see [`apply_server_status`].
    state: Arc<Mutex<StateInner>>,
    session: Mutex<Option<Arc<Session>>>,
    start_lock: tokio::sync::Mutex<()>,
    /// `Arc` (Issue #246 review "b2"): a [`LspConfig::readiness_request`]
    /// language only counts a spawn as successful once that request is
    /// answered, on the detached task [`LspServer::spawn_readiness_request`]
    /// runs, which needs its own handle to reset (or bump) this.
    consecutive_start_failures: Arc<AtomicU32>,
    /// Bumped by `restart`/`stop` to invalidate any startup currently in
    /// flight. See the module doc's "`restart`/`stop` racing an in-flight
    /// startup" section.
    ///
    /// `Arc`, not a plain `AtomicU64` (Issue #164 review "b1"): the
    /// `experimental/serverStatus` notification handler (and the
    /// [`LspConfig::ready_escape_hatch`] timer) run detached from any one
    /// `ensure_session` call, on a background task with no access to
    /// `&LspServer` — each captures its own spawn's generation snapshot
    /// plus a clone of this `Arc` to compare against, so a notification
    /// (or a timer firing late) from a spawn attempt that's since been
    /// superseded by a `restart()`/`stop()` can tell and ignore itself,
    /// rather than mutating [`LspServer::state`] on behalf of a session
    /// nobody considers current anymore.
    generation: Arc<AtomicU64>,
    /// The sessions being shut down right now, each as a receiver that turns
    /// `true` once its [`shutdown_session`] has finished (Issue #623,
    /// docs/design.md §8 "止めるときの子プロセス"). The shutdown runs on a
    /// task of its own ([`LspServer::detach_shutdown`]), so a caller dropped
    /// halfway (the poller's `restart` at Ctrl+C) cannot cut it short and
    /// leave the descendants it was about to kill running; `stop` waits for
    /// whatever is listed here too, which is how `stop_all` reaches a
    /// shutdown whose session was already taken out of `session`. A task
    /// removes its own entry when it ends.
    stopping: Arc<Mutex<Vec<tokio::sync::watch::Receiver<bool>>>>,
    /// This server's own `Arc`, set by [`LspServer::new_shared`]: the
    /// detached task of [`LspConfig::launch_resolver`]'s
    /// [`Launch::AfterPreparation`] needs an owner to start the process with.
    /// Dangling for a server built with [`LspServer::new`].
    me: Weak<LspServer>,
    /// The preparation task running right now, if any (see the module doc).
    preparing: Mutex<Option<Preparing>>,
    /// Hand-made requests before background ones (docs/design.md §72).
    priority: crate::priority::Priority,
}

/// One running [`Launch::AfterPreparation`] task.
struct Preparing {
    /// [`StateInner::attempt`] of the start it belongs to: the task removes
    /// only its own entry.
    attempt: u64,
    /// Cancels the preparation (dropping its future). `None` once sent.
    cancel: Option<tokio::sync::oneshot::Sender<()>>,
    /// Turns `true` once the preparation future is gone (finished,
    /// cancelled, or the task dropped), i.e. what it started has been killed.
    ended: tokio::sync::watch::Receiver<bool>,
}

/// Removes a task's [`Preparing`] entry when it ends, even by a panic.
struct PreparingGuard {
    server: Arc<LspServer>,
    attempt: u64,
}

impl Drop for PreparingGuard {
    fn drop(&mut self) {
        let mut slot = self
            .server
            .preparing
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|p| p.attempt == self.attempt) {
            *slot = None;
        }
    }
}

/// What [`LspServer::ensure_session_started`] found.
enum Started {
    Session(Arc<Session>),
    /// A [`Launch::AfterPreparation`] task is running (or was just started);
    /// there is no session yet.
    Preparing,
}

/// Marks one detached shutdown as finished when dropped (also when the task
/// panics): wakes its waiters and removes the finished entries from the list.
struct ShutdownDone {
    tx: tokio::sync::watch::Sender<bool>,
    stopping: Arc<Mutex<Vec<tokio::sync::watch::Receiver<bool>>>>,
}

impl Drop for ShutdownDone {
    fn drop(&mut self) {
        self.tx.send_replace(true);
        self.stopping
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|rx| !*rx.borrow());
    }
}

/// Waits until the shutdown behind `rx` has finished (or its task is gone).
async fn wait_shutdown(mut rx: tokio::sync::watch::Receiver<bool>) {
    let _ = rx.wait_for(|done| *done).await;
}

impl LspServer {
    /// Builds a server for `config`. Nothing is spawned yet — see the
    /// module doc.
    pub fn new(config: LspConfig) -> Self {
        Self::with_owner(config, Weak::new())
    }

    /// [`LspServer::new`] in an `Arc`, which also lets the server start the
    /// task a [`LspConfig::launch_resolver`]'s [`Launch::AfterPreparation`]
    /// needs. Without a launch resolver the two are the same.
    pub fn new_shared(config: LspConfig) -> Arc<Self> {
        Arc::new_cyclic(|me| Self::with_owner(config, me.clone()))
    }

    fn with_owner(config: LspConfig, me: Weak<LspServer>) -> Self {
        LspServer {
            config,
            state: Arc::new(Mutex::new(StateInner {
                state: LspState::Off,
                failure: None,
                notification_received: false,
                attempt: 0,
                roslyn_restore_seen: false,
                roslyn_awaiting_reload: false,
                roslyn_files: RoslynFileLoads::default(),
                clangd_indexing: false,
                jdtls_service_ready: false,
                jdtls_searches: Vec::new(),
                jdtls_import_failed: false,
                jdtls_import_event: None,
                roslyn_load_failures: Vec::new(),
                launch_warning: None,
                works: WorkList::default(),
            })),
            session: Mutex::new(None),
            start_lock: tokio::sync::Mutex::new(()),
            consecutive_start_failures: Arc::new(AtomicU32::new(0)),
            generation: Arc::new(AtomicU64::new(0)),
            stopping: Arc::new(Mutex::new(Vec::new())),
            me,
            preparing: Mutex::new(None),
            priority: crate::priority::Priority::new(),
        }
    }

    /// The oldest work the server reports as running (docs/design.md §8
    /// "言語サーバーの進捗", Issue #1691), for a `status` API: while
    /// `Starting`, and also while `Ready` for a server with no readiness
    /// signal or request — it is `Ready` as soon as `initialize` answers, and
    /// loads after that (gopls's `Setting up workspace`).
    pub fn progress(&self) -> Option<LspProgress> {
        let ready_at_initialize =
            self.config.readiness_signal.is_none() && self.config.readiness_request.is_none();
        // Reaps a failed or closed session first.
        self.state();
        // The state and the works under one lock: both of the same attempt.
        let inner = self.state.lock().unwrap();
        match inner.state {
            LspState::Starting => {}
            LspState::Ready if ready_at_initialize => {}
            _ => return None,
        }
        inner.works.oldest()
    }

    /// Counts one hand-made request (hover, definition, calls, ...) while the
    /// guard is held; background requests wait for there to be none (docs/design.md
    /// §72 "手での操作を優先する"). Hold it for the requests to the language
    /// server only.
    pub fn foreground(&self) -> crate::priority::ForegroundGuard {
        self.priority.foreground()
    }

    /// How many hand-made requests are running ([`LspServer::foreground`]).
    pub fn foreground_count(&self) -> usize {
        self.priority.foreground_count()
    }

    /// The way in for a background request (the call marks, §72): waits until
    /// no hand-made request is running and fewer than
    /// [`crate::BACKGROUND_LIMIT`] background requests are out. Hold the slot
    /// while the request runs. A request already out is not stopped when a
    /// hand-made one arrives.
    pub async fn background_slot(&self) -> crate::priority::BackgroundSlot {
        self.priority.background_slot().await
    }

    /// Runs [`shutdown_session`] on a task of its own and lists it in
    /// `stopping` (Issue #623): the caller may be dropped while it waits, and
    /// the shutdown (which notes the process's descendants and kills them at
    /// the end, Issue #277) still runs to the end. Returns the receiver to
    /// wait on. Needs a tokio runtime (`tokio::spawn`), and may be called with
    /// the session lock held.
    fn detach_shutdown(&self, session: Arc<Session>) -> tokio::sync::watch::Receiver<bool> {
        let (tx, rx) = tokio::sync::watch::channel(false);
        self.stopping
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(rx.clone());
        let done = ShutdownDone {
            tx,
            stopping: Arc::clone(&self.stopping),
        };
        let request_timeout = self.config.request_timeout;
        tokio::spawn(async move {
            let _done = done;
            shutdown_session(&session, request_timeout).await;
        });
        rx
    }

    /// Takes the session out and starts its detached shutdown, with the
    /// session lock held throughout (Issue #623): seen from outside, the
    /// session is either still installed or already listed in `stopping`,
    /// never in neither (a `stop` or [`LspServer::has_process_to_stop`] in
    /// that gap would see nothing to wait for). Lock order: `session`, then
    /// `stopping`. Call it inside a tokio runtime: it spawns while holding the
    /// session lock, so a panic outside one would poison that mutex.
    fn take_and_detach_shutdown(&self) -> Option<tokio::sync::watch::Receiver<bool>> {
        let mut slot = self.session.lock().unwrap();
        let session = slot.take()?;
        Some(self.detach_shutdown(session))
    }

    /// Whether a session is installed or a shutdown is still running
    /// (Issue #623): `false` once there is nothing left for
    /// [`LspServer::stop`] to wait for. `LspManager` keeps a server it has
    /// taken out of its map only while this is `true`.
    pub fn has_process_to_stop(&self) -> bool {
        self.session.lock().unwrap().is_some()
            || self
                .stopping
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .any(|rx| !*rx.borrow())
    }

    /// Waits for every shutdown listed in `stopping` right now; returns
    /// whether there was any. Adds no limit of its own — each is bounded by
    /// [`shutdown_session`] itself.
    async fn wait_stopping(&self) -> bool {
        let pending: Vec<_> = self
            .stopping
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|rx| !*rx.borrow())
            .cloned()
            .collect();
        let any = !pending.is_empty();
        for rx in pending {
            wait_shutdown(rx).await;
        }
        any
    }

    /// The current restart/stop generation: bumped by both
    /// [`LspServer::restart`] and [`LspServer::stop`], and also when a
    /// `Failed` session is cleaned up (`reap_failed_session`). A caller that retries
    /// [`LspServer::ensure_started`] in the background snapshots it before
    /// the first try and gives up once it changes, so a restart or stop is
    /// not undone by a stale retry (Issue #602, the post-trust background
    /// start).
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// The current lifecycle state, for a `status` API. Reports `Off`
    /// rather than a stale `Ready` if the stored session's connection has
    /// already closed (see [`LspServer::reap_closed_session`]) — a caller
    /// polling this shouldn't have to make a request first to find out.
    pub fn state(&self) -> LspState {
        // Issue #164 review "n1": `reap_failed_session` FIRST — if the
        // entry is `Failed` (from `apply_server_status`'s `health:
        // "error"` path) AND its session has since also disconnected,
        // running `reap_closed_session` first would downgrade it to a
        // bare `Off` (losing `failure`'s own reason) before
        // `reap_failed_session` ever got a chance to see `Failed` at
        // all. See `reap_closed_session`'s own doc for the second half of
        // this fix (it also refuses to downgrade `Failed` on its own).
        self.reap_failed_session();
        self.reap_closed_session();
        self.state.lock().unwrap().state.clone()
    }

    /// Why the server is [`LspState::Failed`], if it is.
    pub fn failure(&self) -> Option<String> {
        self.state.lock().unwrap().failure.clone()
    }

    /// Set when the server is running but known to answer incompletely:
    /// jdtls whose last `ProjectStatus` was `WARNING` (Issue #316), or Roslyn
    /// with projects it failed to load (Issue #281; docs/design.md §8
    /// "出ない理由を見せる"). Says nothing about [`LspServer::state`]: the caller shows
    /// it only while `Ready`.
    pub fn warning(&self) -> Option<LspWarning> {
        self.state.lock().unwrap().import_warning()
    }

    /// `textDocument/hover` at `pos` in `path` (relative to
    /// [`LspConfig::root`], or absolute). Starts gopls if needed.
    pub async fn hover(&self, path: &Path, pos: Position) -> Result<Option<Hover>> {
        let session = self.ensure_session().await?;
        if let Err(err) = self.path_is_served(path).await {
            tracing::debug!(path = %path.display(), "lsp: hover skipped, not the adopted SwiftPM package");
            return Err(err);
        }
        self.ensure_file_loaded(&session, path).await?;
        let params = self.document_request_params(&session, path, pos).await?;
        let value = self.request(&session, "textDocument/hover", params).await?;
        let hover: Option<lsp_types::Hover> = parse_response(value, "textDocument/hover")?;
        Ok(hover.map(|h| Hover {
            contents: convert::normalize_hover_contents(h.contents),
            range: h.range.map(convert::range_from_lsp),
        }))
    }

    /// `textDocument/definition` at `pos` in `path`, normalized to a flat
    /// list regardless of which of the three response shapes gopls used
    /// (see `convert::normalize_definition`). Starts gopls if needed.
    pub async fn definition(&self, path: &Path, pos: Position) -> Result<Vec<Location>> {
        self.goto_locations("textDocument/definition", path, pos)
            .await
    }

    /// `didOpen` for `path` (as [`LspServer::definition`] does before its
    /// request; a no-op when it is already open and unchanged) and then a
    /// `textDocument/documentSymbol` whose answer is waited for and dropped
    /// (docs/design.md §72 "ヘッダーを指す答えの聞き直し", Issue #1302):
    /// clangd answers `definition` with the source's definition only once the
    /// file has been parsed, and the `documentSymbol` answer is the sign of it.
    /// A `documentSymbol` that fails or exceeds [`LspConfig::request_timeout`]
    /// is only logged (`Ok`); not being able to send at all (no session, a
    /// closed connection, a path not served) is an error like
    /// [`LspServer::definition`]'s.
    pub async fn open_and_settle(&self, path: &Path) -> Result<()> {
        let session = self.ensure_session().await?;
        if let Err(err) = self.path_is_served(path).await {
            tracing::debug!(path = %path.display(), "lsp: open_and_settle skipped, not the adopted SwiftPM package");
            return Err(err);
        }
        self.ensure_file_loaded(&session, path).await?;
        let absolute = resolve_absolute_path(&session, path);
        let uri = convert::path_to_file_uri(&absolute)?;
        self.sync_warm_documents(&session).await;
        self.ensure_document_open(&session, &absolute, &uri).await;
        let params = json!({"textDocument": {"uri": uri.to_string()}});
        match self
            .request(&session, "textDocument/documentSymbol", params)
            .await
        {
            Ok(_) => Ok(()),
            // The connection is gone: the next request fails the same way.
            Err(e) if session.client.is_closed() => Err(e),
            Err(e) => {
                tracing::debug!(path = %path.display(), error = %e, "lsp: documentSymbol after didOpen failed");
                Ok(())
            }
        }
    }

    /// `textDocument/implementation` at `pos` in `path` (docs/design.md §10
    /// "実装へのピークとジャンプ", Issue #714), through the same
    /// normalization as [`LspServer::definition`] (the response is the same
    /// `Definition | DefinitionLink[]` shape). The order is the language
    /// server's own; a JSON-RPC error answer surfaces as [`Error::Rejected`].
    pub async fn implementation(&self, path: &Path, pos: Position) -> Result<Vec<Location>> {
        self.goto_locations("textDocument/implementation", path, pos)
            .await
    }

    /// `textDocument/references` at `pos` in `path` with
    /// `context.includeDeclaration: false` (docs/design.md §12 "使用箇所",
    /// Issue #917): where the symbol at `pos` is used. The declaration
    /// itself is left out (tsc adds every import specifier when it is
    /// included). Same front half as [`LspServer::definition`]; a location
    /// whose URI isn't `file://` is dropped like there, a `null` answer is an
    /// empty list, and an empty range is widened to the name when
    /// [`LspConfig::widen_empty_ranges`] is on. The order is the language
    /// server's own (it differs per language; the caller sorts); a JSON-RPC
    /// error answer surfaces as [`Error::Rejected`].
    pub async fn references(&self, path: &Path, pos: Position) -> Result<Vec<Location>> {
        const METHOD: &str = "textDocument/references";
        let session = self.ensure_session().await?;
        if let Err(err) = self.path_is_served(path).await {
            tracing::debug!(path = %path.display(), "lsp: references skipped, not the adopted SwiftPM package");
            return Err(err);
        }
        self.ensure_file_loaded(&session, path).await?;
        let mut params = self.document_request_params(&session, path, pos).await?;
        params["context"] = json!({"includeDeclaration": false});
        let value = self.request(&session, METHOD, params).await?;
        let response: Option<Vec<lsp_types::Location>> = parse_response(value, METHOD)?;
        let locations = convert::normalize_definition(
            response.map(lsp_types::GotoDefinitionResponse::Array),
            &session.canonical_root,
        )?;
        self.widen_locations(&session, locations).await
    }

    /// The shared body of [`LspServer::definition`] and
    /// [`LspServer::implementation`]: `method` at `pos`, normalized, then
    /// widened when [`LspConfig::widen_empty_ranges`] is on.
    async fn goto_locations(
        &self,
        method: &'static str,
        path: &Path,
        pos: Position,
    ) -> Result<Vec<Location>> {
        let session = self.ensure_session().await?;
        if let Err(err) = self.path_is_served(path).await {
            tracing::debug!(path = %path.display(), method, "lsp: request skipped, not the adopted SwiftPM package");
            return Err(err);
        }
        self.ensure_file_loaded(&session, path).await?;
        let params = self.document_request_params(&session, path, pos).await?;
        let value = self.request(&session, method, params).await?;
        let response: Option<lsp_types::GotoDefinitionResponse> = parse_response(value, method)?;
        let locations = convert::normalize_definition(response, &session.canonical_root)?;
        self.widen_locations(&session, locations).await
    }

    /// Widens each empty range to the name when
    /// [`LspConfig::widen_empty_ranges`] is on; otherwise returns
    /// `locations` as they are.
    async fn widen_locations(
        &self,
        session: &Session,
        locations: Vec<Location>,
    ) -> Result<Vec<Location>> {
        if !self.config.widen_empty_ranges {
            return Ok(locations);
        }
        let mut files = FileCache::new(&session.canonical_root);
        let mut widened = Vec::with_capacity(locations.len());
        for location in locations {
            widened.push(files.widen_location(location).await);
        }
        Ok(widened)
    }

    /// The declarations called from the declaration at `pos` in `path`:
    /// `textDocument/prepareCallHierarchy` to find the call hierarchy item
    /// at that position, then `callHierarchy/outgoingCalls` on it. Starts
    /// gopls if needed.
    ///
    /// Returns an empty list if `prepareCallHierarchy` itself answers with
    /// no items at all — a normal, non-error outcome for a position with
    /// nothing named at it (e.g. a blank line or a comment). A position
    /// that DOES resolve to a real declaration but isn't callable (a
    /// `type`/`const`/`var`) is a DIFFERENT case, and not this one: gopls
    /// answers `prepareCallHierarchy` there with a JSON-RPC error response
    /// (`"X is not a function"`), which surfaces as [`Error::Rejected`],
    /// not an empty [`Vec`] — see that variant's own doc, and
    /// docs/design.md §8 "エラー" (a semantic "no" from gopls isn't a
    /// 503).
    ///
    /// With [`LspConfig::limit_outgoing_to_item_range`] (C#, docs/design.md
    /// §8 "C#"), each callee's `from_ranges` are cut down to the prepared
    /// item's `range`, and a callee left with none is dropped.
    pub async fn outgoing_calls(&self, path: &Path, pos: Position) -> Result<Vec<CallTarget>> {
        let session = self.ensure_session().await?;
        if let Err(err) = self.path_is_served(path).await {
            tracing::debug!(path = %path.display(), "lsp: outgoing calls skipped, not the adopted SwiftPM package");
            return Err(err);
        }
        self.ensure_file_loaded(&session, path).await?;
        let Some(item) = self.prepare_call_item(&session, path, pos).await? else {
            return Ok(Vec::new());
        };

        let mut item = item;
        let mut calls = self.outgoing_of(&session, &item).await?;
        if self.config.outgoing_via_definition {
            tracing::debug!(
                uri = item.uri.as_str(),
                range = ?item.range,
                sites = ?calls.iter().map(|c| &c.from_ranges).collect::<Vec<_>>(),
                "lsp: outgoing calls of a C++ item"
            );
            drop_sites_outside(&mut calls, item.range);
        }
        // docs/design.md §8 "C++" → "Calls（§12）": clangd answers a
        // declaration's outgoing calls without any call site (clangd 20 with
        // the definition's sites, which `drop_sites_outside` removes); the
        // definition's item has them.
        let hop = self.config.outgoing_via_definition
            && !calls.is_empty()
            && calls.iter().all(|c| c.from_ranges.is_empty());
        if hop {
            // Best effort: any error on the way leaves the declaration's own
            // answer in place.
            match self.outgoing_of_definition(&session, &item).await {
                Ok(Some((definition, mut definition_calls))) if !definition_calls.is_empty() => {
                    // The call sites are positions in the definition's file;
                    // the caller reads them against the requested file, so
                    // they are kept only when that is the same file.
                    if definition.uri != item.uri {
                        for call in &mut definition_calls {
                            call.from_ranges.clear();
                        }
                    }
                    calls = definition_calls;
                    item = definition;
                }
                Ok(_) => {}
                Err(e) => {
                    tracing::debug!(error = %e, "lsp: outgoing calls via the definition failed; using the declaration's");
                }
            }
        }
        let calls = if self.config.limit_outgoing_to_item_range {
            limit_calls_to_range(calls, item.range)
        } else {
            calls
        };

        // Review fix b1 (Issue #245): a `to.uri` that isn't `file://`
        // (kotlin-lsp's own `jar:///…-sources.jar!/…` for a stdlib callee,
        // e.g. reaching `map`) is dropped, same as `definition`'s own `jar:`
        // rule (`convert::normalize_definition`) — filtered out up front so
        // one such callee doesn't fail the WHOLE Calls request with a
        // Protocol error.
        let mut files = self.call_file_cache(&session);
        let mut targets = Vec::new();
        for call in calls
            .into_iter()
            .filter(|call| convert::is_file_uri(&call.to.uri))
        {
            targets.push(
                call_target_from_item(
                    call.to,
                    call.from_ranges,
                    &session.canonical_root,
                    files.as_mut(),
                )
                .await?,
            );
        }
        Ok(targets)
    }

    /// The declarations that call the declaration at `pos` in `path`:
    /// `textDocument/prepareCallHierarchy`, then `callHierarchy/incomingCalls`
    /// (docs/design.md §12 "呼び出し元（incoming、Issue #55）"). Same shape
    /// and error handling as [`LspServer::outgoing_calls`] — including
    /// dropping a caller whose `from.uri` isn't `file://` and the
    /// [`LspConfig::widen_empty_ranges`] / Swift `didOpen` handling — but
    /// each returned [`CallTarget`] describes the CALLER (`from`), and its
    /// `from_ranges` are positions in that caller's own file. Elements are
    /// returned as the language server sent them (sourcekit-lsp sends one per
    /// call site; the caller merges); a caller that is a whole file has
    /// [`SymbolKind::is_file_like`] kind.
    ///
    /// For TypeScript, call [`LspServer::ensure_warmed`] first: tsc leaves out
    /// callers from projects it hasn't loaded.
    pub async fn incoming_calls(&self, path: &Path, pos: Position) -> Result<Vec<CallTarget>> {
        let session = self.ensure_session().await?;
        if let Err(err) = self.path_is_served(path).await {
            tracing::debug!(path = %path.display(), "lsp: incoming calls skipped, not the adopted SwiftPM package");
            return Err(err);
        }
        self.ensure_file_loaded(&session, path).await?;
        let Some(item) = self.prepare_call_item(&session, path, pos).await? else {
            return Ok(Vec::new());
        };

        let params = json!({"item": call_item_json(&item)?});
        let value = self
            .request(&session, "callHierarchy/incomingCalls", params)
            .await?;
        let calls: Option<Vec<lsp_types::CallHierarchyIncomingCall>> =
            parse_response(value, "callHierarchy/incomingCalls")?;

        let mut files = self.call_file_cache(&session);
        let mut targets = Vec::new();
        for call in calls
            .into_iter()
            .flatten()
            .filter(|call| convert::is_file_uri(&call.from.uri))
        {
            targets.push(
                call_target_from_item(
                    call.from,
                    call.from_ranges,
                    &session.canonical_root,
                    files.as_mut(),
                )
                .await?,
            );
        }
        Ok(targets)
    }

    /// `callHierarchy/outgoingCalls` for `item`.
    async fn outgoing_of(
        &self,
        session: &Arc<Session>,
        item: &lsp_types::CallHierarchyItem,
    ) -> Result<Vec<lsp_types::CallHierarchyOutgoingCall>> {
        let params = json!({"item": call_item_json(item)?});
        let value = self
            .request(session, "callHierarchy/outgoingCalls", params)
            .await?;
        let calls: Option<Vec<lsp_types::CallHierarchyOutgoingCall>> =
            parse_response(value, "callHierarchy/outgoingCalls")?;
        Ok(calls.unwrap_or_default())
    }

    /// The definition's item for `item` and its outgoing calls
    /// ([`LspConfig::outgoing_via_definition`]); `None` without a definition.
    async fn outgoing_of_definition(
        &self,
        session: &Arc<Session>,
        item: &lsp_types::CallHierarchyItem,
    ) -> Result<
        Option<(
            lsp_types::CallHierarchyItem,
            Vec<lsp_types::CallHierarchyOutgoingCall>,
        )>,
    > {
        let Some(definition) = self.definition_call_item(session, item).await? else {
            return Ok(None);
        };
        let calls = self.outgoing_of(session, &definition).await?;
        Ok(Some((definition, calls)))
    }

    /// The call hierarchy item of the DEFINITION of `item`'s declaration
    /// ([`LspConfig::outgoing_via_definition`]): `textDocument/definition` at
    /// the item's name, then `prepareCallHierarchy` at the first target that
    /// is somewhere else. `None` when the definition is the item itself (or
    /// not found, not a file, or has no call hierarchy item).
    async fn definition_call_item(
        &self,
        session: &Arc<Session>,
        item: &lsp_types::CallHierarchyItem,
    ) -> Result<Option<lsp_types::CallHierarchyItem>> {
        if !convert::is_file_uri(&item.uri) {
            return Ok(None);
        }
        let file = convert::uri_to_path(&item.uri)?;
        let start = convert::range_from_lsp(item.selection_range).start;
        let params = self.document_request_params(session, &file, start).await?;
        let value = self
            .request(session, "textDocument/definition", params)
            .await?;
        let response: Option<lsp_types::GotoDefinitionResponse> =
            parse_response(value, "textDocument/definition")?;
        let own = resolve_absolute_path(session, &file);
        for location in convert::normalize_definition(response, &session.canonical_root)? {
            if resolve_absolute_path(session, &location.path) == own
                && location.range.start == start
            {
                continue;
            }
            return self
                .prepare_call_item(session, &location.path, location.range.start)
                .await;
        }
        Ok(None)
    }

    /// `textDocument/prepareCallHierarchy` at `pos` in `path`: the first item
    /// there, or `None` when the language server answers with none.
    async fn prepare_call_item(
        &self,
        session: &Arc<Session>,
        path: &Path,
        pos: Position,
    ) -> Result<Option<lsp_types::CallHierarchyItem>> {
        let params = self.document_request_params(session, path, pos).await?;
        let value = self
            .request(session, "textDocument/prepareCallHierarchy", params)
            .await?;
        let items: Option<Vec<lsp_types::CallHierarchyItem>> =
            parse_response(value, "textDocument/prepareCallHierarchy")?;
        Ok(items.into_iter().flatten().next())
    }

    /// The file cache used to widen a call item's empty ranges
    /// ([`LspConfig::widen_empty_ranges`]), or `None` when that is off.
    fn call_file_cache<'a>(&self, session: &'a Session) -> Option<FileCache<'a>> {
        self.config
            .widen_empty_ranges
            .then(|| FileCache::new(&session.canonical_root))
    }

    /// Whether every TypeScript project of the worktree has been loaded
    /// ([`LspConfig::warm_typescript_projects`], docs/design.md §12
    /// "TypeScript のプロジェクトを温める", Issue #55). `true` at once when the
    /// language doesn't need it. Otherwise the first call on a process starts
    /// the warm-up on a background task (`tsc -p <config> --showConfig` for
    /// the configs, `crate::warm::Planner` picking one file per config,
    /// then `didOpen` + `textDocument/documentSymbol` per file; results are
    /// dropped and a failure or timeout of one file only moves on to the
    /// next) and every
    /// call returns `false` until it has finished — the caller answers
    /// `starting` meanwhile. Once per process: the state lives on the
    /// [`Session`], so a restart or respawn starts over. Starts the process
    /// if needed; errors like [`LspServer::hover`].
    pub async fn ensure_warmed(&self) -> Result<bool> {
        if !self.config.warm_typescript_projects {
            return Ok(true);
        }
        let session = self.ensure_session().await?;
        {
            let mut warm = session.warm.lock().unwrap();
            match *warm {
                WarmState::Done => return Ok(true),
                WarmState::Running => return Ok(false),
                WarmState::NotStarted => *warm = WarmState::Running,
            }
        }
        let runner = ShowConfigRunner {
            program: session.command.clone(),
            args: self
                .config
                .args
                .iter()
                .filter(|a| a.as_str() != "--lsp" && a.as_str() != "--stdio")
                .cloned()
                .collect(),
            remove_env: self.config.remove_env.clone(),
            extra_env: self.config.extra_env.clone(),
            root: session.canonical_root.clone(),
            timeout: self.config.request_timeout,
        };
        let request_timeout = self.config.request_timeout;
        tokio::spawn(async move {
            // Marks `Done` even if the task panics, so `callers` never stays
            // at `starting` for good.
            struct DoneGuard(Arc<Session>);
            impl Drop for DoneGuard {
                fn drop(&mut self) {
                    *self.0.warm.lock().unwrap_or_else(|e| e.into_inner()) = WarmState::Done;
                }
            }
            let guard = DoneGuard(session);
            warm_projects(&guard.0, runner, request_timeout).await;
        });
        Ok(false)
    }

    /// Stops a running gopls if `worktree` was just checked out to a new
    /// commit (push-follow): the next request respawns it against the new
    /// files. If nothing is running (`Off`, or `Failed` from a previous
    /// attempt), this still resets `Failed` back to `Off` — see the module
    /// doc: "restart" is this crate's only way to leave `Failed`, and there
    /// is no separate operation for "clear a stuck failure without also
    /// implying a head change", so the two are treated as the same request.
    ///
    /// Deliberately doesn't take `start_lock`: it must be able to interrupt
    /// an in-flight startup (up to `initialize_timeout` long) immediately
    /// rather than wait for it, so instead it bumps `generation` — see the
    /// module doc's "`restart`/`stop` racing an in-flight startup" section.
    ///
    /// The final `Off` is only written if no NEW spawn attempt began while
    /// the old session was shutting down (Issue #246 review "a3"): nothing
    /// stops the next request from spawning a fresh process during that
    /// `await` (sourcekit-lsp can take seconds to answer `shutdown`), and
    /// overwriting THAT process's `Starting` with `Off` would both hide it
    /// and make its readiness answer (which checks for `Starting`) get
    /// thrown away — leaving an indexing server reachable as if idle.
    ///
    /// The shutdown runs on a task of its own (Issue #623, docs/design.md §8
    /// "止めるときの子プロセス"): if this future is dropped halfway, the
    /// shutdown still runs to the end, descendants' kill included, and
    /// [`LspServer::stop`] waits for it. Only the final `Off` is skipped.
    pub async fn restart(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let attempt = self.current_attempt();
        self.cancel_preparation().await;
        // Detached (Issue #623): dropping this future leaves the shutdown
        // running, and `stop` / `stop_all` still wait for it.
        if let Some(done) = self.take_and_detach_shutdown() {
            wait_shutdown(done).await;
        }
        let mut inner = self.state.lock().unwrap();
        if inner.attempt == attempt {
            inner.state = LspState::Off;
            inner.failure = None;
            self.consecutive_start_failures.store(0, Ordering::SeqCst);
        }
    }

    /// Cancels the [`Launch::AfterPreparation`] task if it is still
    /// preparing, and waits (briefly) until its future is gone, i.e. until
    /// whatever it started has been killed. A task already past its
    /// preparation (spawning the process) is left to the `generation` check,
    /// like any start a `restart` / `stop` overtakes. Call it after bumping
    /// `generation`.
    async fn cancel_preparation(&self) {
        let taken = self
            .preparing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let Some(mut preparing) = taken else {
            return;
        };
        if let Some(cancel) = preparing.cancel.take() {
            let _ = cancel.send(());
        }
        // The future's `Drop` is synchronous; this only waits for the task
        // to get to it.
        let _ = tokio::time::timeout(
            PREPARATION_CANCEL_WAIT,
            preparing.ended.wait_for(|ended| *ended),
        )
        .await;
    }

    /// [`StateInner::attempt`]'s current value.
    fn current_attempt(&self) -> u64 {
        self.state.lock().unwrap().attempt
    }

    /// Sets `Off` unless a new spawn attempt began since `attempt` was read
    /// — see [`LspServer::restart`]'s own doc (Issue #246 review "a3").
    fn set_off_unless_superseded(&self, attempt: u64) {
        let mut inner = self.state.lock().unwrap();
        if inner.attempt == attempt {
            inner.state = LspState::Off;
            inner.failure = None;
        }
    }

    /// Resets a [`LspState::Failed`] server back to [`LspState::Off`] and
    /// clears its consecutive-failure counter. Does nothing (and
    /// returns `false`) unless the current state is exactly `Failed` — in
    /// particular, a `Starting`/`Ready` server is left alone, and calling
    /// this twice in a row is harmless.
    ///
    /// Tears down any session still lingering despite `Failed`
    /// ([`LspServer::reap_failed_session`], Issue #164 review "a3") BEFORE
    /// resetting — reaching `Failed` via a failed (re)spawn attempt never
    /// installs one (see the module doc's "Failure and restart" section),
    /// but reaching it via `apply_server_status`'s `health: "error"` path
    /// does (the session was already `Ready` when the notification
    /// arrived): without this, the OLD (broken) session would still be
    /// sitting in `self.session`, and the very next `hover`/`definition`/
    /// `outgoing_calls` call would hand it right back out instead of
    /// respawning a fresh one — the same zombie session `readiness_block`
    /// was blocking, now unblocked by this reset but never actually
    /// replaced.
    ///
    /// No `generation` bump of its OWN, unlike `restart`/`stop`: `Failed`
    /// implies `start_lock` isn't held by anything right now (the attempt
    /// that set `Failed` already released it), so there is no in-flight
    /// STARTUP this could possibly race — the next `ensure_session` simply
    /// sees `Off` and tries again from a clean slate. (`reap_failed_session`
    /// bumps it anyway, purely to invalidate any stray notification still
    /// in flight from the torn-down session — see its own doc.)
    ///
    /// Used by `POST /api/lsp/{lang}/retry` (Issue #130 stage 1, docs/design.md
    /// §8) and `POST /api/sessions/{id}/lsp/{lang}/retry` (Issue #291, which
    /// then starts the server itself): a reader who just installed/upgraded a
    /// missing language server doesn't otherwise get another attempt until
    /// something calls
    /// [`LspServer::restart`] (a push) — this is the "try again now, but
    /// don't start it yet" alternative to that.
    pub fn reset_failed(&self) -> bool {
        let was_failed = self.state.lock().unwrap().state == LspState::Failed;
        if !was_failed {
            return false;
        }
        self.reap_failed_session();
        let mut inner = self.state.lock().unwrap();
        inner.state = LspState::Off;
        inner.failure = None;
        // Reset the counter BEFORE releasing `inner` (review fix): once the
        // lock is dropped, another thread's `ensure_session` can observe
        // `Off` and start its own (re)spawn attempt immediately. If THAT
        // attempt failed and incremented `consecutive_start_failures`
        // before this function's own `store(0)` ran, this would wipe out a
        // genuine, fresh failure instead of only ever clearing the stale
        // one this call was meant to reset.
        self.consecutive_start_failures.store(0, Ordering::SeqCst);
        drop(inner);
        true
    }

    /// Moves an `Off` server to [`LspState::Failed`] with `reason`, but only
    /// while `generation` is still `expected_generation` and the state is
    /// still `Off`; otherwise does nothing and returns `false`.
    ///
    /// For a caller that watches a background start and counts the process
    /// dying after `initialize` but before `ready` (reaped back to `Off` by
    /// [`LspServer::reap_closed_session`], which this crate does not count
    /// for a language without a readiness request) as a failed start of its
    /// own, giving up after [`MAX_CONSECUTIVE_START_FAILURES`] (Issue #632,
    /// docs/design.md §8 "信頼"). It does not touch
    /// `consecutive_start_failures`: that rule stays this crate's own.
    ///
    /// The check and the write happen under one hold of the `state` lock,
    /// and `generation` is compared inside it: a [`LspServer::restart`] /
    /// [`LspServer::stop`] bumps `generation` first, so a caller that read
    /// `Off` a moment ago cannot overwrite what they (or a new spawn
    /// attempt's `Starting` / `Ready`) have since set. A `Failed` entry this
    /// leaves is left by the usual ways: [`LspServer::restart`] and
    /// [`LspServer::reset_failed`] (a reader's Retry).
    pub fn fail_if_off(&self, expected_generation: u64, reason: String) -> bool {
        // A session already closed counts as `Off`, as `state()` reports it,
        // in the same order (`Failed` first, so its teardown is not skipped).
        self.reap_failed_session();
        self.reap_closed_session();
        let mut inner = self.state.lock().unwrap();
        if !generation_is_current(&self.generation, expected_generation)
            || inner.state != LspState::Off
        {
            return false;
        }
        inner.state = LspState::Failed;
        inner.failure = Some(reason);
        true
    }

    /// `shutdown` → `exit` → waits for the process, if one is running.
    /// Does nothing if it isn't (`Off` or `Failed`) — except that, like
    /// [`LspServer::restart`], it also bumps `generation` and, if a startup
    /// is currently in flight (`Starting`), forces the state to `Off` right
    /// away rather than leaving it to whatever that startup was going to do
    /// (see the module doc).
    ///
    /// Also waits for the shutdowns already running (a [`LspServer::restart`]
    /// dropped halfway, Issue #623, docs/design.md §8 "止めるときの子プロセス"),
    /// each bounded by [`shutdown_session`] itself.
    pub async fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let attempt = self.current_attempt();
        self.cancel_preparation().await;
        let had_session = self.take_and_detach_shutdown().is_some();
        // No session to wait for but a startup in flight: `Off` right away,
        // as the module doc says, not after the shutdowns below.
        if !had_session && self.state() == LspState::Starting {
            self.set_off_unless_superseded(attempt);
        }
        // Also waits for shutdowns started elsewhere (a `restart` dropped
        // halfway, `reap_failed_session`, Issue #623).
        let waited = self.wait_stopping().await;
        if had_session
            // A shutdown that was running without a session to take: the
            // `restart` that started it was dropped before it wrote `Off`.
            // `Failed` stays (`reap_failed_session` leaves it on purpose).
            || (waited && self.state() != LspState::Failed)
        {
            // Same guard as `restart` (Issue #246 review "a3").
            self.set_off_unless_superseded(attempt);
        }
    }

    /// [`LspConfig::request_path_filter`]'s answer for `path` (`Ok`
    /// without a filter, [`Error::NotServed`] with the filter's reason
    /// otherwise), run on a blocking thread since it may touch the
    /// filesystem. A filter that panics counts as served (sent as before).
    async fn path_is_served(&self, path: &Path) -> Result<()> {
        let Some(filter) = self.config.request_path_filter.clone() else {
            return Ok(());
        };
        let path = path.to_path_buf();
        match tokio::task::spawn_blocking(move || filter(&path))
            .await
            .unwrap_or(None)
        {
            Some(reason) => Err(Error::NotServed { reason }),
            None => Ok(()),
        }
    }

    /// Returns the current session if one is `Ready`, otherwise starts one
    /// (waiting for a start already in progress rather than launching a
    /// second one) or fails immediately if the server is `Failed`. See the
    /// module doc for the concurrency argument.
    ///
    /// [`ensure_session_started`](Self::ensure_session_started) does the
    /// actual start-or-reuse work; this just adds the
    /// [`readiness_block`](Self::readiness_block) gate on top — "there IS a
    /// session" isn't the same question as "is it ready to answer a REAL
    /// request yet", and [`ensure_started`](Self::ensure_started) needs the
    /// former without the latter.
    async fn ensure_session(&self) -> Result<Arc<Session>> {
        let session = match self.ensure_session_started().await? {
            Started::Session(session) => session,
            // Nothing to wait for: the preparation is running on its own
            // task (see the module doc).
            Started::Preparing => {
                // A preparation that failed at once (a few milliseconds) has
                // set `Failed`: the reader is told why, not "still starting".
                let reason = self
                    .failed_reason()
                    .unwrap_or_else(|| "language server is still starting up".to_string());
                return Err(Error::Unavailable(reason));
            }
        };
        if let Some(err) = self.readiness_block() {
            return Err(err);
        }
        Ok(session)
    }

    /// Makes sure a language server process has at least been asked to
    /// start — spawning one if nothing has yet (waiting for a start
    /// already in progress rather than launching a second one), reusing an
    /// existing session otherwise, or failing immediately if the server is
    /// [`LspState::Failed`]. See the module doc for the concurrency
    /// argument.
    ///
    /// `Ok(())` covers BOTH `Starting` and `Ready` — unlike
    /// [`ensure_session`](Self::ensure_session), which layers
    /// [`readiness_block`](Self::readiness_block) on top of this so
    /// `hover`/`definition`/`outgoing_calls` never send a real request to a
    /// server that isn't ready for one yet, this is for a caller that only
    /// wants the start itself underway — `routes::lsp::trust`'s own
    /// background kickoff (Issue #164 review "a1" follow-up), which used
    /// to fake this by sending `hover` a placeholder path/position purely
    /// for this side effect, discarding whatever it answered. Harmless
    /// for gopls/rust-analyzer (a bogus position just gets an
    /// error/`null`), but a user-configured `[lsp.servers.rust].command`
    /// that doesn't speak `experimental/serverStatus` would have had that
    /// fabricated request actually delivered to it — this sends nothing
    /// beyond the ordinary `initialize`/`initialized` handshake either way.
    pub async fn ensure_started(&self) -> Result<()> {
        // `Preparing` counts as started, too: the entry is `Starting` and the
        // preparation task carries on to the spawn by itself.
        self.ensure_session_started().await?;
        Ok(())
    }

    /// [`ensure_session`](Self::ensure_session)/[`ensure_started`](Self::ensure_started)'s
    /// shared start-or-reuse logic, WITHOUT
    /// [`readiness_block`](Self::readiness_block)'s "is it actually ready
    /// to answer a real request yet" gate — see those two methods' own
    /// docs for why one adds it back and the other doesn't.
    ///
    /// [`Started::Preparing`] when a [`Launch::AfterPreparation`] task is
    /// running — found already running, or started by this very call — and
    /// in that case without waiting for it (see the module doc).
    async fn ensure_session_started(&self) -> Result<Started> {
        // Issue #164 review "n1": failed-reap first — see `state()`'s own
        // doc for why the order matters.
        self.reap_failed_session();
        self.reap_closed_session();
        if let Some(session) = self.session.lock().unwrap().clone() {
            return Ok(Started::Session(session));
        }
        if let Some(reason) = self.failed_reason() {
            return Err(Error::Unavailable(reason));
        }
        // Checked before the lock too: the lock is held by the task's spawn
        // (a few seconds at most), and a request needn't queue behind it.
        if self.is_preparing() {
            return Ok(Started::Preparing);
        }

        let generation = self.generation.load(Ordering::SeqCst);
        let _start_guard = self.start_lock.lock().await;
        // Someone else may have finished starting (or failed permanently)
        // while we waited for the lock. Failed-reap first — same reason
        // as above.
        self.reap_failed_session();
        self.reap_closed_session();
        if let Some(session) = self.session.lock().unwrap().clone() {
            return Ok(Started::Session(session));
        }
        if let Some(reason) = self.failed_reason() {
            return Err(Error::Unavailable(reason));
        }
        if self.is_preparing() {
            return Ok(Started::Preparing);
        }

        let attempt = self.begin_starting();
        let mut first_open = None;
        if let Some(check) = self.config.prelaunch_check.clone() {
            let outcome = tokio::task::spawn_blocking(move || check())
                .await
                .unwrap_or_else(|e| Err(format!("launch check failed: {e}")));
            // Superseded while the check ran (the session was deleted, and the
            // check may have just recreated its directory): drop out, Ok or
            // Err, before spawning anything.
            if self.generation.load(Ordering::SeqCst) != generation {
                return Err(Error::Unavailable(
                    "language server was stopped or restarted while starting".to_string(),
                ));
            }
            match outcome {
                Ok(file) => first_open = file,
                Err(reason) => {
                    // Straight to `Failed`: another attempt right away would
                    // find the same thing. A restart / retry looks again.
                    self.set_state(LspState::Failed, Some(reason.clone()));
                    return Err(Error::Unavailable(reason));
                }
            }
        }
        let mut extra_args = Vec::new();
        if let Some(resolver) = self.config.launch_resolver.clone() {
            let launch = tokio::task::spawn_blocking(move || resolver()).await;
            if self.generation.load(Ordering::SeqCst) != generation {
                return Err(Error::Unavailable(
                    "language server was stopped or restarted while starting".to_string(),
                ));
            }
            match launch {
                Ok(Launch::Now(args)) => extra_args = args,
                Ok(Launch::Fail(reason)) => {
                    self.set_state(LspState::Failed, Some(reason.clone()));
                    return Err(Error::Unavailable(reason));
                }
                Ok(Launch::AfterPreparation(preparation)) => {
                    // A server that cannot be started at all is found out
                    // before a build that may take half an hour, not after.
                    let found = match resolve_launch_command(&self.config).await {
                        Ok(command) if command_exists(&command) => Ok(()),
                        Ok(_) => Err(format!(
                            "failed to start `{}`: not found",
                            self.config.command
                        )),
                        Err(e) => Err(e.to_string()),
                    };
                    if let Err(reason) = found {
                        self.set_state(LspState::Failed, Some(reason.clone()));
                        return Err(Error::Unavailable(reason));
                    }
                    return match self.begin_preparation(preparation, generation, attempt) {
                        Ok(()) => Ok(Started::Preparing),
                        Err(reason) => {
                            self.set_state(LspState::Failed, Some(reason.clone()));
                            Err(Error::Unavailable(reason))
                        }
                    };
                }
                Err(e) => {
                    let reason = format!("launch resolver failed: {e}");
                    self.set_state(LspState::Failed, Some(reason.clone()));
                    return Err(Error::Unavailable(reason));
                }
            }
        }
        self.spawn_and_install(generation, attempt, first_open, &extra_args)
            .await
            .map(Started::Session)
    }

    /// Removes the [`Preparing`] entry of `attempt` (not a later one's).
    fn clear_preparing(&self, attempt: u64) {
        let mut slot = self.preparing.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|p| p.attempt == attempt) {
            *slot = None;
        }
    }

    /// Whether a [`Launch::AfterPreparation`] task is running.
    fn is_preparing(&self) -> bool {
        self.preparing
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// Runs `preparation`, and then the spawn, on a task of its own (see the
    /// module doc). The caller holds `start_lock` and has just called
    /// [`LspServer::begin_starting`] (`attempt`); the state stays `Starting`
    /// until the task sets something else. `Err` when this server cannot run
    /// one (it was not built by [`LspServer::new_shared`]).
    fn begin_preparation(
        &self,
        preparation: Preparation,
        generation: u64,
        attempt: u64,
    ) -> std::result::Result<(), String> {
        let Some(server) = self.me.upgrade() else {
            return Err(
                "language server cannot prepare its launch: not built by new_shared".to_string(),
            );
        };
        let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();
        let (ended_tx, ended_rx) = tokio::sync::watch::channel(false);
        *self.preparing.lock().unwrap_or_else(|e| e.into_inner()) = Some(Preparing {
            attempt,
            cancel: Some(cancel_tx),
            ended: ended_rx,
        });
        tokio::spawn(async move {
            // Whatever way the task ends, the entry goes.
            let _guard = PreparingGuard {
                server: Arc::clone(&server),
                attempt,
            };
            let outcome = {
                let mut preparation = preparation;
                tokio::select! {
                    biased;
                    // A dropped sender (the entry was taken for good) cancels
                    // as well.
                    _ = cancel_rx => None,
                    outcome = &mut preparation => Some(outcome),
                }
                // `preparation` is dropped here either way: what it started
                // is killed before `ended` says so.
            };
            ended_tx.send_replace(true);
            let Some(outcome) = outcome else {
                return;
            };
            server
                .finish_preparation(outcome, generation, attempt)
                .await;
        });
        Ok(())
    }

    /// The end of a [`Launch::AfterPreparation`] task: `Failed` for an
    /// `Err`, else the spawn the start lock was held for in the ordinary
    /// path. Nothing is touched when `restart` / `stop` has overtaken it.
    async fn finish_preparation(
        &self,
        outcome: std::result::Result<Vec<String>, String>,
        generation: u64,
        attempt: u64,
    ) {
        let _start_guard = self.start_lock.lock().await;
        // The entry's state is settled below, under the start lock: from here
        // a request is no longer told "preparing" (it waits for the lock and
        // then finds the settled state), and a Retry that comes right after
        // the state is written starts a new preparation.
        self.clear_preparing(attempt);
        if self.generation.load(Ordering::SeqCst) != generation {
            return;
        }
        match outcome {
            Err(reason) => {
                // Straight to `Failed`, like a failed `prelaunch_check`.
                let mut inner = self.state.lock().unwrap();
                if inner.attempt == attempt {
                    inner.state = LspState::Failed;
                    inner.failure = Some(reason);
                }
            }
            Ok(extra_args) => {
                if let Err(e) = self
                    .spawn_and_install(generation, attempt, None, &extra_args)
                    .await
                {
                    tracing::warn!(error = %e, "lsp: the start after its preparation failed");
                }
            }
        }
    }

    /// The spawn + `initialize` + install of [`LspServer::ensure_session_started`],
    /// with `start_lock` held by the caller. On any failure the state is set
    /// as the module doc's "Failure and restart" says and `Err` is returned.
    async fn spawn_and_install(
        &self,
        generation: u64,
        attempt: u64,
        first_open: Option<PathBuf>,
        extra_args: &[String],
    ) -> Result<Arc<Session>> {
        // `spawn_and_initialize` tells a classified failure apart (docs/design.md
        // §8 "Kotlin" → "期限切れの知らせ"); below, that one skips the count.
        match spawn_and_initialize(
            &self.config,
            Arc::clone(&self.state),
            Arc::clone(&self.generation),
            generation,
            attempt,
            extra_args,
        )
        .await
        {
            Ok(session) => {
                if self.generation.load(Ordering::SeqCst) != generation {
                    // Superseded by a concurrent restart()/stop() while we
                    // were starting: don't install it, and don't touch
                    // state/failure-count either — restart()/stop() already
                    // set what should be visible.
                    let session = Arc::new(session);
                    wait_shutdown(self.detach_shutdown(session)).await;
                    return Err(Error::Unavailable(
                        "language server was stopped or restarted while starting".to_string(),
                    ));
                }
                let session = Arc::new(session);
                *self.session.lock().unwrap() = Some(session.clone());
                if let Some(hook) = &self.config.on_initialized {
                    hook();
                }
                // clangd's background index (the readiness signal) starts
                // only once a file is open: open one now, as a request would.
                if let Some(file) = first_open {
                    let absolute = resolve_absolute_path(&session, &file);
                    match convert::path_to_file_uri(&absolute) {
                        Ok(uri) => self.ensure_document_open(&session, &absolute, &uri).await,
                        Err(e) => {
                            tracing::warn!(path = ?absolute, error = %e, "lsp: could not open the first file");
                        }
                    }
                }
                // A language with a readiness request only counts as
                // started once that's answered (Issue #246 review "b2") —
                // `spawn_readiness_request` resets the counter then.
                if self.config.readiness_request.is_none() {
                    self.consecutive_start_failures.store(0, Ordering::SeqCst);
                }
                if let Some(request) = self.config.readiness_request.clone() {
                    // docs/design.md §8 "Swift": stay `Starting` until the
                    // readiness request is answered — same reason as the
                    // `experimental/serverStatus` branch below (a request
                    // reaching a server that's still indexing gets a
                    // `null`/`[]` the web would cache).
                    self.spawn_readiness_request(&session, request, generation, attempt);
                } else if let Some(signal) = self.config.readiness_signal {
                    // docs/design.md §8 "準備中", Issue #164 review "a1":
                    // stay `Starting` (or whatever the notification
                    // handler already set — a notification can arrive
                    // before `initialize`'s own response, mid-handshake)
                    // rather than forcing `Ready` here. This used to force
                    // `Ready` unconditionally, which raced a real
                    // `quiescent: false` notification and let a request
                    // past `readiness_block` (`ensure_session`'s own,
                    // applied by its caller — this method itself no longer
                    // checks it) straight into a language server that
                    // answers `null`/a JSON-RPC error for a position it
                    // hasn't indexed yet. `spawn_ready_escape_hatch` is the
                    // only thing that can still promote this to `Ready`
                    // without a real notification saying so.
                    self.spawn_ready_escape_hatch(
                        generation,
                        attempt,
                        if signal == ReadinessSignal::RoslynProjectInitialization {
                            ROSLYN_READY_ESCAPE_HATCH
                        } else {
                            self.config.ready_escape_hatch
                        },
                    );
                } else {
                    self.set_state(LspState::Ready, None);
                }
                Ok(session)
            }
            Err(failure) => {
                let (e, classified) = match failure {
                    SpawnFailure::Plain(e) => (e, false),
                    SpawnFailure::Classified(reason) => (Error::Unavailable(reason), true),
                };
                if self.generation.load(Ordering::SeqCst) != generation {
                    // Superseded — nothing to retry against, since
                    // restart()/stop() already reset us; the failure isn't
                    // meaningful anymore, so it doesn't count toward the
                    // consecutive-failure limit either.
                    return Err(e);
                }
                if classified {
                    // `LspConfig::exit_classifier` named a permanent cause:
                    // straight to `Failed` with its reason, like a failed
                    // `prelaunch_check` (another start would end the same way).
                    // The counter is left as it is: a restart / retry resets it.
                    let Error::Unavailable(reason) = &e else {
                        unreachable!("a classified failure is always Unavailable")
                    };
                    self.set_state(LspState::Failed, Some(reason.clone()));
                    return Err(e);
                }
                let failures = self
                    .consecutive_start_failures
                    .fetch_add(1, Ordering::SeqCst)
                    + 1;
                if failures >= MAX_CONSECUTIVE_START_FAILURES {
                    self.set_state(LspState::Failed, Some(e.to_string()));
                } else {
                    self.set_state(LspState::Off, None);
                }
                Err(e)
            }
        }
    }

    /// If the stored session's connection has closed (gopls crashed, or its
    /// pipes otherwise closed) but nothing has reacted to that yet — the
    /// normal reaction lives in `request`'s error path, which only runs
    /// when something is *using* the session — drops it and moves to `Off`.
    /// Called from both `state()` and `ensure_session()`; see the module
    /// doc.
    ///
    /// Never downgrades an already-[`LspState::Failed`] entry to `Off`
    /// (Issue #164 review "n1"), even when its session also turns out to
    /// be closed: `Failed` via `apply_server_status`'s `health: "error"`
    /// path carries its own `reason` and is meant to stick until an
    /// explicit `restart`/`reset_failed` (see the module doc's "Failure
    /// and restart" section) — silently downgrading it to a bare `Off`
    /// the moment its process also happens to exit would lose that reason
    /// AND let `consecutive_start_failures` reset on the next spawn
    /// attempt, turning a real, repeated failure into what looks like a
    /// fresh one every time. The session itself is still dropped either
    /// way (nothing usable is left in it regardless of which state wins);
    /// callers run [`LspServer::reap_failed_session`] first specifically
    /// so it gets first claim at tearing down a `Failed` session properly
    /// (its own `shutdown`/`exit`), but this check makes the ordering
    /// correct even if that changes.
    fn reap_closed_session(&self) {
        let mut current = self.session.lock().unwrap();
        let is_closed = current.as_ref().is_some_and(|s| s.client.is_closed());
        if is_closed {
            *current = None;
            drop(current);
            let mut inner = self.state.lock().unwrap();
            if inner.state != LspState::Failed {
                inner.state = LspState::Off;
                inner.failure = None;
            }
        }
    }

    /// Tears down a session still sitting in `self.session` despite the
    /// entry being [`LspState::Failed`] — Issue #164 review "a3". This can
    /// only happen via [`apply_server_status`]'s `health: "error"` path (a
    /// live, previously-`Ready` session whose server just reported itself
    /// broken): a failed (re)spawn attempt never installs a session in the
    /// first place (see the module doc's "Failure and restart" section), so
    /// there is nothing else this could ever find. Called from
    /// [`LspServer::state`], the top of [`LspServer::ensure_session`], and
    /// [`LspServer::reset_failed`] — so the zombie process is torn down
    /// promptly (the next status poll, at the latest) rather than left
    /// running and silently handed back out once something resets `Failed`
    /// to `Off`.
    ///
    /// The shutdown itself is detached (`tokio::spawn`), same reasoning as
    /// `LspManager::get`'s own eviction in `serpiff-core`: whoever merely
    /// noticed the `Failed` state (a status poll, a `retry`) shouldn't have
    /// to wait out `shutdown`/`exit`/the kill grace period just to observe
    /// it. Bumps `generation` first (even though nothing should currently
    /// be racing a `Failed` entry's `start_lock` — see [`reset_failed`]'s
    /// own doc), so the torn-down session's notification handler notices
    /// it's been superseded and stops touching `state` on its behalf (Issue
    /// #164 review "b1").
    fn reap_failed_session(&self) {
        let is_failed = self.state.lock().unwrap().state == LspState::Failed;
        if !is_failed {
            return;
        }
        // Bump first, as before (Issue #164 review "b1"): the torn-down
        // session's notification handler must never see its old generation
        // as current. Harmless when there turns out to be no session. The
        // shutdown is listed in `stopping` (Issue #623), so `stop_all` waits
        // for it.
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.take_and_detach_shutdown();
    }

    /// Blocks `hover`/`definition`/`outgoing_calls` from reaching an
    /// already-`Ready` session whose language server has told us, via
    /// `experimental/serverStatus` (docs/design.md §8 "準備中"), that it
    /// isn't actually usable right now: still indexing
    /// (folded into [`LspState::Starting`] by [`apply_server_status`]) or
    /// broken ([`LspState::Failed`], likewise). Returns the error to fail
    /// the request with WITHOUT ever sending it, rather than getting back a
    /// misleading `null`/JSON-RPC error from a server that's mid-index (see
    /// docs/design.md §8's measurements: hover answers `null` — not an
    /// error — before rust-analyzer reaches `quiescent`).
    ///
    /// `None` for gopls/tsc: neither ever sends that notification, so
    /// [`apply_server_status`] never runs for them and `state` only ever
    /// reaches `Starting`/`Failed` via the ordinary spawn path — which
    /// [`LspServer::ensure_session`]'s fast path (this method is only
    /// called from inside its `Some(session)` branch) never even reaches
    /// while `self.session` is still empty.
    fn readiness_block(&self) -> Option<Error> {
        let inner = self.state.lock().unwrap();
        match inner.state {
            LspState::Starting => Some(Error::Unavailable(
                "language server is still starting up".to_string(),
            )),
            LspState::Failed => {
                Some(Error::Unavailable(inner.failure.clone().unwrap_or_else(
                    || "language server unavailable".to_string(),
                )))
            }
            LspState::Off | LspState::Ready => None,
        }
    }

    fn failed_reason(&self) -> Option<String> {
        let state = self.state.lock().unwrap();
        (state.state == LspState::Failed).then(|| {
            state
                .failure
                .clone()
                .unwrap_or_else(|| "gopls unavailable".to_string())
        })
    }

    fn set_state(&self, state: LspState, failure: Option<String>) {
        let mut inner = self.state.lock().unwrap();
        inner.state = state;
        inner.failure = failure;
    }

    /// Moves to [`LspState::Starting`] for a FRESH spawn attempt, resetting
    /// [`StateInner::notification_received`] to `false` and incrementing
    /// [`StateInner::attempt`] (Issue #164 review "m1") — unlike plain
    /// [`LspServer::set_state`], which a stray caller elsewhere could use
    /// to move to `Starting` without meaning "a brand new spawn is
    /// beginning" (nothing else currently does, but this keeps that
    /// distinction explicit rather than folding a reset flag into every
    /// `set_state` call). Called once, right before
    /// [`spawn_and_initialize`], from [`LspServer::ensure_session`].
    /// Returns the new `attempt` value, for
    /// [`LspServer::spawn_ready_escape_hatch`] to capture.
    fn begin_starting(&self) -> u64 {
        let mut inner = self.state.lock().unwrap();
        inner.state = LspState::Starting;
        inner.failure = None;
        inner.notification_received = false;
        inner.roslyn_restore_seen = false;
        inner.roslyn_awaiting_reload = false;
        inner.roslyn_files = RoslynFileLoads::default();
        inner.clangd_indexing = false;
        inner.jdtls_service_ready = false;
        inner.jdtls_searches.clear();
        inner.jdtls_import_failed = false;
        inner.jdtls_import_event = None;
        inner.roslyn_load_failures.clear();
        inner.launch_warning = None;
        inner.works.clear();
        inner.attempt = inner.attempt.wrapping_add(1);
        inner.attempt
    }

    /// docs/design.md §8 "準備中" escape hatch (Issue #164 review "a1",
    /// generalized for Issue #245): if [`LspConfig::readiness_signal`] is
    /// `Some` but no readiness notification arrives within
    /// [`LspConfig::ready_escape_hatch`] of a successful spawn, treats the entry as
    /// [`LspState::Ready`] anyway — covers a reader pointing
    /// `[lsp.servers.<id>].command` at a language server build that never
    /// actually sends the notification despite the capability being
    /// requested; without this, [`LspServer::readiness_block`] would keep
    /// failing every request with "still starting up" forever.
    ///
    /// Checks [`StateInner::notification_received`], not just `state`,
    /// before acting: a REAL notification arriving within the window —
    /// even one reporting `quiescent: false` — must not be overridden
    /// (rust-analyzer's own measured quiescent times run up to ~22s,
    /// comfortably past this timer; docs/design.md §8's own measurements).
    /// Also checks `expected_generation` against `self.generation`'s
    /// CURRENT value before touching `state` at all (Issue #164 review
    /// "b1"), so a `restart()`/`stop()` that superseded this spawn during
    /// the wait leaves this timer a no-op rather than resurrecting a
    /// session nobody considers current anymore. `wait` is
    /// [`LspConfig::ready_escape_hatch`], or [`ROSLYN_READY_ESCAPE_HATCH`] for Roslyn.
    ///
    /// Also checks `expected_attempt` against [`StateInner::attempt`]'s
    /// CURRENT value (Issue #164 review "m1") — a NARROWER check than the
    /// generation one: [`LspServer::reap_closed_session`] respawns a dead
    /// connection silently, WITHOUT bumping `generation` (by design — see
    /// its own doc), so a spawn #1 that dies and gets silently replaced by
    /// spawn #2 within this same window would otherwise leave #1's own
    /// timer free to fire against #2's (freshly reset) state, wrongly
    /// promoting an unindexed #2 to `Ready` before it ever answers a
    /// `serverStatus` notification of its own.
    fn spawn_ready_escape_hatch(
        &self,
        expected_generation: u64,
        expected_attempt: u64,
        wait: Duration,
    ) {
        let state = Arc::clone(&self.state);
        let generation = Arc::clone(&self.generation);
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            if !generation_is_current(&generation, expected_generation) {
                return;
            }
            let mut inner = state.lock().unwrap();
            if ready_escape_hatch_applies(expected_attempt, &inner) {
                inner.state = LspState::Ready;
            }
        });
    }

    /// Sends `method`/`params` with `request_timeout`, and if the failure
    /// means the connection itself is gone (as opposed to e.g. a JSON-RPC
    /// error response), tears the session down so the next call respawns
    /// it (see the module doc's "Failure and restart").
    async fn request(&self, session: &Arc<Session>, method: &str, params: Value) -> Result<Value> {
        match tokio::time::timeout(
            self.config.request_timeout,
            session.client.request(method, params),
        )
        .await
        {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(e)) => {
                if session.client.is_closed() {
                    self.on_disconnect(session);
                }
                Err(e)
            }
            Err(_elapsed) => Err(Error::Timeout),
        }
    }

    /// The process behind `session` died (or its pipes closed) between
    /// requests. Drops the session and moves to `Off` so the next request
    /// respawns it; doesn't touch the failure counter (only a failed
    /// *(re)spawn* does — see the module doc).
    ///
    /// Only acts if `session` is still the one currently stored: a
    /// concurrent `restart()`/`stop()` (or another caller's respawn) may
    /// already have replaced or cleared it, and this must not clobber a
    /// session that started after `session` died.
    fn on_disconnect(&self, session: &Arc<Session>) {
        let mut current = self.session.lock().unwrap();
        let is_current = current.as_ref().is_some_and(|s| Arc::ptr_eq(s, session));
        if is_current {
            *current = None;
        }
        drop(current);
        if is_current {
            self.set_state(LspState::Off, None);
        }
    }

    /// docs/design.md §8 "C#" → "準備中" → "c-c ではファイルごとに準備中にする"
    /// (Issue #567): with no solution or project to open, Roslyn loads each
    /// `.cs` as a file-based program on the first document request for it,
    /// and answers wrongly (unresolved BCL types, Calls `[]`) until that is
    /// done. For a file not loaded yet this returns
    /// [`Error::FileLoading`] (the server answers 503 `starting` while
    /// [`LspServer::state`] stays `Ready`); the first time it also sends
    /// `didOpen` and a `textDocument/documentSymbol` (answered at once even
    /// before the move; the answer is dropped) to start the load.
    /// [`RoslynFileLoads`] says when it is done. A no-op in every other case.
    async fn ensure_file_loaded(&self, session: &Arc<Session>, path: &Path) -> Result<()> {
        if self.config.readiness_signal != Some(ReadinessSignal::RoslynProjectInitialization) {
            return Ok(());
        }
        let absolute = resolve_absolute_path(session, path);
        // The key is compared with the path Roslyn logs, which is the one in
        // the URI (never `\\?\`-prefixed).
        #[cfg(windows)]
        let key = convert::strip_verbatim_prefix(&absolute);
        #[cfg(not(windows))]
        let key = absolute.clone();
        let now = std::time::Instant::now();
        let (gate, timer, attempt, generation) = {
            let mut inner = self.state.lock().unwrap();
            let gate = inner.roslyn_files.check(&key, now);
            let timer = if gate == FileGate::Start {
                inner.roslyn_files.next_timer(now)
            } else {
                None
            };
            (
                gate,
                timer,
                inner.attempt,
                self.generation.load(Ordering::SeqCst),
            )
        };
        match gate {
            FileGate::Ready => return Ok(()),
            FileGate::Waiting => return Err(Error::FileLoading),
            FileGate::Start => {}
        }
        if let Some(timer) = timer {
            spawn_roslyn_file_guard(
                Arc::clone(&self.state),
                Arc::clone(&self.generation),
                generation,
                attempt,
                timer,
            );
        }
        let uri = convert::path_to_file_uri(&key)?;
        // The original path, not `key`: the ordinary request path looks
        // `opened_documents` up by it.
        let session = Arc::clone(session);
        let language_id = self.config.open_documents_language_id.clone();
        let timeout = self.config.request_timeout;
        let params = json!({"textDocument": {"uri": uri.to_string()}});
        // `didOpen` and `documentSymbol` both run on the detached task: the
        // file is already recorded as waiting, so a caller dropped (client
        // disconnect) mid-`didOpen` must not leave the trigger unsent.
        tokio::spawn(async move {
            if let Some(language_id) = &language_id {
                open_document(language_id, &session, &absolute, &uri).await;
            }
            // Only a trigger; the answer is dropped. A failure is logged like
            // the TypeScript warm-up's (`warm_projects`).
            match tokio::time::timeout(
                timeout,
                session
                    .client
                    .request("textDocument/documentSymbol", params),
            )
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => {
                    tracing::debug!(error = %e, "lsp: documentSymbol to start a file-based program load failed");
                }
                Err(_) => {
                    tracing::debug!(
                        "lsp: documentSymbol to start a file-based program load timed out"
                    );
                }
            }
        });
        Err(Error::FileLoading)
    }

    /// Builds `{textDocument: {uri}, position}` params, resolving `path`
    /// against the session's root when it isn't already absolute — and,
    /// for a language that needs it ([`LspConfig::open_documents_language_id`]),
    /// sends that document's `textDocument/didOpen` first
    /// ([`LspServer::ensure_document_open`]).
    async fn document_request_params(
        &self,
        session: &Session,
        path: &Path,
        pos: Position,
    ) -> Result<Value> {
        let absolute = resolve_absolute_path(session, path);
        let uri = convert::path_to_file_uri(&absolute)?;
        self.sync_warm_documents(session).await;
        self.ensure_document_open(session, &absolute, &uri).await;
        Ok(json!({
            "textDocument": {"uri": uri.to_string()},
            "position": convert::position_to_lsp(pos),
        }))
    }

    /// Brings the files [`warm_projects`] opened up to date with the disk:
    /// one whose modification time or length changed (same comparison as
    /// [`LspServer::ensure_document_open`], Issue #246 review "b3") gets its
    /// whole text sent with `textDocument/didChange` and the next version —
    /// never `didClose` + `didOpen`, which would make tsc drop a project
    /// with no open file. A file that vanished or can't be read is left
    /// open as it was (logged; the next request looks again). Best-effort
    /// like `ensure_document_open`. A no-op unless the warm-up opened
    /// something.
    async fn sync_warm_documents(&self, session: &Session) {
        let mut docs = session.warm_documents.lock().await;
        if docs.is_empty() {
            return;
        }
        for (path, doc) in docs.iter_mut() {
            let stamp = match tokio::fs::metadata(path).await {
                Ok(metadata) => (metadata.modified().ok(), metadata.len()),
                Err(e) => {
                    tracing::debug!(path = ?path, error = %e, "lsp: could not stat a warmed file to sync it");
                    continue;
                }
            };
            if stamp == doc.stamp {
                continue;
            }
            let text = match tokio::fs::read_to_string(path).await {
                Ok(text) => text,
                Err(e) => {
                    tracing::warn!(path = ?path, error = %e, "lsp: could not read a warmed file to sync it");
                    continue;
                }
            };
            let Ok(uri) = convert::path_to_file_uri(path) else {
                continue;
            };
            let version = doc.version + 1;
            let params = json!({
                "textDocument": {"uri": uri.to_string(), "version": version},
                "contentChanges": [{"text": text}],
            });
            // Recorded BEFORE the await, undone on failure: `notify` queues
            // the frame in its first poll, so a caller dropped while waiting
            // for the write (a deadline, a disconnect) still has it sent, and
            // the record must already say so (else the same version is sent
            // again).
            let previous = *doc;
            *doc = OpenedDocument { stamp, version };
            if let Err(e) = session
                .client
                .notify("textDocument/didChange", params)
                .await
            {
                *doc = previous;
                tracing::warn!(path = ?path, error = %e, "lsp: textDocument/didChange failed");
            }
        }
    }

    /// Sends `textDocument/didOpen` for `absolute` (read from disk) unless
    /// this session already has — docs/design.md §8 "Kotlin"/"Swift" →
    /// "起動の設定". A no-op unless [`LspConfig::open_documents_language_id`]
    /// is set. Holds [`Session::opened_documents`]' lock throughout, so a
    /// concurrent caller for the same file waits for this one's `didOpen`
    /// to be on the wire (see that field's doc).
    /// Best-effort: a file that can't be read, or a write that fails (the
    /// connection is going away — the request right after this fails the
    /// same way and gets the ordinary disconnect handling), is only logged,
    /// and the path isn't recorded as open, so the next request tries
    /// again.
    async fn ensure_document_open(&self, session: &Session, absolute: &Path, uri: &lsp_types::Uri) {
        let Some(language_id) = &self.config.open_documents_language_id else {
            return;
        };
        open_document(language_id, session, absolute, uri).await;
    }

    /// Sends [`LspConfig::readiness_request`] on a detached task and moves
    /// this spawn attempt from `Starting` to `Ready` once it's answered
    /// (docs/design.md §8 "Swift": `workspace/synchronize {"index": true}`
    /// blocks until sourcekit-lsp's initial indexing is done) — a JSON-RPC
    /// error response counts as answered too (an older server without the
    /// method; nothing better to wait on). A closed connection doesn't: the
    /// process died, and [`LspServer::reap_closed_session`] handles that.
    ///
    /// No [`LspConfig::request_timeout`] on purpose (a large package can
    /// index for minutes) — its own, much longer
    /// [`ReadinessRequest::timeout`] instead (Issue #246 review "b1"), after
    /// which the entry is logged and treated as ready anyway, rather than
    /// staying `Starting` forever.
    ///
    /// The consecutive-start-failure counter is reset only here, once the
    /// request is answered (Issue #246 review "b2"): a process that dies
    /// while indexing counts as a failed start, so one that dies that way
    /// every time lands in `Failed` like a server that can't even
    /// initialize. Same staleness guards as
    /// [`LspServer::spawn_ready_escape_hatch`]: `expected_generation` (a
    /// `restart()`/`stop()` since) and `expected_attempt` (a silent respawn
    /// since — Issue #164 review "m1") must both still match, and the state
    /// must still be `Starting`, for the answer to count.
    fn spawn_readiness_request(
        &self,
        session: &Session,
        request: ReadinessRequest,
        expected_generation: u64,
        expected_attempt: u64,
    ) {
        let client = session.client.clone();
        let state = Arc::clone(&self.state);
        let generation = Arc::clone(&self.generation);
        let failures = Arc::clone(&self.consecutive_start_failures);
        let readiness_pending = Arc::clone(&session.readiness_pending);
        tokio::spawn(async move {
            let answer = tokio::time::timeout(
                request.timeout,
                client.request(&request.method, request.params),
            )
            .await;
            // Still pending after the time limit (re-review "c3"): the
            // server is treated as ready, but a shutdown still mustn't wait
            // on it — sourcekit-lsp answers `shutdown` only once indexing is
            // done.
            if answer.is_ok() {
                readiness_pending.store(false, Ordering::SeqCst);
            }
            // Re-review "c2": only a closed connection means the process
            // went away before it was ready; any other failure (a malformed
            // answer, say) is an answer, and waiting longer won't help.
            let answer = match answer {
                Ok(Err(e)) if !client.is_closed() => {
                    tracing::warn!(method = request.method, error = %e, "lsp: readiness request failed; treating the server as ready");
                    Ok(Ok(Value::Null))
                }
                other => other,
            };
            match answer {
                Ok(Ok(_)) => {}
                Ok(Err(Error::Rejected(message))) => {
                    tracing::info!(
                        method = request.method,
                        message,
                        "lsp: readiness request rejected; treating the server as ready"
                    );
                }
                Err(_elapsed) => {
                    tracing::warn!(
                        method = request.method,
                        timeout = ?request.timeout,
                        "lsp: readiness request not answered in time; treating the server as ready"
                    );
                }
                Ok(Err(e)) => {
                    // The process went away before it was ready.
                    tracing::debug!(method = request.method, error = %e, "lsp: readiness request failed");
                    if !generation_is_current(&generation, expected_generation) {
                        return;
                    }
                    let mut inner = state.lock().unwrap();
                    if inner.attempt != expected_attempt || inner.state == LspState::Ready {
                        return;
                    }
                    let count = failures.fetch_add(1, Ordering::SeqCst) + 1;
                    if count >= MAX_CONSECUTIVE_START_FAILURES {
                        inner.state = LspState::Failed;
                        inner.failure = Some(format!(
                            "language server exited before it finished indexing ({count} times in a row)"
                        ));
                    }
                    return;
                }
            }
            if !generation_is_current(&generation, expected_generation) {
                return;
            }
            let mut inner = state.lock().unwrap();
            if readiness_response_applies(expected_attempt, &inner) {
                inner.state = LspState::Ready;
                failures.store(0, Ordering::SeqCst);
            }
        });
    }
}

/// The absolute path `path` (relative to the session's root, or already
/// absolute) names, as used for its `file://` URI — and so as the key of
/// [`Session::opened_documents`], so [`LspServer::ensure_document_open`]
/// and the request itself always agree on which file `path` names.
fn resolve_absolute_path(session: &Session, path: &Path) -> PathBuf {
    if path.is_absolute() {
        // Canonicalize so a symlinked root (or a caller-supplied
        // absolute path that isn't already canonical) still lands on
        // exactly the same path text as `session.canonical_root` —
        // otherwise a `definition`/outgoing-call response pointing back
        // into this same file could fail `strip_prefix` and come out
        // absolute instead of root-relative (see `Location`'s doc
        // comment). Best-effort: if the path doesn't exist, fall back
        // to it as given rather than failing the whole request over
        // this — hover/definition/outgoing_calls need it to exist
        // anyway, so a missing path is a caller bug that'll surface as
        // a gopls error either way.
        path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
    } else {
        session.canonical_root.join(path)
    }
}

/// Best-effort graceful teardown: `shutdown` (bounded by `request_timeout`,
/// since a dead/hung server must not block this forever), then `exit`, then
/// wait for the process with a short grace period before killing it. Every
/// step's error is swallowed — this is called when giving up on a session
/// either way (restart or stop), so there's nothing left to report to.
///
/// A process whose warm-up is still [`WarmState::Running`] is killed at once
/// instead, without `shutdown` / `exit` (Issue #323, docs/design.md §12
/// "温めの途中の停止は kill する"): tsc answers `shutdown` only after the
/// project it is loading, which can take longer than `request_timeout`, and
/// nothing short of SIGKILL hurries it, stdin EOF included. Only TypeScript
/// warms, and it has no `kill_process_tree`; a tree, if any, is still killed
/// as the safety net the tree branch ends with. [`warm_projects`] sees the
/// closed connection and stops.
///
/// With [`LspConfig::kill_process_tree`] (Issue #246 review "a2", re-review
/// "a2'"), the order is: the graceful part (skipped while the readiness
/// request is still unanswered — review "a3"/re-review "c3"), then closing
/// stdin (what actually brings sourcekit-lsp and its build children down),
/// up to [`TREE_EXIT_WAIT`] for it to exit, then a kill of the process and
/// its group as a safety net — see the comment in the body. Writing `exit`
/// is cut off after [`EXIT_WRITE_WAIT`] in both orders.
///
/// With [`LspConfig::kill_descendants`] (Issue #277), the process's
/// descendants are noted before anything is sent and killed after it is
/// gone, on top of whichever of the orders above applies (combined with
/// `kill_process_tree`, the group kill goes first and the descendants'
/// sweep after it). They are noted again, and merged with the first look,
/// just before `exit` (answered `shutdown` or not) and before any kill of
/// the process, so a child started in between is not missed.
async fn shutdown_session(session: &Session, request_timeout: Duration) {
    // Before `shutdown`: once the process exits its children are
    // re-parented and can no longer be found from it.
    let mut descendants = None;
    if session.kill_descendants {
        let pid = session.child.lock().await.id();
        note_descendants(session, pid, &mut descendants).await;
    }
    shutdown_process(session, request_timeout, &mut descendants).await;
    // Issue #622: the ledger entry goes only once the survivors are killed
    // (together with whatever only the ledger knows), so a serpiff cut short
    // before that leaves it for the next start.
    let orphan = session.orphan.clone();
    if descendants.is_some() || orphan.is_some() {
        let _ = tokio::task::spawn_blocking(move || {
            let descendants = descendants.unwrap_or_default();
            match orphan {
                Some((ledger, root)) => ledger.forget(root, descendants),
                None => descendants.kill_survivors(),
            }
        })
        .await;
    }
}

/// Notes `pid`'s descendants into `into` (merging with what is there), and
/// into the orphan ledger. Called again just before `exit` / the kill, since
/// the process may have started more (a `cargo` for the build scripts) since
/// the first look.
async fn note_descendants(
    session: &Session,
    pid: Option<u32>,
    into: &mut Option<crate::process_tree::DescendantSet>,
) {
    let Some(pid) = pid else { return };
    let orphan = session.orphan.clone();
    let Ok(now) = tokio::task::spawn_blocking(move || {
        let now = crate::process_tree::DescendantSet::capture(pid);
        if let Some((ledger, root)) = orphan {
            ledger.note(root, &now);
        }
        now
    })
    .await
    else {
        return;
    };
    match into {
        Some(set) => set.merge(now),
        None => *into = Some(now),
    }
}

async fn shutdown_process(
    session: &Session,
    request_timeout: Duration,
    descendants: &mut Option<crate::process_tree::DescendantSet>,
) {
    let has_tree = session.tree.lock().unwrap().is_some();
    let warming = *session.warm.lock().unwrap_or_else(|e| e.into_inner()) == WarmState::Running;
    let mut child = session.child.lock().await;
    // `None` once the child has been waited on, so read it up front.
    let pid = child.id();
    let track = descendants.is_some();
    if warming {
        if track {
            note_descendants(session, pid, descendants).await;
        }
        let _ = child.start_kill();
        let _ = child.wait().await;
        if let Some(tree) = session.tree.lock().unwrap().as_ref() {
            tree.kill();
        }
        return;
    }
    if !has_tree {
        // A `shutdown` dropped by this timeout while stdin was stuck is
        // never sent (only `exit` arrives); fine, the kill below follows.
        let _ = tokio::time::timeout(
            request_timeout,
            session.client.request("shutdown", Value::Null),
        )
        .await;
        // Whether or not `shutdown` was answered (Issue #277): look again
        // before `exit`, then before the kill below.
        if track {
            note_descendants(session, pid, descendants).await;
        }
        // Bounded by `EXIT_WRITE_WAIT`.
        let _ =
            tokio::time::timeout(EXIT_WRITE_WAIT, session.client.notify("exit", Value::Null)).await;
        if tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .is_err()
        {
            if track {
                note_descendants(session, pid, descendants).await;
            }
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        return;
    }

    // `kill_process_tree` (Issue #246 re-review "a2'"): the MAIN way down
    // is closing stdin. Measured against sourcekit-lsp mid-index: on EOF it
    // exits at once and its `swift-build`/`swift-driver`/`swift-frontend`
    // are all gone a second later; SIGTERM, or a kill of its process
    // group, leaves them running (each runs in a process group of its
    // own); an `exit` notification alone waits for indexing to finish
    // (7s). So: skip the graceful part while the readiness request hasn't
    // been answered (sourcekit-lsp answers `shutdown` only after
    // indexing), close stdin, give it up to `TREE_EXIT_WAIT` to exit, and
    // only then kill — the process and its group, as a safety net.
    if !session.readiness_pending.load(Ordering::SeqCst) {
        // A `shutdown` dropped by this timeout while stdin was stuck is
        // never sent (only `exit` arrives); fine, the kill below follows.
        let _ = tokio::time::timeout(
            request_timeout,
            session.client.request("shutdown", Value::Null),
        )
        .await;
        if track {
            note_descendants(session, pid, descendants).await;
        }
        // Bounded by `EXIT_WRITE_WAIT`.
        let _ =
            tokio::time::timeout(EXIT_WRITE_WAIT, session.client.notify("exit", Value::Null)).await;
    } else if track {
        note_descendants(session, pid, descendants).await;
    }
    // Bounded (re-review "d1"): `close_input` goes through the writer task's
    // queue, so it is only done once every frame before it is written; a
    // write stuck on a full pipe would keep it waiting. Don't hang on it —
    // go on to the kill (which makes the stuck write fail, so the writer task
    // ends too).
    let _ = tokio::time::timeout(TREE_EXIT_WAIT, session.client.close_input()).await;
    if tokio::time::timeout(TREE_EXIT_WAIT, child.wait())
        .await
        .is_err()
    {
        if track {
            note_descendants(session, pid, descendants).await;
        }
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    if let Some(tree) = session.tree.lock().unwrap().as_ref() {
        tree.kill();
    }
}

/// How long [`shutdown_session`] waits, after closing a
/// `kill_process_tree` server's stdin, for it to exit on its own before
/// killing it (Issue #246 re-review "a2'").
const TREE_EXIT_WAIT: Duration = Duration::from_secs(3);

/// How long [`shutdown_session`] waits for its `exit` notification to be
/// written. A full stdin pipe (the server isn't reading) would otherwise keep
/// it from ever reaching the kill. Giving up is safe: the frame stays queued
/// and the writer task still writes it once the pipe drains.
const EXIT_WRITE_WAIT: Duration = Duration::from_secs(3);

/// rust-analyzer's `experimental/serverStatus` health, per its own
/// protocol extension (docs/design.md §8 "準備中"). Any other value
/// [`parse_server_status`] hasn't seen in practice is treated the same as
/// this crate can't reasonably guess at — [`parse_server_status`] returns
/// `None` for it rather than picking one of these three arbitrarily.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ServerHealth {
    Ok,
    Warning,
    Error,
}

/// One `experimental/serverStatus` notification, parsed — see
/// [`parse_server_status`]/[`apply_server_status`].
#[derive(Debug, Clone)]
struct ServerStatus {
    health: ServerHealth,
    /// Whether the server has finished whatever background work it was
    /// doing (indexing, in rust-analyzer's case) — `false` means "still
    /// working, don't trust an answer yet".
    quiescent: bool,
    /// A human-readable reason, present at least whenever `health` isn't
    /// [`ServerHealth::Ok`] (rust-analyzer always sends one alongside
    /// `warning`/`error`, per its own docs, but this doesn't assume that).
    message: Option<String>,
}

/// Parses one `experimental/serverStatus` notification's `params`. `None`
/// if `health` is missing or isn't one of the three values rust-analyzer's
/// protocol extension defines — a message this crate can't act on either
/// way, so it's logged (by the caller) and otherwise ignored rather than
/// guessed at.
/// Whether a background task holding `expected_generation` (its own spawn
/// attempt's snapshot of [`LspServer::generation`] at the time it started)
/// should still act on `state`/whatever it was about to mutate — Issue
/// #164 review "b1". Shared by the `experimental/serverStatus` handler
/// registered in [`spawn_and_initialize`] and
/// [`LspServer::spawn_ready_escape_hatch`]: both run detached from any one
/// `ensure_session` call, so a `restart()`/`stop()` (which bumps
/// `generation`) that superseded the spawn they belong to must make both
/// into no-ops, not just the ordinary "was this exact call site's own
/// spawn superseded" check `ensure_session` already does inline.
fn generation_is_current(generation: &AtomicU64, expected_generation: u64) -> bool {
    generation.load(Ordering::SeqCst) == expected_generation
}

/// [`LspServer::spawn_ready_escape_hatch`]'s own decision, factored out
/// so it's directly unit-testable without actually waiting out
/// [`LspConfig::ready_escape_hatch`] — Issue #164 review "m1": `true` iff `inner`
/// still belongs to the SAME spawn attempt the timer was started for
/// (`expected_attempt == inner.attempt` — see [`StateInner::attempt`]'s
/// own doc for why the generation check alone isn't enough), no
/// notification has arrived for it yet, and it's still sitting at
/// `Starting` (not already `Ready`/`Failed`/`Off` some other way). The
/// generation check itself stays in the caller (it needs the live
/// `AtomicU64`, not `inner`).
fn ready_escape_hatch_applies(expected_attempt: u64, inner: &StateInner) -> bool {
    inner.attempt == expected_attempt
        && !inner.notification_received
        && inner.state == LspState::Starting
}

/// [`LspServer::spawn_readiness_request`]'s own decision, factored out so
/// it's unit-testable without a server: the answer belongs to the CURRENT
/// spawn attempt (see [`StateInner::attempt`]) and the entry is still
/// `Starting` (not already `Ready`, `Failed` or `Off` some other way).
fn readiness_response_applies(expected_attempt: u64, inner: &StateInner) -> bool {
    inner.attempt == expected_attempt && inner.state == LspState::Starting
}

fn parse_server_status(params: &Value) -> Option<ServerStatus> {
    let health = match params.get("health").and_then(Value::as_str)? {
        "ok" => ServerHealth::Ok,
        "warning" => ServerHealth::Warning,
        "error" => ServerHealth::Error,
        _ => return None,
    };
    let quiescent = params
        .get("quiescent")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let message = params
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string);
    Some(ServerStatus {
        health,
        quiescent,
        message,
    })
}

/// Folds one `experimental/serverStatus` notification into `state` — the
/// generic "準備中" readiness rule docs/design.md §8 describes for ANY
/// language server that sends this notification (only rust-analyzer does,
/// today): while `quiescent` is `false`, the entry reports
/// [`LspState::Starting`] (folded into [`LspServer::readiness_block`]'s
/// 503, without ever reaching the server); `health: "error"` alongside
/// `quiescent: true` moves it to [`LspState::Failed`] immediately —
/// bypassing [`MAX_CONSECUTIVE_START_FAILURES`] entirely, since this is a
/// live server actively telling us it's broken, not a failed spawn attempt
/// — with `message` as the failure reason. `health: "warning"` is logged
/// (by the caller passing `params`/`message` through `tracing::warn!`) but
/// otherwise treated as healthy.
///
/// **Sticky**: once [`LspState::Failed`] (from either this or the ordinary
/// spawn-failure path), further notifications are ignored — same contract
/// every other path to `Failed` already has (only
/// [`LspServer::restart`]/[`LspServer::reset_failed`] leaves it, matching
/// this crate's usual "restart/retry/head-update resets it" rule). Every
/// other transition always follows the LATEST notification (docs/design.md
/// §8: a session that was `Starting` moves back to `Ready` once
/// `quiescent: true` arrives, and back to `Starting` if a later
/// notification says `quiescent: false` again — rust-analyzer does this
/// once, right after startup, per that section's own measurements).
fn apply_server_status(state: &Mutex<StateInner>, status: ServerStatus) {
    let mut inner = state.lock().unwrap();
    // Set regardless of what follows (including the `Failed`-sticky
    // early return right below) — `spawn_ready_escape_hatch` only cares
    // whether ANY notification ever arrived for this spawn attempt, not
    // what it said. See [`StateInner::notification_received`]'s own doc.
    inner.notification_received = true;
    if inner.state == LspState::Failed {
        return;
    }
    if status.health == ServerHealth::Warning {
        tracing::warn!(message = ?status.message, "lsp: server status warning");
    }
    if status.health == ServerHealth::Error && status.quiescent {
        inner.state = LspState::Failed;
        inner.failure = Some(
            status
                .message
                .unwrap_or_else(|| "language server reported an error".to_string()),
        );
        return;
    }
    inner.state = if status.quiescent {
        LspState::Ready
    } else {
        LspState::Starting
    };
    if status.quiescent {
        inner.failure = None;
    }
}

/// Folds one kotlin-lsp notification into `state` — Issue #245, docs/design.md
/// §8 "Kotlin" → "準備中" (the `ReadinessSignal::IntellijWorkspaceImport`
/// counterpart of [`apply_server_status`]). Marks
/// [`StateInner::notification_received`] for ANY notification whose method
/// starts with `intellij/` (the 10-second escape hatch, docs/design.md §8:
/// "`intellij/` で始まる通知が一つも来なければ `ready`", not just
/// `workspaceImportState` itself — kotlin-lsp also sends
/// `intellij/workspaceImportStatus`/`intellij/importLog`/
/// `intellij/ready-for-test`, none of which say anything about readiness on
/// their own, but their mere arrival still proves `command` is really
/// talking kotlin-lsp's protocol). Only `intellij/workspaceImportState`
/// itself actually moves `state`: `phase: "FINISHED"` to
/// [`LspState::Ready`] (regardless of `folders[].status` — a `BLOCKED`
/// import, e.g. no build file found, still leaves kotlin-lsp usable for
/// whatever `didOpen`ed file it CAN resolve on its own, per docs/design.md
/// §8's own measurements), any other `phase` back to [`LspState::Starting`].
/// Unlike Rust's `apply_server_status`, this never produces
/// [`LspState::Failed`] on its own — kotlin-lsp has no equivalent of
/// rust-analyzer's `health: "error"` in this notification; a genuinely
/// broken kotlin-lsp process is only ever caught by the ordinary spawn-failure
/// path. Still sticky once `Failed` some OTHER way (an ordinary spawn
/// failure), same contract every other path to `Failed` already has.
///
/// `status`/`message` on each folder are logged (`tracing::info!`) rather
/// than acted on — docs/design.md §8: "`status` と `message` はログに残す"; a
/// `BLOCKED` folder isn't an error serpiff surfaces anywhere on the wire.
fn apply_intellij_notification(state: &Mutex<StateInner>, method: &str, params: &Value) {
    if !method.starts_with("intellij/") {
        return;
    }
    let mut inner = state.lock().unwrap();
    inner.notification_received = true;
    if inner.state == LspState::Failed {
        return;
    }
    if method != "intellij/workspaceImportState" {
        return;
    }
    let phase = params.get("phase").and_then(Value::as_str);
    inner.state = if phase == Some("FINISHED") {
        LspState::Ready
    } else {
        LspState::Starting
    };
    drop(inner);
    if let Some(folders) = params.get("folders").and_then(Value::as_array) {
        for folder in folders {
            let folder_uri = folder
                .get("folderUri")
                .and_then(Value::as_str)
                .unwrap_or("");
            let status = folder.get("status").and_then(Value::as_str).unwrap_or("");
            let message = folder.get("message").and_then(Value::as_str).unwrap_or("");
            tracing::info!(
                folder = folder_uri,
                status,
                message,
                "lsp: kotlin-lsp workspace import"
            );
        }
    }
}

/// What the caller of [`apply_jdtls_language_status`] must start (Issue #317).
#[derive(Debug, Clone, PartialEq, Eq)]
enum JdtlsTimer {
    /// [`spawn_jdtls_search_grace`]: `ServiceReady` came with no search running.
    BeginGrace,
    /// [`spawn_jdtls_search_guard`] for this token: a search began while
    /// `Starting`.
    SearchGuard(String),
}

/// Folds one jdtls notification into `state` — Issue #269 / #317,
/// docs/design.md §8 "Java" → "準備中（`language/status`）" (the
/// `ReadinessSignal::JdtlsLanguageStatus` counterpart of
/// [`apply_intellij_notification`]). Returns the timer the caller must start,
/// if any.
///
/// - ANY `language/status` marks [`StateInner::notification_received`] (the
///   10-second escape hatch fires only when none arrived — jdtls sends
///   `Starting` within a second, so a long first import never trips it).
/// - `type: "ServiceReady"` is not enough for `Ready`: the index does not
///   exist yet, and a `definition` asked before it is built answers with
///   missing members. It is remembered ([`StateInner::jdtls_service_ready`]);
///   `Ready` follows once no `Searching...` is running. When none is, the
///   caller starts [`spawn_jdtls_search_grace`] ([`JdtlsTimer::BeginGrace`]),
///   which makes the entry `Ready` after [`JDTLS_SEARCH_BEGIN_GRACE`] unless a
///   search began meanwhile.
/// - `$/progress` with `value.title == "Searching..."` (only sent to a client
///   that advertises `window.workDoneProgress`; its `begin` and the `end` of
///   a token it opened also mark [`StateInner::notification_received`], like clangd's, so the
///   10-second escape hatch cannot fire on a server that is clearly talking):
///   a `begin` while `Starting` remembers its token
///   ([`StateInner::jdtls_searches`]) and asks for
///   [`spawn_jdtls_search_guard`] ([`JdtlsTimer::SearchGuard`], the net of
///   [`JDTLS_SEARCH_ESCAPE_HATCH`]). The token's `end` forgets it, and makes a
///   `Starting` entry `Ready` if `ServiceReady` was seen and no other search
///   is open. A progress with another title, a `begin` while `Ready` (not
///   remembered at all), and the `end` of an unknown token change nothing (a
///   `Ready` entry never goes back to `Starting`).
/// - `type: "ProjectStatus"`'s `message` (`OK` / `WARNING`) never changes the
///   state: a `WARNING` (the import had a problem) still leaves jdtls
///   "ready". The last one of the spawn attempt decides
///   [`StateInner::jdtls_import_failed`] (`WARNING` sets it, `OK` clears it
///   together with the remembered reason; Issue #316). Any other `type`
///   (`Starting`, `Started`, …) changes nothing.
/// - `language/eventNotification` with `params.eventType == 300` remembers
///   `data.message` and `data.highestJavaVersion` as the reason
///   ([`StateInner::jdtls_import_event`]); it arrives before `ProjectStatus`.
///   Any other `eventType` is ignored.
///
/// Sticky once `Failed`, like every other path.
fn apply_jdtls_language_status(
    state: &Mutex<StateInner>,
    method: &str,
    params: &Value,
) -> Option<JdtlsTimer> {
    match method {
        "language/status" => {
            let mut inner = state.lock().unwrap();
            inner.notification_received = true;
            if inner.state == LspState::Failed {
                return None;
            }
            let kind = params.get("type").and_then(Value::as_str).unwrap_or("");
            let message = params.get("message").and_then(Value::as_str).unwrap_or("");
            match kind {
                "ServiceReady" => {
                    inner.jdtls_service_ready = true;
                    if inner.state == LspState::Starting && inner.jdtls_searches.is_empty() {
                        return Some(JdtlsTimer::BeginGrace);
                    }
                    None
                }
                "ProjectStatus" => {
                    match message {
                        "WARNING" => inner.jdtls_import_failed = true,
                        "OK" => {
                            inner.jdtls_import_failed = false;
                            inner.jdtls_import_event = None;
                        }
                        _ => {}
                    }
                    drop(inner);
                    tracing::info!(message, "lsp: jdtls project status");
                    None
                }
                _ => None,
            }
        }
        "language/eventNotification" => {
            if params.get("eventType").and_then(Value::as_i64) != Some(300) {
                return None;
            }
            let mut inner = state.lock().unwrap();
            if inner.state == LspState::Failed {
                return None;
            }
            let text = |key: &str| {
                params
                    .get("data")
                    .and_then(|d| d.get(key))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            };
            inner.jdtls_import_event = Some((text("message"), text("highestJavaVersion")));
            None
        }
        "$/progress" => {
            let value = params.get("value");
            let kind = value.and_then(|v| v.get("kind")).and_then(Value::as_str);
            let title = value.and_then(|v| v.get("title")).and_then(Value::as_str);
            // An `end` carries no title: whether it matters is decided by
            // its token being one of the open `Searching...` runs.
            if kind != Some("end") && title != Some(JDTLS_SEARCH_PROGRESS_TITLE) {
                return None;
            }
            let token = progress_token_key(params.get("token")?)?;
            let mut inner = state.lock().unwrap();
            // A `Searching...` `begin`, or the `end` of a token it opened.
            if kind == Some("begin") || inner.jdtls_searches.contains(&token) {
                inner.notification_received = true;
            }
            if inner.state == LspState::Failed {
                return None;
            }
            match kind {
                Some("begin") => {
                    // A search after `Ready` (a later re-import) is not waited for.
                    if inner.state != LspState::Starting || inner.jdtls_searches.contains(&token) {
                        return None;
                    }
                    inner.jdtls_searches.push(token.clone());
                    Some(JdtlsTimer::SearchGuard(token))
                }
                Some("end") => {
                    jdtls_search_closed(&mut inner, &token);
                    None
                }
                _ => None,
            }
        }
        _ => None,
    }
}

/// Forgets the `Searching...` run `token`; if it was a known one and was the
/// last, `ServiceReady` was seen and the entry is `Starting`, makes it `Ready`.
fn jdtls_search_closed(inner: &mut StateInner, token: &str) {
    let Some(index) = inner.jdtls_searches.iter().position(|t| t == token) else {
        return;
    };
    inner.jdtls_searches.remove(index);
    if inner.jdtls_service_ready
        && inner.jdtls_searches.is_empty()
        && inner.state == LspState::Starting
    {
        inner.state = LspState::Ready;
        inner.failure = None;
    }
}

/// After `wait` ([`JDTLS_SEARCH_BEGIN_GRACE`]): makes a `Starting` entry of
/// THIS spawn attempt `Ready` if `ServiceReady` was seen and no `Searching...`
/// is open — same staleness checks as [`LspServer::spawn_ready_escape_hatch`].
fn spawn_jdtls_search_grace(
    state: Arc<Mutex<StateInner>>,
    generation: Arc<AtomicU64>,
    expected_generation: u64,
    expected_attempt: u64,
    wait: Duration,
) {
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        if !generation_is_current(&generation, expected_generation) {
            return;
        }
        let mut inner = state.lock().unwrap();
        if inner.attempt == expected_attempt
            && inner.state == LspState::Starting
            && inner.jdtls_service_ready
            && inner.jdtls_searches.is_empty()
        {
            inner.state = LspState::Ready;
            inner.failure = None;
        }
    });
}

/// After `wait` ([`JDTLS_SEARCH_ESCAPE_HATCH`]): forgets a `Searching...`
/// `token` of THIS spawn attempt that is still open (as its `end` would), so
/// an `end` that never comes cannot keep the entry `Starting` — same staleness
/// checks as [`LspServer::spawn_ready_escape_hatch`]. Never makes the entry
/// `Ready` before `ServiceReady`.
fn spawn_jdtls_search_guard(
    state: Arc<Mutex<StateInner>>,
    generation: Arc<AtomicU64>,
    expected_generation: u64,
    expected_attempt: u64,
    token: String,
    wait: Duration,
) {
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        if !generation_is_current(&generation, expected_generation) {
            return;
        }
        let mut inner = state.lock().unwrap();
        if inner.attempt == expected_attempt
            && inner.state == LspState::Starting
            && inner.jdtls_searches.contains(&token)
        {
            tracing::warn!(
                "lsp: jdtls's index search did not finish in time; no longer waiting for it"
            );
            jdtls_search_closed(&mut inner, &token);
        }
    });
}

/// Where one file is in Roslyn's load as a file-based program
/// ([`RoslynFileLoads`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileLoadPhase {
    /// Asked for, no `Successfully completed load of <file>` yet.
    Waiting,
    /// `Successfully completed load of <file>` seen; waiting for the
    /// `Completed (re)load of all projects` that ends the batch.
    Loaded,
    /// Loaded as far as Roslyn reports it (or given up on by the safety
    /// net); requests for the file are sent. Kept until the next spawn: a
    /// file reopened later (`didClose` + `didOpen`, docs/design.md §8
    /// "起動の設定" — an external worktree being edited) is not waited for
    /// again.
    Ready,
}

/// One file of [`RoslynFileLoads`].
#[derive(Debug, Clone, Copy)]
struct FileLoad {
    phase: FileLoadPhase,
    /// When the wait began; the safety net counts from here.
    since: std::time::Instant,
}

/// What [`RoslynFileLoads::check`] says about a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileGate {
    /// Loaded, or not a case that waits at all.
    Ready,
    /// Already waiting; a request was sent to start the load.
    Waiting,
    /// First time this file is asked for: the caller starts the load.
    Start,
}

/// Which files Roslyn has finished loading as file-based programs when it was
/// given no solution or project (c-c) — Issue #567, docs/design.md §8 "C#" →
/// "準備中" → "c-c ではファイルごとに準備中にする". Roslyn answers for such a
/// file from a temporary project at first (BCL types unresolved, Calls
/// breaking when the file moves), and the log is the only thing that says
/// when it is done, so the end is read from `[FileBasedProgramsProjectSystem]`
/// log lines ([`RoslynFileLoads::apply_log`]), with a per-file deadline as
/// the net ([`RoslynFileLoads::next_timer`]).
/// Lives in [`StateInner`] (the log handler runs detached from the
/// [`LspServer`]) and is reset by every spawn attempt.
#[derive(Debug, Default)]
struct RoslynFileLoads {
    /// Set by [`spawn_and_initialize`] when nothing was sent to open (c-c);
    /// every other case never waits.
    active: bool,
    /// By the absolute path the file was opened under.
    files: HashMap<PathBuf, FileLoad>,
    /// A `Running dotnet restore on` line was seen since the last
    /// `Completed (re)load of all projects`: that `Completed` ends a batch
    /// whose files are reloaded once more with the restore applied.
    restore_in_batch: bool,
    /// When the running restore began (`Running dotnet restore on`); `None`
    /// outside one.
    restore_started: Option<std::time::Instant>,
    /// When the last restore ended (`Restore complete`).
    restore_done: Option<std::time::Instant>,
    /// Identifies the latest timer ([`spawn_roslyn_file_guard`]); an older
    /// one finds a different value and does nothing.
    timer_epoch: u64,
}

impl RoslynFileLoads {
    /// Whether `path` may be asked about now. Records a file seen for the
    /// first time as waiting from `now`.
    fn check(&mut self, path: &Path, now: std::time::Instant) -> FileGate {
        if !self.active {
            return FileGate::Ready;
        }
        match self.files.get(path).map(|f| f.phase) {
            Some(FileLoadPhase::Ready) => FileGate::Ready,
            Some(_) => FileGate::Waiting,
            None => {
                self.files.insert(
                    path.to_path_buf(),
                    FileLoad {
                        phase: FileLoadPhase::Waiting,
                        since: now,
                    },
                );
                FileGate::Start
            }
        }
    }

    /// When the safety net gives up on a file that began waiting at `since`:
    /// [`ROSLYN_FILE_LOAD_GUARD`] after the later of `since` and the end of
    /// the last restore, or [`ROSLYN_FILE_RESTORE_GUARD`] after the later of
    /// `since` and the start of the running one.
    fn deadline(&self, since: std::time::Instant) -> std::time::Instant {
        if let Some(started) = self.restore_started {
            return since.max(started) + ROSLYN_FILE_RESTORE_GUARD;
        }
        since.max(self.restore_done.unwrap_or(since)) + ROSLYN_FILE_LOAD_GUARD
    }

    /// The timer to run for the earliest deadline of the files still
    /// waiting, replacing the previous one; `None` when nothing waits.
    fn next_timer(&mut self, now: std::time::Instant) -> Option<(u64, Duration)> {
        let earliest = self
            .files
            .values()
            .filter(|f| f.phase != FileLoadPhase::Ready)
            .map(|f| self.deadline(f.since))
            .min()?;
        self.timer_epoch = self.timer_epoch.wrapping_add(1);
        Some((self.timer_epoch, earliest.saturating_duration_since(now)))
    }

    /// Folds one `window/logMessage` `message` in. Only lines with the
    /// `[FileBasedProgramsProjectSystem]` mark count (the
    /// `[LanguageServerProjectSystem]` ones, from `project/open`, carry the
    /// same wording). Returns a timer to start, if any.
    ///
    /// - `Successfully completed load of <file>`: the file is loaded.
    /// - The first `Completed (re)load of all projects` after that with no
    ///   `Running dotnet restore on` since the previous one ends the wait of
    ///   every loaded file (a failed restore ends the same way).
    /// - `Running dotnet restore on` lengthens the deadlines to
    ///   [`ROSLYN_FILE_RESTORE_GUARD`]; `Restore complete` shortens them back
    ///   to [`ROSLYN_FILE_LOAD_GUARD`] counted from there.
    fn apply_log(&mut self, message: &str, now: std::time::Instant) -> Option<(u64, Duration)> {
        const MARK: &str = "[FileBasedProgramsProjectSystem]";
        if !self.active || !message.contains(MARK) {
            return None;
        }
        if let Some((_, rest)) = message.split_once("Successfully completed load of ") {
            let loaded = normalize_log_path(rest);
            for (path, file) in &mut self.files {
                if file.phase == FileLoadPhase::Waiting
                    && normalize_log_path(&path.to_string_lossy()) == loaded
                {
                    file.phase = FileLoadPhase::Loaded;
                }
            }
        } else if message.contains("Running dotnet restore on") {
            self.restore_in_batch = true;
            self.restore_started.get_or_insert(now);
            return self.next_timer(now);
        } else if message.contains("Restore complete") {
            self.restore_started = None;
            self.restore_done = Some(now);
            return self.next_timer(now);
        } else if message.contains("Completed (re)load of all projects") {
            if !self.restore_in_batch {
                for file in self.files.values_mut() {
                    if file.phase == FileLoadPhase::Loaded {
                        file.phase = FileLoadPhase::Ready;
                    }
                }
            }
            self.restore_in_batch = false;
            if self.restore_started.take().is_some() {
                // A restore that never said `Restore complete`: the 3-minute
                // timer from its start is replaced by the 10-second one.
                self.restore_done = Some(now);
                return self.next_timer(now);
            }
        }
        None
    }

    /// The timer `epoch` ran out at `now`: every file whose deadline has
    /// passed counts as loaded. Returns whether that changed something and
    /// the timer for the files still waiting, if any. A timer that a later
    /// one replaced does nothing.
    fn expire(&mut self, epoch: u64, now: std::time::Instant) -> (bool, Option<(u64, Duration)>) {
        if epoch != self.timer_epoch {
            return (false, None);
        }
        let mut changed = false;
        let due: Vec<PathBuf> = self
            .files
            .iter()
            .filter(|(_, f)| f.phase != FileLoadPhase::Ready && self.deadline(f.since) <= now)
            .map(|(p, _)| p.clone())
            .collect();
        for path in due {
            if let Some(file) = self.files.get_mut(&path) {
                file.phase = FileLoadPhase::Ready;
                changed = true;
            }
        }
        (changed, self.next_timer(now))
    }
}

/// A path as a Roslyn log line spells it, compared with `/` separators (the
/// line ends with the path; a trailing space or newline is not part of it)
/// and, on Windows, without regard to ASCII case.
fn normalize_log_path(path: &str) -> String {
    let path = path.trim().replace('\\', "/");
    #[cfg(windows)]
    let path = path.to_ascii_lowercase();
    path
}

/// After the timer's wait: the files of THIS spawn attempt whose deadline has
/// passed count as loaded, and the timer goes on for the rest — same
/// staleness checks as [`LspServer::spawn_ready_escape_hatch`], plus the
/// epoch ([`RoslynFileLoads::timer_epoch`]).
fn spawn_roslyn_file_guard(
    state: Arc<Mutex<StateInner>>,
    generation: Arc<AtomicU64>,
    expected_generation: u64,
    expected_attempt: u64,
    timer: (u64, Duration),
) {
    tokio::spawn(async move {
        let (mut epoch, mut wait) = timer;
        loop {
            tokio::time::sleep(wait).await;
            if !generation_is_current(&generation, expected_generation) {
                return;
            }
            let next = {
                let mut inner = state.lock().unwrap();
                if inner.attempt != expected_attempt {
                    return;
                }
                let (changed, next) = inner.roslyn_files.expire(epoch, std::time::Instant::now());
                if changed {
                    tracing::warn!(
                        "lsp: Roslyn's load of a file-based program was not reported in time; treating the file as loaded"
                    );
                }
                next
            };
            match next {
                Some(timer) => (epoch, wait) = timer,
                None => return,
            }
        }
    });
}

/// Folds one Roslyn notification into `state` — Issue #335, docs/design.md §8
/// "C#" → "準備中" (the `ReadinessSignal::RoslynProjectInitialization`
/// counterpart of [`apply_jdtls_language_status`]). Returns `true` when the
/// caller must start [`spawn_roslyn_reload_guard`].
///
/// - A restore is noticed by a `$/progress` `begin` titled `Restore` (only
///   sent to a client that advertises `window.workDoneProgress`, which this
///   crate does not) or by the `Running dotnet restore on` log line (always
///   sent; measured 2026-09-30).
/// - `workspace/projectInitializationComplete` (no params) is Roslyn's
///   "the projects are loaded": `Ready`, except after a restore — the
///   restore's result is applied by one more reload after this notification
///   (hover answers with unresolved package types until it is done), so the
///   entry stays `Starting` until a log line containing `Completed (re)load
///   of all projects` arrives, with [`ROSLYN_RELOAD_GUARD`] as the net for a
///   reworded message. Any notification of this kind marks
///   [`StateInner::notification_received`] (the escape hatch fires only when
///   none arrived).
/// - The log line only counts after the notification: the first load's own
///   `Completed (re)load` comes right before it.
///
/// Sticky once `Failed`, like every other path.
fn apply_roslyn_notification(state: &Mutex<StateInner>, method: &str, params: &Value) -> bool {
    let mut inner = state.lock().unwrap();
    if inner.state == LspState::Failed {
        return false;
    }
    match method {
        "$/progress" => {
            let value = params.get("value");
            let is_begin =
                value.and_then(|v| v.get("kind")).and_then(Value::as_str) == Some("begin");
            let title = value.and_then(|v| v.get("title")).and_then(Value::as_str);
            if is_begin && title == Some("Restore") {
                inner.roslyn_restore_seen = true;
            }
            false
        }
        "window/logMessage" => {
            let message = params.get("message").and_then(Value::as_str).unwrap_or("");
            if message.contains("Running dotnet restore on") {
                inner.roslyn_restore_seen = true;
            } else if inner.roslyn_awaiting_reload
                && message.contains("Completed (re)load of all projects")
            {
                inner.roslyn_awaiting_reload = false;
                if inner.state == LspState::Starting {
                    inner.state = LspState::Ready;
                    inner.failure = None;
                }
            }
            false
        }
        "workspace/projectInitializationComplete" => {
            inner.notification_received = true;
            if inner.roslyn_restore_seen {
                inner.roslyn_awaiting_reload = true;
                return true;
            }
            inner.state = LspState::Ready;
            inner.failure = None;
            false
        }
        _ => false,
    }
}

// Every Roslyn log text matched in this file (these prefixes, and the
// restore / reload lines in `apply_roslyn_notification` and
// `RoslynFileLoads::apply_log`) is English because core passes
// `LC_ALL=en_US.UTF-8` (`core::lsp::LspManager::apply_csharp_launch_settings`,
// docs/design.md §8 "C#" → "起動の設定").
const ROSLYN_LOAD_ERROR_PREFIX: &str = "[LanguageServerProjectSystem] Error while loading ";
const ROSLYN_LOAD_OK_PREFIX: &str = "[LanguageServerProjectSystem] Successfully completed load of ";
/// Cap on the reason in a Roslyn load-failure warning (in `char`s).
const ROSLYN_LOAD_REASON_MAX_CHARS: usize = 300;

/// Remembers (or forgets) a project Roslyn failed to load — Issue #281,
/// docs/design.md §8 "出ない理由を見せる" → "C# のプロジェクトの読み込みの
/// 失敗". A `window/logMessage` of `type: 1` starting with
/// [`ROSLYN_LOAD_ERROR_PREFIX`], possibly behind leading `[…] ` groups such as
/// `[project/open] ` ([`strip_log_prefix`]), adds `<absolute path>: <reason>`
/// (split at the first `: `; a project failing again replaces its earlier
/// entry), and a later [`ROSLYN_LOAD_OK_PREFIX`] `<path>` (any `type`, behind
/// the same groups) drops that path. `root` is the canonicalized worktree, to show paths relative to it.
fn apply_roslyn_load_log(state: &Mutex<StateInner>, root: &Path, params: &Value) {
    let message = params.get("message").and_then(Value::as_str).unwrap_or("");
    if let Some(rest) = strip_log_prefix(message, ROSLYN_LOAD_OK_PREFIX) {
        let shown = roslyn_shown_path(root, Path::new(rest.trim()));
        let mut inner = state.lock().unwrap();
        inner.roslyn_load_failures.retain(|f| f.shown != shown);
        return;
    }
    let Some(rest) = strip_log_prefix(message, ROSLYN_LOAD_ERROR_PREFIX) else {
        return;
    };
    if params.get("type").and_then(Value::as_i64) != Some(1) {
        return;
    }
    let (path, reason) = rest.split_once(": ").unwrap_or((rest, ""));
    let path = PathBuf::from(path.trim());
    let reason: String = reason
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(ROSLYN_LOAD_REASON_MAX_CHARS)
        .collect();
    let failure = RoslynLoadFailure {
        shown: roslyn_shown_path(root, &path),
        reason,
    };
    let mut inner = state.lock().unwrap();
    match inner
        .roslyn_load_failures
        .iter_mut()
        .find(|f| f.shown == failure.shown)
    {
        Some(existing) => *existing = failure,
        None => inner.roslyn_load_failures.push(failure),
    }
}

/// `message` after `prefix`, which may be preceded by `[...] ` groups only:
/// Roslyn puts the activity in front of a log line
/// (`[project/open] [LanguageServerProjectSystem] ...`, 2026-10-13).
fn strip_log_prefix<'a>(mut message: &'a str, prefix: &str) -> Option<&'a str> {
    loop {
        if let Some(rest) = message.strip_prefix(prefix) {
            return Some(rest);
        }
        let group = message.strip_prefix('[')?;
        let (inner, after) = group.split_once("] ")?;
        if inner.contains(['[', ']']) {
            return None;
        }
        message = after;
    }
}

/// `path` relative to `root` (the canonicalized worktree root) with `/`
/// separators, or `path` as is when it is outside. `path` is tried as logged
/// and canonicalized (macOS `/var` → `/private/var`).
fn roslyn_shown_path(root: &Path, path: &Path) -> String {
    let relative = convert::relative_to_root(path.to_path_buf(), root);
    if relative != path {
        let parts: Vec<String> = relative
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        if !parts.is_empty() {
            return parts.join("/");
        }
    }
    path.to_string_lossy().into_owned()
}

/// Folds one clangd notification into `state` — Issue #334, docs/design.md §8
/// "C++" → "準備中" (the `ReadinessSignal::ClangdBackgroundIndex` counterpart
/// of [`apply_roslyn_notification`]). Returns `true` when the caller must
/// start [`spawn_clangd_index_guard`].
///
/// Only `$/progress` for [`CLANGD_INDEX_PROGRESS_TOKEN`] counts. Its `begin`
/// marks [`StateInner::notification_received`] (the 10-second escape hatch
/// fires only when none arrived) and starts the wait for the `end`, which
/// moves a `Starting` entry to `Ready`. An entry that is already `Ready` (a
/// later index run) stays `Ready`. Sticky once `Failed`, like every other
/// path.
fn apply_clangd_notification(state: &Mutex<StateInner>, method: &str, params: &Value) -> bool {
    if method != "$/progress"
        || params.get("token").and_then(Value::as_str) != Some(CLANGD_INDEX_PROGRESS_TOKEN)
    {
        return false;
    }
    let kind = params
        .get("value")
        .and_then(|v| v.get("kind"))
        .and_then(Value::as_str);
    let mut inner = state.lock().unwrap();
    if inner.state == LspState::Failed {
        return false;
    }
    match kind {
        Some("begin") => {
            inner.notification_received = true;
            if inner.state == LspState::Starting && !inner.clangd_indexing {
                inner.clangd_indexing = true;
                return true;
            }
            false
        }
        Some("end") => {
            inner.notification_received = true;
            inner.clangd_indexing = false;
            if inner.state == LspState::Starting {
                inner.state = LspState::Ready;
                inner.failure = None;
            }
            false
        }
        _ => false,
    }
}

/// After `wait` ([`CLANGD_INDEX_ESCAPE_HATCH`]): promotes an entry of THIS
/// spawn attempt that is still waiting for the index's `end` to `Ready` —
/// same staleness checks as [`LspServer::spawn_ready_escape_hatch`].
fn spawn_clangd_index_guard(
    state: Arc<Mutex<StateInner>>,
    generation: Arc<AtomicU64>,
    expected_generation: u64,
    expected_attempt: u64,
    wait: Duration,
) {
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        if !generation_is_current(&generation, expected_generation) {
            return;
        }
        let mut inner = state.lock().unwrap();
        if inner.attempt == expected_attempt
            && inner.clangd_indexing
            && inner.state == LspState::Starting
        {
            tracing::warn!(
                "lsp: clangd's background index did not finish in time; treating the server as ready"
            );
            inner.clangd_indexing = false;
            inner.state = LspState::Ready;
            inner.failure = None;
        }
    });
}

/// After `wait` ([`ROSLYN_RELOAD_GUARD`]): promotes a still-waiting entry of
/// THIS spawn attempt to `Ready` — same staleness checks as
/// [`LspServer::spawn_ready_escape_hatch`].
fn spawn_roslyn_reload_guard(
    state: Arc<Mutex<StateInner>>,
    generation: Arc<AtomicU64>,
    expected_generation: u64,
    expected_attempt: u64,
    wait: Duration,
) {
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        if !generation_is_current(&generation, expected_generation) {
            return;
        }
        let mut inner = state.lock().unwrap();
        if inner.attempt == expected_attempt
            && inner.roslyn_awaiting_reload
            && inner.state == LspState::Starting
        {
            tracing::warn!(
                "lsp: Roslyn's reload after restore was not reported in time; treating the server as ready"
            );
            inner.roslyn_awaiting_reload = false;
            inner.state = LspState::Ready;
            inner.failure = None;
        }
    });
}

/// The executable `config` names, as it would be spawned right now.
///
/// Resolved fresh on EVERY call (never cached on `config` itself) -- see
/// `LspConfig::fallback_dir_resolver`'s own doc (Issue #130 stage 2 review,
/// "s5") for why this has to happen at the actual spawn, rather than once
/// when `core::lsp::LspManager::get` built this `LspConfig`.
async fn resolve_launch_command(config: &LspConfig) -> Result<PathBuf> {
    let fallback_dir = match &config.fallback_dir_resolver {
        Some(resolver) => resolver().await,
        None => None,
    };
    crate::resolve::resolve_command_with_fallback_dir(
        &config.command,
        config.resolve_npm_shim,
        fallback_dir.as_deref(),
    )
    .map_err(|reason| {
        Error::Unavailable(format!("could not resolve `{}`: {reason}", config.command))
    })
}

/// Whether `command` (as [`resolve_launch_command`] answers: a path, or a
/// bare name left for the spawn to look up on `PATH`) exists.
fn command_exists(command: &Path) -> bool {
    if command.components().count() > 1 {
        command.is_file()
    } else {
        crate::resolve::find_command(&command.to_string_lossy()).is_some()
    }
}

/// Why [`spawn_and_initialize`] failed: an ordinary failure, or one
/// [`LspConfig::exit_classifier`] gave a reason for (docs/design.md §8
/// "Kotlin" → "期限切れの知らせ", Issue #1639), which does not wait for
/// `MAX_CONSECUTIVE_START_FAILURES`. Kept out of [`Error`] because the
/// server crate matches `Error` exhaustively and a classified failure
/// reaches callers as a plain `Unavailable(reason)` anyway.
enum SpawnFailure {
    Plain(Error),
    Classified(String),
}

impl From<Error> for SpawnFailure {
    fn from(e: Error) -> Self {
        SpawnFailure::Plain(e)
    }
}

/// Spawns the configured language server and drives it through
/// `initialize`/`initialized`. On any failure the child (if spawned) is
/// left to `kill_on_drop`.
async fn spawn_and_initialize(
    config: &LspConfig,
    state: Arc<Mutex<StateInner>>,
    generation: Arc<AtomicU64>,
    expected_generation: u64,
    attempt: u64,
    extra_args: &[String],
) -> std::result::Result<Session, SpawnFailure> {
    let resolved_command = resolve_launch_command(config).await?;
    let mut command = crate::process::tokio_command(&resolved_command);
    if config.kill_process_tree {
        crate::process_tree::isolate_process_tree(&mut command);
    }
    for key in &config.remove_env {
        command.env_remove(key);
    }
    let mut child = command
        .args(&config.args)
        .args(extra_args)
        .envs(
            config
                .extra_env
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str())),
        )
        .current_dir(&config.root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| Error::Unavailable(format!("failed to start `{}`: {e}", config.command)))?;

    // Right after the spawn, before anything else can fail: dropping the
    // guard on an early return below sweeps the tree too (Unix).
    let tree = config
        .kill_process_tree
        .then(|| crate::process_tree::ProcessTreeGuard::new(&child));
    let stdin = child.stdin.take().expect("stdin was piped");
    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");
    let stderr_tail = StderrTail::new();
    tokio::spawn(
        warn_stderr_lines(stderr, Arc::clone(&stderr_tail)).instrument(
            tracing::warn_span!("lsp_server", server = %stderr_server_name(&config.command)),
        ),
    );

    // On Windows, `dunce::canonicalize` gives `C:\...`, not the `\\?\C:\...`
    // "verbatim" form `canonicalize` returns, so this matches the plain form
    // `convert::uri_to_path` produces for gopls' response locations —
    // otherwise every `strip_prefix` against this root would fail and
    // `normalize_definition` would report every location as absolute
    // instead of root-relative. `path_to_file_uri` below renders either
    // form identically either way, so this is purely for the
    // `strip_prefix` comparisons later.
    let canonical_root = dunce::canonicalize(&config.root)
        .map_err(|e| Error::Unavailable(format!("root {:?} is not usable: {e}", config.root)))?;
    // `$/progress` is kept for display (Issue #1691); a language with a
    // readiness signal also gets its notifications folded into the state —
    // see [`NotificationHandler`]'s doc, [`apply_server_status`], and
    // [`apply_intellij_notification`].
    let on_notification: crate::transport::NotificationHandler = {
        let root = canonical_root.clone();
        let state = Arc::clone(&state);
        let generation = Arc::clone(&generation);
        let signal = config.readiness_signal;
        let keep_progress = ReadinessSignal::reports_work_done_progress(signal);
        Arc::new(move |method: &str, params: &Value| {
            // Issue #164 review "b1": a notification from a spawn attempt
            // that's since been superseded (`restart()`/`stop()` bumped
            // `generation` — possibly because THIS very session was already
            // torn down, e.g. by `reap_failed_session`) must not touch
            // `state` at all — it belongs to a session nobody considers
            // current anymore, and could otherwise clobber whatever a brand
            // new spawn attempt (reusing this same `LspServer`) has already
            // set.
            if !generation_is_current(&generation, expected_generation) {
                return;
            }
            if keep_progress && method == "$/progress" {
                let mut inner = state.lock().unwrap();
                // A silent respawn keeps the generation: the attempt
                // tells the old process's works from the new one's.
                if inner.attempt == attempt {
                    inner.works.apply(params);
                }
            }
            let Some(signal) = signal else {
                return;
            };
            match signal {
                ReadinessSignal::RustServerStatus => {
                    if method == "experimental/serverStatus" {
                        if let Some(status) = parse_server_status(params) {
                            apply_server_status(&state, status);
                        } else {
                            tracing::warn!(?params, "lsp: unparseable experimental/serverStatus");
                        }
                    }
                }
                ReadinessSignal::IntellijWorkspaceImport => {
                    apply_intellij_notification(&state, method, params);
                }
                ReadinessSignal::JdtlsLanguageStatus => {
                    match apply_jdtls_language_status(&state, method, params) {
                        Some(JdtlsTimer::BeginGrace) => spawn_jdtls_search_grace(
                            Arc::clone(&state),
                            Arc::clone(&generation),
                            expected_generation,
                            attempt,
                            JDTLS_SEARCH_BEGIN_GRACE,
                        ),
                        Some(JdtlsTimer::SearchGuard(token)) => spawn_jdtls_search_guard(
                            Arc::clone(&state),
                            Arc::clone(&generation),
                            expected_generation,
                            attempt,
                            token,
                            JDTLS_SEARCH_ESCAPE_HATCH,
                        ),
                        None => {}
                    }
                }
                ReadinessSignal::ClangdBackgroundIndex => {
                    if apply_clangd_notification(&state, method, params) {
                        spawn_clangd_index_guard(
                            Arc::clone(&state),
                            Arc::clone(&generation),
                            expected_generation,
                            attempt,
                            CLANGD_INDEX_ESCAPE_HATCH,
                        );
                    }
                }
                ReadinessSignal::RoslynProjectInitialization => {
                    if method == "window/logMessage" {
                        apply_roslyn_load_log(&state, &root, params);
                        let message = params.get("message").and_then(Value::as_str);
                        let timer = message.and_then(|message| {
                            state
                                .lock()
                                .unwrap()
                                .roslyn_files
                                .apply_log(message, std::time::Instant::now())
                        });
                        if let Some(timer) = timer {
                            spawn_roslyn_file_guard(
                                Arc::clone(&state),
                                Arc::clone(&generation),
                                expected_generation,
                                attempt,
                                timer,
                            );
                        }
                    }
                    if apply_roslyn_notification(&state, method, params) {
                        spawn_roslyn_reload_guard(
                            Arc::clone(&state),
                            Arc::clone(&generation),
                            expected_generation,
                            attempt,
                            ROSLYN_RELOAD_GUARD,
                        );
                    }
                }
            }
        })
    };
    let client = Client::spawn_with_notify(stdout, stdin, Some(on_notification));

    let root_uri = convert::path_to_file_uri(&canonical_root)
        .map_err(|e| Error::Unavailable(format!("root {:?} is not usable: {e}", config.root)))?;
    let mut capabilities = json!({
        "textDocument": {
            "hover": {"contentFormat": ["markdown", "plaintext"]},
            "definition": {"linkSupport": true},
            "references": {"dynamicRegistration": false},
            "callHierarchy": {"dynamicRegistration": false},
        },
    });
    // Beyond the above: rust-analyzer's `experimental.serverStatusNotification`
    // for its readiness signal, and `window.workDoneProgress` (below). No
    // `workspace.configuration`
    // (docs/design.md §8): advertising it would make rust-analyzer prefer
    // asking for settings that way over `initializationOptions`, which is
    // the simpler, request-free path. `transport` answers any server-initiated
    // request it doesn't recognize with a generic `null` result anyway (see
    // `transport::default_reply_for`), so nothing depends on that capability
    // being present.
    if config.readiness_signal == Some(ReadinessSignal::RustServerStatus) {
        capabilities["experimental"] = json!({"serverStatusNotification": true});
    }
    // Servers report progress only to a client that can show it (docs/design.md
    // §8 "言語サーバーの進捗"). clangd's background index (§8 "C++") and
    // jdtls's `Searching...` (§8 "Java") are readiness signals on top.
    if ReadinessSignal::reports_work_done_progress(config.readiness_signal) {
        capabilities["window"] = json!({"workDoneProgress": true});
    }
    let mut init_params = json!({
        "processId": std::process::id(),
        "rootUri": root_uri.to_string(),
        "capabilities": capabilities,
    });
    if let Some(options) = &config.initialization_options {
        init_params["initializationOptions"] = options.clone();
    }
    // docs/design.md §8 "起動の設定", Issue #245/#246 (Kotlin and Swift —
    // `workspace_folders_resolver` is `None` for every other language):
    // the resolver is invoked fresh HERE, on every actual spawn attempt
    // (review fix b2) — not once when `LspConfig` was built — so a restart
    // after the worktree's build files moved (a push-follow head update)
    // re-scans instead of advertising a stale set. Each folder is
    // canonicalized the same way `root` was just above, so its URI matches
    // exactly what a real filesystem path resolves to (symlinks, casing).
    // Falls back to the folder as given if it can't be canonicalized
    // (best-effort, same convention `document_request_params` uses)
    // rather than failing the whole spawn over one folder that vanished
    // between the scan and this call.
    // Run on a blocking thread (it walks the worktree); an empty list omits
    // the field (see `LspConfig::workspace_folders_resolver`).
    let folders = match &config.workspace_folders_resolver {
        Some(resolver) => {
            let resolver = Arc::clone(resolver);
            tokio::task::spawn_blocking(move || resolver())
                .await
                .map_err(|e| Error::Unavailable(format!("workspace folder search failed: {e}")))?
        }
        None => Vec::new(),
    };
    if !folders.is_empty() {
        let mut workspace_folders = Vec::with_capacity(folders.len());
        for folder in folders {
            let canonical = dunce::canonicalize(&folder).unwrap_or_else(|_| folder.clone());
            let uri = convert::path_to_file_uri(&canonical).map_err(|e| {
                Error::Unavailable(format!("workspace folder {folder:?} is not usable: {e}"))
            })?;
            let name = canonical
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| uri.to_string());
            workspace_folders.push(json!({"uri": uri.to_string(), "name": name}));
        }
        init_params["workspaceFolders"] = json!(workspace_folders);
    }

    // `initialize`'s response is awaited FIRST, not raced against
    // `child.wait()` (review fix r1, 2026-09-26 — this used to be a
    // `tokio::select!` racing the two, `biased` toward the response, which
    // was backwards): when the child exits, its stdout closing makes
    // `transport::read_loop` notice EOF and fail every pending request with
    // a closed-connection error essentially as soon as the process is gone
    // — reliably faster than `child.wait()` itself resolves (confirmed
    // against a real pre-7 `tsc --lsp --stdio`, and against `cmd /c "exit
    // 1"`, both 10/10), so the `biased` race always picked the generic
    // "initialize failed: language server connection closed" over the far
    // more useful "exited before responding" message — the TypeScript
    // upgrade hint below never actually fired. Sequencing the two instead
    // (await the response; only THEN check whether the child has also
    // exited) can't lose that race: by the time `client.request` resolves
    // via `read_loop`'s own closed-connection path, `read_loop` has
    // necessarily already observed EOF, so the process is either already
    // reaped or about to be — `client.is_closed()` right after is reliable,
    // not a guess. A plain write failure (`Error::Io`, the child dying
    // before `initialize` even reaches its stdin) is checked too, for the
    // same reason. `EXIT_CHECK_WAIT` covers the (usually sub-millisecond,
    // but not instantaneous) gap between the pipe closing and `child.wait()`
    // itself returning; a response error that ISN'T a closed connection (an
    // ordinary JSON-RPC error/malformed reply from a still-running process)
    // skips this wait entirely and fails immediately, same as before.
    let init_wait = async {
        let response = client.request("initialize", init_params).await;
        match response {
            Ok(value) => Ok::<_, SpawnFailure>(value),
            Err(e) if client.is_closed() || matches!(e, Error::Io(_)) => {
                match tokio::time::timeout(EXIT_CHECK_WAIT, child.wait()).await {
                    Ok(Ok(status)) => {
                        // docs/design.md §8 "Kotlin" → "期限切れの知らせ": a
                        // language that can tell a permanent cause from
                        // stderr reads it once its EOF is in (the stderr task
                        // is separate from the pipe `read_loop` watched).
                        // Languages without a classifier wait for nothing.
                        if let Some(classifier) = &config.exit_classifier {
                            stderr_tail.wait_eof(EXIT_CHECK_WAIT).await;
                            let info = ExitInfo {
                                command: spawned_path(
                                    &resolved_command,
                                    crate::resolve::find_command,
                                ),
                                stderr_tail: stderr_tail.lines(),
                            };
                            if let Some(reason) = classifier(&info) {
                                return Err(SpawnFailure::Classified(reason));
                            }
                        }
                        Err(SpawnFailure::Plain(Error::Unavailable(format!(
                            "`{}` exited before responding to initialize (status {status}){}",
                            config.command,
                            // `config.resolve_npm_shim` is only ever `true` for the
                            // `typescript` language's own config (see its own doc) —
                            // reused here rather than a separate flag. The stage-1
                            // review found this EXACT shape of failure for a
                            // pre-7 `tsc` given `--lsp --stdio`: it just exits
                            // (non-zero) without ever replying, on every platform
                            // (not just Windows' npm-shim case this flag is
                            // primarily about) — with no hint at all, "exited
                            // before responding to initialize (status ...)" alone
                            // left a reader no clue this means "upgrade TypeScript",
                            // docs/design.md §8.
                            if config.resolve_npm_shim {
                                " — TypeScript 7 or newer is required for `tsc --lsp` \
                             (an older `tsc` exits immediately when given that flag)"
                            } else {
                                ""
                            }
                        ))))
                    }
                    Ok(Err(io_err)) => Err(Error::Io(io_err).into()),
                    // The child hasn't actually exited within `EXIT_CHECK_WAIT`
                    // after all (a closed connection that ISN'T the child
                    // dying — e.g. something else severed the pipe) — fall
                    // back to the plain response error rather than claim an
                    // exit that hasn't happened.
                    Err(_elapsed) => Err(Error::Unavailable(format!(
                        "`{}` initialize failed: {e}",
                        config.command
                    ))
                    .into()),
                }
            }
            Err(e) => Err(Error::Unavailable(format!(
                "`{}` initialize failed: {e}",
                config.command
            ))
            .into()),
        }
    };
    tokio::time::timeout(config.initialize_timeout, init_wait)
        .await
        .map_err(|_elapsed| {
            Error::Unavailable(format!(
                "`{}` did not respond to initialize within {:?}",
                config.command, config.initialize_timeout
            ))
        })
        .map_err(SpawnFailure::from)??;

    client
        .notify("initialized", json!({}))
        .await
        .map_err(|e| Error::Unavailable(format!("`{}` initialize failed: {e}", config.command)))?;

    // docs/design.md §8 "C#" → "起動の設定" (Issue #335): Roslyn loads what
    // the client tells it to, right after `initialized`. Nothing to load
    // (no solution or project in the worktree) means nothing will ever
    // announce readiness, so such a Roslyn is ready at once.
    let mut project_open_sent = false;
    if let Some(resolver) = &config.project_open_resolver {
        let resolver = Arc::clone(resolver);
        // Canonicalized on the blocking thread too (`std::fs`).
        let plan = tokio::task::spawn_blocking(move || {
            let mut plan = resolver();
            plan.open = plan.open.map(canonical_project_open);
            plan
        })
        .await
        .map_err(|e| Error::Unavailable(format!("project search failed: {e}")))?;
        if plan.warning.is_some() && generation_is_current(&generation, expected_generation) {
            let mut inner = state.lock().unwrap();
            if inner.attempt == attempt {
                inner.launch_warning = plan.warning;
            }
        }
        project_open_sent = send_project_open(&client, plan.open).await?;
    }
    if !project_open_sent
        && config.readiness_signal == Some(ReadinessSignal::RoslynProjectInitialization)
        && generation_is_current(&generation, expected_generation)
    {
        let mut inner = state.lock().unwrap();
        inner.notification_received = true;
        // docs/design.md §8 "C#" → "準備中": c-c waits per file (Issue #567).
        inner.roslyn_files.active = true;
        if inner.state == LspState::Starting {
            inner.state = LspState::Ready;
            inner.failure = None;
        }
    }

    // Issue #622: from here on the process is in the ledger's memory (one
    // `proc_pidinfo` / `/proc` read; nothing is written until a note).
    let orphan = if config.kill_descendants {
        config
            .orphan_ledger
            .as_ref()
            .zip(child.id())
            .and_then(|(ledger, pid)| Some((Arc::clone(ledger), ledger.register(pid)?)))
    } else {
        None
    };

    Ok(Session {
        client,
        child: tokio::sync::Mutex::new(child),
        canonical_root,
        opened_documents: tokio::sync::Mutex::new(HashMap::new()),
        warm_documents: tokio::sync::Mutex::new(HashMap::new()),
        tree: Mutex::new(tree),
        kill_descendants: config.kill_descendants,
        orphan,
        // Set from the start (Issue #246 re-review "c3"), not once the
        // readiness request goes out: a restart/stop landing between the
        // session being installed and that request must skip the graceful
        // shutdown too.
        readiness_pending: Arc::new(AtomicBool::new(config.readiness_request.is_some())),
        warm: Mutex::new(WarmState::NotStarted),
        command: resolved_command,
    })
}

/// `open` with every path canonicalized like a workspace folder is (falling
/// back to the path as given). Blocking: `std::fs`.
fn canonical_project_open(open: ProjectOpen) -> ProjectOpen {
    fn canonical(path: PathBuf) -> PathBuf {
        dunce::canonicalize(&path).unwrap_or(path)
    }
    match open {
        ProjectOpen::Solution(path) => ProjectOpen::Solution(canonical(path)),
        ProjectOpen::Projects(paths) => {
            ProjectOpen::Projects(paths.into_iter().map(canonical).collect())
        }
    }
}

/// Sends `solution/open` / `project/open` for `open` (already canonical,
/// [`canonical_project_open`]); `false` (nothing sent) for `None` or an empty
/// project list.
async fn send_project_open(client: &Client, open: Option<ProjectOpen>) -> Result<bool> {
    fn file_uri(path: &Path) -> Result<lsp_types::Uri> {
        convert::path_to_file_uri(path)
            .map_err(|e| Error::Unavailable(format!("project {path:?} is not usable: {e}")))
    }
    let (method, params) = match open {
        Some(ProjectOpen::Solution(path)) => (
            "solution/open",
            json!({"solution": file_uri(&path)?.to_string()}),
        ),
        Some(ProjectOpen::Projects(paths)) if !paths.is_empty() => {
            let uris = paths
                .iter()
                .map(|path| file_uri(path).map(|uri| uri.to_string()))
                .collect::<Result<Vec<_>>>()?;
            ("project/open", json!({"projects": uris}))
        }
        _ => return Ok(false),
    };
    client
        .notify(method, params)
        .await
        .map_err(|e| Error::Unavailable(format!("{method} failed: {e}")))?;
    Ok(true)
}

/// A `CallHierarchyItem` as the `item` param of `callHierarchy/*Calls`.
fn call_item_json(item: &lsp_types::CallHierarchyItem) -> Result<Value> {
    serde_json::to_value(item)
        .map_err(|e| Error::Protocol(format!("failed to encode call hierarchy item: {e}")))
}

/// One `callHierarchy` item (`to` of an outgoing call, `from` of an incoming
/// one) plus the call sites into a [`CallTarget`], widening its empty ranges
/// when `files` is `Some`.
async fn call_target_from_item(
    item: lsp_types::CallHierarchyItem,
    from_ranges: Vec<lsp_types::Range>,
    root: &Path,
    files: Option<&mut FileCache<'_>>,
) -> Result<CallTarget> {
    let mut location = convert::location_from_lsp(
        lsp_types::Location {
            uri: item.uri,
            range: item.range,
        },
        root,
    )?;
    let mut selection = convert::range_from_lsp(item.selection_range);
    if let Some(files) = files {
        location = files.widen_location(location).await;
        selection = files.widen(&location.path, selection).await;
    }
    Ok(CallTarget {
        name: item.name,
        location,
        selection,
        from_ranges: from_ranges
            .into_iter()
            .map(convert::range_from_lsp)
            .collect(),
        kind: convert::symbol_kind_from_lsp(item.kind),
    })
}

/// [`LspConfig::limit_outgoing_to_item_range`]: keeps the call sites whose
/// start lies in `range` (`start` included, `end` excluded, line and
/// column) and drops a callee with none left.
/// The call sites of an item's outgoing calls are inside the item's own `range` (a function's
/// body holds its calls). When one is not, the server has put in positions of another file
/// (clangd 20 answers a declaration with its definition's sites): they mean nothing for this
/// item's file, so all of them are dropped, and the definition is asked for.
fn drop_sites_outside(calls: &mut [lsp_types::CallHierarchyOutgoingCall], range: lsp_types::Range) {
    let outside = calls
        .iter()
        .flat_map(|call| &call.from_ranges)
        .any(|r| r.start < range.start || r.end > range.end);
    if outside {
        for call in calls {
            call.from_ranges.clear();
        }
    }
}

fn limit_calls_to_range(
    calls: Vec<lsp_types::CallHierarchyOutgoingCall>,
    range: lsp_types::Range,
) -> Vec<lsp_types::CallHierarchyOutgoingCall> {
    calls
        .into_iter()
        .filter_map(|mut call| {
            call.from_ranges
                .retain(|r| r.start >= range.start && r.start < range.end);
            (!call.from_ranges.is_empty()).then_some(call)
        })
        .collect()
}

/// How `tsc -p <config> --showConfig` is run by [`warm_projects`]: the
/// language server's own executable and environment.
#[derive(Clone)]
struct ShowConfigRunner {
    program: PathBuf,
    /// The language server's arguments without `--lsp` / `--stdio`, put
    /// before `-p <config> --showConfig` (the default `tsc --lsp --stdio`
    /// gives none; a wrapper like `npx tsc` keeps its own).
    args: Vec<String>,
    remove_env: Vec<String>,
    extra_env: Vec<(String, String)>,
    /// The worktree root, the working directory.
    root: PathBuf,
    /// [`LspConfig::request_timeout`], per run.
    timeout: Duration,
}

impl ShowConfigRunner {
    /// One `--showConfig`. `None` for a start failure, a timeout (the future
    /// is dropped, `kill_on_drop` stops the process), a non-zero exit or
    /// output [`crate::warm::parse_show_config`] can't read.
    async fn run(&self, config: &Path) -> Option<crate::warm::ShowConfig> {
        let mut command = crate::process::tokio_command(&self.program);
        for key in &self.remove_env {
            command.env_remove(key);
        }
        command
            .args(&self.args)
            .arg("-p")
            .arg(config)
            .arg("--showConfig")
            .envs(self.extra_env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .current_dir(&self.root)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true);
        let output = match tokio::time::timeout(self.timeout, command.output()).await {
            Ok(Ok(output)) => output,
            Ok(Err(e)) => {
                tracing::debug!(?config, error = %e, "lsp: tsc --showConfig could not run");
                return None;
            }
            Err(_) => {
                tracing::debug!(?config, "lsp: tsc --showConfig timed out");
                return None;
            }
        };
        if !output.status.success() {
            // `output()` pipes stderr too (and drains it), so nothing blocks.
            let end = output.stderr.len().min(300);
            let stderr = String::from_utf8_lossy(&output.stderr[..end]);
            tracing::debug!(?config, status = ?output.status, %stderr, "lsp: tsc --showConfig failed");
            return None;
        }
        let parsed = crate::warm::parse_show_config(config, &output.stdout);
        if parsed.is_none() {
            tracing::debug!(?config, "lsp: tsc --showConfig output was not understood");
        }
        parsed
    }
}

/// Runs the configs of one [`crate::warm::Step::Need`], at most
/// [`crate::warm::MAX_PARALLEL`] at a time, and returns every outcome keyed
/// by the config path as given. Dropping the future aborts the runs.
async fn run_show_configs(
    runner: &ShowConfigRunner,
    configs: Vec<PathBuf>,
) -> crate::warm::Results {
    let semaphore = Arc::new(tokio::sync::Semaphore::new(crate::warm::MAX_PARALLEL));
    let mut set = tokio::task::JoinSet::new();
    let asked = configs.clone();
    for config in configs {
        let runner = runner.clone();
        let semaphore = Arc::clone(&semaphore);
        set.spawn(async move {
            let _permit = semaphore.acquire_owned().await.ok();
            let result = runner.run(&config).await;
            (config, result)
        });
    }
    let mut results = crate::warm::Results::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((config, result)) => {
                results.insert(config, result);
            }
            Err(e) => tracing::warn!(error = %e, "lsp: a tsc --showConfig task failed"),
        }
    }
    // A task that panicked has no outcome; without an entry the planner
    // would ask for the config again, over and over.
    for config in asked {
        results.entry(config).or_insert(None);
    }
    results
}

/// [`LspServer::ensure_document_open`]'s body, free of `&self` so a detached
/// task can run it.
async fn open_document(
    language_id: &str,
    session: &Session,
    absolute: &Path,
    uri: &lsp_types::Uri,
) {
    let mut opened = session.opened_documents.lock().await;
    let stamp = match tokio::fs::metadata(absolute).await {
        Ok(metadata) => (metadata.modified().ok(), metadata.len()),
        Err(e) => {
            tracing::warn!(path = ?absolute, error = %e, "lsp: could not stat a file to didOpen it");
            return;
        }
    };
    // Issue #246 review "b3": the head can stay the same while the file
    // on disk changes (an external worktree being edited) — reopen with
    // the next version rather than keep answering from stale text.
    let previous = opened.get(absolute).copied();
    if previous.is_some_and(|doc| doc.stamp == stamp) {
        return;
    }
    let text = match tokio::fs::read_to_string(absolute).await {
        Ok(text) => text,
        Err(e) => {
            tracing::warn!(path = ?absolute, error = %e, "lsp: could not read a file to didOpen it");
            return;
        }
    };
    if previous.is_some() {
        opened.remove(absolute);
        let params = json!({"textDocument": {"uri": uri.to_string()}});
        if let Err(e) = session.client.notify("textDocument/didClose", params).await {
            tracing::warn!(path = ?absolute, error = %e, "lsp: textDocument/didClose failed");
            return;
        }
    }
    let version = previous.map_or(1, |doc| doc.version + 1);
    let params = json!({
        "textDocument": {
            "uri": uri.to_string(),
            "languageId": language_id,
            "version": version,
            "text": text,
        },
    });
    // Recorded BEFORE the await, removed on failure: `notify` queues the
    // frame in its first poll, so a caller dropped while waiting for the
    // write still has it sent, and the record must already say so (else
    // the next request opens the file a second time). On failure the
    // file is not open on the server either (a reopen's `didClose` went
    // first), so removing is right.
    opened.insert(absolute.to_path_buf(), OpenedDocument { stamp, version });
    if let Err(e) = session.client.notify("textDocument/didOpen", params).await {
        opened.remove(absolute);
        tracing::warn!(path = ?absolute, error = %e, "lsp: textDocument/didOpen failed");
    }
}

/// [`LspServer::ensure_warmed`]'s body: picks the files from the
/// `--showConfig` results ([`crate::warm::Planner`]), then sends `didOpen` +
/// `textDocument/documentSymbol` for each sequentially, all within
/// [`WARM_DEADLINE`] (docs/design.md §12 "TypeScript のプロジェクトを温める").
async fn warm_projects(session: &Session, runner: ShowConfigRunner, request_timeout: Duration) {
    let run = async {
        let root = session.canonical_root.clone();
        let Ok(scan) = tokio::task::spawn_blocking({
            let root = root.clone();
            move || crate::warm::scan(&root)
        })
        .await
        else {
            return;
        };
        // Known limit: the closed-client check is only made before each
        // `Need`, so a crash in the middle waits out at most `request_timeout`.
        let mut planner = crate::warm::Planner::new(&root, scan);
        let mut results = crate::warm::Results::new();
        let files = loop {
            match planner.step(&results) {
                crate::warm::Step::Done(files) => break files,
                crate::warm::Step::Need(configs) => {
                    if session.client.is_closed() {
                        return;
                    }
                    results.extend(run_show_configs(&runner, configs).await);
                }
            }
        };
        for file in files {
            let Ok(uri) = convert::path_to_file_uri(&file) else {
                continue;
            };
            // `didOpen` first, and never `didClose` (docs/design.md §12
            // "TypeScript のプロジェクトを温める"): measured with tsc 7.0.2,
            // a `documentSymbol` alone on a file that another project already
            // pulled in answers from THAT project and reads the file's own
            // tsconfig only asynchronously, seconds later; `didOpen` makes it
            // load synchronously. Closing would make tsc drop a project with
            // no open file. tsc stops watching an open file, so
            // [`LspServer::sync_warm_documents`] sends `didChange` when the
            // disk moves on (an external worktree can be edited or pulled
            // without a restart). TypeScript has no
            // `open_documents_language_id`, so nothing else opens (or closes)
            // these files.
            match tokio::fs::metadata(&file).await {
                Ok(metadata) => {
                    let stamp = (metadata.modified().ok(), metadata.len());
                    match tokio::fs::read_to_string(&file).await {
                        Ok(text) => {
                            let language_id = crate::warm::language_id(&file);
                            let open = json!({"textDocument": {
                                "uri": uri.to_string(),
                                "languageId": language_id,
                                "version": 1,
                                "text": text,
                            }});
                            // Recorded BEFORE the await, removed on failure
                            // (see `ensure_document_open`). The lock is held
                            // until the frame is queued (in practice written)
                            // so `sync_warm_documents` can't queue a
                            // `didChange` ahead of this `didOpen`.
                            let mut docs = session.warm_documents.lock().await;
                            docs.insert(file.clone(), OpenedDocument { stamp, version: 1 });
                            if let Err(e) =
                                session.client.notify("textDocument/didOpen", open).await
                            {
                                docs.remove(&file);
                                tracing::warn!(path = ?file, error = %e, "lsp: textDocument/didOpen failed");
                            }
                            drop(docs);
                        }
                        Err(e) => {
                            tracing::warn!(path = ?file, error = %e, "lsp: could not read a file to didOpen it");
                        }
                    }
                }
                Err(e) => {
                    tracing::warn!(path = ?file, error = %e, "lsp: could not stat a file to didOpen it");
                }
            }
            let params = json!({"textDocument": {"uri": uri.to_string()}});
            let answer = tokio::time::timeout(
                request_timeout,
                session
                    .client
                    .request("textDocument/documentSymbol", params),
            )
            .await;
            if let Ok(Err(e)) = &answer {
                tracing::debug!(path = ?file, error = %e, "lsp: warm-up documentSymbol failed");
            }
            if session.client.is_closed() {
                break;
            }
        }
    };
    if tokio::time::timeout(WARM_DEADLINE, run).await.is_err() {
        tracing::warn!("lsp: warm-up did not finish within {WARM_DEADLINE:?}");
    }
}

/// The name a language server's stderr lines are logged under: the file
/// name of `command` (`/opt/homebrew/bin/jdtls` -> `jdtls`), extension
/// kept. When no file name can be taken (empty, ends in `..`), `command`
/// itself.
fn stderr_server_name(command: &str) -> String {
    Path::new(command)
        .file_name()
        .map_or_else(|| command.to_owned(), |n| n.to_string_lossy().into_owned())
}

/// Reads a language server's stderr to completion, logging each line —
/// servers use stderr for their own diagnostics/panics, which are worth
/// surfacing but never part of the JSON-RPC protocol itself.
///
/// Lines go out under the fixed target `lsp_stderr`, and the caller wraps
/// this task in an `lsp_server{server=<name>}` span: an `EnvFilter` field
/// directive only matches span fields, not the event's own (§8). The span is
/// `warn`, like the lines, so the server name survives `RUST_LOG=warn`.
/// Keep the span on the module's default target: under `lsp_stderr` it
/// would be switched off by `lsp_stderr=off` along with the lines, and a
/// `[lsp_server{server=…}]` directive could no longer pick one server back.
async fn warn_stderr_lines(stderr: tokio::process::ChildStderr, tail: Arc<StderrTail>) {
    let mut lines = BufReader::new(stderr).lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => {
                tracing::warn!(target: "lsp_stderr", "{line}");
                tail.push(&line);
            }
            Ok(None) => break,
            Err(e) => {
                tracing::warn!(error = %e, "failed to read language server stderr");
                break;
            }
        }
    }
    tail.finish();
}

/// How many of a server's last stderr lines [`ExitInfo::stderr_tail`] holds.
const STDERR_TAIL_LINES: usize = 20;
/// The longest a line of [`ExitInfo::stderr_tail`] gets, in bytes.
const STDERR_TAIL_LINE_BYTES: usize = 500;

/// The end of a server's stderr, kept by [`warn_stderr_lines`] for
/// [`LspConfig::exit_classifier`] (docs/design.md §8 "Kotlin" → "期限切れの知らせ",
/// Issue #1639), plus whether stderr has reached EOF: the stderr task is
/// separate from the stdout `read_loop` that noticed the exit, so the
/// classifier has to wait for the last lines.
struct StderrTail {
    lines: Mutex<VecDeque<String>>,
    eof: tokio::sync::watch::Sender<bool>,
}

impl StderrTail {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            lines: Mutex::new(VecDeque::new()),
            eof: tokio::sync::watch::channel(false).0,
        })
    }

    fn push(&self, line: &str) {
        let mut lines = self.lines.lock().unwrap();
        if lines.len() == STDERR_TAIL_LINES {
            lines.pop_front();
        }
        lines.push_back(truncate_utf8(line, STDERR_TAIL_LINE_BYTES).to_string());
    }

    fn finish(&self) {
        self.eof.send_replace(true);
    }

    fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().iter().cloned().collect()
    }

    /// Waits for stderr's EOF, at most `limit` (a server that left a
    /// grandchild holding the pipe open never reaches it).
    async fn wait_eof(&self, limit: Duration) {
        let mut rx = self.eof.subscribe();
        let _ = tokio::time::timeout(limit, rx.wait_for(|done| *done)).await;
    }
}

/// The path the spawn actually ran, for [`ExitInfo::command`]: a bare name
/// (what [`resolve_launch_command`] answers on Unix without a fallback
/// directory, leaving the `PATH` search to the spawn) is looked up with
/// `find` (`PATH`); a name `find` cannot place, and any path, stay as they
/// are. `find` is a parameter so a test need not touch the process `PATH`.
pub fn spawned_path(resolved: &Path, find: impl FnOnce(&str) -> Option<PathBuf>) -> PathBuf {
    if resolved.components().count() > 1 {
        return resolved.to_path_buf();
    }
    find(&resolved.to_string_lossy()).unwrap_or_else(|| resolved.to_path_buf())
}

/// `text` cut to at most `max` bytes, at a UTF-8 character boundary.
fn truncate_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stderr_server_name_is_the_command_file_name() {
        assert_eq!(stderr_server_name("kotlin-lsp"), "kotlin-lsp");
        assert_eq!(stderr_server_name("/opt/homebrew/bin/jdtls"), "jdtls");
        assert_eq!(
            stderr_server_name("/path/to/fake-server.sh"),
            "fake-server.sh"
        );
        assert_eq!(stderr_server_name(""), "");
        assert_eq!(stderr_server_name("/opt/bin/.."), "/opt/bin/..");
    }

    fn lsp_pos(line: u32, character: u32) -> lsp_types::Position {
        lsp_types::Position { line, character }
    }

    fn outgoing(name: &str, sites: &[(u32, u32)]) -> lsp_types::CallHierarchyOutgoingCall {
        let item_range = lsp_types::Range {
            start: lsp_pos(0, 0),
            end: lsp_pos(0, 1),
        };
        lsp_types::CallHierarchyOutgoingCall {
            to: lsp_types::CallHierarchyItem {
                name: name.to_string(),
                kind: lsp_types::SymbolKind::METHOD,
                tags: None,
                detail: None,
                uri: "file:///a.cs".parse().unwrap(),
                range: item_range,
                selection_range: item_range,
                data: None,
            },
            from_ranges: sites
                .iter()
                .map(|&(line, character)| lsp_types::Range {
                    start: lsp_pos(line, character),
                    end: lsp_pos(line, character + 1),
                })
                .collect(),
        }
    }

    #[test]
    fn limit_calls_to_range_checks_lines_and_columns_start_in_end_out() {
        // Item range 6:4 .. 8:10, start included, end excluded.
        let range = lsp_types::Range {
            start: lsp_pos(6, 4),
            end: lsp_pos(8, 10),
        };
        let calls = vec![
            outgoing("before_line", &[(5, 20)]),
            outgoing("before_column", &[(6, 3)]),
            outgoing("at_start", &[(6, 4)]),
            outgoing("middle", &[(7, 0)]),
            outgoing("just_before_end", &[(8, 9)]),
            outgoing("at_end", &[(8, 10)]),
            outgoing("after_line", &[(9, 0)]),
            outgoing("mixed", &[(1, 0), (7, 2), (20, 0)]),
        ];
        let kept = limit_calls_to_range(calls, range);
        let shown: Vec<(String, usize)> = kept
            .iter()
            .map(|c| (c.to.name.clone(), c.from_ranges.len()))
            .collect();
        assert_eq!(
            shown,
            vec![
                ("at_start".to_string(), 1),
                ("middle".to_string(), 1),
                ("just_before_end".to_string(), 1),
                ("mixed".to_string(), 1),
            ]
        );
        assert_eq!(kept[3].from_ranges[0].start, lsp_pos(7, 2));
    }

    #[test]
    fn limit_calls_to_range_keeps_everything_inside_a_covering_range() {
        let range = lsp_types::Range {
            start: lsp_pos(0, 0),
            end: lsp_pos(50, 0),
        };
        let calls = vec![outgoing("a", &[(1, 0), (2, 5)]), outgoing("b", &[(49, 9)])];
        let kept = limit_calls_to_range(calls.clone(), range);
        assert_eq!(kept, calls);
    }

    #[test]
    fn limit_outgoing_to_item_range_is_off_by_default() {
        assert!(!LspConfig::new(PathBuf::from("/x")).limit_outgoing_to_item_range);
    }

    /// A config pointing at a command that can never spawn, with short
    /// timeouts so the failure-path tests below stay fast. No process ever
    /// starts, so these don't need gopls installed.
    fn config_with_missing_command(root: &std::path::Path) -> LspConfig {
        let mut config = LspConfig::new(root.to_path_buf());
        config.command = "serpiff-lsp-test-nonexistent-binary".to_string();
        config.initialize_timeout = Duration::from_millis(200);
        config.request_timeout = Duration::from_millis(200);
        config
    }

    /// Writes a tiny fake "gopls" (a Python script, executed via its
    /// shebang) that speaks just enough LSP framing to answer one
    /// `initialize` request correctly — after sleeping `delay_secs` first,
    /// to open a controllable race window — then, per `after`, either exits
    /// once the test sends one more message after the handshake's
    /// `initialized` (simulating a crash after startup, at a moment the
    /// test picks) or idles reading stdin until EOF (simulating a normal
    /// running server, so a concurrent `restart`/`stop` racing the reply
    /// has something to discard). Exiting on a cue rather than right after
    /// the reply matters: `spawn_and_initialize` writes `initialized` as
    /// soon as it has the reply, and on a loaded machine an already-exited
    /// process turns that write into EPIPE (Issue #541). Used instead of
    /// real gopls so these tests don't depend on gopls's actual startup
    /// timing, and instead of a static binary/`sh` script since
    /// [`LspConfig::command`] takes no arguments to pass a delay through.
    #[cfg(unix)]
    fn write_fake_gopls(
        dir: &std::path::Path,
        name: &str,
        delay_secs: f64,
        after: FakeGoplsAfterReply,
    ) -> std::path::PathBuf {
        let tail = match after {
            FakeGoplsAfterReply::ExitOnCue => {
                "\nread_message()  # initialized\nread_message()  # the test's cue (`exit`)\n"
            }
            FakeGoplsAfterReply::Idle => {
                "\nwhile True:\n    if not sys.stdin.buffer.read(1):\n        break\n"
            }
        };
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, time

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    length = int(headers[b"content-length"])
    return sys.stdin.buffer.read(length)

def write_message(body):
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

body = read_message()
msg = json.loads(body)
time.sleep({delay_secs})
response = json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}}).encode()
write_message(response){tail}
"#
        );
        let path = dir.join(name);
        std::fs::write(&path, script).expect("write fake gopls script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    #[derive(Clone, Copy)]
    enum FakeGoplsAfterReply {
        /// Exits after reading `initialized` and one more message.
        ExitOnCue,
        Idle,
    }

    #[tokio::test]
    async fn fresh_server_is_off_with_no_failure() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        assert_eq!(server.state(), LspState::Off);
        assert_eq!(server.failure(), None);
    }

    #[tokio::test]
    async fn restart_on_a_never_started_server_is_a_harmless_no_op() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        server.restart().await;
        assert_eq!(server.state(), LspState::Off);
    }

    #[tokio::test]
    async fn stop_on_a_never_started_server_is_a_harmless_no_op() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        server.stop().await;
        assert_eq!(server.state(), LspState::Off);
    }

    #[tokio::test]
    async fn a_missing_binary_fails_the_call_and_leaves_state_off_until_the_third_attempt() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        let pos = Position {
            line: 0,
            character: 0,
        };

        for attempt in 1..MAX_CONSECUTIVE_START_FAILURES {
            let err = server
                .hover(std::path::Path::new("a.go"), pos)
                .await
                .unwrap_err();
            assert!(
                matches!(err, Error::Unavailable(_)),
                "attempt {attempt}: {err:?}"
            );
            assert_eq!(
                server.state(),
                LspState::Off,
                "attempt {attempt} should not be Failed yet"
            );
        }

        // The MAX_CONSECUTIVE_START_FAILURES-th failure in a row moves to
        // Failed, and stays there.
        let err = server
            .hover(std::path::Path::new("a.go"), pos)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::Unavailable(_)));
        assert_eq!(server.state(), LspState::Failed);
        assert!(server.failure().is_some());

        // Further calls fail immediately without another spawn attempt
        // (nothing to directly observe about "no attempt", but the state
        // and reason must stay exactly as Failed left them).
        let reason_before = server.failure();
        let err = server
            .hover(std::path::Path::new("a.go"), pos)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::Unavailable(_)));
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(server.failure(), reason_before);
    }

    #[tokio::test]
    async fn reset_failed_clears_a_failed_state_without_touching_a_session() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        let pos = Position {
            line: 0,
            character: 0,
        };

        for _ in 0..MAX_CONSECUTIVE_START_FAILURES {
            let _ = server.hover(std::path::Path::new("a.go"), pos).await;
        }
        assert_eq!(server.state(), LspState::Failed);

        assert!(server.reset_failed());
        assert_eq!(server.state(), LspState::Off);
        assert_eq!(server.failure(), None);

        // The next call still fails (the binary is still missing) but must
        // start counting from zero again, not immediately re-fail as
        // Failed — same contract as `restart`'s own equivalent test.
        let err = server
            .hover(std::path::Path::new("a.go"), pos)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::Unavailable(_)));
        assert_eq!(server.state(), LspState::Off);
    }

    #[tokio::test]
    async fn fail_if_off_fails_an_off_server_and_restart_or_reset_failed_leave_it() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        let generation = server.generation();

        assert!(server.fail_if_off(generation, "gave up".to_string()));
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(server.failure().as_deref(), Some("gave up"));

        // A reader's Retry leaves `Failed`...
        assert!(server.reset_failed());
        assert_eq!(server.state(), LspState::Off);
        assert_eq!(server.failure(), None);

        // ...and so does a restart (which also bumps the generation).
        let generation = server.generation();
        assert!(server.fail_if_off(generation, "again".to_string()));
        server.restart().await;
        assert_eq!(server.state(), LspState::Off);
        assert_eq!(server.failure(), None);
        assert_ne!(server.generation(), generation);
    }

    #[tokio::test]
    async fn fail_if_off_does_nothing_unless_off_in_the_same_generation() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        let generation = server.generation();

        server.set_state(LspState::Starting, None);
        assert!(!server.fail_if_off(generation, "no".to_string()));
        assert_eq!(server.state(), LspState::Starting);

        server.set_state(LspState::Ready, None);
        assert!(!server.fail_if_off(generation, "no".to_string()));
        assert_eq!(server.state(), LspState::Ready);

        // Already failed for its own reason: that reason stays.
        server.set_state(LspState::Failed, Some("own".to_string()));
        assert!(!server.fail_if_off(generation, "no".to_string()));
        assert_eq!(server.failure().as_deref(), Some("own"));

        // `Off`, but a restart / stop came in since the generation was read.
        server.restart().await;
        assert_eq!(server.state(), LspState::Off);
        assert!(!server.fail_if_off(generation, "stale".to_string()));
        assert_eq!(server.state(), LspState::Off);
        assert!(server.fail_if_off(server.generation(), "fresh".to_string()));
    }

    #[tokio::test]
    async fn reset_failed_is_a_no_op_off_the_failed_state() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        assert_eq!(server.state(), LspState::Off);

        assert!(!server.reset_failed());
        assert_eq!(server.state(), LspState::Off);
    }

    #[tokio::test]
    async fn restart_clears_a_failed_state_so_the_next_call_tries_again() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        let pos = Position {
            line: 0,
            character: 0,
        };

        for _ in 0..MAX_CONSECUTIVE_START_FAILURES {
            let _ = server.hover(std::path::Path::new("a.go"), pos).await;
        }
        assert_eq!(server.state(), LspState::Failed);

        server.restart().await;
        assert_eq!(server.state(), LspState::Off);
        assert_eq!(server.failure(), None);

        // The very next call still fails (the binary is still missing) but
        // must start counting from zero again, not immediately re-fail as
        // Failed.
        let err = server
            .hover(std::path::Path::new("a.go"), pos)
            .await
            .unwrap_err();
        assert!(matches!(err, Error::Unavailable(_)));
        assert_eq!(server.state(), LspState::Off);
    }

    #[tokio::test]
    async fn concurrent_calls_against_a_missing_binary_all_observe_a_failure() {
        // Not a strong test of "only one spawn happens" (that needs a real
        // process to observe), but it does exercise many tasks calling
        // through `ensure_session` at once without deadlocking or panicking.
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = Arc::new(LspServer::new(config_with_missing_command(dir.path())));
        let pos = Position {
            line: 0,
            character: 0,
        };

        let mut handles = Vec::new();
        for _ in 0..8 {
            let server = server.clone();
            handles.push(tokio::spawn(async move {
                server.hover(std::path::Path::new("a.go"), pos).await
            }));
        }
        for handle in handles {
            assert!(handle.await.expect("task").is_err());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restart_during_a_successful_startup_discards_the_new_session_instead_of_installing_it()
    {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_fake_gopls(dir.path(), "fake-gopls.py", 0.3, FakeGoplsAfterReply::Idle);
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        let server = Arc::new(LspServer::new(config));
        let pos = Position {
            line: 0,
            character: 0,
        };

        let hover_task = {
            let server = server.clone();
            tokio::spawn(async move { server.hover(std::path::Path::new("a.go"), pos).await })
        };

        // Give the task time to spawn the fake server and send `initialize`
        // (well under its 0.3s reply delay), landing the restart while it's
        // still "thinking".
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(server.state(), LspState::Starting);

        server.restart().await;
        assert_eq!(server.state(), LspState::Off);

        // The in-flight startup finishes successfully shortly after (at the
        // ~0.3s mark), but must have been discarded rather than installed:
        // this is the bug the reviewer reproduced against real gopls (the
        // pre-restart session ending up as the live one).
        let hover_result = hover_task.await.expect("task");
        assert!(
            hover_result.is_err(),
            "a session superseded by restart() must not be installed"
        );
        assert_eq!(
            server.state(),
            LspState::Off,
            "must not flip back to Ready after being discarded"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_during_a_successful_startup_ends_with_no_session_and_state_off() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_fake_gopls(dir.path(), "fake-gopls.py", 0.3, FakeGoplsAfterReply::Idle);
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        let server = Arc::new(LspServer::new(config));
        let pos = Position {
            line: 0,
            character: 0,
        };

        let hover_task = {
            let server = server.clone();
            tokio::spawn(async move { server.hover(std::path::Path::new("a.go"), pos).await })
        };

        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(server.state(), LspState::Starting);

        server.stop().await;
        assert_eq!(server.state(), LspState::Off);

        let hover_result = hover_task.await.expect("task");
        assert!(
            hover_result.is_err(),
            "a session superseded by stop() must not be installed"
        );
        assert_eq!(server.state(), LspState::Off);
    }

    /// Builds an `LspConfig` for a fake "old tsc": exits immediately
    /// (nonzero) after printing TypeScript's own actual `--lsp` rejection
    /// message to stdout, WITHOUT ever reading stdin or speaking LSP framing
    /// — the exact shape of a pre-7 `tsc` given `--lsp --stdio` (review fix
    /// r1, 2026-09-26: reproduced against a real TypeScript 6.0.3
    /// `tsc --lsp --stdio`, which prints exactly this and exits 1).
    /// Deliberately cross-platform, unlike `write_fake_gopls` above (a
    /// Python-shebang script, `#[cfg(unix)]` only): a `.cmd`/`.bat` script
    /// can't be spawned directly on Windows (same reason
    /// `crates/lsp/src/resolve.rs` exists), so this shells out through
    /// `cmd.exe` itself (always on `PATH`, no script file to write) there,
    /// and a tiny `/bin/sh` script (its own shebang) on Unix — this is what
    /// let r1's regression actually be exercised on this repo's own (Windows)
    /// dev machine, not just desk-checked.
    fn fake_old_tsc_config(dir: &std::path::Path) -> LspConfig {
        let mut config = LspConfig::new(dir.to_path_buf());
        #[cfg(windows)]
        {
            config.command = "cmd".to_string();
            config.args = vec![
                "/c".to_string(),
                "echo error TS5023: Unknown compiler option '--lsp'. & exit 1".to_string(),
            ];
        }
        #[cfg(not(windows))]
        {
            let path = dir.join("fake-old-tsc.sh");
            std::fs::write(
                &path,
                "#!/bin/sh\necho \"error TS5023: Unknown compiler option '--lsp'.\"\nexit 1\n",
            )
            .expect("write fake old tsc script");
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&path, perms).unwrap();
            config.command = path.to_string_lossy().into_owned();
        }
        config.initialize_timeout = Duration::from_secs(5);
        config
    }

    /// docs/design.md §8, Issue #40 stage 3 (review fix r1): the "exited
    /// before responding to initialize" failure gets TypeScript's own
    /// upgrade hint appended when `resolve_npm_shim` is set (i.e. this IS
    /// the `typescript` language's own config) — exactly the shape a pre-7
    /// `tsc` fails in. Before r1, this never actually fired: `read_loop`
    /// noticing the child's stdout EOF reliably beat `child.wait()` in the
    /// old `tokio::select! { biased; ... }` race, so `client.request`'s own
    /// generic "connection closed" error always won instead.
    #[tokio::test]
    async fn an_old_tsc_exiting_immediately_gets_a_typescript_upgrade_hint() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let mut config = fake_old_tsc_config(dir.path());
        config.resolve_npm_shim = true;
        let server = LspServer::new(config);
        let pos = Position {
            line: 0,
            character: 0,
        };

        let err = server
            .hover(std::path::Path::new("a.ts"), pos)
            .await
            .unwrap_err();
        let Error::Unavailable(reason) = err else {
            panic!("expected Unavailable, got {err:?}");
        };
        assert!(reason.contains("exited before responding"), "{reason}");
        assert!(reason.contains("TypeScript 7 or newer"), "{reason}");
    }

    /// The SAME failure shape, but for a language whose config doesn't set
    /// `resolve_npm_shim` (Go's, in practice) — must NOT get the TypeScript
    /// hint, which would be actively misleading for a language that has
    /// nothing to do with `tsc` (docs/design.md §8, r7's own reasoning,
    /// reused here).
    #[tokio::test]
    async fn the_same_failure_has_no_typescript_hint_when_resolve_npm_shim_is_unset() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let config = fake_old_tsc_config(dir.path()); // `resolve_npm_shim` defaults to `false`.
        let server = LspServer::new(config);
        let pos = Position {
            line: 0,
            character: 0,
        };

        let err = server
            .hover(std::path::Path::new("a.go"), pos)
            .await
            .unwrap_err();
        let Error::Unavailable(reason) = err else {
            panic!("expected Unavailable, got {err:?}");
        };
        assert!(reason.contains("exited before responding"), "{reason}");
        assert!(!reason.contains("TypeScript"), "{reason}");
    }

    /// A fake server that writes 30 stderr lines (`line 1` to `line 28`, then
    /// the "expired" sentence and `The IDE will now close.`) and exits with
    /// status 7 without answering `initialize`: the shape of an expired
    /// kotlin-lsp.
    #[cfg(unix)]
    fn fake_expiring_server_config(dir: &std::path::Path) -> LspConfig {
        use std::os::unix::fs::PermissionsExt;
        let mut config = LspConfig::new(dir.to_path_buf());
        let path = dir.join("fake-expired.sh");
        std::fs::write(
            &path,
            "#!/bin/sh\nfor i in $(seq 1 28); do echo \"line $i\" >&2; done\n\
             echo 'This build of kotlin-server has expired.' >&2\n\
             echo 'The IDE will now close.' >&2\nexit 7\n",
        )
        .expect("write fake expired server");
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        config.command = path.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config
    }

    /// docs/design.md §8 "Kotlin" → "期限切れの知らせ" (Issue #1639): a
    /// classifier that names a reason fails the entry at once (one attempt,
    /// not three), and gets the last 20 stderr lines and the spawned path.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_exit_classifier_reason_fails_the_entry_after_one_attempt() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let mut config = fake_expiring_server_config(dir.path());
        let seen: Arc<Mutex<Option<ExitInfo>>> = Arc::new(Mutex::new(None));
        let seen_in = Arc::clone(&seen);
        config.exit_classifier = Some(Arc::new(move |info| {
            *seen_in.lock().unwrap() = Some(info.clone());
            info.stderr_tail
                .iter()
                .any(|l| l.contains("has expired"))
                .then(|| "it has expired".to_string())
        }));
        let expected_command = PathBuf::from(&config.command);
        let server = LspServer::new(config);
        let pos = Position {
            line: 0,
            character: 0,
        };

        let err = server
            .hover(std::path::Path::new("a.kt"), pos)
            .await
            .unwrap_err();
        assert!(
            matches!(&err, Error::Unavailable(r) if r == "it has expired"),
            "{err:?}"
        );
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(server.failure().as_deref(), Some("it has expired"));

        let info = seen.lock().unwrap().clone().expect("classifier was called");
        assert_eq!(info.command, expected_command);
        assert_eq!(info.stderr_tail.len(), 20);
        assert_eq!(info.stderr_tail[0], "line 11");
        assert_eq!(
            info.stderr_tail[18],
            "This build of kotlin-server has expired."
        );
        assert_eq!(info.stderr_tail[19], "The IDE will now close.");
    }

    /// A classifier that says `None` changes nothing: the first failure is
    /// `Off`, and only the third in a row is `Failed`.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_exit_classifier_saying_none_keeps_the_ordinary_failure_count() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let mut config = fake_expiring_server_config(dir.path());
        config.exit_classifier = Some(Arc::new(|_| None));
        let server = LspServer::new(config);
        let pos = Position {
            line: 0,
            character: 0,
        };

        let err = server
            .hover(std::path::Path::new("a.kt"), pos)
            .await
            .unwrap_err();
        let Error::Unavailable(reason) = err else {
            panic!("expected Unavailable");
        };
        assert!(reason.contains("exited before responding"), "{reason}");
        assert_eq!(server.state(), LspState::Off);
        for _ in 1..MAX_CONSECUTIVE_START_FAILURES {
            let _ = server.hover(std::path::Path::new("a.kt"), pos).await;
        }
        assert_eq!(server.state(), LspState::Failed);
    }

    #[test]
    fn spawned_path_looks_a_bare_name_up_and_keeps_anything_else() {
        let found = |_: &str| Some(PathBuf::from("/opt/bin/kotlin-lsp"));
        assert_eq!(
            spawned_path(Path::new("kotlin-lsp"), found),
            PathBuf::from("/opt/bin/kotlin-lsp")
        );
        assert_eq!(
            spawned_path(Path::new("kotlin-lsp"), |_| None),
            PathBuf::from("kotlin-lsp")
        );
        assert_eq!(
            spawned_path(Path::new("/x/kotlin-lsp"), found),
            PathBuf::from("/x/kotlin-lsp")
        );
    }

    /// After a classified `Failed`, `reset_failed()` and `restart()` each
    /// let the next request start the server again, and the classifier is
    /// asked again (it is not remembered).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_classified_failure_is_classified_again_after_a_reset_or_restart() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let mut config = fake_expiring_server_config(dir.path());
        let calls = Arc::new(AtomicU32::new(0));
        let calls_in = Arc::clone(&calls);
        config.exit_classifier = Some(Arc::new(move |_| {
            calls_in.fetch_add(1, Ordering::SeqCst);
            Some("expired".to_string())
        }));
        let server = LspServer::new(config);
        let pos = Position {
            line: 0,
            character: 0,
        };
        let path = std::path::Path::new("a.kt");

        let _ = server.hover(path, pos).await;
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        assert!(server.reset_failed());
        let _ = server.hover(path, pos).await;
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        server.restart().await;
        let _ = server.hover(path, pos).await;
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn stderr_tail_keeps_the_last_20_lines_and_cuts_long_ones_at_a_char_boundary() {
        let tail = StderrTail::new();
        for i in 0..25 {
            tail.push(&format!("l{i}"));
        }
        let lines = tail.lines();
        assert_eq!(lines.len(), 20);
        assert_eq!(lines[0], "l5");
        assert_eq!(lines[19], "l24");

        // 3-byte characters: 500 is not a multiple of 3, so the cut backs up.
        let long = "あ".repeat(300);
        tail.push(&long);
        let last = tail.lines().pop().unwrap();
        assert_eq!(last.len(), 498);
        assert!(long.starts_with(&last));
        assert_eq!(truncate_utf8("short", 500), "short");
        assert_eq!(truncate_utf8(&"a".repeat(600), 500).len(), 500);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_closed_connection_is_treated_as_no_session_and_gets_respawned() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_fake_gopls(
            dir.path(),
            "fake-gopls.py",
            0.0,
            FakeGoplsAfterReply::ExitOnCue,
        );
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        let server = LspServer::new(config);

        let first = server.ensure_session().await.expect("first ensure_session");
        assert_eq!(server.state(), LspState::Ready);

        // Tell the fake gopls to exit now (it waits for this cue rather than
        // exiting right after `initialize`, which could break the
        // `initialized` write on a loaded machine), then wait for our read
        // loop to notice the resulting EOF.
        first
            .client
            .notify("exit", json!({}))
            .await
            .expect("send the exit cue");
        for _ in 0..1000 {
            if first.client.is_closed() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            first.client.is_closed(),
            "fake gopls should have exited and closed its pipes by now"
        );

        // `state()` must not keep reporting Ready for a session that's
        // already gone — this is the other half of what the reviewer
        // reproduced against real gopls (a crashed process only noticed on
        // the next request).
        assert_eq!(server.state(), LspState::Off);

        // ensure_session must treat it as "no session" and spawn a fresh
        // one, not hand back the dead one.
        let second = server
            .ensure_session()
            .await
            .expect("second ensure_session");
        assert!(
            !Arc::ptr_eq(&first, &second),
            "should have respawned instead of reusing the closed session"
        );
        assert_eq!(server.state(), LspState::Ready);
    }

    /// Like `write_fake_gopls`, but keeps reading messages in a loop
    /// (rather than stopping after the first) and appends each one's
    /// `method` (or `"<response>"` for one that has none) to `log_path`,
    /// one per line — used by `ensure_started`'s own test to prove it
    /// sends nothing beyond the ordinary `initialize`/`initialized`
    /// handshake (Issue #164 review, "a1" follow-up): a stray extra
    /// request (the old placeholder-hover nudge this replaced) would show
    /// up as a third logged line.
    #[cfg(unix)]
    fn write_logging_fake_gopls(
        dir: &std::path::Path,
        name: &str,
        log_path: &std::path::Path,
    ) -> std::path::PathBuf {
        let log_path_str = log_path.display().to_string();
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json

LOG_PATH = "{log_path_str}"

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    length = int(headers[b"content-length"])
    return sys.stdin.buffer.read(length)

def write_message(body):
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

log = open(LOG_PATH, "a")
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    log.write(msg.get("method", "<response>") + "\n")
    log.flush()
    if msg.get("method") == "initialize":
        response = json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}}).encode()
        write_message(response)
"#
        );
        let path = dir.join(name);
        std::fs::write(&path, script).expect("write logging fake gopls script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ensure_started_completes_the_handshake_and_sends_nothing_else() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_logging_fake_gopls(dir.path(), "logging-fake-gopls.py", &log_path);
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        let server = LspServer::new(config);

        server.ensure_started().await.expect("ensure_started");
        assert_eq!(server.state(), LspState::Ready);

        // The `initialized` notification is sent fire-and-forget right
        // after `initialize`'s response lands — give it a moment to reach
        // the fake server's own log before asserting on it.
        let mut log = String::new();
        for _ in 0..200 {
            log = std::fs::read_to_string(&log_path).unwrap_or_default();
            if log.lines().count() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            log.lines().collect::<Vec<_>>(),
            vec!["initialize", "initialized"],
            "ensure_started must send nothing beyond the initialize handshake"
        );

        // A second call, once already `Ready`, must not repeat the
        // handshake either.
        server
            .ensure_started()
            .await
            .expect("second ensure_started");
        tokio::time::sleep(Duration::from_millis(50)).await;
        let log = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert_eq!(
            log.lines().collect::<Vec<_>>(),
            vec!["initialize", "initialized"]
        );
    }

    // -- Roslyn project/open and readiness (Issue #335) --------------------

    /// A fake `roslyn-language-server`: logs each message's full JSON, and
    /// after `solution/open` / `project/open` mimics the real order
    /// (docs/design.md §8 "C#"): the first load's `Completed (re)load` log,
    /// with `restore` the `Running dotnet restore on` log, then
    /// `workspace/projectInitializationComplete`, and with `restore` the
    /// reload's own `Completed (re)load` log half a second later.
    #[cfg(unix)]
    fn write_fake_roslyn(
        dir: &std::path::Path,
        name: &str,
        log_path: &std::path::Path,
        restore: bool,
    ) -> std::path::PathBuf {
        let log_path_str = log_path.display().to_string();
        let restore_py = if restore { "True" } else { "False" };
        let script = format!(
            r#"#!/usr/bin/env python3
import os, sys, json, threading, time

LOG_PATH = "{log_path_str}"
RESTORE = {restore_py}
# A project to report as failed to load (`type: 1` log), if set.
FAIL = os.environ.get("FAKE_ROSLYN_FAIL")

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

write_lock = threading.Lock()

def write_message(msg):
    body = json.dumps(msg).encode()
    with write_lock:
        sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
        sys.stdout.buffer.flush()

def log_message(text, kind=3):
    write_message({{"jsonrpc": "2.0", "method": "window/logMessage", "params": {{"type": kind, "message": text}}}})

def load():
    time.sleep(0.05)
    if FAIL:
        log_message("[project/open] [LanguageServerProjectSystem] Error while loading " + FAIL + ": Project does not contain 'Compile' target.\nsecond line", 1)
    if RESTORE:
        log_message("[project/open] Restoring App.csproj: Running dotnet restore on /x/App.csproj")
    log_message("[project/open] Completed (re)load of all projects in 00:00:00.9")
    write_message({{"jsonrpc": "2.0", "method": "workspace/projectInitializationComplete"}})
    if RESTORE:
        time.sleep(0.5)
        log_message("[project/open] Completed (re)load of all projects in 00:00:00.3")

log = open(LOG_PATH, "a")
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    log.write(json.dumps(msg) + "\n")
    log.flush()
    method = msg.get("method")
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method in ("solution/open", "project/open"):
        threading.Thread(target=load, daemon=True).start()
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#
        );
        let path = dir.join(name);
        std::fs::write(&path, script).expect("write fake roslyn script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    fn roslyn_config(
        dir: &std::path::Path,
        script: &std::path::Path,
        open: Option<crate::types::ProjectOpen>,
    ) -> LspConfig {
        let mut config = LspConfig::new(dir.to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::RoslynProjectInitialization);
        config.open_documents_language_id = Some("csharp".to_string());
        config.project_open_resolver = Some(Arc::new(move || open.clone().into()));
        config
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_solution_open_is_sent_after_initialized_and_ready_comes_with_the_signal() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn(dir.path(), "fake-roslyn.py", &log_path, false);
        let solution = dir.path().join("App.slnx");
        std::fs::write(&solution, "").unwrap();
        let canonical = solution.canonicalize().unwrap();
        let server = LspServer::new(roslyn_config(
            dir.path(),
            &script,
            Some(crate::types::ProjectOpen::Solution(solution)),
        ));

        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;

        let messages = read_logged_messages(&log_path);
        let methods: Vec<&str> = messages
            .iter()
            .filter_map(|m| m.get("method").and_then(Value::as_str))
            .collect();
        assert_eq!(methods, vec!["initialize", "initialized", "solution/open"]);
        let expected = convert::path_to_file_uri(&canonical).unwrap().to_string();
        assert_eq!(messages[2]["params"], json!({"solution": expected}));
        // No `workspaceFolders`: only `rootUri`.
        assert!(messages[0]["params"].get("workspaceFolders").is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_load_failure_log_becomes_a_warning_once_ready() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn(dir.path(), "fake-roslyn.py", &log_path, false);
        let project = dir.path().join("Semi/Semi.csproj");
        std::fs::create_dir_all(project.parent().unwrap()).unwrap();
        std::fs::write(&project, "").unwrap();
        let mut config = roslyn_config(
            dir.path(),
            &script,
            Some(crate::types::ProjectOpen::Projects(vec![project.clone()])),
        );
        config.extra_env = vec![(
            "FAKE_ROSLYN_FAIL".to_string(),
            project
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        )];
        let server = LspServer::new(config);

        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;

        assert_eq!(
            server.warning(),
            Some(LspWarning {
                kind: LspWarningKind::ImportFailed,
                reason: Some(
                    "Couldn't load Semi/Semi.csproj: Project does not contain 'Compile' target."
                        .to_string()
                ),
                java_version: None,
            })
        );
        // A restart clears it until the next load reports again.
        server.begin_starting();
        assert_eq!(server.warning(), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_project_open_lists_every_project() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn(dir.path(), "fake-roslyn.py", &log_path, false);
        let a = dir.path().join("A.csproj");
        let b = dir.path().join("B.csproj");
        std::fs::write(&a, "").unwrap();
        std::fs::write(&b, "").unwrap();
        let server = LspServer::new(roslyn_config(
            dir.path(),
            &script,
            Some(crate::types::ProjectOpen::Projects(vec![
                a.clone(),
                b.clone(),
            ])),
        ));

        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;

        let messages = read_logged_messages(&log_path);
        let open = messages
            .iter()
            .find(|m| m["method"] == "project/open")
            .expect("project/open was sent");
        let uris: Vec<String> = [a, b]
            .iter()
            .map(|p| {
                convert::path_to_file_uri(&p.canonicalize().unwrap())
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(open["params"], json!({"projects": uris}));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_with_nothing_to_open_is_ready_at_once_and_sends_no_open() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn(dir.path(), "fake-roslyn.py", &log_path, false);
        for open in [None, Some(crate::types::ProjectOpen::Projects(Vec::new()))] {
            let _ = std::fs::remove_file(&log_path);
            let server = LspServer::new(roslyn_config(dir.path(), &script, open));
            server.ensure_started().await.expect("ensure_started");
            assert_eq!(server.state(), LspState::Ready);
            tokio::time::sleep(Duration::from_millis(100)).await;
            let methods: Vec<String> = read_logged_messages(&log_path)
                .iter()
                .filter_map(|m| m.get("method").and_then(Value::as_str).map(str::to_string))
                .collect();
            assert_eq!(methods, vec!["initialize", "initialized"]);
            server.stop().await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_after_a_restore_waits_for_the_reload_before_ready() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn(dir.path(), "fake-roslyn.py", &log_path, true);
        let project = dir.path().join("A.csproj");
        std::fs::write(&project, "").unwrap();
        let server = LspServer::new(roslyn_config(
            dir.path(),
            &script,
            Some(crate::types::ProjectOpen::Projects(vec![project])),
        ));

        server.ensure_started().await.expect("ensure_started");
        // The signal is out at ~50ms, the reload's own log at ~550ms.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            server.state(),
            LspState::Starting,
            "the signal alone is not enough after a restore"
        );
        wait_for_state(&server, LspState::Ready).await;
    }

    // -- clangd background index readiness, launch check, definition hop (Issue #334) --

    fn clangd_progress(token: &str, kind: &str) -> Value {
        json!({"token": token, "value": {"kind": kind}})
    }

    #[test]
    fn apply_clangd_notification_begin_starts_the_wait_and_end_is_ready() {
        let state = fresh_state_inner(LspState::Starting);
        let index = CLANGD_INDEX_PROGRESS_TOKEN;
        // A progress for another token (clangd reports file parsing under
        // its own) means nothing.
        assert!(!apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress("ASTWorker", "begin")
        ));
        assert!(!state.lock().unwrap().notification_received);
        // Not a progress notification.
        assert!(!apply_clangd_notification(
            &state,
            "window/logMessage",
            &clangd_progress(index, "begin")
        ));

        assert!(apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress(index, "begin")
        ));
        {
            let inner = state.lock().unwrap();
            assert!(inner.notification_received && inner.clangd_indexing);
            assert_eq!(inner.state, LspState::Starting);
        }
        // A second begin does not start a second guard; reports change nothing.
        assert!(!apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress(index, "begin")
        ));
        assert!(!apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress(index, "report")
        ));
        assert_eq!(state.lock().unwrap().state, LspState::Starting);

        assert!(!apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress(index, "end")
        ));
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Ready);
        assert!(!inner.clangd_indexing);
    }

    #[test]
    fn apply_clangd_notification_a_later_index_run_does_not_unready_an_entry() {
        let state = fresh_state_inner(LspState::Ready);
        assert!(!apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress(CLANGD_INDEX_PROGRESS_TOKEN, "begin")
        ));
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_clangd_notification_is_sticky_once_failed() {
        let state = fresh_state_inner(LspState::Failed);
        assert!(!apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress(CLANGD_INDEX_PROGRESS_TOKEN, "begin")
        ));
        assert!(!apply_clangd_notification(
            &state,
            "$/progress",
            &clangd_progress(CLANGD_INDEX_PROGRESS_TOKEN, "end")
        ));
        assert_eq!(state.lock().unwrap().state, LspState::Failed);
    }

    #[tokio::test]
    async fn the_clangd_index_guard_promotes_only_a_waiting_entry_of_its_own_attempt() {
        const GUARD: Duration = Duration::from_millis(50);
        let waiting = |attempt: u64| {
            let state = Arc::new(roslyn_state(LspState::Starting, attempt));
            state.lock().unwrap().clangd_indexing = true;
            state
        };
        let generation = Arc::new(AtomicU64::new(0));

        let state = waiting(2);
        spawn_clangd_index_guard(Arc::clone(&state), Arc::clone(&generation), 0, 2, GUARD);
        // Another attempt's guard, a stale generation, and an entry that is
        // not waiting (the `end` arrived) are all left alone.
        let other_attempt = waiting(3);
        spawn_clangd_index_guard(
            Arc::clone(&other_attempt),
            Arc::clone(&generation),
            0,
            2,
            GUARD,
        );
        let stale = waiting(2);
        spawn_clangd_index_guard(Arc::clone(&stale), Arc::clone(&generation), 7, 2, GUARD);
        let finished = waiting(2);
        finished.lock().unwrap().clangd_indexing = false;
        spawn_clangd_index_guard(Arc::clone(&finished), Arc::clone(&generation), 0, 2, GUARD);

        tokio::time::sleep(GUARD * 4).await;
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
        assert_eq!(other_attempt.lock().unwrap().state, LspState::Starting);
        assert_eq!(stale.lock().unwrap().state, LspState::Starting);
        assert_eq!(finished.lock().unwrap().state, LspState::Starting);
    }

    /// A fake clangd: logs every message's full JSON, and after the first
    /// `didOpen` (like the real one, it sends nothing before) asks for a
    /// progress token (`window/workDoneProgress/create`) and reports the
    /// background index — a `begin`, then an `end` 0.3 seconds later.
    /// Answers `callHierarchy` the way clangd does: the outgoing calls of a
    /// DECLARATION (`decl.h`) have no call sites, those of the definition
    /// (`def.cpp`) have; `definition` at the declaration answers the
    /// definition.
    #[cfg(unix)]
    fn write_fake_clangd(
        dir: &std::path::Path,
        log_path: &std::path::Path,
        report_progress: bool,
    ) -> std::path::PathBuf {
        let log_path_str = log_path.display().to_string();
        let report = if report_progress { "True" } else { "False" };
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, threading, time

LOG_PATH = "{log_path_str}"
REPORT = {report}
# Like clangd 20: the outgoing calls of the declaration come with call sites (positions
# in the definition's file) when this file exists.
DECL_SITES = __import__("os").path.exists(LOG_PATH + ".declsites")

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

write_lock = threading.Lock()

def write_message(msg):
    body = json.dumps(msg).encode()
    with write_lock:
        sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
        sys.stdout.buffer.flush()

def rng(line, c0, c1):
    return {{"start": {{"line": line, "character": c0}}, "end": {{"line": line, "character": c1}}}}

def item(name, uri, line, end_line):
    r = rng(line, 0, 30)
    r["end"]["line"] = max(line, end_line)
    return {{"name": name, "kind": 12, "uri": uri, "range": r, "selectionRange": rng(line, 4, 4 + len(name))}}

def index():
    time.sleep(0.05)
    write_message({{"jsonrpc": "2.0", "id": 900, "method": "window/workDoneProgress/create", "params": {{"token": "backgroundIndexProgress"}}}})
    write_message({{"jsonrpc": "2.0", "method": "$/progress", "params": {{"token": "backgroundIndexProgress", "value": {{"kind": "begin", "title": "indexing", "percentage": 0}}}}}})
    time.sleep(0.3)
    write_message({{"jsonrpc": "2.0", "method": "$/progress", "params": {{"token": "backgroundIndexProgress", "value": {{"kind": "end"}}}}}})

log = open(LOG_PATH, "a")
started = False
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    log.write(json.dumps(msg) + "\n")
    log.flush()
    method = msg.get("method")
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "textDocument/didOpen" and REPORT and not started:
        started = True
        threading.Thread(target=index, daemon=True).start()
    elif method == "textDocument/definition":
        uri = msg["params"]["textDocument"]["uri"]
        if uri.endswith("decl.h"):
            result = [{{"uri": uri.replace("decl.h", "def.cpp"), "range": rng(3, 4, 7)}}]
        else:
            result = [{{"uri": uri, "range": rng(3, 4, 7)}}]
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": result}})
    elif method == "textDocument/prepareCallHierarchy":
        uri = msg["params"]["textDocument"]["uri"]
        line = msg["params"]["position"]["line"]
        name = "f"
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": [item(name, uri, 1 if uri.endswith("decl.h") else 3, 1 if uri.endswith("decl.h") else 6)]}})
    elif method == "callHierarchy/outgoingCalls":
        uri = msg["params"]["item"]["uri"]
        callee = item("g", uri.rsplit("/", 1)[0] + "/other.h", 8, 0)
        sites = [] if uri.endswith("decl.h") and not DECL_SITES else [rng(4, 8, 9)]
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": [{{"to": callee, "fromRanges": sites}}]}})
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#
        );
        let path = dir.join("fake-clangd.py");
        std::fs::write(&path, script).expect("write fake clangd script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    fn clangd_config(dir: &std::path::Path, script: &std::path::Path) -> LspConfig {
        let mut config = LspConfig::new(dir.to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::ClangdBackgroundIndex);
        config.open_documents_language_id = Some("cpp".to_string());
        config
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn clangd_advertises_work_done_progress_and_is_ready_at_the_end_of_the_index() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, true);
        let root = dir.path().canonicalize().unwrap();
        let first = root.join("first.cpp");
        std::fs::write(&first, "int main() {}\n").unwrap();
        let mut config = clangd_config(dir.path(), &script);
        let kickoff = first.clone();
        config.prelaunch_check = Some(Arc::new(move || Ok(Some(kickoff.clone()))));
        let server = LspServer::new(config);

        server.ensure_started().await.expect("ensure_started");
        // Not ready while the index runs (the `end` is 0.3 seconds away).
        assert_eq!(server.state(), LspState::Starting);
        wait_for_state(&server, LspState::Ready).await;

        let messages = read_logged_messages(&log_path);
        assert_eq!(
            messages[0]["params"]["capabilities"]["window"],
            json!({"workDoneProgress": true})
        );
        // The index starts only after a file is open, so the first file the
        // prelaunch check named was opened right after `initialized` -- no
        // request was needed to get the index going.
        let methods: Vec<&str> = messages
            .iter()
            .filter_map(|m| m.get("method").and_then(Value::as_str))
            .collect();
        assert_eq!(
            methods[..3],
            ["initialize", "initialized", "textDocument/didOpen"]
        );
        let uri = convert::path_to_file_uri(&first).unwrap().to_string();
        assert_eq!(messages[2]["params"]["textDocument"]["uri"], json!(uri));
        assert_eq!(messages[2]["params"]["textDocument"]["languageId"], "cpp");
        // The server's `window/workDoneProgress/create` request was answered.
        let answer = messages
            .iter()
            .find(|m| m.get("id") == Some(&json!(900)))
            .expect("the create request was answered");
        assert!(answer["result"].is_null());
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn all_but_kotlin_and_roslyn_advertise_work_done_progress() {
        for (signal, advertised) in [
            (None, true),
            (Some(ReadinessSignal::RustServerStatus), true),
            (Some(ReadinessSignal::JdtlsLanguageStatus), true),
            (Some(ReadinessSignal::ClangdBackgroundIndex), true),
            (Some(ReadinessSignal::IntellijWorkspaceImport), false),
            (Some(ReadinessSignal::RoslynProjectInitialization), false),
        ] {
            let dir = tempfile::TempDir::new().expect("tempdir");
            let log_path = dir.path().join("messages.log");
            let script = write_fake_clangd(dir.path(), &log_path, false);
            let mut config = clangd_config(dir.path(), &script);
            config.readiness_signal = signal;
            let server = LspServer::new(config);
            server.ensure_started().await.expect("ensure_started");
            let messages = read_logged_messages(&log_path);
            let expected = advertised.then(|| json!({"workDoneProgress": true}));
            assert_eq!(
                messages[0]["params"]["capabilities"].get("window"),
                expected.as_ref(),
                "{signal:?}"
            );
            server.stop().await;
        }
    }

    /// A fake server the test drives. Before answering `initialize` it begins
    /// the work `Setting up workspace`. `test/send` writes the notifications in
    /// `params.send` and then answers, so they are handled by the time the
    /// request returns; `test/exit` ends the process.
    #[cfg(unix)]
    fn progress_fake_config(dir: &std::path::Path) -> LspConfig {
        let script = r#"#!/usr/bin/env python3
import sys, json

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(msg):
    body = json.dumps(msg).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        write_message({"jsonrpc": "2.0", "method": "$/progress", "params": {"token": "setup", "value": {"kind": "begin", "title": "Setting up workspace", "message": "Loading packages..."}}})
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
    elif method == "test/send":
        for params in msg["params"]["send"]:
            write_message({"jsonrpc": "2.0", "method": "$/progress", "params": params})
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "test/exit":
        break
    elif method == "shutdown":
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#;
        let path = dir.join("fake-progress.py");
        std::fs::write(&path, script).expect("write fake progress script");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut config = LspConfig::new(dir.to_path_buf());
        config.command = path.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config
    }

    #[cfg(unix)]
    async fn send_progress(server: &LspServer, send: Value) {
        let session = server.session.lock().unwrap().clone().expect("a session");
        session
            .client
            .request("test/send", json!({"send": send}))
            .await
            .expect("test/send");
    }

    fn begin_progress(token: &str, title: &str) -> Value {
        json!({"token": token, "value": {"kind": "begin", "title": title}})
    }

    #[cfg(unix)]
    fn end_progress(token: &str) -> Value {
        json!({"token": token, "value": {"kind": "end"}})
    }

    #[cfg(unix)]
    fn title_of(progress: Option<LspProgress>) -> Option<String> {
        progress.map(|p| p.title)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_server_without_a_readiness_signal_reports_its_progress_while_ready() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(progress_fake_config(dir.path()));
        assert_eq!(server.progress(), None);
        server.ensure_started().await.expect("ensure_started");
        assert_eq!(server.state(), LspState::Ready);
        // Begun before `initialize` was answered.
        assert_eq!(
            title_of(server.progress()).as_deref(),
            Some("Setting up workspace")
        );
        send_progress(
            &server,
            json!([
                begin_progress("index", "Indexing"),
                {"token": "setup", "value": {"kind": "report", "message": "1/4: /abs/a", "percentage": 25}},
            ]),
        )
        .await;
        assert_eq!(
            server.progress(),
            Some(LspProgress {
                title: "Setting up workspace".to_string(),
                done: Some(1),
                total: Some(4),
                percentage: Some(25),
            })
        );
        send_progress(&server, json!([end_progress("setup")])).await;
        assert_eq!(title_of(server.progress()).as_deref(), Some("Indexing"));
        send_progress(&server, json!([end_progress("index")])).await;
        assert_eq!(server.progress(), None);
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn progress_from_an_overtaken_process_is_ignored_and_none_is_left_behind() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(progress_fake_config(dir.path()));
        server.ensure_started().await.expect("ensure_started");
        // A newer attempt (a silent respawn keeps the generation) starts empty
        // and takes nothing from the old process.
        server.begin_starting();
        assert_eq!(server.progress(), None);
        send_progress(&server, json!([begin_progress("a", "old attempt")])).await;
        assert_eq!(server.progress(), None);
        server.stop().await;

        server.ensure_started().await.expect("ensure_started");
        // A newer generation alone: the old process's notifications are dropped.
        server.generation.fetch_add(1, Ordering::SeqCst);
        send_progress(&server, json!([end_progress("setup")])).await;
        assert_eq!(
            title_of(server.progress()).as_deref(),
            Some("Setting up workspace")
        );
        server.restart().await;
        assert_eq!(server.progress(), None);

        // A process that dies takes its works with it, and the next one has
        // only its own.
        server.ensure_started().await.expect("ensure_started");
        send_progress(
            &server,
            json!([
                end_progress("setup"),
                begin_progress("a", "of the dead one")
            ]),
        )
        .await;
        let session = server.session.lock().unwrap().clone().expect("a session");
        let _ = session.client.request("test/exit", json!({})).await;
        wait_for_state(&server, LspState::Off).await;
        assert_eq!(server.progress(), None);
        server.ensure_started().await.expect("ensure_started");
        assert_eq!(
            title_of(server.progress()).as_deref(),
            Some("Setting up workspace")
        );
        server.stop().await;
        assert_eq!(server.progress(), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kotlin_and_roslyn_progress_is_not_kept() {
        for signal in [
            ReadinessSignal::IntellijWorkspaceImport,
            ReadinessSignal::RoslynProjectInitialization,
        ] {
            let dir = tempfile::TempDir::new().expect("tempdir");
            let mut config = progress_fake_config(dir.path());
            config.readiness_signal = Some(signal);
            let server = LspServer::new(config);
            server.ensure_started().await.expect("ensure_started");
            send_progress(&server, json!([begin_progress("a", "Restore")])).await;
            assert_eq!(server.state.lock().unwrap().works.oldest(), None);
            assert_eq!(server.progress(), None, "{signal:?}");
            server.stop().await;
        }
    }

    #[test]
    fn progress_is_visible_by_state_and_by_how_the_server_gets_ready() {
        let plain = LspConfig::new(std::env::temp_dir());
        let mut signal = plain.clone();
        signal.readiness_signal = Some(ReadinessSignal::RustServerStatus);
        let mut request = plain.clone();
        request.readiness_request = Some(ReadinessRequest {
            method: "workspace/synchronize".to_string(),
            params: json!({"index": true}),
            timeout: Duration::from_secs(1),
        });
        for (config, while_ready) in [(plain, true), (signal, false), (request, false)] {
            let server = LspServer::new(config);
            server.begin_starting();
            server
                .state
                .lock()
                .unwrap()
                .works
                .apply(&begin_progress("a", "Indexing"));
            assert!(server.progress().is_some());
            server.set_state(LspState::Ready, None);
            assert_eq!(server.progress().is_some(), while_ready);
            server.set_state(LspState::Off, None);
            assert_eq!(server.progress(), None);
            server.set_state(LspState::Failed, Some("broken".to_string()));
            assert_eq!(server.progress(), None);
            server.begin_starting();
            assert_eq!(server.progress(), None, "a new attempt starts empty");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jdtls_advertises_work_done_progress() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, false);
        let mut config = clangd_config(dir.path(), &script);
        config.readiness_signal = Some(ReadinessSignal::JdtlsLanguageStatus);
        let server = LspServer::new(config);
        server.ensure_started().await.expect("ensure_started");
        let messages = read_logged_messages(&log_path);
        assert_eq!(
            messages[0]["params"]["capabilities"]["window"],
            json!({"workDoneProgress": true})
        );
        server.stop().await;
    }

    /// A fake jdtls: logs every message's full JSON, and after `initialized`
    /// sends `language/status` `ServiceReady`. With `search`, it then asks for a
    /// progress token and reports a `Searching...` -- a `begin`, then an `end`
    /// once the test creates the `go` file in `dir` (so the `end` is never
    /// a race against a clock). If `dir` holds a `warn` file, it first sends
    /// `language/eventNotification` `eventType: 300` and `ProjectStatus:
    /// WARNING` (a failed import), before `ServiceReady`.
    #[cfg(unix)]
    fn write_fake_jdtls(
        dir: &std::path::Path,
        log_path: &std::path::Path,
        search: bool,
    ) -> std::path::PathBuf {
        let log_path_str = log_path.display().to_string();
        let search = if search { "True" } else { "False" };
        let go_path_str = dir.join("go").display().to_string();
        let warn_path_str = dir.join("warn").display().to_string();
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, os, json, threading, time

LOG_PATH = "{log_path_str}"
GO_PATH = "{go_path_str}"
WARN_PATH = "{warn_path_str}"
SEARCH = {search}

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

write_lock = threading.Lock()

def write_messages(msgs):
    data = b""
    for msg in msgs:
        body = json.dumps(msg).encode()
        data += ("Content-Length: %d\r\n\r\n" % len(body)).encode() + body
    with write_lock:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()

def write_message(msg):
    write_messages([msg])

def serve():
    time.sleep(0.05)
    # One write for all the frames: no gap for the 2-second wait to race.
    msgs = []
    if os.path.exists(WARN_PATH):
        # A failed import, as jdtls reports it: the event, then WARNING.
        msgs.append({{"jsonrpc": "2.0", "method": "language/eventNotification", "params": {{"eventType": 300, "data": {{"message": "Can't use Java 27 and Gradle 8.5 to import Gradle project x.", "highestJavaVersion": "21"}}}}}})
        msgs.append({{"jsonrpc": "2.0", "method": "language/status", "params": {{"type": "ProjectStatus", "message": "WARNING"}}}})
    msgs.append({{"jsonrpc": "2.0", "method": "language/status", "params": {{"type": "ServiceReady", "message": "ServiceReady"}}}})
    if SEARCH:
        msgs.append({{"jsonrpc": "2.0", "id": 900, "method": "window/workDoneProgress/create", "params": {{"token": "search-1"}}}})
        msgs.append({{"jsonrpc": "2.0", "method": "$/progress", "params": {{"token": "search-1", "value": {{"kind": "begin", "title": "Searching...", "cancellable": True}}}}}})
    write_messages(msgs)
    if SEARCH:
        while not os.path.exists(GO_PATH):
            time.sleep(0.02)
        write_message({{"jsonrpc": "2.0", "method": "$/progress", "params": {{"token": "search-1", "value": {{"kind": "end"}}}}}})

log = open(LOG_PATH, "a")
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    log.write(json.dumps(msg) + "\n")
    log.flush()
    method = msg.get("method")
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "initialized":
        threading.Thread(target=serve, daemon=True).start()
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#
        );
        let path = dir.join("fake-jdtls.py");
        std::fs::write(&path, script).expect("write fake jdtls script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    fn jdtls_fake_config(dir: &std::path::Path, script: &std::path::Path) -> LspConfig {
        let mut config = clangd_config(dir, script);
        config.readiness_signal = Some(ReadinessSignal::JdtlsLanguageStatus);
        config.open_documents_language_id = Some("java".to_string());
        config
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jdtls_is_ready_at_the_end_of_its_first_search() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_jdtls(dir.path(), &log_path, true);
        let server = LspServer::new(jdtls_fake_config(dir.path(), &script));

        server.ensure_started().await.expect("ensure_started");
        // Past the 2-second wait after `ServiceReady` the `begin` keeps the
        // entry `Starting`; the fake sends the `end` only when told to.
        tokio::time::sleep(JDTLS_SEARCH_BEGIN_GRACE + Duration::from_millis(300)).await;
        assert_eq!(server.state(), LspState::Starting);
        std::fs::write(dir.path().join("go"), "").unwrap();
        wait_for_state(&server, LspState::Ready).await;
        let messages = read_logged_messages(&log_path);
        assert_eq!(
            messages[0]["params"]["capabilities"]["window"],
            json!({"workDoneProgress": true})
        );
        // The server's `window/workDoneProgress/create` request was answered.
        let answer = messages
            .iter()
            .find(|m| m.get("id") == Some(&json!(900)))
            .expect("the create request was answered");
        assert!(answer["result"].is_null());
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jdtls_without_a_search_is_ready_after_the_grace_wait() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_jdtls(dir.path(), &log_path, false);
        let server = LspServer::new(jdtls_fake_config(dir.path(), &script));

        let started = std::time::Instant::now();
        server.ensure_started().await.expect("ensure_started");
        // `ServiceReady` is not `Ready` (the wait is still running) -- only
        // checked when seen well inside the 2 seconds, since a loaded machine
        // may wake this task late.
        if started.elapsed() < Duration::from_secs(1) {
            assert_eq!(server.state(), LspState::Starting);
        }
        wait_for_state(&server, LspState::Ready).await;
        let took = started.elapsed();
        assert!(took >= JDTLS_SEARCH_BEGIN_GRACE, "{took:?}");
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn on_initialized_runs_once_per_started_process() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, false);
        let mut config = clangd_config(dir.path(), &script);
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&count);
        config.on_initialized = Some(Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        }));
        let server = LspServer::new(config);
        server.ensure_started().await.expect("ensure_started");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        // Already started: no second call.
        server.ensure_started().await.expect("ensure_started");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_prelaunch_check_overtaken_by_a_stop_starts_nothing() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, false);
        let mut config = clangd_config(dir.path(), &script);
        // The check bumps the generation, as a `stop()` landing while it runs
        // (a session being deleted) does, and then succeeds.
        let cell: Arc<std::sync::OnceLock<Arc<LspServer>>> = Arc::default();
        let in_check = Arc::clone(&cell);
        config.prelaunch_check = Some(Arc::new(move || {
            if let Some(server) = in_check.get() {
                server.generation.fetch_add(1, Ordering::SeqCst);
            }
            Ok(None)
        }));
        let server = Arc::new(LspServer::new(config));
        assert!(cell.set(Arc::clone(&server)).is_ok());

        assert!(server.ensure_started().await.is_err());
        assert!(!log_path.exists(), "the server process was never started");
        assert_ne!(server.state(), LspState::Ready);
    }

    #[test]
    fn the_prelaunch_check_and_definition_hop_are_off_by_default() {
        let config = LspConfig::new(PathBuf::from("/x"));
        assert!(config.prelaunch_check.is_none());
        assert!(!config.outgoing_via_definition);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failing_prelaunch_check_fails_the_entry_at_once_without_starting_the_server() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, true);
        let mut config = clangd_config(dir.path(), &script);
        let allow = Arc::new(AtomicBool::new(false));
        let checks = Arc::new(AtomicU32::new(0));
        let (allow_in_check, checks_in_check) = (Arc::clone(&allow), Arc::clone(&checks));
        config.prelaunch_check = Some(Arc::new(move || {
            checks_in_check.fetch_add(1, Ordering::SeqCst);
            if allow_in_check.load(Ordering::SeqCst) {
                Ok(None)
            } else {
                Err("compile_commands.json not found".to_string())
            }
        }));
        let server = LspServer::new(config);

        // One attempt is enough for `Failed` (not three), with the reason.
        let err = server.ensure_started().await.expect_err("must not start");
        assert!(err.to_string().contains("compile_commands.json not found"));
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(
            server.failure().as_deref(),
            Some("compile_commands.json not found")
        );
        assert!(!log_path.exists(), "the server process was never started");
        // A later request fails the same way without looking again ...
        assert!(server.ensure_started().await.is_err());
        assert_eq!(checks.load(Ordering::SeqCst), 1);

        // ... until a retry (`reset_failed`) lets the check run again. (No
        // file to open: this fake sends no progress, so only the escape hatch
        // would make it ready; starting is all this test is about.)
        allow.store(true, Ordering::SeqCst);
        assert!(server.reset_failed());
        server.ensure_started().await.expect("started after retry");
        assert_eq!(checks.load(Ordering::SeqCst), 2);
        assert_eq!(server.state(), LspState::Starting);
        server.stop().await;
    }

    /// A launch wrapper for the fake server: records its arguments in
    /// `args.txt` next to it, then runs `script`.
    #[cfg(unix)]
    fn write_args_recorder(dir: &std::path::Path, script: &std::path::Path) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let wrapper = dir.join("record-args.sh");
        std::fs::write(
            &wrapper,
            format!(
                "#!/bin/sh\necho \"$@\" > \"{}\"\nexec \"{}\" \"$@\"\n",
                dir.join("args.txt").display(),
                script.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        wrapper
    }

    /// A `Launch::AfterPreparation` that waits for `gate` and answers `outcome`;
    /// `dropped` is set when the future goes away.
    #[cfg(unix)]
    fn gated_preparation(
        gate: Arc<tokio::sync::Notify>,
        outcome: std::result::Result<Vec<String>, String>,
        dropped: Arc<AtomicBool>,
    ) -> Launch {
        struct SetOnDrop(Arc<AtomicBool>);
        impl Drop for SetOnDrop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        // Built outside the future: dropping one that was never polled counts.
        let flag = SetOnDrop(dropped);
        Launch::AfterPreparation(Box::pin(async move {
            let _flag = flag;
            gate.notified().await;
            outcome
        }))
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn requests_during_a_preparation_answer_starting_at_once_and_the_server_starts_after_it()
    {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, false);
        let wrapper = write_args_recorder(dir.path(), &script);
        let mut config = clangd_config(dir.path(), &wrapper);
        config.readiness_signal = None;
        let gate = Arc::new(tokio::sync::Notify::new());
        let resolved = Arc::new(AtomicU32::new(0));
        let (gate_in, resolved_in) = (Arc::clone(&gate), Arc::clone(&resolved));
        config.launch_resolver = Some(Arc::new(move || {
            resolved_in.fetch_add(1, Ordering::SeqCst);
            gated_preparation(
                Arc::clone(&gate_in),
                Ok(vec!["--from-prep".to_string(), "x y".to_string()]),
                Arc::default(),
            )
        }));
        let server = LspServer::new_shared(config);

        // The first request does not wait for the preparation either.
        let first = tokio::time::timeout(
            Duration::from_secs(2),
            server.hover(
                Path::new("a.cpp"),
                Position {
                    line: 1,
                    character: 0,
                },
            ),
        )
        .await
        .expect("the first request must not wait");
        assert!(matches!(first, Err(Error::Unavailable(_))), "{first:?}");
        assert_eq!(server.state(), LspState::Starting);
        for _ in 0..3 {
            let again = tokio::time::timeout(
                Duration::from_secs(2),
                server.definition(
                    Path::new("a.cpp"),
                    Position {
                        line: 1,
                        character: 0,
                    },
                ),
            )
            .await
            .expect("a later request must not wait");
            assert!(matches!(again, Err(Error::Unavailable(_))), "{again:?}");
        }
        tokio::time::timeout(Duration::from_secs(2), server.ensure_started())
            .await
            .expect("ensure_started must not wait")
            .expect("a preparation counts as started");
        assert_eq!(server.state(), LspState::Starting);
        assert_eq!(resolved.load(Ordering::SeqCst), 1, "one preparation only");
        assert!(!log_path.exists(), "nothing is spawned before it ends");

        gate.notify_one();
        wait_for_state(&server, LspState::Ready).await;
        let args = std::fs::read_to_string(dir.path().join("args.txt")).unwrap();
        assert_eq!(args.trim(), "--from-prep x y");
        assert_eq!(resolved.load(Ordering::SeqCst), 1);
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_and_restart_cancel_a_running_preparation() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, false);
        let mut config = clangd_config(dir.path(), &script);
        config.readiness_signal = None;
        let gate = Arc::new(tokio::sync::Notify::new());
        let dropped = Arc::new(AtomicBool::new(false));
        let resolved = Arc::new(AtomicU32::new(0));
        let (gate_in, dropped_in, resolved_in) = (
            Arc::clone(&gate),
            Arc::clone(&dropped),
            Arc::clone(&resolved),
        );
        config.launch_resolver = Some(Arc::new(move || {
            resolved_in.fetch_add(1, Ordering::SeqCst);
            // Never ends by itself.
            gated_preparation(
                Arc::clone(&gate_in),
                Ok(Vec::new()),
                Arc::clone(&dropped_in),
            )
        }));
        let server = LspServer::new_shared(config);

        for stop in [true, false] {
            dropped.store(false, Ordering::SeqCst);
            let before = resolved.load(Ordering::SeqCst);
            server.ensure_started().await.expect("started");
            assert_eq!(server.state(), LspState::Starting);
            assert_eq!(resolved.load(Ordering::SeqCst), before + 1);
            if stop {
                server.stop().await;
            } else {
                server.restart().await;
            }
            // The future is gone (what it started is killed by its `Drop`)
            // by the time `stop` / `restart` return, and the entry is `Off`.
            assert!(dropped.load(Ordering::SeqCst), "stop = {stop}");
            assert_eq!(server.state(), LspState::Off);
        }
        // Even if the gate opens later, nothing is spawned.
        gate.notify_waiters();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(server.state(), LspState::Off);
        assert!(!log_path.exists(), "no server process was ever started");
        // A request after the stop starts a fresh preparation.
        server.ensure_started().await.expect("started again");
        assert_eq!(resolved.load(Ordering::SeqCst), 3);
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_preparation_fails_the_entry_with_its_reason_and_spawns_nothing() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, false);
        let mut config = clangd_config(dir.path(), &script);
        config.readiness_signal = None;
        let fail = Arc::new(AtomicBool::new(true));
        let resolved = Arc::new(AtomicU32::new(0));
        let (fail_in, resolved_in) = (Arc::clone(&fail), Arc::clone(&resolved));
        config.launch_resolver = Some(Arc::new(move || {
            resolved_in.fetch_add(1, Ordering::SeqCst);
            let outcome = if fail_in.load(Ordering::SeqCst) {
                Err("no scheme in Demo".to_string())
            } else {
                Ok(Vec::new())
            };
            Launch::AfterPreparation(Box::pin(async move { outcome }))
        }));
        let server = LspServer::new_shared(config);

        server.ensure_started().await.expect("started");
        wait_for_state(&server, LspState::Failed).await;
        assert_eq!(server.failure().as_deref(), Some("no scheme in Demo"));
        assert!(!log_path.exists(), "the server process was never started");
        // Later requests fail the same way without preparing again ...
        let err = server
            .hover(
                Path::new("a.cpp"),
                Position {
                    line: 1,
                    character: 0,
                },
            )
            .await
            .expect_err("failed");
        assert!(err.to_string().contains("no scheme in Demo"), "{err}");
        assert_eq!(resolved.load(Ordering::SeqCst), 1);
        // ... until a retry runs it again.
        fail.store(false, Ordering::SeqCst);
        assert!(server.reset_failed());
        server.ensure_started().await.expect("started after retry");
        wait_for_state(&server, LspState::Ready).await;
        assert_eq!(resolved.load(Ordering::SeqCst), 2);
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_launch_that_fails_gives_the_first_request_the_real_reason() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = "does-not-matter".to_string();
        config.launch_resolver = Some(Arc::new(|| {
            Launch::Fail("Xcode is required for Xcode projects".to_string())
        }));
        let server = LspServer::new_shared(config);
        let err = server
            .hover(
                Path::new("a.swift"),
                Position {
                    line: 1,
                    character: 0,
                },
            )
            .await
            .expect_err("failed");
        assert!(
            err.to_string()
                .contains("Xcode is required for Xcode projects"),
            "{err}"
        );
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(
            server.failure().as_deref(),
            Some("Xcode is required for Xcode projects")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_missing_server_command_fails_before_the_preparation_runs() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = "serpiff-no-such-language-server".to_string();
        let polled = Arc::new(AtomicBool::new(false));
        let polled_in = Arc::clone(&polled);
        config.launch_resolver = Some(Arc::new(move || {
            let polled = Arc::clone(&polled_in);
            Launch::AfterPreparation(Box::pin(async move {
                polled.store(true, Ordering::SeqCst);
                Ok(Vec::new())
            }))
        }));
        let server = LspServer::new_shared(config);
        let err = server.ensure_started().await.expect_err("must fail");
        assert!(err.to_string().contains("not found"), "{err}");
        assert_eq!(server.state(), LspState::Failed);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!polled.load(Ordering::SeqCst), "the build must not run");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_launch_that_is_now_adds_its_arguments_without_leaving_the_start() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_clangd(dir.path(), &log_path, false);
        let wrapper = write_args_recorder(dir.path(), &script);
        let mut config = clangd_config(dir.path(), &wrapper);
        config.readiness_signal = None;
        config.args = vec!["--from-config".to_string()];
        config.launch_resolver = Some(Arc::new(|| {
            Launch::Now(vec!["--scratch-path".to_string(), "/s".to_string()])
        }));
        let server = LspServer::new(config);

        // The ordinary path: this call itself spawns and installs the session.
        server.ensure_started().await.expect("started");
        assert_eq!(server.state(), LspState::Ready);
        let args = std::fs::read_to_string(dir.path().join("args.txt")).unwrap();
        assert_eq!(args.trim(), "--from-config --scratch-path /s");
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_preparation_needs_a_shared_server() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = "does-not-matter".to_string();
        config.launch_resolver = Some(Arc::new(|| {
            Launch::AfterPreparation(Box::pin(async { Ok(Vec::new()) }))
        }));
        let server = LspServer::new(config);
        assert!(server.ensure_started().await.is_err());
        assert_eq!(server.state(), LspState::Failed);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn outgoing_calls_of_a_declaration_come_from_its_definition_for_clangd() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let script = write_fake_clangd(&root, &log_path, false);
        for file in ["decl.h", "def.cpp", "other.h"] {
            std::fs::write(root.join(file), "x\n".repeat(12)).unwrap();
        }
        let mut config = clangd_config(&root, &script);
        config.readiness_signal = None;
        let pos = Position {
            line: 1,
            character: 4,
        };

        // Off: the declaration's own (site-less) answer.
        let server = LspServer::new(config.clone());
        let calls = server
            .outgoing_calls(Path::new("decl.h"), pos)
            .await
            .unwrap();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].from_ranges.is_empty());
        server.stop().await;

        // On: the definition's callees, but its call sites are positions in
        // ANOTHER file than the one asked about, so they are dropped.
        config.outgoing_via_definition = true;
        let server = LspServer::new(config.clone());
        let calls = server
            .outgoing_calls(Path::new("decl.h"), pos)
            .await
            .unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "g");
        assert!(calls[0].from_ranges.is_empty());

        // Asked about the definition itself: nothing to hop to, the call
        // sites stay.
        let calls = server
            .outgoing_calls(
                Path::new("def.cpp"),
                Position {
                    line: 3,
                    character: 4,
                },
            )
            .await
            .unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].from_ranges.len(), 1);
        server.stop().await;
    }

    /// clangd 20 answers a declaration's outgoing calls with the call sites of the definition,
    /// positions in another file. They are not the declaration's, so none is returned.
    #[cfg(unix)]
    #[tokio::test]
    async fn sites_of_another_file_in_a_declarations_first_answer_are_dropped() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        std::fs::write(root.join("messages.log.declsites"), "").unwrap();
        let script = write_fake_clangd(&root, &log_path, false);
        for file in ["decl.h", "def.cpp", "other.h"] {
            std::fs::write(root.join(file), "x\n".repeat(12)).unwrap();
        }
        let mut config = clangd_config(&root, &script);
        config.readiness_signal = None;
        config.outgoing_via_definition = true;
        let pos = Position {
            line: 1,
            character: 4,
        };
        let server = LspServer::new(config);
        let calls = server
            .outgoing_calls(Path::new("decl.h"), pos)
            .await
            .unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "g");
        assert!(
            calls[0].from_ranges.is_empty(),
            "{:?}",
            calls[0].from_ranges
        );
        // The definition's own sites are inside its range and stay.
        let calls = server
            .outgoing_calls(
                Path::new("def.cpp"),
                Position {
                    line: 3,
                    character: 4,
                },
            )
            .await
            .unwrap();
        assert_eq!(calls[0].from_ranges.len(), 1);
        server.stop().await;
    }

    #[test]
    fn drop_sites_outside_keeps_the_sites_of_a_body_and_drops_all_of_foreign_ones() {
        let range = lsp_types::Range {
            start: lsp_pos(3, 0),
            end: lsp_pos(6, 30),
        };
        let mut inside = vec![outgoing("a", &[(4, 8)]), outgoing("b", &[(5, 1)])];
        drop_sites_outside(&mut inside, range);
        assert!(inside.iter().all(|c| c.from_ranges.len() == 1));
        let mut foreign = vec![outgoing("a", &[(4, 8)]), outgoing("b", &[(40, 1)])];
        drop_sites_outside(&mut foreign, range);
        assert!(foreign.iter().all(|c| c.from_ranges.is_empty()));
    }

    /// `implementation` goes through `definition`'s normalization: a
    /// `LocationLink` keeps its `targetRange`, an empty range is widened to
    /// the name when `widen_empty_ranges` is on, and a JSON-RPC error answer
    /// is `Error::Rejected`. The order is the server's.
    #[cfg(unix)]
    #[tokio::test]
    async fn implementation_normalizes_like_definition_and_rejects_on_an_error_answer() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("a.txt"), "x\n").unwrap();
        std::fs::write(root.join("b.txt"), "\n  Greet() {}\n").unwrap();
        let script_path = root.join("fake-lsp.py");
        std::fs::write(
            &script_path,
            r#"#!/usr/bin/env python3
import sys, json

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

def rng(l, s, e):
    return {"start": {"line": l, "character": s}, "end": {"line": l, "character": e}}

root = ""
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        root = msg["params"]["rootUri"]
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
    elif method == "textDocument/implementation":
        line = msg["params"]["position"]["line"]
        if line == 0:
            result = [
                {"targetUri": root + "/b.txt", "targetRange": {"start": {"line": 1, "character": 0}, "end": {"line": 1, "character": 14}}, "targetSelectionRange": rng(1, 2, 7)},
            ]
        elif line == 3:
            result = [{"uri": root + "/b.txt", "range": rng(1, 2, 2)}]
        elif line == 1:
            result = None
        else:
            write_message({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": 0, "message": "not a dynamic function call"}})
            continue
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": result})
    elif method == "shutdown":
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#,
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let at = |line| Position { line, character: 0 };
        let mut config = LspConfig::new(root.clone());
        config.command = script_path.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);

        let server = LspServer::new(config.clone());
        let locations = server
            .implementation(Path::new("a.txt"), at(0))
            .await
            .unwrap();
        assert_eq!(locations.len(), 1, "{locations:?}");
        assert_eq!(locations[0].path, PathBuf::from("b.txt"));
        assert_eq!(
            locations[0].range,
            crate::Range {
                start: Position {
                    line: 1,
                    character: 2
                },
                end: Position {
                    line: 1,
                    character: 7
                }
            }
        );
        assert_eq!(
            locations[0].target_range,
            Some(crate::Range {
                start: Position {
                    line: 1,
                    character: 0
                },
                end: Position {
                    line: 1,
                    character: 14
                }
            })
        );
        // Not widened by default: still empty.
        let empty = server
            .implementation(Path::new("a.txt"), at(3))
            .await
            .unwrap();
        assert_eq!(empty[0].range.start, empty[0].range.end);
        assert!(
            server
                .implementation(Path::new("a.txt"), at(1))
                .await
                .unwrap()
                .is_empty()
        );
        match server.implementation(Path::new("a.txt"), at(2)).await {
            Err(Error::Rejected(message)) => assert_eq!(message, "not a dynamic function call"),
            other => panic!("expected Rejected, got {other:?}"),
        }
        server.stop().await;

        config.widen_empty_ranges = true;
        let server = LspServer::new(config);
        let locations = server
            .implementation(Path::new("a.txt"), at(3))
            .await
            .unwrap();
        assert_eq!(
            locations[0].range,
            crate::Range {
                start: Position {
                    line: 1,
                    character: 2
                },
                end: Position {
                    line: 1,
                    character: 7
                }
            }
        );
        server.stop().await;
    }

    /// `references` sends `context.includeDeclaration: false`, drops a
    /// location that isn't `file://`, treats `null` as empty, widens an
    /// empty range when `widen_empty_ranges` is on, and keeps the server's
    /// order.
    #[cfg(unix)]
    #[tokio::test]
    async fn references_sends_include_declaration_false_drops_non_file_and_widens() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("a.txt"), "x\n").unwrap();
        std::fs::write(root.join("b.txt"), "\n  Greet() {}\n").unwrap();
        let script_path = root.join("fake-lsp.py");
        std::fs::write(
            &script_path,
            r#"#!/usr/bin/env python3
import sys, json

def read_message():
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

def rng(l, s, e):
    return {"start": {"line": l, "character": s}, "end": {"line": l, "character": e}}

root = ""
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "initialize":
        root = msg["params"]["rootUri"]
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": {"capabilities": {}}})
    elif method == "textDocument/references":
        params = msg["params"]
        if params.get("context") != {"includeDeclaration": False}:
            write_message({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": 0, "message": "bad context"}})
            continue
        line = params["position"]["line"]
        if line == 0:
            result = [
                {"uri": "jar:///x.jar!/Y.java", "range": rng(0, 0, 1)},
                {"uri": root + "/b.txt", "range": rng(1, 2, 7)},
                {"uri": root + "/a.txt", "range": rng(0, 0, 1)},
            ]
        elif line == 3:
            result = [{"uri": root + "/b.txt", "range": rng(1, 2, 2)}]
        else:
            result = None
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": result})
    elif method == "shutdown":
        write_message({"jsonrpc": "2.0", "id": msg["id"], "result": None})
    elif method == "exit":
        break
"#,
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        let at = |line| Position { line, character: 0 };
        let mut config = LspConfig::new(root.clone());
        config.command = script_path.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);

        let server = LspServer::new(config.clone());
        // `includeDeclaration: false` (else the fake answers an error), the
        // `jar:` location dropped, the order kept.
        let locations = server.references(Path::new("a.txt"), at(0)).await.unwrap();
        let paths: Vec<_> = locations.iter().map(|l| l.path.clone()).collect();
        assert_eq!(
            paths,
            vec![PathBuf::from("b.txt"), PathBuf::from("a.txt")],
            "{locations:?}"
        );
        // Not widened by default: still empty.
        let empty = server.references(Path::new("a.txt"), at(3)).await.unwrap();
        assert_eq!(empty[0].range.start, empty[0].range.end);
        // `null` is an empty list.
        assert!(
            server
                .references(Path::new("a.txt"), at(1))
                .await
                .unwrap()
                .is_empty()
        );
        server.stop().await;

        config.widen_empty_ranges = true;
        let server = LspServer::new(config);
        let locations = server.references(Path::new("a.txt"), at(3)).await.unwrap();
        assert_eq!(
            locations[0].range,
            crate::Range {
                start: Position {
                    line: 1,
                    character: 2
                },
                end: Position {
                    line: 1,
                    character: 7
                }
            }
        );
        server.stop().await;
    }

    fn roslyn_state(state: LspState, attempt: u64) -> Mutex<StateInner> {
        let mut inner = fresh_state_inner(state);
        inner.get_mut().unwrap().attempt = attempt;
        inner
    }

    #[test]
    fn apply_roslyn_notification_signal_without_a_restore_is_ready() {
        let state = fresh_state_inner(LspState::Starting);
        let guard = apply_roslyn_notification(
            &state,
            "workspace/projectInitializationComplete",
            &Value::Null,
        );
        assert!(!guard);
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Ready);
        assert!(inner.notification_received);
    }

    #[test]
    fn apply_roslyn_notification_a_restore_holds_starting_until_the_reload_log() {
        let state = fresh_state_inner(LspState::Starting);
        let log = |message: &str| json!({"type": 3, "message": message});
        // The first load's own completion, before the signal, means nothing.
        apply_roslyn_notification(
            &state,
            "window/logMessage",
            &log("Restoring App.csproj: Running dotnet restore on /x"),
        );
        apply_roslyn_notification(
            &state,
            "window/logMessage",
            &log("Completed (re)load of all projects in 00:00:01"),
        );
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        // The signal: still `Starting`, and the caller must start the guard.
        assert!(apply_roslyn_notification(
            &state,
            "workspace/projectInitializationComplete",
            &Value::Null,
        ));
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        // An unrelated log line changes nothing.
        apply_roslyn_notification(&state, "window/logMessage", &log("something else"));
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        apply_roslyn_notification(
            &state,
            "window/logMessage",
            &log("[project/open] Completed (re)load of all projects in 00:00:00.3"),
        );
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_roslyn_notification_a_restore_progress_begin_counts_as_a_restore() {
        let state = fresh_state_inner(LspState::Starting);
        apply_roslyn_notification(
            &state,
            "$/progress",
            &json!({"token": "t", "value": {"kind": "begin", "title": "Loading projects..."}}),
        );
        apply_roslyn_notification(
            &state,
            "$/progress",
            &json!({"token": "u", "value": {"kind": "begin", "title": "Restore"}}),
        );
        assert!(apply_roslyn_notification(
            &state,
            "workspace/projectInitializationComplete",
            &Value::Null,
        ));
    }

    #[test]
    fn apply_roslyn_notification_is_sticky_once_failed() {
        let state = fresh_state_inner(LspState::Failed);
        assert!(!apply_roslyn_notification(
            &state,
            "workspace/projectInitializationComplete",
            &Value::Null,
        ));
        assert_eq!(state.lock().unwrap().state, LspState::Failed);
    }

    #[tokio::test]
    async fn the_roslyn_reload_guard_promotes_only_a_waiting_entry_of_its_own_attempt() {
        const GUARD: Duration = Duration::from_millis(50);
        // Waiting, same attempt: promoted after the guard time.
        let state = Arc::new(roslyn_state(LspState::Starting, 2));
        state.lock().unwrap().roslyn_awaiting_reload = true;
        let generation = Arc::new(AtomicU64::new(0));
        spawn_roslyn_reload_guard(Arc::clone(&state), Arc::clone(&generation), 0, 2, GUARD);
        tokio::time::sleep(GUARD * 3).await;
        assert_eq!(state.lock().unwrap().state, LspState::Ready);

        // A newer attempt (`begin_starting` again) is left alone.
        let state = Arc::new(roslyn_state(LspState::Starting, 3));
        state.lock().unwrap().roslyn_awaiting_reload = true;
        spawn_roslyn_reload_guard(Arc::clone(&state), Arc::clone(&generation), 0, 2, GUARD);
        tokio::time::sleep(GUARD * 3).await;
        assert_eq!(state.lock().unwrap().state, LspState::Starting);

        // A restart since (generation moved) is left alone too.
        let state = Arc::new(roslyn_state(LspState::Starting, 2));
        state.lock().unwrap().roslyn_awaiting_reload = true;
        spawn_roslyn_reload_guard(Arc::clone(&state), Arc::clone(&generation), 0, 2, GUARD);
        generation.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(GUARD * 3).await;
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
    }

    // -- Roslyn without a project: wait per file (Issue #567) ---------------

    /// A `window/logMessage` `message` as Roslyn sends it for a file-based
    /// program: the request that caused it, then the project system's mark.
    fn fb(text: &str) -> String {
        format!("[textDocument/hover] [FileBasedProgramsProjectSystem] {text}")
    }

    fn load_of(path: &str) -> String {
        fb(&format!("Successfully completed load of {path}"))
    }

    const RESTORE_ON: &str =
        "Restoring Canonical.csproj: Running dotnet restore on /t/Canonical.csproj";
    const COMPLETED: &str = "Completed (re)load of all projects in 00:00:00.0016";

    /// A fixed origin plus `secs`, so the deadlines are exact.
    fn t(secs: u64) -> std::time::Instant {
        static ORIGIN: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        *ORIGIN.get_or_init(std::time::Instant::now) + Duration::from_secs(secs)
    }

    fn active_loads() -> RoslynFileLoads {
        RoslynFileLoads {
            active: true,
            ..RoslynFileLoads::default()
        }
    }

    fn phase(loads: &RoslynFileLoads, path: &str) -> FileLoadPhase {
        loads.files[Path::new(path)].phase
    }

    #[test]
    fn file_loads_first_file_is_ready_at_the_completed_after_the_restore_batch() {
        let mut loads = active_loads();
        assert_eq!(loads.check(Path::new("/d/A.cs"), t(0)), FileGate::Start);
        assert_eq!(loads.check(Path::new("/d/A.cs"), t(0)), FileGate::Waiting);
        loads.apply_log(
            &fb("Project /t/roslyn-canonical-misc/g/Canonical.csproj has unresolved dependencies"),
            t(0),
        );
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Loaded);
        loads.apply_log(&fb(RESTORE_ON), t(0));
        loads.apply_log(
            &fb("Restoring Canonical.csproj:   Determining projects to restore..."),
            t(0),
        );
        loads.apply_log(&fb("Restore complete"), t(0));
        // The Completed of the batch with the restore is not the end.
        loads.apply_log(
            &fb("Completed (re)load of all projects in 00:00:00.93"),
            t(0),
        );
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Loaded);
        assert_eq!(loads.check(Path::new("/d/A.cs"), t(0)), FileGate::Waiting);
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        loads.apply_log(&fb(COMPLETED), t(0));
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Ready);
        assert_eq!(loads.check(Path::new("/d/A.cs"), t(0)), FileGate::Ready);
    }

    #[test]
    fn file_loads_completed_without_restore_complete_returns_the_ten_second_timer() {
        let mut loads = active_loads();
        loads.check(Path::new("/d/A.cs"), t(0));
        assert!(loads.apply_log(&fb(RESTORE_ON), t(0)).is_some());
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        let timer = loads.apply_log(&fb(COMPLETED), t(5));
        assert_eq!(
            timer.map(|(_, d)| d),
            Some(ROSLYN_FILE_LOAD_GUARD),
            "the 3-minute timer is replaced"
        );
    }

    #[test]
    fn file_loads_second_file_without_a_restore_is_ready_at_its_one_completed() {
        let mut loads = active_loads();
        loads.check(Path::new("/d/A.cs"), t(0));
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        loads.apply_log(&fb(COMPLETED), t(0));
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Ready);

        loads.check(Path::new("/d/B.cs"), t(0));
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Waiting);
        loads.apply_log(&load_of("/d/B.cs"), t(0));
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Loaded);
        loads.apply_log(
            &fb("Completed (re)load of all projects in 00:00:00.0120633"),
            t(0),
        );
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Ready);
    }

    #[test]
    fn file_loads_two_files_at_once_are_ready_at_the_second_batch() {
        let mut loads = active_loads();
        loads.check(Path::new("/d/A.cs"), t(0));
        loads.check(Path::new("/d/B.cs"), t(0));
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        loads.apply_log(&load_of("/d/B.cs"), t(0));
        loads.apply_log(&fb(RESTORE_ON), t(0));
        loads.apply_log(&fb(RESTORE_ON), t(0));
        loads.apply_log(&fb("All projects are up-to-date for restore."), t(0));
        loads.apply_log(&fb("Restore complete"), t(0));
        loads.apply_log(
            &fb("Completed (re)load of all projects in 00:00:01.5"),
            t(0),
        );
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Loaded);
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Loaded);
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        loads.apply_log(&load_of("/d/B.cs"), t(0));
        loads.apply_log(&fb(COMPLETED), t(0));
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Ready);
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Ready);
    }

    #[test]
    fn file_loads_a_failed_restore_ends_by_the_same_rule() {
        let mut loads = active_loads();
        loads.check(Path::new("/d/A.cs"), t(0));
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        loads.apply_log(&fb(RESTORE_ON), t(0));
        loads.apply_log(
            &fb("Restoring Canonical.csproj: error NU1101: Unable to find package"),
            t(0),
        );
        loads.apply_log(&fb("Failed to restore /d/A.cs.csproj"), t(0));
        loads.apply_log(&fb("Restore complete"), t(0));
        loads.apply_log(
            &fb("Completed (re)load of all projects in 00:00:17.12"),
            t(0),
        );
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Loaded);
        loads.apply_log(&fb("[1] Error while loading /d/A.cs.csproj: boom"), t(0));
        loads.apply_log(
            &fb("Completed (re)load of all projects in 00:00:00.36"),
            t(0),
        );
        // No second `Successfully completed load` ever comes.
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Ready);
    }

    #[test]
    fn file_loads_ignore_the_language_server_project_system_and_other_files() {
        let mut loads = active_loads();
        loads.check(Path::new("/d/A.cs"), t(0));
        // `project/open`'s lines have the same wording under another mark.
        loads.apply_log(
            "[LanguageServerProjectSystem] Successfully completed load of /d/A.cs",
            t(0),
        );
        loads.apply_log(
            "[LanguageServerProjectSystem] Completed (re)load of all projects in 00:00:00.1",
            t(0),
        );
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Waiting);
        // A load of another file, or of a project named after this one.
        loads.apply_log(&load_of("/d/B.cs"), t(0));
        loads.apply_log(&load_of("/d/A.cs.csproj"), t(0));
        loads.apply_log(&load_of("/other/A.cs"), t(0));
        loads.apply_log(&fb(COMPLETED), t(0));
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Waiting);
        // A restore line under the other mark does not count either.
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        loads.apply_log(
            "[LanguageServerProjectSystem] Running dotnet restore on /x/App.csproj",
            t(0),
        );
        loads.apply_log(&fb(COMPLETED), t(0));
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Ready);
    }

    #[test]
    fn file_loads_never_wait_unless_active() {
        let mut loads = RoslynFileLoads::default();
        assert_eq!(loads.check(Path::new("/d/A.cs"), t(0)), FileGate::Ready);
        assert!(loads.apply_log(&fb(RESTORE_ON), t(0)).is_none());
        assert!(loads.files.is_empty());
    }

    #[test]
    fn file_loads_deadline_is_per_file_and_a_new_file_does_not_extend_an_older_one() {
        let mut loads = active_loads();
        loads.check(Path::new("/d/A.cs"), t(0));
        let (a_timer, wait) = loads.next_timer(t(0)).expect("a timer");
        assert_eq!(wait, ROSLYN_FILE_LOAD_GUARD);
        // B arrives 6 s later: the timer still ends at A's deadline.
        loads.check(Path::new("/d/B.cs"), t(6));
        let (timer, wait) = loads.next_timer(t(6)).expect("a timer");
        assert_eq!(wait, ROSLYN_FILE_LOAD_GUARD - Duration::from_secs(6));
        assert!(!loads.expire(a_timer, t(10)).0, "replaced timer");
        // At A's deadline only A is given up on; B's own timer follows.
        let (changed, next) = loads.expire(timer, t(10));
        assert!(changed);
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Ready);
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Waiting);
        let (timer, wait) = next.expect("B's timer");
        assert_eq!(wait, Duration::from_secs(6));
        let (changed, next) = loads.expire(timer, t(16));
        assert!(changed && next.is_none());
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Ready);
    }

    #[test]
    fn file_loads_deadline_follows_the_restore() {
        let mut loads = active_loads();
        loads.check(Path::new("/d/A.cs"), t(0));
        loads.apply_log(&load_of("/d/A.cs"), t(0));
        // The restore lengthens it to 3 minutes from the restore's start.
        let (restore, wait) = loads.apply_log(&fb(RESTORE_ON), t(1)).expect("a timer");
        assert_eq!(wait, ROSLYN_FILE_RESTORE_GUARD);
        // A file that arrives during the restore is held for 3 minutes too.
        loads.check(Path::new("/d/B.cs"), t(20));
        let (_, wait) = loads.next_timer(t(20)).expect("a timer");
        assert_eq!(wait, ROSLYN_FILE_RESTORE_GUARD - Duration::from_secs(19));
        assert!(!loads.expire(restore, t(15)).0, "replaced timer");
        // `Restore complete` counts 10 s again from there for both.
        let (done, wait) = loads
            .apply_log(&fb("Restore complete"), t(30))
            .expect("a timer");
        assert_eq!(wait, ROSLYN_FILE_LOAD_GUARD);
        let (changed, next) = loads.expire(done, t(40));
        assert!(changed && next.is_none());
        assert_eq!(phase(&loads, "/d/A.cs"), FileLoadPhase::Ready);
        assert_eq!(phase(&loads, "/d/B.cs"), FileLoadPhase::Ready);
        // A file arriving after the restore counts from its own start.
        loads.check(Path::new("/d/C.cs"), t(100));
        assert_eq!(
            loads.next_timer(t(100)).expect("a timer").1,
            ROSLYN_FILE_LOAD_GUARD
        );
    }
    fn file_loads_state(attempt: u64) -> Arc<Mutex<StateInner>> {
        let state = Arc::new(roslyn_state(LspState::Ready, attempt));
        {
            let mut inner = state.lock().unwrap();
            inner.roslyn_files = active_loads();
            inner
                .roslyn_files
                .check(Path::new("/d/A.cs"), std::time::Instant::now());
        }
        state
    }

    #[tokio::test]
    async fn the_roslyn_file_guard_applies_only_to_its_own_attempt_generation_and_timer() {
        const GUARD: Duration = Duration::from_millis(50);
        let generation = Arc::new(AtomicU64::new(0));
        let ready = |state: &Arc<Mutex<StateInner>>| {
            state.lock().unwrap().roslyn_files.files[Path::new("/d/A.cs")].phase
                == FileLoadPhase::Ready
        };
        // The deadline is `ROSLYN_FILE_LOAD_GUARD` away; move the file's
        // start back so that it has passed when the (short) timer fires.
        let overdue = |state: &Arc<Mutex<StateInner>>| {
            let mut inner = state.lock().unwrap();
            let file = inner
                .roslyn_files
                .files
                .get_mut(Path::new("/d/A.cs"))
                .unwrap();
            file.since -= ROSLYN_FILE_LOAD_GUARD;
            let timer = inner
                .roslyn_files
                .next_timer(std::time::Instant::now())
                .unwrap();
            timer.0
        };
        let guard = |state: &Arc<Mutex<StateInner>>, attempt: u64, epoch: u64| {
            spawn_roslyn_file_guard(
                Arc::clone(state),
                Arc::clone(&generation),
                0,
                attempt,
                (epoch, GUARD),
            );
        };

        let state = file_loads_state(2);
        let epoch = overdue(&state);
        guard(&state, 2, epoch);
        tokio::time::sleep(GUARD * 3).await;
        assert!(ready(&state));

        // A newer attempt is left alone.
        let newer = file_loads_state(3);
        let epoch = overdue(&newer);
        guard(&newer, 2, epoch);
        // A timer that a later one replaced is left alone.
        let replaced = file_loads_state(2);
        let old = overdue(&replaced);
        replaced
            .lock()
            .unwrap()
            .roslyn_files
            .next_timer(std::time::Instant::now());
        guard(&replaced, 2, old);
        // A restart since (generation moved) is left alone too.
        let restarted = file_loads_state(2);
        let epoch = overdue(&restarted);
        guard(&restarted, 2, epoch);
        generation.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(GUARD * 3).await;
        assert!(!ready(&newer));
        assert!(!ready(&replaced));
        assert!(!ready(&restarted));
    }

    /// A fake Roslyn without a project: answers `documentSymbol` with `[]`
    /// and, 1 s later, reports the file's load the way the real one does
    /// (the mark, then `Completed`); answers `hover` with `null`. A
    /// `project/open` makes it announce `projectInitializationComplete`.
    #[cfg(unix)]
    fn write_fake_roslyn_file_based(
        dir: &std::path::Path,
        log_path: &std::path::Path,
    ) -> std::path::PathBuf {
        let log_path_str = log_path.display().to_string();
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, threading, time

LOG_PATH = "{log_path_str}"

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

write_lock = threading.Lock()

def write_message(msg):
    body = json.dumps(msg).encode()
    with write_lock:
        sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
        sys.stdout.buffer.flush()

def log_message(text):
    write_message({{"jsonrpc": "2.0", "method": "window/logMessage", "params": {{"type": 3, "message": text}}}})

def load(path):
    time.sleep(1.0)
    mark = "[textDocument/documentSymbol] [FileBasedProgramsProjectSystem] "
    log_message(mark + "Successfully completed load of " + path)
    log_message(mark + "Completed (re)load of all projects in 00:00:00.1")

log = open(LOG_PATH, "a")
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    log.write(json.dumps(msg) + "\n")
    log.flush()
    method = msg.get("method")
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method in ("solution/open", "project/open"):
        write_message({{"jsonrpc": "2.0", "method": "workspace/projectInitializationComplete"}})
    elif method == "textDocument/documentSymbol":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": []}})
        uri = msg["params"]["textDocument"]["uri"]
        threading.Thread(target=load, args=(uri[len("file://"):],), daemon=True).start()
    elif method == "textDocument/hover":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#
        );
        let path = dir.join("fake-roslyn-files.py");
        std::fs::write(&path, script).expect("write fake roslyn script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    fn logged_methods(log_path: &std::path::Path) -> Vec<String> {
        read_logged_messages(log_path)
            .iter()
            .filter_map(|m| m.get("method").and_then(Value::as_str).map(str::to_string))
            .collect()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_without_a_project_answers_starting_for_a_file_until_its_load_is_reported() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn_file_based(dir.path(), &log_path);
        std::fs::write(dir.path().join("A.cs"), "class A {}\n").unwrap();
        std::fs::write(dir.path().join("B.cs"), "class B {}\n").unwrap();
        let server = LspServer::new(roslyn_config(dir.path(), &script, None));
        let a = std::path::Path::new("A.cs");
        let at = Position {
            line: 0,
            character: 0,
        };

        // The language as a whole is ready, the file is not: the request is
        // not sent, `didOpen` + `documentSymbol` start the load.
        assert!(matches!(server.hover(a, at).await, Err(Error::FileLoading)));
        assert_eq!(server.state(), LspState::Ready);
        assert!(matches!(
            server.definition(a, at).await,
            Err(Error::FileLoading)
        ));
        assert!(matches!(
            server.outgoing_calls(a, at).await,
            Err(Error::FileLoading)
        ));
        assert!(matches!(
            server.incoming_calls(a, at).await,
            Err(Error::FileLoading)
        ));
        assert_eq!(server.state(), LspState::Ready);
        // `documentSymbol` goes out on a detached task: wait for it to show.
        for _ in 0..250 {
            if logged_methods(&log_path).contains(&"textDocument/documentSymbol".to_string()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            logged_methods(&log_path),
            vec![
                "initialize",
                "initialized",
                "textDocument/didOpen",
                "textDocument/documentSymbol"
            ],
            "the load is started once, and no request reached the server"
        );

        // The server reports the load after 1 s: the request goes through.
        let mut answered = None;
        for _ in 0..250 {
            match server.hover(a, at).await {
                Err(Error::FileLoading) => tokio::time::sleep(Duration::from_millis(20)).await,
                other => {
                    answered = Some(other);
                    break;
                }
            }
        }
        assert!(matches!(answered, Some(Ok(None))), "{answered:?}");

        // Another file starts over; the first stays ready.
        assert!(matches!(
            server.hover(std::path::Path::new("B.cs"), at).await,
            Err(Error::FileLoading)
        ));
        assert!(matches!(server.hover(a, at).await, Ok(None)));
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_with_a_project_open_does_not_wait_per_file() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn_file_based(dir.path(), &log_path);
        std::fs::write(dir.path().join("A.cs"), "class A {}\n").unwrap();
        let project = dir.path().join("A.csproj");
        std::fs::write(&project, "").unwrap();
        let server = LspServer::new(roslyn_config(
            dir.path(),
            &script,
            Some(crate::types::ProjectOpen::Projects(vec![project])),
        ));
        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        let at = Position {
            line: 0,
            character: 0,
        };
        assert!(matches!(
            server.hover(std::path::Path::new("A.cs"), at).await,
            Ok(None)
        ));
        assert!(!logged_methods(&log_path).contains(&"textDocument/documentSymbol".to_string()));
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn roslyn_file_loads_start_over_with_a_respawn() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn_file_based(dir.path(), &log_path);
        std::fs::write(dir.path().join("A.cs"), "class A {}\n").unwrap();
        let server = LspServer::new(roslyn_config(dir.path(), &script, None));
        let a = std::path::Path::new("A.cs");
        let at = Position {
            line: 0,
            character: 0,
        };
        assert!(matches!(server.hover(a, at).await, Err(Error::FileLoading)));
        let mut answered = false;
        for _ in 0..250 {
            match server.hover(a, at).await {
                Err(Error::FileLoading) => tokio::time::sleep(Duration::from_millis(20)).await,
                other => {
                    assert!(matches!(other, Ok(None)), "{other:?}");
                    answered = true;
                    break;
                }
            }
        }
        assert!(answered);
        server.restart().await;
        // A new process knows nothing of the old one's loads.
        assert!(matches!(server.hover(a, at).await, Err(Error::FileLoading)));
        server.stop().await;
    }

    // -- Kotlin readiness/didOpen/workspaceFolders (Issue #245) -------------

    /// Like `write_logging_fake_gopls`, but logs each message's FULL JSON
    /// (not just its method) — so a test can inspect `initialize`'s own
    /// `workspaceFolders`/`textDocument/didOpen`'s own params — and, right
    /// after answering `initialize`, fires a background
    /// `intellij/workspaceImportState` notification reporting
    /// `phase: "FINISHED"`, mimicking kotlin-lsp's own behavior (docs/design.md
    /// §8 "Kotlin"). Answers `textDocument/hover` with a canned hover,
    /// `textDocument/definition` with a `null` result (no locations),
    /// `textDocument/prepareCallHierarchy` with one canned item,
    /// `callHierarchy/outgoingCalls` with one ordinary `file:` callee and
    /// one `jar:` callee (review fix b1 — `LspServer::outgoing_calls` must
    /// drop the latter, not fail the whole request), and `shutdown` with a
    /// `null` result; every other request is left unanswered (this
    /// module's tests never send one).
    #[cfg(unix)]
    fn write_fake_kotlin_lsp(
        dir: &std::path::Path,
        name: &str,
        log_path: &std::path::Path,
    ) -> std::path::PathBuf {
        let log_path_str = log_path.display().to_string();
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, threading, time

LOG_PATH = "{log_path_str}"

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    length = int(headers[b"content-length"])
    return sys.stdin.buffer.read(length)

write_lock = threading.Lock()

def write_message(body):
    with write_lock:
        sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
        sys.stdout.buffer.flush()

log = open(LOG_PATH, "a")

def log_msg(msg):
    log.write(json.dumps(msg) + "\n")
    log.flush()

def send_import_finished():
    time.sleep(0.05)
    notif = {{"jsonrpc": "2.0", "method": "intellij/workspaceImportState", "params": {{"phase": "FINISHED", "folders": []}}}}
    write_message(json.dumps(notif).encode())

while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    log_msg(msg)
    method = msg.get("method")
    if method == "initialize":
        response = {{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}}
        write_message(json.dumps(response).encode())
        threading.Thread(target=send_import_finished, daemon=True).start()
    elif method == "textDocument/hover":
        response = {{"jsonrpc": "2.0", "id": msg["id"], "result": {{"contents": {{"kind": "markdown", "value": "hover text"}}}}}}
        write_message(json.dumps(response).encode())
    elif method == "textDocument/definition":
        response = {{"jsonrpc": "2.0", "id": msg["id"], "result": None}}
        write_message(json.dumps(response).encode())
    elif method == "textDocument/prepareCallHierarchy":
        item = {{
            "name": "caller",
            "kind": 12,
            "uri": "file:///tmp/does-not-need-to-exist/Caller.kt",
            "range": {{"start": {{"line": 0, "character": 0}}, "end": {{"line": 0, "character": 1}}}},
            "selectionRange": {{"start": {{"line": 0, "character": 0}}, "end": {{"line": 0, "character": 1}}}},
        }}
        response = {{"jsonrpc": "2.0", "id": msg["id"], "result": [item]}}
        write_message(json.dumps(response).encode())
    elif method == "callHierarchy/outgoingCalls":
        # Review fix b1: one ordinary `file:` callee, and one `jar:` callee
        # (kotlin-lsp's own shape for a stdlib call target) that
        # `LspServer::outgoing_calls` must drop rather than fail the whole
        # request over.
        a_range = {{"start": {{"line": 0, "character": 0}}, "end": {{"line": 0, "character": 1}}}}
        file_call = {{
            "to": {{
                "name": "realCall",
                "kind": 12,
                "uri": "file:///tmp/does-not-need-to-exist/Other.kt",
                "range": a_range,
                "selectionRange": a_range,
            }},
            "fromRanges": [a_range],
        }}
        jar_call = {{
            "to": {{
                "name": "stdlibCall",
                "kind": 12,
                "uri": "jar:///fake/kotlin-stdlib-sources.jar!/Collections.kt",
                "range": a_range,
                "selectionRange": a_range,
            }},
            "fromRanges": [a_range],
        }}
        response = {{"jsonrpc": "2.0", "id": msg["id"], "result": [file_call, jar_call]}}
        write_message(json.dumps(response).encode())
    elif method == "shutdown":
        response = {{"jsonrpc": "2.0", "id": msg["id"], "result": None}}
        write_message(json.dumps(response).encode())
"#
        );
        let path = dir.join(name);
        std::fs::write(&path, script).expect("write fake kotlin-lsp script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    /// Parses `log_path` (one JSON message per line, per
    /// `write_fake_kotlin_lsp`) into a `Vec<Value>`, tolerating the file not
    /// existing yet (an empty `Vec`, for the earliest poll iterations).
    #[cfg(unix)]
    fn read_logged_messages(log_path: &std::path::Path) -> Vec<Value> {
        std::fs::read_to_string(log_path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kotlin_sends_workspace_folders_opens_each_file_once_and_reaches_ready_via_workspace_import_state()
     {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("src")).expect("mkdir src");
        std::fs::write(dir.path().join("src/main.kt"), "fun main() {}\n").expect("write main.kt");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_kotlin_lsp(dir.path(), "fake-kotlin-lsp.py", &log_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");

        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        // Mirrors exactly what `core::lsp::LspManager::apply_launch_settings`
        // sets for Kotlin (docs/design.md §8 "起動の設定"), built by hand here
        // since this crate doesn't depend on `serpiff-core`.
        config.readiness_signal = Some(ReadinessSignal::IntellijWorkspaceImport);
        config.open_documents_language_id = Some("kotlin".to_string());
        let workspace_folders_root = root.clone();
        config.workspace_folders_resolver =
            Some(Arc::new(move || vec![workspace_folders_root.clone()]));
        let server = LspServer::new(config);

        let pos = Position {
            line: 0,
            character: 0,
        };
        let path = Path::new("src/main.kt");

        // The triggering request itself must be rejected as still starting
        // (same contract as Rust's own `experimental/serverStatus`, Issue
        // #164 review "a1") — the fake server hasn't sent
        // `workspaceImportState` yet at the instant this fires.
        match server.hover(path, pos).await {
            Err(Error::Unavailable(_)) => {}
            other => {
                panic!("expected the first request to be rejected as still starting, got {other:?}")
            }
        }

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while server.state() != LspState::Ready {
            assert!(
                std::time::Instant::now() < deadline,
                "kotlin-lsp fake never reached Ready (state: {:?})",
                server.state()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // A second `hover` — now that the entry is `Ready` — should
        // actually reach the fake server and get its canned response.
        let hover = server
            .hover(path, pos)
            .await
            .expect("hover")
            .expect("fake kotlin-lsp returned a hover");
        assert_eq!(hover.contents, "hover text");
        // A third call, same file, must not send a second `didOpen`.
        let _ = server.hover(path, pos).await;

        let messages = read_logged_messages(&log_path);
        let initialize = messages
            .iter()
            .find(|m| m.get("method").and_then(Value::as_str) == Some("initialize"))
            .expect("initialize was logged");
        let folders = initialize["params"]["workspaceFolders"]
            .as_array()
            .expect("workspaceFolders present in initialize params");
        assert_eq!(folders.len(), 1, "{folders:?}");
        let expected_uri = convert::path_to_file_uri(&root).unwrap().to_string();
        assert_eq!(folders[0]["uri"], expected_uri);
        // b6/b8: unlike Rust (`ReadinessSignal::RustServerStatus`), Kotlin's
        // own readiness signal needs no extra capability advertisement —
        // kotlin-lsp sends `intellij/workspaceImportState` unconditionally.
        assert!(
            initialize["params"]["capabilities"]
                .get("experimental")
                .is_none(),
            "Kotlin's initialize must not advertise experimental.serverStatusNotification: {:?}",
            initialize["params"]["capabilities"]
        );

        let did_opens: Vec<&Value> = messages
            .iter()
            .filter(|m| m.get("method").and_then(Value::as_str) == Some("textDocument/didOpen"))
            .collect();
        assert_eq!(
            did_opens.len(),
            1,
            "expected exactly one didOpen for src/main.kt across three hover calls, got {did_opens:?}"
        );
        assert_eq!(
            did_opens[0]["params"]["textDocument"]["languageId"],
            "kotlin"
        );
        assert_eq!(did_opens[0]["params"]["textDocument"]["version"], 1);
        assert_eq!(
            did_opens[0]["params"]["textDocument"]["text"],
            "fun main() {}\n"
        );

        server.stop().await;
    }

    /// Issue #246 fix-up c1/c3: an empty `workspace_folders_resolver`
    /// answer omits `workspaceFolders`, and a path `request_path_filter`
    /// rejects answers empty with neither a `didOpen` nor a request.
    #[cfg(unix)]
    #[tokio::test]
    async fn request_path_filter_answers_empty_without_touching_the_server() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("src")).expect("mkdir src");
        std::fs::create_dir_all(dir.path().join("other")).expect("mkdir other");
        std::fs::write(dir.path().join("src/main.kt"), "fun main() {}\n").expect("write");
        std::fs::write(dir.path().join("other/x.kt"), "fun x() {}\n").expect("write");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_kotlin_lsp(dir.path(), "fake-lsp.py", &log_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");

        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::IntellijWorkspaceImport);
        config.open_documents_language_id = Some("kotlin".to_string());
        config.workspace_folders_resolver = Some(Arc::new(Vec::new));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_by_filter = Arc::clone(&seen);
        config.request_path_filter = Some(Arc::new(move |path: &Path| {
            seen_by_filter.lock().unwrap().push(path.to_path_buf());
            path.starts_with("other").then(|| "src".to_string())
        }));
        let server = LspServer::new(config);
        let pos = Position {
            line: 0,
            character: 0,
        };
        let rejected = Path::new("other/x.kt");

        // Still starting: rejected as such before the filter is asked.
        match server.hover(rejected, pos).await {
            Err(Error::Unavailable(_)) => {}
            other => panic!("expected starting, got {other:?}"),
        }
        assert!(seen.lock().unwrap().is_empty());
        wait_for_kotlin_ready(&server).await;

        let not_served = |err: Error| matches!(err, Error::NotServed { reason } if reason == "src");
        assert!(not_served(server.hover(rejected, pos).await.unwrap_err()));
        assert!(not_served(
            server.definition(rejected, pos).await.unwrap_err()
        ));
        assert!(not_served(
            server.outgoing_calls(rejected, pos).await.unwrap_err()
        ));
        assert!(not_served(
            server.incoming_calls(rejected, pos).await.unwrap_err()
        ));
        let hover = server
            .hover(Path::new("src/main.kt"), pos)
            .await
            .expect("hover")
            .expect("the allowed path reaches the server");
        assert_eq!(hover.contents, "hover text");
        assert_eq!(seen.lock().unwrap().len(), 5);

        let messages = read_logged_messages(&log_path);
        let initialize = messages
            .iter()
            .find(|m| m.get("method").and_then(Value::as_str) == Some("initialize"))
            .expect("initialize was logged");
        assert!(
            initialize["params"].get("workspaceFolders").is_none(),
            "{initialize:?}"
        );
        let touched_other: Vec<&Value> = messages
            .iter()
            .filter(|m| {
                m["params"]["textDocument"]["uri"]
                    .as_str()
                    .is_some_and(|uri| uri.ends_with("/other/x.kt"))
            })
            .collect();
        assert!(touched_other.is_empty(), "{touched_other:?}");

        server.stop().await;
    }

    /// Polls `server.state()` until [`LspState::Ready`], for the Kotlin
    /// fake-server tests below — factored out since several of them need to
    /// reach `Ready` more than once (a restart, say).
    #[cfg(unix)]
    async fn wait_for_kotlin_ready(server: &LspServer) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while server.state() != LspState::Ready {
            assert!(
                std::time::Instant::now() < deadline,
                "kotlin-lsp fake never reached Ready (state: {:?})",
                server.state()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Review fix m1 (2026-09-29): `routes::lsp::hover` asks `hover` and
    /// `definition` of the SAME path CONCURRENTLY (`tokio::join!`) — before
    /// this fix, `ensure_document_open`'s plain "is it in the set yet"
    /// check raced: both could see "not opened" and either double-send
    /// `didOpen`, or (worse) one could send its real request before the
    /// other's `didOpen` had actually gone out, which kotlin-lsp answers
    /// `null` to for a `jvmMain`-rooted file (docs/design.md §8's own
    /// measurement). The per-path `tokio::sync::OnceCell` must make both
    /// converge on the SAME attempt and await it.
    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_hover_and_definition_send_did_open_exactly_once() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("src")).expect("mkdir src");
        std::fs::write(dir.path().join("src/main.kt"), "fun main() {}\n").expect("write main.kt");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_kotlin_lsp(dir.path(), "fake-kotlin-lsp.py", &log_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");

        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::IntellijWorkspaceImport);
        config.open_documents_language_id = Some("kotlin".to_string());
        let server = LspServer::new(config);

        let pos = Position {
            line: 0,
            character: 0,
        };
        let path = Path::new("src/main.kt");

        let _ = server.hover(path, pos).await; // triggers the spawn
        wait_for_kotlin_ready(&server).await;

        let (hover_result, definition_result) =
            tokio::join!(server.hover(path, pos), server.definition(path, pos));
        hover_result.expect("hover ok");
        definition_result.expect("definition ok");

        let messages = read_logged_messages(&log_path);
        let did_opens: Vec<&Value> = messages
            .iter()
            .filter(|m| m.get("method").and_then(Value::as_str) == Some("textDocument/didOpen"))
            .collect();
        assert_eq!(
            did_opens.len(),
            1,
            "expected exactly one didOpen despite concurrent hover+definition, got {did_opens:?}"
        );

        server.stop().await;
    }

    /// Review fix b6: a file that can't be read must not block the request
    /// it was about to `didOpen` for — the request still reaches the
    /// language server (which answers whatever it answers for a file it
    /// was never told about), and no `didOpen` is sent at all.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_that_cannot_be_read_does_not_block_the_request_or_send_did_open() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("src")).expect("mkdir src");
        // Deliberately never written to disk.
        let log_path = dir.path().join("messages.log");
        let script = write_fake_kotlin_lsp(dir.path(), "fake-kotlin-lsp.py", &log_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");

        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::IntellijWorkspaceImport);
        config.open_documents_language_id = Some("kotlin".to_string());
        let server = LspServer::new(config);

        let pos = Position {
            line: 0,
            character: 0,
        };
        let path = Path::new("src/missing.kt");

        let _ = server.hover(path, pos).await; // triggers the spawn
        wait_for_kotlin_ready(&server).await;

        let hover = server
            .hover(path, pos)
            .await
            .expect("the hover REQUEST itself must still succeed");
        assert_eq!(
            hover.expect("fake kotlin-lsp still answers").contents,
            "hover text"
        );

        let messages = read_logged_messages(&log_path);
        assert!(
            messages
                .iter()
                .all(|m| m.get("method").and_then(Value::as_str) != Some("textDocument/didOpen")),
            "must not have sent didOpen for a file that couldn't be read: {messages:?}"
        );

        server.stop().await;
    }

    /// Review fix b6: `opened_documents` lives on [`Session`], not
    /// [`LspServer`] itself, so a restart (a fresh process) must re-open a
    /// file the next time it's touched, same as this crate's own doc
    /// already promised.
    #[cfg(unix)]
    #[tokio::test]
    async fn restart_resends_did_open_for_the_same_file() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("src")).expect("mkdir src");
        std::fs::write(dir.path().join("src/main.kt"), "fun main() {}\n").expect("write main.kt");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_kotlin_lsp(dir.path(), "fake-kotlin-lsp.py", &log_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");

        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::IntellijWorkspaceImport);
        config.open_documents_language_id = Some("kotlin".to_string());
        let server = LspServer::new(config);

        let pos = Position {
            line: 0,
            character: 0,
        };
        let path = Path::new("src/main.kt");

        let _ = server.hover(path, pos).await;
        wait_for_kotlin_ready(&server).await;
        server.hover(path, pos).await.expect("hover ok");

        server.restart().await;

        let _ = server.hover(path, pos).await; // rejected as starting again
        wait_for_kotlin_ready(&server).await;
        server
            .hover(path, pos)
            .await
            .expect("hover ok after restart");

        let messages = read_logged_messages(&log_path);
        let did_opens: Vec<&Value> = messages
            .iter()
            .filter(|m| m.get("method").and_then(Value::as_str) == Some("textDocument/didOpen"))
            .collect();
        assert_eq!(
            did_opens.len(),
            2,
            "expected didOpen once per spawn (2 spawns across the restart), got {did_opens:?}"
        );

        server.stop().await;
    }

    /// Review fix b2 (2026-09-29): `workspace_folders_resolver` must be
    /// invoked fresh on EVERY spawn attempt, not just once when the
    /// `LspConfig` was built — otherwise a restart (a push-follow head
    /// update) after the worktree's build files moved would keep
    /// advertising a stale `workspaceFolders` forever.
    #[cfg(unix)]
    #[tokio::test]
    async fn restart_recomputes_workspace_folders_from_the_resolver() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_kotlin_lsp(dir.path(), "fake-kotlin-lsp.py", &log_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");

        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::IntellijWorkspaceImport);
        let call_count = Arc::new(AtomicU32::new(0));
        let resolver_calls = Arc::clone(&call_count);
        let resolver_root = root.clone();
        config.workspace_folders_resolver = Some(Arc::new(move || {
            resolver_calls.fetch_add(1, Ordering::SeqCst);
            vec![resolver_root.clone()]
        }));
        let server = LspServer::new(config);

        server.ensure_started().await.expect("ensure_started");
        assert_eq!(
            call_count.load(Ordering::SeqCst),
            1,
            "resolver should run once for the first spawn"
        );

        server.restart().await;
        server
            .ensure_started()
            .await
            .expect("ensure_started after restart");
        assert_eq!(
            call_count.load(Ordering::SeqCst),
            2,
            "resolver should run again for the spawn after restart, not stay frozen at its first result"
        );

        server.stop().await;
    }

    /// Review fix b1: `outgoing_calls`'s own `to.uri` gets the same `file:`
    /// gate `definition` already has (Issue #245) — one `jar:` callee
    /// (kotlin-lsp's own shape for a stdlib call target) must be dropped,
    /// not turn the WHOLE `outgoing_calls` call into a `Protocol` error.
    #[cfg(unix)]
    #[tokio::test]
    async fn outgoing_calls_drops_a_jar_callee_and_keeps_the_file_one() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("src")).expect("mkdir src");
        std::fs::write(dir.path().join("src/main.kt"), "fun main() {}\n").expect("write main.kt");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_kotlin_lsp(dir.path(), "fake-kotlin-lsp.py", &log_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");

        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.readiness_signal = Some(ReadinessSignal::IntellijWorkspaceImport);
        config.open_documents_language_id = Some("kotlin".to_string());
        let server = LspServer::new(config);

        let pos = Position {
            line: 0,
            character: 0,
        };
        let path = Path::new("src/main.kt");

        let _ = server.hover(path, pos).await; // triggers the spawn
        wait_for_kotlin_ready(&server).await;

        let calls = server
            .outgoing_calls(path, pos)
            .await
            .expect("outgoing_calls must not fail over the jar: callee");
        let names: Vec<&str> = calls.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(
            names,
            vec!["realCall"],
            "expected the jar: callee to be dropped, keeping only the file: one"
        );

        server.stop().await;
    }

    /// How [`write_fake_sourcekit_lsp`]'s fake behaves.
    #[cfg(unix)]
    #[derive(Clone, Copy)]
    struct FakeSk {
        /// `workspace/synchronize`: `"wait"` (answer once `release_path`
        /// exists — "indexing finished"), `"error"` (a JSON-RPC error at
        /// once — an older server), `"never"`, or `"exit"` (the process
        /// exits as soon as it's asked — "crashed while indexing").
        sync: &'static str,
        /// `shutdown`: `"now"`, `"delay"` (answer after 1s), or
        /// `"after_release"` (only once `release_path` exists — like
        /// sourcekit-lsp, which answers after its indexing is done).
        shutdown: &'static str,
        /// Start a `sleep 300` grandchild at `initialize`, in a session (and
        /// so a process group) of its own via `os.setsid()`, and write its
        /// pid to `<log_path>.child` — standing in for sourcekit-lsp's
        /// `swift-build`, which a group kill doesn't reach either (re-review
        /// "a2'"). Like sourcekit-lsp, the fake takes it down when its stdin
        /// hits EOF.
        grandchild: bool,
    }

    #[cfg(unix)]
    impl Default for FakeSk {
        fn default() -> Self {
            FakeSk {
                sync: "wait",
                shutdown: "now",
                grandchild: false,
            }
        }
    }

    /// A fake sourcekit-lsp for the Swift-only launch settings
    /// (docs/design.md §8 "Swift"): logs every message's method (plus the
    /// file name and version for `textDocument/didOpen`/`didClose`) to
    /// `log_path`, answers `initialize` and `textDocument/hover` (`null`),
    /// and answers `workspace/synchronize`/`shutdown` per `fake`.
    #[cfg(unix)]
    fn write_fake_sourcekit_lsp(
        dir: &std::path::Path,
        log_path: &std::path::Path,
        release_path: &std::path::Path,
        fake: FakeSk,
    ) -> std::path::PathBuf {
        let log_path_str = log_path.display().to_string();
        let release_path_str = release_path.display().to_string();
        let FakeSk {
            sync,
            shutdown,
            grandchild,
        } = fake;
        let grandchild = if grandchild { "True" } else { "False" };
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, os, threading, time, subprocess

LOG_PATH = "{log_path_str}"
RELEASE_PATH = "{release_path_str}"
SYNC = "{sync}"
SHUTDOWN = "{shutdown}"
GRANDCHILD = {grandchild}
lock = threading.Lock()

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    length = int(headers[b"content-length"])
    return sys.stdin.buffer.read(length)

def write_message(obj):
    body = json.dumps(obj).encode()
    with lock:
        sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
        sys.stdout.buffer.flush()

def answer_after_release(msg_id, result):
    while not os.path.exists(RELEASE_PATH):
        time.sleep(0.02)
    write_message({{"jsonrpc": "2.0", "id": msg_id, "result": result}})

def answer_after(msg_id, seconds):
    time.sleep(seconds)
    write_message({{"jsonrpc": "2.0", "id": msg_id, "result": None}})

log = open(LOG_PATH, "a")
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method", "<response>")
    if method == "textDocument/didOpen":
        td = msg["params"]["textDocument"]
        log.write("didOpen %s %s %d\n" % (td["uri"].rsplit("/", 1)[-1], td["languageId"], td["version"]))
    elif method == "textDocument/didClose":
        log.write("didClose %s\n" % msg["params"]["textDocument"]["uri"].rsplit("/", 1)[-1])
    else:
        log.write(method + "\n")
    log.flush()
    if method == "initialize":
        if GRANDCHILD:
            child = subprocess.Popen(["sleep", "300"], preexec_fn=os.setsid)
            with open(LOG_PATH + ".child", "w") as f:
                f.write(str(child.pid))
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "workspace/synchronize":
        if SYNC == "error":
            write_message({{"jsonrpc": "2.0", "id": msg["id"], "error": {{"code": -32601, "message": "method not found"}}}})
        elif SYNC == "exit":
            os._exit(3)
        elif SYNC == "wait":
            threading.Thread(target=answer_after_release, args=(msg["id"], {{}}), daemon=True).start()
    elif method == "textDocument/hover":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "shutdown":
        if SHUTDOWN == "delay":
            threading.Thread(target=answer_after, args=(msg["id"], 1.0), daemon=True).start()
        elif SHUTDOWN == "after_release":
            threading.Thread(target=answer_after_release, args=(msg["id"], None), daemon=True).start()
        else:
            write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
if GRANDCHILD:
    child.kill()
"#
        );
        let path = dir.join("fake-sourcekit-lsp.py");
        std::fs::write(&path, script).expect("write fake sourcekit-lsp script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[cfg(unix)]
    fn swift_like_config(dir: &std::path::Path, script: &std::path::Path) -> LspConfig {
        let mut config = LspConfig::new(dir.to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.open_documents_language_id = Some("swift".to_string());
        config.readiness_request = Some(ReadinessRequest {
            method: "workspace/synchronize".to_string(),
            params: json!({"index": true}),
            timeout: Duration::from_secs(600),
        });
        config.kill_process_tree = true;
        config
    }

    /// A fake language server with a descendant (`sleep 60`, its pid in
    /// `grandchild.pid`) whose `shutdown` takes `shutdown_secs` to answer, so
    /// a test can drop a `restart` while the shutdown is under way (Issue
    /// #623).
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn write_fake_server_with_descendant(
        dir: &std::path::Path,
        shutdown_secs: f64,
    ) -> std::path::PathBuf {
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, time, subprocess, os

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line == b"":
            return None
        if line in (b"\r\n", b"\n"):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    return json.loads(sys.stdin.buffer.read(int(headers[b"content-length"])))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

child = subprocess.Popen(["sleep", "60"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
pid_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "grandchild.pid")
with open(pid_path + ".tmp", "w") as f:
    f.write(str(child.pid))
os.rename(pid_path + ".tmp", pid_path)

while True:
    msg = read_message()
    if msg is None:
        break
    method = msg.get("method")
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "shutdown":
        time.sleep({shutdown_secs})
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#
        );
        let path = dir.join("fake-server-with-descendant.py");
        std::fs::write(&path, script).expect("write fake server script");
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }

    /// Starts the fake server above (with `kill_descendants`) and returns it
    /// with the pid of its descendant.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    async fn started_server_with_descendant(root: &std::path::Path) -> (LspServer, i32) {
        let script = write_fake_server_with_descendant(root, 1.0);
        let mut config = LspConfig::new(root.to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.request_timeout = Duration::from_secs(5);
        config.kill_descendants = true;
        let server = LspServer::new(config);
        server.ensure_started().await.expect("ensure_started");
        let pid_path = root.join("grandchild.pid");
        for _ in 0..300 {
            if pid_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid = std::fs::read_to_string(&pid_path)
            .expect("descendant pid")
            .trim()
            .parse()
            .unwrap();
        (server, pid)
    }

    /// Whether `pid` is gone, polling up to `secs` seconds.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    async fn pid_gone_within(pid: i32, secs: u64) -> bool {
        for _ in 0..secs * 50 {
            // SAFETY: signal 0 only checks whether the pid exists.
            if unsafe { libc::kill(pid, 0) } != 0 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    /// Issue #623: a `restart` dropped halfway (the poller's tick at Ctrl+C)
    /// still lets the shutdown note and kill the process's descendants.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn a_restart_dropped_midway_still_kills_the_descendants() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let (server, pid) = started_server_with_descendant(&root).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(200), server.restart())
                .await
                .is_err(),
            "the fake's shutdown takes a second, so the restart must still be running"
        );
        assert!(pid_gone_within(pid, 10).await, "the descendant outlived it");
    }

    /// Issue #622: the orphan ledger lists a running server and its
    /// descendant, and a normal stop leaves no ledger file behind.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn a_normal_stop_removes_the_orphan_ledger_file() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let ledger_dir = root.join("ledger");
        let ledger = Arc::new(crate::orphans::OrphanLedger::new(ledger_dir.clone()).unwrap());
        let script = write_fake_server_with_descendant(&root, 0.0);
        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.request_timeout = Duration::from_secs(5);
        config.kill_descendants = true;
        config.orphan_ledger = Some(Arc::clone(&ledger));
        let server = LspServer::new(config);
        server.ensure_started().await.expect("ensure_started");
        let pid_path = root.join("grandchild.pid");
        for _ in 0..300 {
            if pid_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let pid: i32 = std::fs::read_to_string(&pid_path)
            .expect("descendant pid")
            .trim()
            .parse()
            .unwrap();

        let snapshot = Arc::clone(&ledger);
        tokio::task::spawn_blocking(move || snapshot.snapshot())
            .await
            .unwrap();
        let files: Vec<_> = std::fs::read_dir(&ledger_dir)
            .expect("ledger dir")
            .flatten()
            .collect();
        assert_eq!(files.len(), 1);
        let json: Value = serde_json::from_slice(&std::fs::read(files[0].path()).unwrap()).unwrap();
        let listed: Vec<i64> = json["roots"][0]["procs"]
            .as_array()
            .expect("procs")
            .iter()
            .map(|p| p["pid"].as_i64().unwrap())
            .collect();
        assert!(listed.contains(&(pid as i64)), "{json}");

        server.stop().await;
        assert!(pid_gone_within(pid, 10).await, "the descendant outlived it");
        assert_eq!(std::fs::read_dir(&ledger_dir).unwrap().count(), 0);
    }

    /// Issue #623: a `stop` after a dropped `restart` waits for the shutdown
    /// that restart started, and the state ends `Off`.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[tokio::test]
    async fn stop_waits_for_the_shutdown_of_a_dropped_restart() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let (server, pid) = started_server_with_descendant(&root).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(200), server.restart())
                .await
                .is_err()
        );
        server.stop().await;
        assert!(
            pid_gone_within(pid, 1).await,
            "stop returned before the descendant was killed"
        );
        assert_eq!(server.state(), LspState::Off);
        // Nothing unfinished is left (a finished entry may linger for a
        // moment on a multi-thread runtime: the task marks it done, then
        // sweeps).
        assert!(!server.has_process_to_stop());
    }

    #[cfg(unix)]
    async fn wait_for_state(server: &LspServer, want: LspState) {
        for _ in 0..500 {
            if server.state() == want {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("state never became {want:?} (still {:?})", server.state());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_readiness_request_keeps_the_entry_starting_until_it_is_answered() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let release_path = root.join("release");
        let script = write_fake_sourcekit_lsp(&root, &log_path, &release_path, FakeSk::default());
        std::fs::write(root.join("a.swift"), "func f() {}\n").unwrap();
        let server = LspServer::new(swift_like_config(&root, &script));
        let pos = Position {
            line: 0,
            character: 5,
        };

        server.ensure_started().await.expect("ensure_started");
        assert_eq!(server.state(), LspState::Starting);
        match server.hover(Path::new("a.swift"), pos).await {
            Err(Error::Unavailable(_)) => {}
            other => panic!("expected a still-starting rejection, got {other:?}"),
        }

        std::fs::write(&release_path, "").unwrap();
        wait_for_state(&server, LspState::Ready).await;

        server
            .hover(Path::new("a.swift"), pos)
            .await
            .expect("hover");
        server
            .hover(Path::new("a.swift"), pos)
            .await
            .expect("hover");
        server.stop().await;

        let log = std::fs::read_to_string(&log_path).unwrap();
        let lines: Vec<&str> = log.lines().collect();
        assert_eq!(
            lines[..6],
            [
                "initialize",
                "initialized",
                "workspace/synchronize",
                "didOpen a.swift swift 1",
                "textDocument/hover",
                "textDocument/hover",
            ],
            "didOpen must go out exactly once, before the first request into the file: {lines:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_error_answer_to_the_readiness_request_still_means_ready() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let script = write_fake_sourcekit_lsp(
            &root,
            &log_path,
            &root.join("release"),
            FakeSk {
                sync: "error",
                ..FakeSk::default()
            },
        );
        let server = LspServer::new(swift_like_config(&root, &script));

        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_restart_while_the_readiness_request_is_pending_opens_documents_again() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let release_path = root.join("release");
        let script = write_fake_sourcekit_lsp(&root, &log_path, &release_path, FakeSk::default());
        std::fs::write(root.join("a.swift"), "func f() {}\n").unwrap();
        let server = LspServer::new(swift_like_config(&root, &script));
        let pos = Position {
            line: 0,
            character: 5,
        };

        server.ensure_started().await.expect("ensure_started");
        // The first spawn's pending `workspace/synchronize` must not mark
        // anything ready once it's been restarted away.
        server.restart().await;
        assert_eq!(server.state(), LspState::Off);

        std::fs::write(&release_path, "").unwrap();
        server
            .ensure_started()
            .await
            .expect("second ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        server
            .hover(Path::new("a.swift"), pos)
            .await
            .expect("hover");
        server.stop().await;

        let log = std::fs::read_to_string(&log_path).unwrap();
        assert_eq!(
            log.lines().filter(|l| l.starts_with("didOpen ")).count(),
            1,
            "only the second process was ever asked about a.swift: {log}"
        );
    }

    /// Issue #246 review "a3" (i): a restart whose old process is slow to
    /// answer `shutdown` must not overwrite the state of a NEW process the
    /// next request started in the meantime.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_restart_does_not_clobber_a_process_started_while_it_was_shutting_down() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let release_path = root.join("release");
        std::fs::write(&release_path, "").unwrap();
        let script = write_fake_sourcekit_lsp(
            &root,
            &log_path,
            &release_path,
            FakeSk {
                shutdown: "delay",
                ..FakeSk::default()
            },
        );
        let server = Arc::new(LspServer::new(swift_like_config(&root, &script)));
        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;

        let restarting = {
            let server = Arc::clone(&server);
            tokio::spawn(async move { server.restart().await })
        };
        // Let the restart take the old session and start waiting on its
        // (1s) `shutdown`, then start a new process under it.
        tokio::time::sleep(Duration::from_millis(200)).await;
        server
            .ensure_started()
            .await
            .expect("second ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        restarting.await.unwrap();

        assert_eq!(
            server.state(),
            LspState::Ready,
            "the restart's final write must not hide the new process"
        );
        server.stop().await;
    }

    /// Issue #246 review "a2"/"a3" (ii): stopping a process whose readiness
    /// request is still pending doesn't wait on a `shutdown` it won't answer,
    /// and takes its whole process tree down with it.
    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_while_indexing_kills_the_whole_tree_without_waiting() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let script = write_fake_sourcekit_lsp(
            &root,
            &log_path,
            &root.join("release"),
            FakeSk {
                shutdown: "after_release",
                grandchild: true,
                ..FakeSk::default()
            },
        );
        let server = LspServer::new(swift_like_config(&root, &script));
        server.ensure_started().await.expect("ensure_started");
        assert_eq!(server.state(), LspState::Starting);
        let child_pid_path = root.join("messages.log.child");
        for _ in 0..200 {
            if child_pid_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let child_pid: i32 = std::fs::read_to_string(&child_pid_path)
            .expect("grandchild pid")
            .trim()
            .parse()
            .unwrap();

        let started = std::time::Instant::now();
        server.stop().await;
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "stop waited on a graceful shutdown: {:?}",
            started.elapsed()
        );
        assert_eq!(server.state(), LspState::Off);
        let mut alive = true;
        for _ in 0..100 {
            // SAFETY: signal 0 only checks whether the pid exists.
            alive = unsafe { libc::kill(child_pid, 0) } == 0;
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!alive, "the language server's own child outlived it");
        let log = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            !log.contains("shutdown"),
            "no graceful shutdown was attempted: {log}"
        );
        assert!(
            !log.contains("exit"),
            "stdin EOF, not `exit`, ended it: {log}"
        );
    }

    /// Issue #246 re-review "c3": once the readiness request times out the
    /// server counts as ready, but it still hasn't answered — a stop must
    /// still skip the graceful shutdown it would wait on.
    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_after_a_readiness_timeout_still_skips_the_graceful_shutdown() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let script = write_fake_sourcekit_lsp(
            &root,
            &log_path,
            &root.join("release"),
            FakeSk {
                sync: "never",
                shutdown: "after_release",
                ..FakeSk::default()
            },
        );
        let mut config = swift_like_config(&root, &script);
        if let Some(request) = config.readiness_request.as_mut() {
            request.timeout = Duration::from_millis(300);
        }
        let server = LspServer::new(config);
        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;

        let started = std::time::Instant::now();
        server.stop().await;
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        let log = std::fs::read_to_string(&log_path).unwrap();
        assert!(!log.contains("shutdown"), "{log}");
    }

    /// Issue #246 review "b1".
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unanswered_readiness_request_gives_up_after_its_timeout() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let script = write_fake_sourcekit_lsp(
            &root,
            &log_path,
            &root.join("release"),
            FakeSk {
                sync: "never",
                ..FakeSk::default()
            },
        );
        let mut config = swift_like_config(&root, &script);
        if let Some(request) = config.readiness_request.as_mut() {
            request.timeout = Duration::from_millis(300);
        }
        let server = LspServer::new(config);
        server.ensure_started().await.expect("ensure_started");
        assert_eq!(server.state(), LspState::Starting);
        wait_for_state(&server, LspState::Ready).await;
        server.stop().await;
    }

    /// Issue #246 review "b2": a process that dies while indexing, every
    /// time, ends up `Failed` like one that can't even initialize.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_that_keeps_dying_while_indexing_ends_up_failed() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let script = write_fake_sourcekit_lsp(
            &root,
            &log_path,
            &root.join("release"),
            FakeSk {
                sync: "exit",
                ..FakeSk::default()
            },
        );
        let server = LspServer::new(swift_like_config(&root, &script));
        for _ in 0..MAX_CONSECUTIVE_START_FAILURES {
            if server.ensure_started().await.is_err() {
                break;
            }
            for _ in 0..500 {
                if matches!(server.state(), LspState::Off | LspState::Failed) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        assert_eq!(server.state(), LspState::Failed, "{:?}", server.failure());
        assert!(
            server.failure().unwrap_or_default().contains("indexing"),
            "{:?}",
            server.failure()
        );
    }

    /// Issue #246 review "b3": a file changed on disk (same head) is
    /// reopened with the next version.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_changed_on_disk_is_closed_and_reopened_with_the_next_version() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().unwrap();
        let log_path = root.join("messages.log");
        let release_path = root.join("release");
        std::fs::write(&release_path, "").unwrap();
        let script = write_fake_sourcekit_lsp(&root, &log_path, &release_path, FakeSk::default());
        std::fs::write(root.join("a.swift"), "func f() {}\n").unwrap();
        let server = LspServer::new(swift_like_config(&root, &script));
        let pos = Position {
            line: 0,
            character: 5,
        };
        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;

        server
            .hover(Path::new("a.swift"), pos)
            .await
            .expect("hover");
        server
            .hover(Path::new("a.swift"), pos)
            .await
            .expect("hover");
        std::fs::write(root.join("a.swift"), "func f() {}\nfunc g() {}\n").unwrap();
        server
            .hover(Path::new("a.swift"), pos)
            .await
            .expect("hover");
        server.stop().await;

        let log = std::fs::read_to_string(&log_path).unwrap();
        let documents: Vec<&str> = log
            .lines()
            .filter(|l| l.starts_with("didOpen ") || l.starts_with("didClose "))
            .collect();
        assert_eq!(
            documents,
            [
                "didOpen a.swift swift 1",
                "didClose a.swift",
                "didOpen a.swift swift 2"
            ],
            "{log}"
        );
    }

    #[test]
    fn readiness_response_applies_only_to_the_same_attempt_while_starting() {
        let mut inner = StateInner {
            state: LspState::Starting,
            failure: None,
            notification_received: false,
            attempt: 3,
            roslyn_restore_seen: false,
            roslyn_awaiting_reload: false,
            roslyn_files: RoslynFileLoads::default(),
            clangd_indexing: false,
            jdtls_service_ready: false,
            jdtls_searches: Vec::new(),
            jdtls_import_failed: false,
            jdtls_import_event: None,
            roslyn_load_failures: Vec::new(),
            launch_warning: None,
            works: WorkList::default(),
        };
        assert!(readiness_response_applies(3, &inner));
        assert!(!readiness_response_applies(2, &inner));
        inner.state = LspState::Off;
        assert!(!readiness_response_applies(3, &inner));
        inner.state = LspState::Failed;
        assert!(!readiness_response_applies(3, &inner));
    }

    // -- generation_is_current (Issue #164 review "b1") --------------------

    #[test]
    fn generation_is_current_true_only_for_a_matching_snapshot() {
        let generation = AtomicU64::new(5);
        assert!(generation_is_current(&generation, 5));
        assert!(!generation_is_current(&generation, 4));
        generation.fetch_add(1, Ordering::SeqCst);
        assert!(!generation_is_current(&generation, 5));
        assert!(generation_is_current(&generation, 6));
    }

    // -- ready_escape_hatch_applies (Issue #164 review "m1") ----------------

    #[test]
    fn ready_escape_hatch_applies_when_the_attempt_matches_starting_with_no_notification() {
        let inner = StateInner {
            state: LspState::Starting,
            failure: None,
            notification_received: false,
            attempt: 1,
            roslyn_restore_seen: false,
            roslyn_awaiting_reload: false,
            roslyn_files: RoslynFileLoads::default(),
            clangd_indexing: false,
            jdtls_service_ready: false,
            jdtls_searches: Vec::new(),
            jdtls_import_failed: false,
            jdtls_import_event: None,
            roslyn_load_failures: Vec::new(),
            launch_warning: None,
            works: WorkList::default(),
        };
        assert!(ready_escape_hatch_applies(1, &inner));
    }

    #[test]
    fn ready_escape_hatch_does_not_apply_to_a_stale_attempt() {
        // The exact sequence the reviewer reproduced: spawn #1's own timer
        // (`expected_attempt: 1`) must not fire against spawn #2's state
        // (`attempt: 2`, freshly `begin_starting`'d, so `Starting` with no
        // notification yet either — the same shape #1's timer would have
        // matched had `attempt` not moved).
        let inner = StateInner {
            state: LspState::Starting,
            failure: None,
            notification_received: false,
            attempt: 2,
            roslyn_restore_seen: false,
            roslyn_awaiting_reload: false,
            roslyn_files: RoslynFileLoads::default(),
            clangd_indexing: false,
            jdtls_service_ready: false,
            jdtls_searches: Vec::new(),
            jdtls_import_failed: false,
            jdtls_import_event: None,
            roslyn_load_failures: Vec::new(),
            launch_warning: None,
            works: WorkList::default(),
        };
        assert!(!ready_escape_hatch_applies(1, &inner));
    }

    #[test]
    fn ready_escape_hatch_does_not_apply_once_a_notification_arrived() {
        let inner = StateInner {
            state: LspState::Starting,
            failure: None,
            notification_received: true,
            attempt: 1,
            roslyn_restore_seen: false,
            roslyn_awaiting_reload: false,
            roslyn_files: RoslynFileLoads::default(),
            clangd_indexing: false,
            jdtls_service_ready: false,
            jdtls_searches: Vec::new(),
            jdtls_import_failed: false,
            jdtls_import_event: None,
            roslyn_load_failures: Vec::new(),
            launch_warning: None,
            works: WorkList::default(),
        };
        assert!(!ready_escape_hatch_applies(1, &inner));
    }

    #[test]
    fn ready_escape_hatch_does_not_apply_once_state_moved_on_its_own() {
        for state in [LspState::Ready, LspState::Failed, LspState::Off] {
            let inner = StateInner {
                state,
                failure: None,
                notification_received: false,
                attempt: 1,
                roslyn_restore_seen: false,
                roslyn_awaiting_reload: false,
                roslyn_files: RoslynFileLoads::default(),
                clangd_indexing: false,
                jdtls_service_ready: false,
                jdtls_searches: Vec::new(),
                jdtls_import_failed: false,
                jdtls_import_event: None,
                roslyn_load_failures: Vec::new(),
                launch_warning: None,
                works: WorkList::default(),
            };
            assert!(!ready_escape_hatch_applies(1, &inner));
        }
    }

    // -- parse_server_status (Issue #164 review "b7") ----------------------

    #[test]
    fn parse_server_status_parses_ok_and_quiescent() {
        let status = parse_server_status(&json!({"health": "ok", "quiescent": true})).unwrap();
        assert_eq!(status.health, ServerHealth::Ok);
        assert!(status.quiescent);
        assert_eq!(status.message, None);
    }

    #[test]
    fn parse_server_status_parses_warning_with_a_message() {
        let status = parse_server_status(
            &json!({"health": "warning", "quiescent": true, "message": "slow"}),
        )
        .unwrap();
        assert_eq!(status.health, ServerHealth::Warning);
        assert_eq!(status.message, Some("slow".to_string()));
    }

    #[test]
    fn parse_server_status_parses_error() {
        let status =
            parse_server_status(&json!({"health": "error", "quiescent": true, "message": "boom"}))
                .unwrap();
        assert_eq!(status.health, ServerHealth::Error);
    }

    #[test]
    fn parse_server_status_defaults_quiescent_to_false_when_absent() {
        let status = parse_server_status(&json!({"health": "ok"})).unwrap();
        assert!(!status.quiescent);
    }

    #[test]
    fn parse_server_status_none_for_missing_health() {
        assert!(parse_server_status(&json!({"quiescent": true})).is_none());
    }

    #[test]
    fn parse_server_status_none_for_an_unknown_health_value() {
        assert!(parse_server_status(&json!({"health": "critical"})).is_none());
    }

    // -- apply_server_status (Issue #164 review "b7") ----------------------

    fn fresh_state_inner(state: LspState) -> Mutex<StateInner> {
        Mutex::new(StateInner {
            state,
            failure: None,
            notification_received: false,
            attempt: 0,
            roslyn_restore_seen: false,
            roslyn_awaiting_reload: false,
            roslyn_files: RoslynFileLoads::default(),
            clangd_indexing: false,
            jdtls_service_ready: false,
            jdtls_searches: Vec::new(),
            jdtls_import_failed: false,
            jdtls_import_event: None,
            roslyn_load_failures: Vec::new(),
            launch_warning: None,
            works: WorkList::default(),
        })
    }

    #[test]
    fn apply_server_status_starting_while_not_quiescent() {
        let state = fresh_state_inner(LspState::Ready);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Ok,
                quiescent: false,
                message: None,
            },
        );
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
    }

    #[test]
    fn apply_server_status_ready_once_quiescent_and_clears_any_failure_text() {
        let state = fresh_state_inner(LspState::Starting);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Ok,
                quiescent: true,
                message: None,
            },
        );
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Ready);
        assert_eq!(inner.failure, None);
    }

    #[test]
    fn apply_server_status_toggles_back_to_starting_after_having_been_ready() {
        // docs/design.md §8: always follows the LATEST notification —
        // quiescent can flip back to `false` after having reported `true`
        // once (measured for a missing Cargo.toml).
        let state = fresh_state_inner(LspState::Ready);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Ok,
                quiescent: false,
                message: None,
            },
        );
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
    }

    #[test]
    fn apply_server_status_warning_is_treated_as_healthy() {
        let state = fresh_state_inner(LspState::Starting);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Warning,
                quiescent: true,
                message: Some("slow index".to_string()),
            },
        );
        // `warning` never fails the entry — it's `ready` the same as `ok`,
        // just logged (this function doesn't test the `tracing::warn!`
        // call itself, only that it isn't treated as an error).
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_server_status_error_and_quiescent_moves_to_failed_with_the_message_as_reason() {
        let state = fresh_state_inner(LspState::Ready);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Error,
                quiescent: true,
                message: Some("Failed to discover workspace".to_string()),
            },
        );
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Failed);
        assert_eq!(
            inner.failure,
            Some("Failed to discover workspace".to_string())
        );
    }

    #[test]
    fn apply_server_status_error_without_quiescent_is_not_failed_yet() {
        // Not final until `quiescent` too — a transient error mid-index
        // isn't the same as the "gave up" signal `Failed` represents.
        let state = fresh_state_inner(LspState::Ready);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Error,
                quiescent: false,
                message: Some("still loading".to_string()),
            },
        );
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
    }

    #[test]
    fn apply_server_status_is_sticky_once_failed() {
        let state = fresh_state_inner(LspState::Failed);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Ok,
                quiescent: true,
                message: None,
            },
        );
        assert_eq!(
            state.lock().unwrap().state,
            LspState::Failed,
            "a later notification must not un-fail a sticky Failed entry"
        );
    }

    #[test]
    fn apply_server_status_always_marks_notification_received_even_while_sticky_failed() {
        let state = fresh_state_inner(LspState::Failed);
        apply_server_status(
            &state,
            ServerStatus {
                health: ServerHealth::Ok,
                quiescent: true,
                message: None,
            },
        );
        assert!(state.lock().unwrap().notification_received);
    }

    // -- apply_intellij_notification (Issue #245) ---------------------------

    #[test]
    fn apply_intellij_notification_finished_phase_is_ready() {
        let state = fresh_state_inner(LspState::Starting);
        apply_intellij_notification(
            &state,
            "intellij/workspaceImportState",
            &json!({"phase": "FINISHED", "folders": []}),
        );
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_intellij_notification_non_finished_phase_is_starting() {
        let state = fresh_state_inner(LspState::Ready);
        apply_intellij_notification(
            &state,
            "intellij/workspaceImportState",
            &json!({"phase": "IN_PROGRESS"}),
        );
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
    }

    #[test]
    fn apply_intellij_notification_finished_is_ready_even_when_a_folder_is_blocked() {
        // docs/design.md §8 "Kotlin" → "準備中": `BLOCKED`/a failed import
        // still counts as `ready` — kotlin-lsp is usable for whatever
        // `didOpen`ed file it can resolve on its own.
        let state = fresh_state_inner(LspState::Starting);
        apply_intellij_notification(
            &state,
            "intellij/workspaceImportState",
            &json!({
                "phase": "FINISHED",
                "folders": [{"folderUri": "file:///x", "status": "BLOCKED", "message": "noBuildSystemFound"}],
            }),
        );
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_intellij_notification_marks_notification_received_for_any_intellij_method() {
        // The 10-second escape hatch (docs/design.md §8) fires only once no
        // `intellij/`-prefixed notification has arrived at all — even one
        // that isn't `workspaceImportState` (e.g. `workspaceImportStatus`,
        // sent right at startup) must count.
        let state = fresh_state_inner(LspState::Starting);
        apply_intellij_notification(&state, "intellij/workspaceImportStatus", &json!({}));
        let inner = state.lock().unwrap();
        assert!(inner.notification_received);
        assert_eq!(
            inner.state,
            LspState::Starting,
            "an unrelated intellij/ notification must not move state on its own"
        );
    }

    #[test]
    fn apply_intellij_notification_ignores_a_non_intellij_method() {
        let state = fresh_state_inner(LspState::Starting);
        apply_intellij_notification(&state, "window/logMessage", &json!({}));
        assert!(!state.lock().unwrap().notification_received);
    }

    #[test]
    fn apply_intellij_notification_is_sticky_once_failed() {
        let state = fresh_state_inner(LspState::Failed);
        apply_intellij_notification(
            &state,
            "intellij/workspaceImportState",
            &json!({"phase": "FINISHED"}),
        );
        assert_eq!(
            state.lock().unwrap().state,
            LspState::Failed,
            "a later notification must not un-fail a sticky Failed entry"
        );
    }

    // -- apply_jdtls_language_status (Issue #269) ---------------------------

    fn jdtls_ready(state: &Mutex<StateInner>) -> Option<JdtlsTimer> {
        apply_jdtls_language_status(
            state,
            "language/status",
            &json!({"type": "ServiceReady", "message": "ServiceReady"}),
        )
    }

    fn jdtls_progress(state: &Mutex<StateInner>, token: Value, kind: &str) -> Option<JdtlsTimer> {
        let value = if kind == "end" {
            json!({"kind": "end"})
        } else {
            json!({"kind": kind, "title": "Searching..."})
        };
        apply_jdtls_language_status(
            state,
            "$/progress",
            &json!({"token": token, "value": value}),
        )
    }

    #[test]
    fn apply_jdtls_language_status_service_ready_waits_for_the_grace_timer() {
        let state = fresh_state_inner(LspState::Starting);
        assert_eq!(jdtls_ready(&state), Some(JdtlsTimer::BeginGrace));
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Starting);
        assert!(inner.notification_received && inner.jdtls_service_ready);
    }

    #[test]
    fn apply_jdtls_language_status_a_search_before_service_ready_holds_it_until_the_end() {
        let state = fresh_state_inner(LspState::Starting);
        assert_eq!(
            jdtls_progress(&state, json!("tok"), "begin"),
            Some(JdtlsTimer::SearchGuard("tok".to_string()))
        );
        // A second begin of the same token starts no second guard.
        assert_eq!(jdtls_progress(&state, json!("tok"), "begin"), None);
        // ServiceReady with a search open: no grace timer, still Starting.
        assert_eq!(jdtls_ready(&state), None);
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        assert_eq!(jdtls_progress(&state, json!("tok"), "end"), None);
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Ready);
        assert!(inner.jdtls_searches.is_empty());
    }

    #[test]
    fn apply_jdtls_language_status_end_before_service_ready_waits_for_it() {
        let state = fresh_state_inner(LspState::Starting);
        jdtls_progress(&state, json!(7), "begin");
        jdtls_progress(&state, json!(7), "end");
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        assert_eq!(jdtls_ready(&state), Some(JdtlsTimer::BeginGrace));
    }

    #[test]
    fn apply_jdtls_language_status_a_search_inside_the_grace_wait_is_waited_for() {
        let state = fresh_state_inner(LspState::Starting);
        assert_eq!(jdtls_ready(&state), Some(JdtlsTimer::BeginGrace));
        // Integer tokens work too.
        assert_eq!(
            jdtls_progress(&state, json!(3), "begin"),
            Some(JdtlsTimer::SearchGuard("3".to_string()))
        );
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        jdtls_progress(&state, json!(3), "end");
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_jdtls_language_status_two_searches_need_both_ends() {
        let state = fresh_state_inner(LspState::Starting);
        jdtls_ready(&state);
        jdtls_progress(&state, json!("a"), "begin");
        jdtls_progress(&state, json!("b"), "begin");
        jdtls_progress(&state, json!("a"), "end");
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        jdtls_progress(&state, json!("b"), "end");
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_jdtls_language_status_other_progress_changes_nothing() {
        let state = fresh_state_inner(LspState::Starting);
        jdtls_ready(&state);
        jdtls_progress(&state, json!("a"), "begin");
        // Another title, an unknown token's end, a bad token: nothing.
        assert_eq!(
            apply_jdtls_language_status(
                &state,
                "$/progress",
                &json!({"token": "b", "value": {"kind": "begin", "title": "Building"}})
            ),
            None
        );
        jdtls_progress(&state, json!("b"), "end");
        jdtls_progress(&state, json!(null), "begin");
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Starting);
        assert_eq!(inner.jdtls_searches, vec!["a".to_string()]);
    }

    #[test]
    fn apply_jdtls_language_status_a_later_search_does_not_unready_an_entry() {
        let state = fresh_state_inner(LspState::Starting);
        jdtls_ready(&state);
        state.lock().unwrap().state = LspState::Ready;
        assert_eq!(jdtls_progress(&state, json!("a"), "begin"), None);
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
        // Not remembered, so a guard has nothing to close later either.
        assert!(state.lock().unwrap().jdtls_searches.is_empty());
        jdtls_progress(&state, json!("a"), "end");
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_jdtls_language_status_search_progress_marks_the_notification() {
        // The 10-second escape hatch must not fire on a server that sent a
        // `Searching...` (its `begin` or `end`), even with no `language/status`.
        let state = fresh_state_inner(LspState::Starting);
        jdtls_progress(&state, json!("a"), "begin");
        assert!(state.lock().unwrap().notification_received);
        // The `end` of an opened token counts too (even if `begin` did not
        // set it: a state where it was cleared).
        state.lock().unwrap().notification_received = false;
        jdtls_progress(&state, json!("a"), "end");
        assert!(state.lock().unwrap().notification_received);
        // An `end` carries no title: one of an unknown token does not count.
        let state = fresh_state_inner(LspState::Starting);
        jdtls_progress(&state, json!("other"), "end");
        assert!(!state.lock().unwrap().notification_received);
        // Another title does not count.
        let state = fresh_state_inner(LspState::Starting);
        apply_jdtls_language_status(
            &state,
            "$/progress",
            &json!({"token": "b", "value": {"kind": "begin", "title": "Building"}}),
        );
        assert!(!state.lock().unwrap().notification_received);
    }

    #[test]
    fn apply_jdtls_language_status_other_types_only_mark_the_notification() {
        // `Starting` / `Started` / `ProjectStatus` (even `WARNING`, a failed
        // import) never move the state on their own — only `ServiceReady`.
        for kind in ["Starting", "Started", "ProjectStatus", "Message"] {
            let state = fresh_state_inner(LspState::Starting);
            let timer = apply_jdtls_language_status(
                &state,
                "language/status",
                &json!({"type": kind, "message": "WARNING"}),
            );
            assert_eq!(timer, None, "{kind}");
            let inner = state.lock().unwrap();
            assert_eq!(inner.state, LspState::Starting, "{kind}");
            assert!(inner.notification_received, "{kind}");
            assert!(!inner.jdtls_service_ready, "{kind}");
            // Only `ProjectStatus` marks the import warning.
            assert_eq!(inner.jdtls_import_failed, kind == "ProjectStatus", "{kind}");
        }
    }

    fn jdtls_project_status(state: &Mutex<StateInner>, message: &str) {
        apply_jdtls_language_status(
            state,
            "language/status",
            &json!({"type": "ProjectStatus", "message": message}),
        );
    }

    fn jdtls_event(state: &Mutex<StateInner>, event_type: i64) {
        apply_jdtls_language_status(
            state,
            "language/eventNotification",
            &json!({"eventType": event_type, "data": {
                "projectUri": "file:///p",
                "message": "Can't use Java 27 and Gradle 8.5 to import Gradle project p.",
                "highestJavaVersion": "21",
            }}),
        );
    }

    fn jdtls_warning(state: &Mutex<StateInner>) -> Option<LspWarning> {
        state.lock().unwrap().import_warning()
    }

    fn roslyn_log(state: &Mutex<StateInner>, root: &Path, kind: i64, message: &str) {
        apply_roslyn_load_log(state, root, &json!({"type": kind, "message": message}));
    }

    fn roslyn_error(state: &Mutex<StateInner>, root: &Path, path: &str, reason: &str) {
        roslyn_log(
            state,
            root,
            1,
            &format!("{ROSLYN_LOAD_ERROR_PREFIX}{path}: {reason}"),
        );
    }

    #[test]
    fn roslyn_load_logs_behind_an_activity_prefix_are_matched() {
        let state = fresh_state_inner(LspState::Ready);
        let root = Path::new("/w");
        roslyn_log(
            &state,
            root,
            1,
            &format!("[project/open] {ROSLYN_LOAD_ERROR_PREFIX}/w/A/A.csproj: nope"),
        );
        roslyn_log(
            &state,
            root,
            1,
            &format!("[a] [b c] {ROSLYN_LOAD_ERROR_PREFIX}/w/B/B.csproj: no"),
        );
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load A/A.csproj: nope (and 1 more project)")
        );
        roslyn_log(
            &state,
            root,
            3,
            &format!("[project/open] {ROSLYN_LOAD_OK_PREFIX}/w/A/A.csproj"),
        );
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load B/B.csproj: no")
        );
        // Not at the start (after other text): not matched.
        roslyn_log(
            &state,
            root,
            1,
            &format!("x [p] {ROSLYN_LOAD_ERROR_PREFIX}/w/C/C.csproj: z"),
        );
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load B/B.csproj: no")
        );
    }

    #[test]
    fn roslyn_load_failure_becomes_an_import_failed_warning_with_a_relative_path() {
        let state = fresh_state_inner(LspState::Ready);
        let root = Path::new("/work/tree");
        assert_eq!(jdtls_warning(&state), None);
        roslyn_error(
            &state,
            root,
            "/work/tree/Semi/Semi.csproj",
            "Project does not contain 'Compile' target.",
        );
        assert_eq!(
            jdtls_warning(&state),
            Some(LspWarning {
                kind: LspWarningKind::ImportFailed,
                reason: Some(
                    "Couldn't load Semi/Semi.csproj: Project does not contain 'Compile' target."
                        .to_string()
                ),
                java_version: None,
            })
        );
    }

    #[test]
    fn roslyn_load_failure_outside_the_worktree_keeps_the_absolute_path() {
        let state = fresh_state_inner(LspState::Ready);
        roslyn_error(
            &state,
            Path::new("/work/tree"),
            "/elsewhere/A.csproj",
            "boom",
        );
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load /elsewhere/A.csproj: boom")
        );
    }

    #[test]
    fn roslyn_load_failure_takes_the_first_line_and_cuts_it_at_300_chars() {
        let state = fresh_state_inner(LspState::Ready);
        let root = Path::new("/w");
        roslyn_error(
            &state,
            root,
            "/w/Old/Old.csproj",
            "Exception thrown: A compatible .NET SDK was not found.\n\nRequested SDK version: 8.0.100",
        );
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some(
                "Couldn't load Old/Old.csproj: Exception thrown: A compatible .NET SDK was not found."
            )
        );
        let state = fresh_state_inner(LspState::Ready);
        roslyn_error(&state, root, "/w/A.csproj", &"あ".repeat(400));
        let reason = jdtls_warning(&state).unwrap().reason.unwrap();
        assert_eq!(
            reason,
            format!("Couldn't load A.csproj: {}", "あ".repeat(300))
        );
    }

    fn unity_missing() -> LspWarning {
        LspWarning {
            kind: LspWarningKind::UnityEditorMissing,
            reason: Some("Unity 6000.0.9f1 isn't installed".to_string()),
            java_version: None,
        }
    }

    #[test]
    fn a_launch_warning_is_reported_but_import_failed_wins() {
        let state = fresh_state_inner(LspState::Ready);
        state.lock().unwrap().launch_warning = Some(unity_missing());
        assert_eq!(jdtls_warning(&state), Some(unity_missing()));
        roslyn_error(&state, Path::new("/w"), "/w/A/A.csproj", "a");
        assert_eq!(
            jdtls_warning(&state).map(|w| w.kind),
            Some(LspWarningKind::ImportFailed)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_project_open_plans_warning_reaches_the_server_and_a_restart_clears_it() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        let script = write_fake_roslyn(dir.path(), "fake-roslyn.py", &log_path, false);
        let a = dir.path().join("A.csproj");
        std::fs::write(&a, "").unwrap();
        let mut config = roslyn_config(
            dir.path(),
            &script,
            Some(crate::types::ProjectOpen::Projects(vec![a])),
        );
        let warn = Arc::new(AtomicBool::new(true));
        let resolver_warn = Arc::clone(&warn);
        let open = config.project_open_resolver.clone().unwrap();
        config.project_open_resolver = Some(Arc::new(move || {
            let mut plan = open();
            if resolver_warn.load(Ordering::SeqCst) {
                plan.warning = Some(unity_missing());
            }
            plan
        }));
        let server = LspServer::new(config);

        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        assert_eq!(server.warning(), Some(unity_missing()));

        // The next start picks again: this time no warning.
        warn.store(false, Ordering::SeqCst);
        server.restart().await;
        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        assert_eq!(server.warning(), None);
    }

    #[test]
    fn roslyn_load_failures_count_the_rest_and_a_success_removes_that_project() {
        let state = fresh_state_inner(LspState::Ready);
        let root = Path::new("/w");
        roslyn_error(&state, root, "/w/A/A.csproj", "a");
        roslyn_error(&state, root, "/w/B/B.csproj", "b");
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load A/A.csproj: a (and 1 more project)")
        );
        roslyn_error(&state, root, "/w/C/C.csproj", "c");
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load A/A.csproj: a (and 2 more projects)")
        );
        // The success log's `type` doesn't matter; the first failure is
        // replaced by the next remaining one.
        roslyn_log(
            &state,
            root,
            3,
            &format!("{ROSLYN_LOAD_OK_PREFIX}/w/A/A.csproj"),
        );
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load B/B.csproj: b (and 1 more project)")
        );
        roslyn_log(
            &state,
            root,
            3,
            &format!("{ROSLYN_LOAD_OK_PREFIX}/w/B/B.csproj"),
        );
        roslyn_log(
            &state,
            root,
            4,
            &format!("{ROSLYN_LOAD_OK_PREFIX}/w/C/C.csproj"),
        );
        assert_eq!(jdtls_warning(&state), None);
    }

    #[test]
    fn roslyn_load_failure_path_is_relative_through_a_symlinked_location() {
        // The root is the canonicalized worktree (as `spawn_and_initialize`
        // passes it); the logged path may be spelled through a symlink
        // (macOS `/var` → `/private/var`). `dunce`, as `spawn_and_initialize`
        // uses, so that on Windows the root is the plain `C:\...` form, not the
        // verbatim one `canonicalize` gives.
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("X")).unwrap();
        let csproj = dir.path().join("X/X.csproj");
        std::fs::write(&csproj, "").unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let state = fresh_state_inner(LspState::Ready);
        roslyn_error(&state, &root, &csproj.to_string_lossy(), "boom");
        roslyn_error(
            &state,
            &root,
            &dunce::canonicalize(&csproj).unwrap().to_string_lossy(),
            "again",
        );
        assert_eq!(
            jdtls_warning(&state).unwrap().reason.as_deref(),
            Some("Couldn't load X/X.csproj: again")
        );
    }

    #[test]
    fn roslyn_load_failure_ignores_other_log_types_and_lines() {
        let state = fresh_state_inner(LspState::Ready);
        let root = Path::new("/w");
        roslyn_log(
            &state,
            root,
            2,
            &format!("{ROSLYN_LOAD_ERROR_PREFIX}/w/A.csproj: warn level"),
        );
        roslyn_log(
            &state,
            root,
            1,
            "[Other] Error while loading /w/A.csproj: x",
        );
        assert_eq!(jdtls_warning(&state), None);
    }

    #[test]
    fn roslyn_load_failure_is_forgotten_by_begin_starting() {
        let server = LspServer::new(LspConfig::new(std::env::temp_dir()));
        roslyn_error(&server.state, Path::new("/w"), "/w/A.csproj", "x");
        assert!(server.warning().is_some());
        server.begin_starting();
        assert_eq!(server.warning(), None);
    }

    #[test]
    fn apply_jdtls_language_status_project_status_warning_sets_the_mark_and_ok_clears_it() {
        let state = fresh_state_inner(LspState::Ready);
        assert_eq!(jdtls_warning(&state), None);
        jdtls_project_status(&state, "WARNING");
        assert_eq!(
            jdtls_warning(&state),
            Some(LspWarning {
                kind: LspWarningKind::ImportFailed,
                reason: None,
                java_version: None,
            })
        );
        // Readiness is untouched either way.
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
        jdtls_project_status(&state, "OK");
        assert_eq!(jdtls_warning(&state), None);
        // The last value wins.
        jdtls_project_status(&state, "OK");
        jdtls_project_status(&state, "WARNING");
        assert!(jdtls_warning(&state).is_some());
    }

    #[test]
    fn apply_jdtls_language_status_event_300_supplies_the_reason_and_java_version() {
        let state = fresh_state_inner(LspState::Starting);
        jdtls_event(&state, 300);
        jdtls_project_status(&state, "WARNING");
        assert_eq!(
            jdtls_warning(&state),
            Some(LspWarning {
                kind: LspWarningKind::ImportFailed,
                reason: Some(
                    "Can't use Java 27 and Gradle 8.5 to import Gradle project p.".to_string()
                ),
                java_version: Some("21".to_string()),
            })
        );
        assert_eq!(state.lock().unwrap().state, LspState::Starting);
        // An event does not mark the import failed on its own.
        let alone = fresh_state_inner(LspState::Ready);
        jdtls_event(&alone, 300);
        assert_eq!(jdtls_warning(&alone), None);
    }

    #[test]
    fn apply_jdtls_language_status_ok_drops_the_reason_too() {
        let state = fresh_state_inner(LspState::Ready);
        jdtls_event(&state, 300);
        jdtls_project_status(&state, "WARNING");
        jdtls_project_status(&state, "OK");
        assert!(state.lock().unwrap().jdtls_import_event.is_none());
        // A later WARNING without a new event carries no stale reason.
        jdtls_project_status(&state, "WARNING");
        assert_eq!(jdtls_warning(&state).unwrap().reason, None);
    }

    #[test]
    fn apply_jdtls_language_status_ignores_event_types_other_than_300() {
        let state = fresh_state_inner(LspState::Ready);
        for event_type in [100, 200, 299, 301] {
            jdtls_event(&state, event_type);
        }
        assert!(state.lock().unwrap().jdtls_import_event.is_none());
        // A missing `eventType` is ignored too.
        apply_jdtls_language_status(
            &state,
            "language/eventNotification",
            &json!({"data": {"message": "x"}}),
        );
        assert!(state.lock().unwrap().jdtls_import_event.is_none());
    }

    #[test]
    fn apply_jdtls_language_status_import_warning_is_sticky_once_failed() {
        let state = fresh_state_inner(LspState::Failed);
        jdtls_event(&state, 300);
        jdtls_project_status(&state, "WARNING");
        let inner = state.lock().unwrap();
        assert!(!inner.jdtls_import_failed && inner.jdtls_import_event.is_none());
    }

    #[test]
    fn begin_starting_resets_the_jdtls_import_warning() {
        let server = LspServer::new(LspConfig::new(PathBuf::from("/x")));
        {
            let mut inner = server.state.lock().unwrap();
            inner.jdtls_import_failed = true;
            inner.jdtls_import_event = Some((Some("m".to_string()), Some("21".to_string())));
        }
        assert!(server.warning().is_some());
        server.begin_starting();
        assert_eq!(server.warning(), None);
        assert!(server.state.lock().unwrap().jdtls_import_event.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn jdtls_import_warning_reaches_the_server_and_a_restart_clears_it() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let log_path = dir.path().join("messages.log");
        std::fs::write(dir.path().join("warn"), "").unwrap();
        let script = write_fake_jdtls(dir.path(), &log_path, false);
        let server = LspServer::new(jdtls_fake_config(dir.path(), &script));

        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        let warning = server.warning().expect("WARNING marks the import");
        assert_eq!(warning.kind, LspWarningKind::ImportFailed);
        assert_eq!(warning.java_version.as_deref(), Some("21"));
        assert!(warning.reason.unwrap().starts_with("Can't use Java 27"));

        // A fresh start whose project imports fine carries nothing over.
        std::fs::remove_file(dir.path().join("warn")).unwrap();
        server.restart().await;
        server.ensure_started().await.expect("ensure_started");
        wait_for_state(&server, LspState::Ready).await;
        assert_eq!(server.warning(), None);
        server.stop().await;
    }

    #[test]
    fn apply_jdtls_language_status_stays_ready_when_starting_follows() {
        // Unlike kotlin-lsp's `workspaceImportState` (a later non-FINISHED
        // phase goes back to `starting`), a `Starting` after `Ready` (jdtls
        // re-reporting during a later re-import) leaves it `Ready`.
        let state = fresh_state_inner(LspState::Ready);
        apply_jdtls_language_status(
            &state,
            "language/status",
            &json!({"type": "Starting", "message": "Starting"}),
        );
        assert_eq!(state.lock().unwrap().state, LspState::Ready);
    }

    #[test]
    fn apply_jdtls_language_status_ignores_other_methods() {
        let state = fresh_state_inner(LspState::Starting);
        let timer = apply_jdtls_language_status(
            &state,
            "window/logMessage",
            &json!({"type": "ServiceReady"}),
        );
        assert_eq!(timer, None);
        let inner = state.lock().unwrap();
        assert_eq!(inner.state, LspState::Starting);
        assert!(!inner.notification_received && !inner.jdtls_service_ready);
    }

    #[test]
    fn apply_jdtls_language_status_is_sticky_once_failed() {
        let state = fresh_state_inner(LspState::Failed);
        assert_eq!(jdtls_ready(&state), None);
        assert_eq!(jdtls_progress(&state, json!("a"), "begin"), None);
        jdtls_progress(&state, json!("a"), "end");
        assert_eq!(state.lock().unwrap().state, LspState::Failed);
    }

    fn jdtls_waiting(
        attempt: u64,
        service_ready: bool,
        searches: &[&str],
    ) -> Arc<Mutex<StateInner>> {
        let state = Arc::new(roslyn_state(LspState::Starting, attempt));
        {
            let mut inner = state.lock().unwrap();
            inner.jdtls_service_ready = service_ready;
            inner.jdtls_searches = searches.iter().map(|s| s.to_string()).collect();
        }
        state
    }

    #[tokio::test]
    async fn the_jdtls_grace_timer_readies_only_a_quiet_entry_of_its_own_attempt() {
        const GRACE: Duration = Duration::from_millis(50);
        let generation = Arc::new(AtomicU64::new(0));
        let quiet = jdtls_waiting(2, true, &[]);
        spawn_jdtls_search_grace(Arc::clone(&quiet), Arc::clone(&generation), 0, 2, GRACE);
        // A search still open, another attempt's timer, a stale generation,
        // and no ServiceReady seen are all left alone.
        let searching = jdtls_waiting(2, true, &["a"]);
        spawn_jdtls_search_grace(Arc::clone(&searching), Arc::clone(&generation), 0, 2, GRACE);
        let other_attempt = jdtls_waiting(3, true, &[]);
        spawn_jdtls_search_grace(
            Arc::clone(&other_attempt),
            Arc::clone(&generation),
            0,
            2,
            GRACE,
        );
        let stale = jdtls_waiting(2, true, &[]);
        spawn_jdtls_search_grace(Arc::clone(&stale), Arc::clone(&generation), 7, 2, GRACE);
        let not_ready = jdtls_waiting(2, false, &[]);
        spawn_jdtls_search_grace(Arc::clone(&not_ready), Arc::clone(&generation), 0, 2, GRACE);

        tokio::time::sleep(GRACE * 4).await;
        assert_eq!(quiet.lock().unwrap().state, LspState::Ready);
        for (name, s) in [
            ("searching", &searching),
            ("other_attempt", &other_attempt),
            ("stale", &stale),
            ("not_ready", &not_ready),
        ] {
            assert_eq!(s.lock().unwrap().state, LspState::Starting, "{name}");
        }
    }

    #[tokio::test]
    async fn the_jdtls_search_guard_closes_only_an_open_search_of_its_own_attempt() {
        const GUARD: Duration = Duration::from_millis(50);
        let generation = Arc::new(AtomicU64::new(0));
        let spawn =
            |s: &Arc<Mutex<StateInner>>, generation_seen: u64, attempt: u64, token: &str| {
                spawn_jdtls_search_guard(
                    Arc::clone(s),
                    Arc::clone(&generation),
                    generation_seen,
                    attempt,
                    token.to_string(),
                    GUARD,
                );
            };
        let ready = jdtls_waiting(2, true, &["a"]);
        spawn(&ready, 0, 2, "a");
        // Before ServiceReady the guard forgets the search but cannot ready.
        let before_service_ready = jdtls_waiting(2, false, &["a"]);
        spawn(&before_service_ready, 0, 2, "a");
        let other_attempt = jdtls_waiting(3, true, &["a"]);
        spawn(&other_attempt, 0, 2, "a");
        let stale = jdtls_waiting(2, true, &["a"]);
        spawn(&stale, 7, 2, "a");
        // The `end` already arrived: another search is not the guard's.
        let ended = jdtls_waiting(2, true, &["b"]);
        spawn(&ended, 0, 2, "a");

        tokio::time::sleep(GUARD * 4).await;
        assert_eq!(ready.lock().unwrap().state, LspState::Ready);
        {
            let inner = before_service_ready.lock().unwrap();
            assert_eq!(inner.state, LspState::Starting);
            assert!(inner.jdtls_searches.is_empty());
        }
        for (name, s) in [
            ("other_attempt", &other_attempt),
            ("stale", &stale),
            ("ended", &ended),
        ] {
            let inner = s.lock().unwrap();
            assert_eq!(inner.state, LspState::Starting, "{name}");
            assert_eq!(inner.jdtls_searches.len(), 1, "{name}");
        }
    }

    // -- readiness_block (Issue #164 review "b7") ---------------------------

    #[tokio::test]
    async fn readiness_block_is_none_when_off_or_ready() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        assert!(server.readiness_block().is_none());
        server.set_state(LspState::Ready, None);
        assert!(server.readiness_block().is_none());
    }

    #[tokio::test]
    async fn readiness_block_is_some_when_starting() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        server.set_state(LspState::Starting, None);
        match server.readiness_block() {
            Some(Error::Unavailable(msg)) => assert!(msg.contains("starting"), "{msg}"),
            other => panic!("expected Unavailable, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn readiness_block_is_some_with_the_failure_reason_when_failed() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        server.set_state(
            LspState::Failed,
            Some("Failed to discover workspace".to_string()),
        );
        match server.readiness_block() {
            Some(Error::Unavailable(msg)) => assert_eq!(msg, "Failed to discover workspace"),
            other => panic!("expected Unavailable(reason), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn begin_starting_increments_attempt_on_every_call() {
        // Issue #164 review "m1": `begin_starting` is what makes each
        // spawn attempt distinguishable at all — a stale
        // `spawn_ready_escape_hatch` timer relies on the value it
        // captured no longer matching once a NEW attempt begins.
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        let first = server.begin_starting();
        let second = server.begin_starting();
        let third = server.begin_starting();
        assert_ne!(first, second);
        assert_ne!(second, third);
        assert_eq!(server.state.lock().unwrap().attempt, third);
    }

    // -- reap ordering never downgrades Failed (Issue #164 review "n1") ----

    #[cfg(unix)]
    #[tokio::test]
    async fn reap_closed_session_never_downgrades_a_failed_entry_when_its_process_also_exits() {
        // Simulates the exact scenario the reviewer described: a session
        // that reported `health: "error"` (imposed here via `set_state`,
        // same as `readiness_block`'s own tests do — there's no real
        // serverStatus-sending fake) and then ALSO exited, before anything
        // called `reap_failed_session` to tear it down properly first.
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_fake_gopls(
            dir.path(),
            "fake-gopls.py",
            0.0,
            FakeGoplsAfterReply::ExitOnCue,
        );
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        let server = LspServer::new(config);

        let session = server.ensure_session().await.expect("ensure_session");
        assert_eq!(server.state(), LspState::Ready);

        server.set_state(
            LspState::Failed,
            Some("Failed to discover workspace".to_string()),
        );

        // Now the process also exits: send the cue, then wait for the fake
        // process to actually close its pipes.
        session
            .client
            .notify("exit", json!({}))
            .await
            .expect("send the exit cue");
        for _ in 0..1000 {
            if session.client.is_closed() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(
            session.client.is_closed(),
            "fake gopls should have exited by now"
        );

        // `state()` (which runs `reap_failed_session` and then
        // `reap_closed_session` internally) must still report `Failed`
        // with its own reason — never downgraded to a bare `Off` just
        // because the process also happened to exit.
        assert_eq!(server.state(), LspState::Failed);
        assert_eq!(
            server.failure(),
            Some("Failed to discover workspace".to_string())
        );
    }

    // -- reap_failed_session / reset_failed tearing down a zombie session
    // -- (Issue #164 review "a3") -------------------------------------------

    #[cfg(unix)]
    #[tokio::test]
    async fn reset_failed_tears_down_a_session_left_behind_by_a_serverstatus_failure() {
        // Simulates rust-analyzer's own "health: error, quiescent: true"
        // path (`apply_server_status`): a session that reached `Ready`
        // normally, then had `Failed` imposed on it from the OUTSIDE
        // (there's no real serverStatus-sending fake here — `set_state` is
        // used directly, same as `readiness_block`'s own tests — this test
        // is about what `reset_failed` does with the SESSION that's still
        // sitting there, which doesn't depend on how `Failed` was reached).
        let dir = tempfile::TempDir::new().expect("tempdir");
        let script = write_fake_gopls(dir.path(), "fake-gopls.py", 0.0, FakeGoplsAfterReply::Idle);
        let mut config = LspConfig::new(dir.path().to_path_buf());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.request_timeout = Duration::from_millis(300);
        let server = LspServer::new(config);

        let session = server.ensure_session().await.expect("ensure_session");
        assert_eq!(server.state(), LspState::Ready);

        // Impose `Failed` the way `apply_server_status`'s `health: "error"`
        // path does — directly, without tearing the session down (exactly
        // the state `apply_server_status` itself leaves behind).
        server.set_state(
            LspState::Failed,
            Some("Failed to discover workspace".to_string()),
        );

        let reset = server.reset_failed();
        assert!(reset);
        assert_eq!(server.state(), LspState::Off);

        // The old session must actually be torn down (not merely
        // forgotten) — its connection should close once `shutdown_session`
        // runs against it. Detached (`reset_failed` doesn't await it), and
        // `shutdown_session` itself can take up to the hardcoded 5s kill
        // grace (the fake script never replies to `shutdown` — it's in
        // `FakeGoplsAfterReply::Idle` and doesn't parse a second message —
        // so `child.wait()` always has to time out and kill it), so this
        // polls generously rather than a tight bound.
        for _ in 0..140 {
            if session.client.is_closed() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            session.client.is_closed(),
            "the zombie session should have been shut down, not left running"
        );

        // And the NEXT call must respawn a fresh session, not hand back
        // the torn-down one.
        let next = server.ensure_session().await.expect("respawn");
        assert!(!Arc::ptr_eq(&session, &next));
        assert_eq!(server.state(), LspState::Ready);
    }

    #[tokio::test]
    async fn reap_failed_session_is_a_no_op_when_failed_with_no_session() {
        // The ordinary spawn-failure path to `Failed` never installs a
        // session at all — `reap_failed_session` must tolerate that (it
        // runs unconditionally from `state()`/`ensure_session`).
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(config_with_missing_command(dir.path()));
        server.set_state(LspState::Failed, Some("boom".to_string()));
        server.reap_failed_session();
        assert_eq!(server.state(), LspState::Failed);
    }

    // -- incoming calls and the TypeScript warm-up (Issue #55) -------------

    /// A fake `tsc --lsp --stdio`: logs `method` (plus the file name for
    /// `documentSymbol`) to `log_path`; holds each `documentSymbol` answer
    /// until `release_path` exists; answers `prepareCallHierarchy` with one
    /// item and `incomingCalls` with a file-kind caller (two call sites) and
    /// a `jar:` one.
    #[cfg(unix)]
    fn write_fake_tsc(
        dir: &std::path::Path,
        log_path: &std::path::Path,
        release_path: &std::path::Path,
    ) -> std::path::PathBuf {
        let script = format!(
            r#"#!/usr/bin/env python3
import sys, json, os, time

LOG_PATH = "{log}"
RELEASE_PATH = "{release}"

def read_message():
    headers = {{}}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\r\n", b"\n", b""):
            break
        if b":" in line:
            k, v = line.split(b":", 1)
            headers[k.strip().lower()] = v.strip()
    if b"content-length" not in headers:
        return None
    return sys.stdin.buffer.read(int(headers[b"content-length"]))

def write_message(obj):
    body = json.dumps(obj).encode()
    sys.stdout.buffer.write(("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
    sys.stdout.buffer.flush()

def rng(l, s, e):
    return {{"start": {{"line": l, "character": s}}, "end": {{"line": l, "character": e}}}}

log = open(LOG_PATH, "a")
if "--showConfig" in sys.argv:
    if os.path.basename(os.path.dirname(sys.argv[-2])) == "broken":
        sys.exit(1)
    # `tsc -p <config> --showConfig`: logs the arguments, prints
    # `showconfig/<config dir name>.json` next to this script if there is
    # one, else nothing (the empty output is not JSON, i.e. a failure).
    log.write("showConfig " + " ".join(sys.argv[1:]) + "\n")
    log.write("showConfigEnv " + os.environ.get("FAKE_TSC_MARKER", "") + " " + os.getcwd() + "\n")
    log.close()
    answer = os.path.join(os.path.dirname(os.path.abspath(__file__)), "showconfig",
                          os.path.basename(os.path.dirname(sys.argv[-2])) + ".json")
    if os.path.exists(answer):
        sys.stdout.write(open(answer).read())
    sys.exit(0)
while True:
    body = read_message()
    if body is None:
        break
    msg = json.loads(body)
    method = msg.get("method")
    if method == "textDocument/documentSymbol":
        log.write("documentSymbol " + os.path.basename(msg["params"]["textDocument"]["uri"]) + "\n")
    elif method == "textDocument/didOpen":
        log.write("didOpen " + os.path.basename(msg["params"]["textDocument"]["uri"]) + " " + msg["params"]["textDocument"]["languageId"] + "\n")
    elif method == "textDocument/didChange":
        log.write("didChange " + os.path.basename(msg["params"]["textDocument"]["uri"]) + " " + str(msg["params"]["textDocument"]["version"]) + " " + msg["params"]["contentChanges"][0]["text"].strip() + "\n")
    elif method:
        log.write(method + "\n")
    log.flush()
    if method == "initialize":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"capabilities": {{}}}}}})
    elif method == "textDocument/documentSymbol":
        while not os.path.exists(RELEASE_PATH):
            time.sleep(0.02)
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": []}})
    elif method == "textDocument/prepareCallHierarchy":
        item = {{"name": "target", "kind": 12, "uri": "file:///x/t.ts", "range": rng(0, 0, 9), "selectionRange": rng(0, 0, 6)}}
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": [item]}})
    elif method == "callHierarchy/incomingCalls":
        file_item = {{"name": "/x/caller.test.ts", "kind": 2, "uri": "file:///x/caller.test.ts", "range": rng(0, 0, 99), "selectionRange": rng(0, 0, 0)}}
        jar_item = {{"name": "fromJar", "kind": 12, "uri": "jar:///lib.jar!/A.kt", "range": rng(0, 0, 1), "selectionRange": rng(0, 0, 1)}}
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": [
            {{"from": file_item, "fromRanges": [rng(4, 2, 3), rng(7, 2, 3)]}},
            {{"from": jar_item, "fromRanges": [rng(1, 0, 1)]}},
        ]}})
    elif method == "shutdown":
        write_message({{"jsonrpc": "2.0", "id": msg["id"], "result": None}})
    elif method == "exit":
        break
"#,
            log = log_path.display(),
            release = release_path.display(),
        );
        let path = dir.join("fake-tsc.py");
        std::fs::write(&path, script).expect("write fake tsc");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        path
    }

    #[cfg(unix)]
    fn fake_tsc_workspace() -> (tempfile::TempDir, PathBuf, PathBuf, LspServer) {
        let dir = tempfile::TempDir::new().expect("tempdir");
        for (project, file) in [("a", "x.ts"), ("b", "y.tsx")] {
            let project_dir = dir.path().join("packages").join(project);
            std::fs::create_dir_all(&project_dir).unwrap();
            std::fs::write(project_dir.join("tsconfig.json"), "{}").unwrap();
            std::fs::write(project_dir.join(file), "export {};\n").unwrap();
        }
        let log_path = dir.path().join("messages.log");
        let release_path = dir.path().join("release");
        let script = write_fake_tsc(dir.path(), &log_path, &release_path);
        let root = dir.path().canonicalize().expect("canonicalize tempdir");
        let mut config = LspConfig::new(root);
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.warm_typescript_projects = true;
        (dir, log_path, release_path, LspServer::new(config))
    }

    #[cfg(unix)]
    fn warm_requests(log_path: &std::path::Path) -> Vec<String> {
        std::fs::read_to_string(log_path)
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("documentSymbol "))
            .map(str::to_string)
            .collect()
    }

    #[cfg(unix)]
    fn logged_lines(log_path: &std::path::Path) -> Vec<String> {
        std::fs::read_to_string(log_path)
            .unwrap_or_default()
            .lines()
            .filter(|l| {
                l.starts_with("documentSymbol ")
                    || l.starts_with("didOpen ")
                    || l.starts_with("didChange ")
                    || l.starts_with("textDocument/didClose")
            })
            .map(str::to_string)
            .collect()
    }

    #[cfg(unix)]
    async fn wait_until_warmed(server: &LspServer) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !server.ensure_warmed().await.expect("ensure_warmed") {
            assert!(
                std::time::Instant::now() < deadline,
                "warm-up never finished"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// docs/design.md §12 "TypeScript のプロジェクトを温める": one
    /// `documentSymbol` per `tsconfig.json` / `jsconfig.json`, `false` (→ 503 `starting`)
    /// until they are answered, `true` afterwards without asking again, and
    /// again from scratch for a new process. The fake tsc prints nothing for
    /// `--showConfig`, so this goes through the fallback to the former
    /// selection (every `--showConfig` fails).
    #[cfg(unix)]
    #[tokio::test]
    async fn ensure_warmed_warms_each_project_once_per_process() {
        let (_dir, log_path, release_path, server) = fake_tsc_workspace();

        assert!(!server.ensure_warmed().await.expect("first call"));
        // While the fake holds its answer: still warming, and no second
        // warm-up is started.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while warm_requests(&log_path).is_empty() {
            assert!(
                std::time::Instant::now() < deadline,
                "the warm-up never reached the language server"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!server.ensure_warmed().await.expect("second call"));
        assert_eq!(warm_requests(&log_path), vec!["documentSymbol x.ts"]);

        std::fs::write(&release_path, "").unwrap();
        wait_until_warmed(&server).await;
        assert_eq!(
            warm_requests(&log_path),
            vec!["documentSymbol x.ts", "documentSymbol y.tsx"]
        );
        assert!(server.ensure_warmed().await.expect("after warm-up"));
        assert_eq!(warm_requests(&log_path).len(), 2, "not warmed twice");
        // Each file is opened right before its documentSymbol, and never
        // closed (tsc would drop a project with no open file).
        assert_eq!(
            logged_lines(&log_path),
            [
                "didOpen x.ts typescript",
                "documentSymbol x.ts",
                "didOpen y.tsx typescriptreact",
                "documentSymbol y.tsx",
            ]
        );

        server.restart().await;
        // The released fake answers at once, but the state starts over.
        assert!(!server.ensure_warmed().await.expect("after restart"));
        wait_until_warmed(&server).await;
        assert_eq!(warm_requests(&log_path).len(), 4);
        server.stop().await;
    }

    /// Issue #323 (docs/design.md §12 "温めの途中の停止は kill する"): the fake
    /// holds its `documentSymbol` answer and so can't read `shutdown`, like
    /// tsc loading a project. A restart in the middle of the warm-up kills it
    /// at once instead of waiting `request_timeout` for `shutdown`. Checked by
    /// time (the old code waited `request_timeout` + 5s), since the fake
    /// never reads `shutdown` while it holds the answer.
    #[cfg(unix)]
    #[tokio::test]
    async fn restart_during_the_warm_up_kills_without_shutdown() {
        let (_dir, log_path, _release_path, mut server) = fake_tsc_workspace();
        server.config.request_timeout = Duration::from_secs(30);

        assert!(!server.ensure_warmed().await.expect("first call"));
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while warm_requests(&log_path).is_empty() {
            assert!(
                std::time::Instant::now() < deadline,
                "the warm-up never reached the language server"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let started = std::time::Instant::now();
        server.restart().await;
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "restart waited for shutdown: {:?}",
            started.elapsed()
        );
        assert_eq!(server.state(), LspState::Off);
        server.stop().await;
    }

    /// After the warm-up is `Done`, a restart still stops gracefully.
    #[cfg(unix)]
    #[tokio::test]
    async fn restart_after_the_warm_up_still_sends_shutdown() {
        let (_dir, log_path, release_path, server) = fake_tsc_workspace();
        std::fs::write(&release_path, "").unwrap();
        wait_until_warmed(&server).await;

        server.restart().await;
        let log = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(log.lines().any(|l| l == "shutdown"), "{log:?}");
        assert!(log.lines().any(|l| l == "exit"), "{log:?}");
        server.stop().await;
    }

    /// `--showConfig` decides the files: `app/scripts/build.ts` sorts first
    /// but is outside `include`, so the file `showConfig` lists
    /// (`app/src/main.ts`) is the one opened. The run gets exactly
    /// `-p <config> --showConfig`.
    #[cfg(unix)]
    #[tokio::test]
    async fn warm_up_opens_the_files_show_config_lists() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().expect("canonicalize tempdir");
        let app = root.join("app");
        std::fs::create_dir_all(app.join("scripts")).unwrap();
        std::fs::create_dir_all(app.join("src")).unwrap();
        std::fs::write(app.join("tsconfig.json"), "{}").unwrap();
        std::fs::write(app.join("scripts/build.ts"), "export {};\n").unwrap();
        std::fs::write(app.join("src/main.ts"), "export {};\n").unwrap();
        let log_path = root.join("messages.log");
        let release_path = root.join("release");
        std::fs::write(&release_path, "").unwrap();
        let script = write_fake_tsc(&root, &log_path, &release_path);
        std::fs::create_dir_all(root.join("showconfig")).unwrap();
        std::fs::write(
            root.join("showconfig/app.json"),
            format!(r#"{{"files": ["{}"]}}"#, app.join("src/main.ts").display()),
        )
        .unwrap();
        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.warm_typescript_projects = true;
        config
            .extra_env
            .push(("FAKE_TSC_MARKER".to_string(), "marker42".to_string()));
        config.args = vec![
            "--lsp".to_string(),
            "--stdio".to_string(),
            "--marker-arg".to_string(),
        ];
        let server = LspServer::new(config);

        assert!(!server.ensure_warmed().await.expect("first call"));
        wait_until_warmed(&server).await;
        assert_eq!(warm_requests(&log_path), vec!["documentSymbol main.ts"]);
        let logged = std::fs::read_to_string(&log_path).unwrap();
        assert!(
            logged
                .lines()
                .any(|l| l == format!("showConfigEnv marker42 {}", root.display())),
            "{logged}"
        );
        let show: Vec<&str> = logged
            .lines()
            .filter(|l| l.starts_with("showConfig "))
            .collect();
        assert_eq!(
            show,
            [format!(
                "showConfig --marker-arg -p {} --showConfig",
                app.join("tsconfig.json").display()
            )]
        );
        server.stop().await;
    }

    /// A directory whose `--showConfig` fails (exit 1) falls back to the
    /// former selection; the others are still chosen from their
    /// `--showConfig`.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_show_config_falls_back_only_for_its_directory() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path().canonicalize().expect("canonicalize tempdir");
        for (rel, text) in [
            ("app/tsconfig.json", "{}"),
            ("app/scripts/build.ts", "export {};\n"),
            ("app/src/main.ts", "export {};\n"),
            ("broken/tsconfig.json", "{}"),
            ("broken/a.ts", "export {};\n"),
            ("broken/b.ts", "export {};\n"),
        ] {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let log_path = root.join("messages.log");
        let release_path = root.join("release");
        std::fs::write(&release_path, "").unwrap();
        let script = write_fake_tsc(&root, &log_path, &release_path);
        std::fs::create_dir_all(root.join("showconfig")).unwrap();
        std::fs::write(
            root.join("showconfig/app.json"),
            format!(
                r#"{{"files": ["{}"]}}"#,
                root.join("app/src/main.ts").display()
            ),
        )
        .unwrap();
        let mut config = LspConfig::new(root.clone());
        config.command = script.to_string_lossy().into_owned();
        config.initialize_timeout = Duration::from_secs(5);
        config.warm_typescript_projects = true;
        let server = LspServer::new(config);

        assert!(!server.ensure_warmed().await.expect("first call"));
        wait_until_warmed(&server).await;
        assert_eq!(
            warm_requests(&log_path),
            vec!["documentSymbol main.ts", "documentSymbol a.ts"]
        );
        server.stop().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ensure_warmed_is_a_no_op_without_the_flag() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        let server = LspServer::new(LspConfig::new(dir.path().to_path_buf()));
        assert!(server.ensure_warmed().await.expect("no flag"));
        assert_eq!(server.state(), LspState::Off, "no process was started");
    }

    /// A warmed file stays open (tsc stops watching it), so a request after
    /// its text changed on disk first sends one full-text `didChange` with
    /// the next version, and none while it is unchanged.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_warmed_file_changed_on_disk_gets_one_did_change_before_the_next_request() {
        let (dir, log_path, release_path, server) = fake_tsc_workspace();
        std::fs::write(&release_path, "").unwrap();
        wait_until_warmed(&server).await;
        let ask = || {
            server.incoming_calls(
                Path::new("packages/a/x.ts"),
                Position {
                    line: 0,
                    character: 0,
                },
            )
        };
        let changes = || {
            logged_lines(&log_path)
                .into_iter()
                .filter(|l| l.starts_with("didChange "))
                .collect::<Vec<_>>()
        };

        ask().await.expect("unchanged");
        assert!(changes().is_empty(), "{:?}", changes());

        std::fs::write(
            dir.path().join("packages/a/x.ts"),
            "export const changed = 1;\n",
        )
        .unwrap();
        ask().await.expect("after the change");
        assert_eq!(changes(), ["didChange x.ts 2 export const changed = 1;"]);
        ask().await.expect("again");
        assert_eq!(changes().len(), 1, "sent once: {:?}", changes());
        assert!(
            !logged_lines(&log_path)
                .iter()
                .any(|l| l.starts_with("textDocument/didClose")),
            "never closed"
        );

        // A vanished file stays open as it was; nothing is sent.
        std::fs::remove_file(dir.path().join("packages/a/x.ts")).unwrap();
        ask().await.expect("after removal");
        assert_eq!(changes().len(), 1);
        server.stop().await;
    }

    /// `incoming_calls` returns the caller's own item (a file-kind caller
    /// keeps its kind and both call sites), and drops a `jar:` caller like
    /// `outgoing_calls` does for a callee.
    #[cfg(unix)]
    #[tokio::test]
    async fn incoming_calls_returns_callers_and_drops_a_jar_one() {
        let (_dir, _log, release_path, server) = fake_tsc_workspace();
        std::fs::write(&release_path, "").unwrap();
        let callers = server
            .incoming_calls(
                Path::new("packages/a/x.ts"),
                Position {
                    line: 0,
                    character: 0,
                },
            )
            .await
            .expect("incoming_calls");
        assert_eq!(callers.len(), 1, "{callers:?}");
        let caller = &callers[0];
        assert_eq!(caller.name, "/x/caller.test.ts");
        assert!(caller.kind.is_file_like());
        assert_eq!(caller.kind, crate::SymbolKind::Module);
        assert_eq!(
            caller.selection.start,
            Position {
                line: 0,
                character: 0
            }
        );
        let lines: Vec<u32> = caller.from_ranges.iter().map(|r| r.start.line).collect();
        assert_eq!(lines, vec![4, 7]);
        server.stop().await;
    }
}
