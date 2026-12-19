//! Telling bots that the workers they asked for have stopped (docs/design.md §80). The hub notes
//! a worker's end as a report in the store ([`ClaudeChatHub::worker_wake`] is told); this task
//! gives the reports waiting for a bot to it as one unattended run of the bot's chat
//! ([`ClaudeChatHub::begin_unattended_with`], the run of §77), and deletes them from the store
//! at the moment their text reached the bot's process.
//!
//! A bot whose chat is busy is looked at again after [`BUSY_RETRY`]; a report that could not be
//! given for another reason (the folder is gone, ...) stays and is tried again after
//! [`FAILED_RETRY`], with the bot's row marked (the same mark as a failed schedule's).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use jiff::tz::TimeZone;
use serpiff_core::claude_chat::WorkerBrief;
use serpiff_core::schedule::{local_label, system_zone};
use serpiff_core::session::SessionService;
use serpiff_core::store::{BotId, ChatId, ChatOwner, RunOutcome};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::claude_chat::{BeginError, ClaudeChatHub, Trigger, UnattendedRun};
use crate::state::AppState;

/// How soon a bot whose chat is busy is looked at again.
pub const BUSY_RETRY: Duration = Duration::from_secs(10);

/// How soon a report that could not be given is tried again.
pub const FAILED_RETRY: Duration = Duration::from_secs(10 * 60);

/// How many reports one run is given (the rest wait for the next).
pub const MAX_REPORTS_PER_RUN: usize = 10;

/// What `not_before` holds for a bot whose run is going: the run's end puts the real value.
const WHILE_RUNNING: Duration = Duration::from_secs(24 * 3600);

/// How long the task sleeps with nothing waiting (it is woken by the hub's saves; this only
/// covers a wake that could not be made).
const IDLE: Duration = Duration::from_secs(5 * 60);

/// Gives the reports of stopped workers to their bots.
pub struct WorkerReporter {
    service: Arc<SessionService>,
    hub: Arc<ClaudeChatHub>,
    zone: Option<TimeZone>,
    busy_retry: Duration,
    failed_retry: Duration,
    /// When each bot may be tried again (a bot's chat that was busy, or a failure).
    not_before: Mutex<HashMap<BotId, Instant>>,
}

/// What came of one try to give a bot its reports.
enum Tried {
    /// Nothing is waiting, or the bot is gone.
    Nothing,
    /// The run began; its own task finishes it.
    Started,
    /// The chat is busy: try again soon.
    Busy,
    /// It could not be tried or did not begin: the bot was given a later time (`not_before`),
    /// which stays until then.
    Failed,
}

impl WorkerReporter {
    pub fn new(service: Arc<SessionService>, hub: Arc<ClaudeChatHub>) -> Arc<WorkerReporter> {
        Arc::new(WorkerReporter {
            service,
            hub,
            zone: None,
            busy_retry: BUSY_RETRY,
            failed_retry: FAILED_RETRY,
            not_before: Mutex::new(HashMap::new()),
        })
    }

    /// A reporter that looks again after `busy` / `failed` instead of 10 seconds / 10 minutes,
    /// in `zone` (tests).
    #[doc(hidden)]
    pub fn with_intervals(
        service: Arc<SessionService>,
        hub: Arc<ClaudeChatHub>,
        zone: TimeZone,
        busy: Duration,
        failed: Duration,
    ) -> Arc<WorkerReporter> {
        Arc::new(WorkerReporter {
            service,
            hub,
            zone: Some(zone),
            busy_retry: busy,
            failed_retry: failed,
            not_before: Mutex::new(HashMap::new()),
        })
    }

    fn zone(&self) -> TimeZone {
        self.zone.clone().unwrap_or_else(system_zone)
    }

    /// One look at every bot with a report waiting. Returns how long until a bot that has to
    /// be looked at again is due (`None`: nothing is waiting for a later look).
    pub async fn pass(self: &Arc<Self>) -> Option<Duration> {
        let bots =
            match crate::blocking_core(&self.service, |s| s.store().bots_with_worker_reports())
                .await
            {
                Ok(bots) => bots,
                Err(e) => {
                    tracing::warn!(error = %e, "could not read the workers' reports");
                    return Some(self.failed_retry);
                }
            };
        let now = Instant::now();
        // Bots that have nothing waiting any more are forgotten.
        self.not_before
            .lock()
            .unwrap()
            .retain(|bot, _| bots.contains(bot));
        for bot in bots {
            let due = self.not_before.lock().unwrap().get(&bot).copied();
            if due.is_some_and(|due| due > now) {
                continue;
            }
            match self.try_bot(bot).await {
                Tried::Nothing => {
                    self.not_before.lock().unwrap().remove(&bot);
                }
                // The try put its own `not_before` (the failed interval): kept, so that a wake
                // does not try again (and mark the bot again) before it.
                Tried::Failed => {}
                // Looked at again when the run ends (its task wakes this one).
                Tried::Started => {}
                Tried::Busy => {
                    self.not_before
                        .lock()
                        .unwrap()
                        .insert(bot, Instant::now() + self.busy_retry);
                }
            }
        }
        let now = Instant::now();
        self.not_before
            .lock()
            .unwrap()
            .values()
            .map(|due| due.saturating_duration_since(now))
            .min()
    }

