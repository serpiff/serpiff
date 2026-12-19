//! Telling bots what happened on GitHub (docs/design.md §81). [`crate::bot_github`] queues the
//! events in the store and wakes this task; it gives the events waiting for a bot to it as one
//! unattended run of the bot's chat ([`ClaudeChatHub::begin_unattended_with`], the run of §77),
//! up to [`MAX_EVENTS_PER_RUN`] at a time, and deletes them from the store at the moment their
//! text reached the bot's process. It is [`crate::bot_workers::WorkerReporter`]'s twin: the same
//! waiting for a free chat, the same retry after a failure, the same mark on the bot's row.
//!
//! A bot whose chat is busy is looked at again after [`BUSY_RETRY`]; events that could not be
//! given for another reason (the folder is gone, ...) stay and are tried again after
//! [`FAILED_RETRY`], with the bot's row marked (the same mark as a failed schedule's).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use jiff::Timestamp;
use jiff::tz::TimeZone;
use serpiff_core::claude_chat::GithubEventBrief;
use serpiff_core::schedule::{local_label, system_zone};
use serpiff_core::session::SessionService;
use serpiff_core::store::{BotId, ChatOwner, RunOutcome};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::claude_chat::{BeginError, ClaudeChatHub, Trigger, UnattendedRun};
use crate::state::AppState;

/// How soon a bot whose chat is busy is looked at again.
pub const BUSY_RETRY: Duration = Duration::from_secs(10);

/// How soon events that could not be given are tried again.
pub const FAILED_RETRY: Duration = Duration::from_secs(10 * 60);

/// How many events one run is given (the rest wait for the next).
pub const MAX_EVENTS_PER_RUN: usize = 10;

/// What `not_before` holds for a bot whose run is going: the run's end puts the real value.
const WHILE_RUNNING: Duration = Duration::from_secs(24 * 3600);

/// How long the task sleeps with nothing waiting (it is woken when events are queued; this only
/// covers a wake that could not be made).
const IDLE: Duration = Duration::from_secs(5 * 60);

/// The longest the first look waits for the startup resumes.
pub const RESUME_WAIT: Duration = Duration::from_secs(30);

/// Gives the events of GitHub to their bots.
pub struct GithubReporter {
    service: Arc<SessionService>,
    hub: Arc<ClaudeChatHub>,
    wake: Arc<Notify>,
    zone: Option<TimeZone>,
    busy_retry: Duration,
    failed_retry: Duration,
    /// When each bot may be tried again (a bot's chat that was busy, or a failure).
    not_before: Mutex<HashMap<BotId, Instant>>,
}

/// What came of one try to give a bot its events.
enum Tried {
    /// Nothing is waiting, or the bot is gone.
    Nothing,
    /// The run began; its own task finishes it.
    Started,
    /// The chat is busy: try again soon.
    Busy,
    /// It could not be tried or did not begin: the bot was given a later time
    /// (`not_before`), which stays until then.
    Failed,
}