    /// Gives `bot` the reports that wait for it, in one run.
    async fn try_bot(self: &Arc<Self>, bot: BotId) -> Tried {
        // The bot's folder and chat; a bot that is gone has neither (its reports went with it).
        let found = crate::blocking_core(&self.service, move |s| {
            let Some(record) = s.store().get_bot(bot)? else {
                return Ok(None);
            };
            let chat = s.store().default_bot_claude_chat(bot)?;
            Ok(Some((s.bot_cwd(&record.folder), chat.id)))
        })
        .await;
        let (cwd, chat) = match found {
            Ok(Some(found)) => found,
            Ok(None) => return Tried::Nothing,
            Err(e) => {
                tracing::warn!(error = %e, bot = bot.0, "could not read the bot of a worker report");
                self.not_before
                    .lock()
                    .unwrap()
                    .insert(bot, Instant::now() + self.failed_retry);
                return Tried::Failed;
            }
        };
        // What waits now is what this run is given; a report that comes later waits for the
        // next one (it is deleted by its id, never by "all of the bot's").
        let reports =
            match crate::blocking_core(&self.service, move |s| s.store().list_worker_reports(bot))
                .await
            {
                Ok(mut reports) if !reports.is_empty() => {
                    reports.truncate(MAX_REPORTS_PER_RUN);
                    reports
                }
                Ok(_) => return Tried::Nothing,
                Err(e) => {
                    tracing::warn!(error = %e, bot = bot.0, "could not read the worker reports");
                    self.not_before
                        .lock()
                        .unwrap()
                        .insert(bot, Instant::now() + self.failed_retry);
                    return Tried::Failed;
                }
            };
        let zone = self.zone();
        let at = local_label(&zone, Timestamp::now());
        let ids: Vec<i64> = reports.iter().map(|r| r.id).collect();
        let workers: Vec<WorkerBrief> = reports
            .iter()
            .map(|r| WorkerBrief {
                name: r.name.clone(),
                end: r.end.map_or("interrupted", |e| e.as_str()).to_string(),
                reason: r.reason.clone().filter(|s| !s.is_empty()),
            })
            .collect();
        let run = UnattendedRun {
            prompt: serpiff_core::bot::worker_report_prompt(&at, &reports),
            trigger: Trigger::Worker { at, workers },
        };
        let command = self.service.config().suggestions.command.clone();
        // Deleted when the text reached the bot's process, not before (a failure before that
        // leaves them) and not after (a quit while the run goes must not send them again).
        let delivered = Arc::new(AtomicBool::new(false));
        let on_delivered: Box<dyn FnOnce() + Send> = {
            let (service, delivered) = (Arc::clone(&self.service), Arc::clone(&delivered));
            Box::new(move || {
                delivered.store(true, Ordering::SeqCst);
                if let Err(e) = service.store().delete_worker_reports(&ids) {
                    tracing::warn!(error = %e, "could not delete the worker reports that were given");
                }
            })
        };
        let handle = match self
            .hub
            .begin_unattended_with(
                ChatOwner::Bot(bot),
                chat,
                &cwd,
                &command,
                run,
                Some(on_delivered),
            )
            .await
        {
            Ok(handle) => handle,
            Err(BeginError::Busy) => return Tried::Busy,
            Err(BeginError::Gone(reason)) => {
                tracing::debug!(%reason, bot = bot.0, "a worker report run could not begin");
                // Not for a server that is going down (the next start tries again at once).
                if !self.hub.is_closed() {
                    let _ = crate::blocking_core(&self.service, move |s| {
                        s.store().set_schedule_alert(bot)
                    })
                    .await;
                    self.not_before
                        .lock()
                        .unwrap()
                        .insert(bot, Instant::now() + self.failed_retry);
                    return Tried::Failed;
                }
                return Tried::Nothing;
            }
        };
        // Until the run ends, the bot is not looked at again (the hub would say busy anyway).
        self.not_before
            .lock()
            .unwrap()
            .insert(bot, Instant::now() + WHILE_RUNNING);
        let reporter = Arc::clone(self);
        tokio::spawn(async move {
            let report = handle.finish(&cwd, |_| async { false }).await;
            reporter.ended(bot, &delivered, &report).await;
        });
        Tried::Started
    }

    /// A run ended: what did not reach the bot stays and is tried again; a failure is marked on
    /// the bot's row.
    async fn ended(
        &self,
        bot: BotId,
        delivered: &AtomicBool,
        report: &crate::claude_chat::RunReport,
    ) {
        let by_owner = report.reason.as_deref() == Some("stopped");
        let failed = report.outcome == RunOutcome::Failed && !by_owner;
        if failed {
            let _ = crate::blocking_core(&self.service, move |s| s.store().set_schedule_alert(bot))
                .await;
        }
        // The run is over: the bot may be looked at again, at once unless said otherwise.
        self.not_before.lock().unwrap().remove(&bot);
        let wait = if !delivered.load(Ordering::SeqCst) {
            // The owner's stop or New chat came first: soon. Anything else: not at once, so that
            // a bot whose folder is gone does not start a run every few seconds.
            Some(if by_owner {
                self.busy_retry
            } else {
                self.failed_retry
            })
        } else {
            None
        };
        if let Some(wait) = wait {
            self.not_before
                .lock()
                .unwrap()
                .insert(bot, Instant::now() + wait);
        }
        // Reports that came while the run went are given by the next one.
        self.hub.wake_workers();
    }

    /// The task: looks at the reports when told, and when a bot is due to be looked at again,
    /// until `shutdown`. The first look is at once, for the reports the last run of serpiff
    /// left.
    pub fn spawn(self: Arc<Self>, shutdown: CancellationToken) -> JoinHandle<()> {
        self.spawn_after(shutdown, Vec::new(), Duration::ZERO)
    }

    /// [`spawn`](Self::spawn) whose first look waits until `resumes` (the chats an update
    /// restarted are being resumed, docs/design.md §67) are done, at most `max_wait`: a run for a
    /// bot at the same moment would make the resume of the bot's own conversation give up
    /// (`scheduled_running`).
    pub fn spawn_after(
        self: Arc<Self>,
        shutdown: CancellationToken,
        resumes: Vec<JoinHandle<bool>>,
        max_wait: Duration,
    ) -> JoinHandle<()> {
        let wake = self.hub.worker_wake();
        tokio::spawn(async move {
            if !resumes.is_empty() {
                let all = futures_util::future::join_all(resumes);
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = all => {}
                    _ = tokio::time::sleep(max_wait) => {}
                }
            }
            loop {
                let wait = tokio::select! {
                    _ = shutdown.cancelled() => return,
                    wait = self.pass() => wait.unwrap_or(IDLE),
                };
                tokio::select! {
                    _ = shutdown.cancelled() => return,
                    _ = wake.notified() => {}
                    _ = tokio::time::sleep(wait) => {}
                }
            }
        })
    }
}

/// The longest the first look waits for the startup resumes.
pub const RESUME_WAIT: Duration = Duration::from_secs(30);

/// Starts the task for the server: [`WorkerReporter::new`] on the app's service and chat hub,
/// run until the app's shutdown. `resumes` are the startup resumes of §67 (the first look waits
/// for them, at most [`RESUME_WAIT`]).
pub fn spawn(state: &AppState, resumes: Vec<JoinHandle<bool>>) -> JoinHandle<()> {
    WorkerReporter::new(Arc::clone(&state.service), Arc::clone(&state.claude_chat)).spawn_after(
        state.shutdown.clone(),
        resumes,
        RESUME_WAIT,
    )
}

/// At the server's start: the workers that were running when serpiff last stopped and are not
/// to be resumed (`keep` are the chats that are, or whose resume the owner has still to choose)
/// have stopped for good: their reports are made (docs/design.md §80 `interrupted`).
pub async fn interrupt_left_behind(
    service: &Arc<SessionService>,
    hub: &ClaudeChatHub,
    keep: Vec<ChatId>,
) {
    match crate::blocking_core(service, move |s| s.store().interrupt_workers_except(&keep)).await {
        Ok(0) => {}
        Ok(n) => {
            tracing::info!(
                workers = n,
                "workers that were not resumed were reported as interrupted"
            );
            hub.wake_workers();
        }
        Err(e) => tracing::warn!(error = %e, "could not report the workers that were left behind"),
    }
}

/// The workers of `chats` were not resumed (the owner did not choose them, or they could not be):
/// they have stopped for good, unless the owner has gone on with the chat by hand meanwhile
/// (docs/design.md §80).
pub fn interrupt_chats(hub: &ClaudeChatHub, chats: Vec<ChatId>) {
    hub.interrupt_workers(&chats);
}