impl GithubReporter {
    /// A reporter woken by `wake` ([`crate::bot_github::GithubWatch::wake`]).
    pub fn new(
        service: Arc<SessionService>,
        hub: Arc<ClaudeChatHub>,
        wake: Arc<Notify>,
    ) -> Arc<GithubReporter> {
        Arc::new(GithubReporter {
            service,
            hub,
            wake,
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
        wake: Arc<Notify>,
        zone: TimeZone,
        busy: Duration,
        failed: Duration,
    ) -> Arc<GithubReporter> {
        Arc::new(GithubReporter {
            service,
            hub,
            wake,
            zone: Some(zone),
            busy_retry: busy,
            failed_retry: failed,
            not_before: Mutex::new(HashMap::new()),
        })
    }

    fn zone(&self) -> TimeZone {
        self.zone.clone().unwrap_or_else(system_zone)
    }

    fn retry_at(&self, bot: BotId, wait: Duration) {
        self.not_before
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(bot, Instant::now() + wait);
    }

    /// One look at every bot with an event waiting. Returns how long until a bot that has to be
    /// looked at again is due (`None`: nothing is waiting for a later look).
    pub async fn pass(self: &Arc<Self>) -> Option<Duration> {
        let bots = match crate::blocking_core(&self.service, |s| {
            s.store().bots_with_github_events()
        })
        .await
        {
            Ok(bots) => bots,
            Err(e) => {
                tracing::warn!(error = %e, "could not read the GitHub events");
                return Some(self.failed_retry);
            }
        };
        let now = Instant::now();
        // Bots that have nothing waiting any more are forgotten.
        self.not_before
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|bot, _| bots.contains(bot));
        for bot in bots {
            let due = self
                .not_before
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&bot)
                .copied();
            if due.is_some_and(|due| due > now) {
                continue;
            }
            match self.try_bot(bot).await {
                Tried::Nothing => {
                    self.not_before
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&bot);
                }
                // Its `not_before` (the failed interval) was put by the try: kept.
                Tried::Failed => {}
                // Looked at again when the run ends (its task wakes this one).
                Tried::Started => {}
                Tried::Busy => self.retry_at(bot, self.busy_retry),
            }
        }
        let now = Instant::now();
        self.not_before
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .map(|due| due.saturating_duration_since(now))
            .min()
    }

    /// Gives `bot` the events that wait for it, in one run.
    async fn try_bot(self: &Arc<Self>, bot: BotId) -> Tried {
        // The bot's folder and chat; a bot that is gone has neither (its events went with it).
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
                tracing::warn!(error = %e, bot = bot.0, "could not read the bot of GitHub events");
                self.retry_at(bot, self.failed_retry);
                return Tried::Failed;
            }
        };
        // What waits now is what this run is given; an event that comes later waits for the next
        // one (it is deleted by its id, never by "all of the bot's").
        let events =
            match crate::blocking_core(&self.service, move |s| s.store().list_github_events(bot))
                .await
            {
                Ok(mut events) if !events.is_empty() => {
                    events.truncate(MAX_EVENTS_PER_RUN);
                    events
                }
                Ok(_) => return Tried::Nothing,
                Err(e) => {
                    tracing::warn!(error = %e, bot = bot.0, "could not read the GitHub events");
                    self.retry_at(bot, self.failed_retry);
                    return Tried::Failed;
                }
            };
        let zone = self.zone();
        let at = local_label(&zone, Timestamp::now());
        let ids: Vec<i64> = events.iter().map(|r| r.id).collect();
        let briefs: Vec<GithubEventBrief> = events
            .iter()
            .map(|r| GithubEventBrief {
                kind: r.event.kind.as_str().to_string(),
                repo: r.event.repo.clone(),
                number: r.event.number,
            })
            .collect();
        let run = UnattendedRun {
            prompt: serpiff_core::bot::github_events_prompt(&at, &events),
            trigger: Trigger::Github { at, events: briefs },
        };
        let command = self.service.config().suggestions.command.clone();
        // Deleted when the text reached the bot's process, not before (a failure before that
        // leaves them) and not after (a quit while the run goes must not send them again).
        let delivered = Arc::new(AtomicBool::new(false));
        let on_delivered: Box<dyn FnOnce() + Send> = {
            let (service, delivered) = (Arc::clone(&self.service), Arc::clone(&delivered));
            Box::new(move || {
                delivered.store(true, Ordering::SeqCst);
                if let Err(e) = service.store().delete_github_events(&ids) {
                    tracing::warn!(error = %e, "could not delete the GitHub events that were given");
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
                tracing::debug!(%reason, bot = bot.0, "a GitHub events run could not begin");
                // Not for a server that is going down (the next start tries again at once).
                if !self.hub.is_closed() {
                    let _ = crate::blocking_core(&self.service, move |s| {
                        s.store().set_schedule_alert(bot)
                    })
                    .await;
                    self.retry_at(bot, self.failed_retry);
                    return Tried::Failed;
                }
                return Tried::Nothing;
            }
        };
        // Until the run ends, the bot is not looked at again (the hub would say busy anyway).
        self.retry_at(bot, WHILE_RUNNING);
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
        self.not_before
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&bot);
        if !delivered.load(Ordering::SeqCst) {
            // The owner's stop or New chat came first: soon. Anything else: not at once, so that
            // a bot whose folder is gone does not start a run every few seconds.
            self.retry_at(
                bot,
                if by_owner {
                    self.busy_retry
                } else {
                    self.failed_retry
                },
            );
        }
        // Events that came while the run went are given by the next one.
        self.wake.notify_one();
    }

    /// The task: looks at the events when told, and when a bot is due to be looked at again,
    /// until `shutdown`. The first look is at once, for the events the last run of serpiff left.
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
        let wake = Arc::clone(&self.wake);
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

/// Starts the task for the server, run until the app's shutdown. `resumes` are the startup
/// resumes of §67 (the first look waits for them, at most [`RESUME_WAIT`]).
pub fn spawn(state: &AppState, resumes: Vec<JoinHandle<bool>>) -> JoinHandle<()> {
    GithubReporter::new(
        Arc::clone(&state.service),
        Arc::clone(&state.claude_chat),
        state.review_requests.github.wake(),
    )
    .spawn_after(state.shutdown.clone(), resumes, RESUME_WAIT)
}
