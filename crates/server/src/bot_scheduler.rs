//! Waking bots on a schedule (docs/design.md §77). A background task looks at every enabled
//! schedule once a minute and works out from the wall clock what is due, so a sleep or a clock
//! jump is dealt with by the next tick. What is due runs in the bot's one chat
//! ([`ClaudeChatHub::begin_unattended`]); what cannot run yet waits for the chat, and is skipped
//! once the next occurrence is due.
//!
//! The clock and the time zone are injectable ([`Scheduler::with_clock`]), so the tests drive
//! [`Scheduler::tick`] by hand.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::Timestamp;
use jiff::tz::TimeZone;
use serpiff_core::claude_chat::Denial;
use serpiff_core::look_around::DISMISSED_TOLD;
use serpiff_core::schedule::{ScheduleKind, local_label, run_prompt, system_zone};
use serpiff_core::session::SessionService;
use serpiff_core::store::{
    BotId, ChatOwner, LookAroundEnd, LookAroundState, RunOutcome, ScheduleRecord,
};
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;
use tokio_util::sync::CancellationToken;

use crate::claude_chat::{BeginError, ClaudeChatHub, UnattendedRun};
use crate::state::AppState;

/// How often the schedules are looked at.
pub const TICK: Duration = Duration::from_secs(60);

/// How long after the server starts the first look is taken.
pub const INITIAL_DELAY: Duration = Duration::from_secs(10);

type Clock = Arc<dyn Fn() -> Timestamp + Send + Sync>;

/// The scheduler: what it needs to run a bot, and what it remembers between ticks.
pub struct Scheduler {
    service: Arc<SessionService>,
    hub: Arc<ClaudeChatHub>,
    clock: Clock,
    /// The zone occurrences are in; `None`: the system's, read at each use.
    zone: Option<TimeZone>,
    /// The occurrence of each schedule that is due and waits for its bot's chat.
    pending: Mutex<HashMap<i64, Timestamp>>,
    /// The same for each bot's look-around (docs/design.md §84).
    pending_look: Mutex<HashMap<BotId, Timestamp>>,
}

/// What is due of a bot, to be run in its chat (one at a time per bot).
enum DueItem {
    Schedule(ScheduleRecord),
    Look,
}

/// How [`start_run`] ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Launched {
    /// The run began; it ends in a task of its own.
    Started,
    /// The chat is busy.
    Busy,
    /// The bot is gone (or the server is shutting down).
    Gone,
}

impl Scheduler {
    /// A scheduler for the server's service and hub, on the system clock and zone.
    pub fn new(service: Arc<SessionService>, hub: Arc<ClaudeChatHub>) -> Arc<Scheduler> {
        Arc::new(Scheduler {
            service,
            hub,
            clock: Arc::new(Timestamp::now),
            zone: None,
            pending: Mutex::new(HashMap::new()),
            pending_look: Mutex::new(HashMap::new()),
        })
    }

    /// Tests only: a scheduler on `clock` and `zone`.
    #[doc(hidden)]
    pub fn with_clock(
        service: Arc<SessionService>,
        hub: Arc<ClaudeChatHub>,
        zone: TimeZone,
        clock: impl Fn() -> Timestamp + Send + Sync + 'static,
    ) -> Arc<Scheduler> {
        Arc::new(Scheduler {
            service,
            hub,
            clock: Arc::new(clock),
            zone: Some(zone),
            pending: Mutex::new(HashMap::new()),
            pending_look: Mutex::new(HashMap::new()),
        })
    }

    fn zone(&self) -> TimeZone {
        self.zone.clone().unwrap_or_else(system_zone)
    }

    /// Runs that the last quit or crash cut become failures (docs/design.md §77). Once, at
    /// start.
    pub async fn sweep_interrupted(&self) {
        match crate::blocking_core(&self.service, |s| s.store().fail_interrupted_runs()).await {
            Ok(0) => {}
            Ok(n) => tracing::warn!(runs = n, "scheduled runs cut by the last stop were failed"),
            Err(e) => tracing::warn!(error = %e, "could not fail the interrupted scheduled runs"),
        }
        match crate::blocking_core(&self.service, |s| s.store().fail_interrupted_look_arounds())
            .await
        {
            Ok(0) => {}
            Ok(n) => tracing::warn!(runs = n, "look-arounds cut by the last stop were failed"),
            Err(e) => tracing::warn!(error = %e, "could not fail the interrupted look-arounds"),
        }
    }

    /// One look at every enabled schedule.
    pub async fn tick(self: &Arc<Self>) {
        let now = (self.clock)();
        let zone = self.zone();
        // The daily tidy-up of the bots' memory rides on the same tick (docs/design.md §84); it
        // only starts runs of their own.
        crate::bot_tidy::tick(&self.service, &self.hub, now, &zone).await;
        let schedules =
            match crate::blocking_core(&self.service, |s| s.store().list_enabled_schedules()).await
            {
                Ok(list) => list,
                Err(e) => {
                    tracing::warn!(error = %e, "could not read the schedules");
                    return;
                }
            };
        // A list that cannot be read is no list: what waits is kept, and nothing is looked at.
        let looks =
            match crate::blocking_core(&self.service, |s| s.store().list_enabled_look_arounds())
                .await
            {
                Ok(list) => Some(list),
                Err(e) => {
                    tracing::warn!(error = %e, "could not read the look-arounds");
                    None
                }
            };
        self.tick_with(now, &zone, schedules, looks).await;
    }

    /// One tick of the schedules and look-arounds read (`looks`: `None` when they could not be).
    async fn tick_with(
        self: &Arc<Self>,
        now: Timestamp,
        zone: &TimeZone,
        schedules: Vec<ScheduleRecord>,
        looks: Option<Vec<(BotId, LookAroundState)>>,
    ) {
        let zone = zone.clone();
        // What waits, forgotten for schedules that are gone or turned off.
        self.pending
            .lock()
            .unwrap()
            .retain(|id, _| schedules.iter().any(|s| s.id == *id));
        if let Some(looks) = &looks {
            self.pending_look
                .lock()
                .unwrap()
                .retain(|bot, _| looks.iter().any(|(b, _)| b == bot));
        }
        let looks = looks.unwrap_or_default();

        // Per bot, what is due and may run, oldest first.
        let mut due_by_bot: HashMap<BotId, Vec<(Timestamp, u8, i64, DueItem)>> = HashMap::new();
        for schedule in schedules {
            if let Some(due) = self.examine(&schedule, &zone, now).await {
                due_by_bot.entry(schedule.bot_id).or_default().push((
                    due,
                    0,
                    schedule.id,
                    DueItem::Schedule(schedule),
                ));
            }
        }
        for (bot, state) in looks {
            if let Some(due) = self.examine_look(bot, &state, &zone, now).await {
                due_by_bot
                    .entry(bot)
                    .or_default()
                    .push((due, 1, 0, DueItem::Look));
            }
        }
        let mut bots: Vec<_> = due_by_bot.into_iter().collect();
        bots.sort_by_key(|(bot, _)| bot.0);
        for (bot, mut items) in bots {
            items.sort_by_key(|(due, kind, id, _)| (*due, *kind, *id));
            // One run at a time per bot: the first that starts holds the others back.
            let mut blocked = false;
            for (due, _, _, item) in items {
                let launched = if blocked {
                    None
                } else {
                    Some(match &item {
                        DueItem::Schedule(schedule) => self.start(schedule, &zone, due).await,
                        DueItem::Look => {
                            start_look_around(
                                &self.service,
                                &self.hub,
                                &zone,
                                bot,
                                due,
                                false,
                                Some(due),
                            )
                            .await
                        }
                    })
                };
                match launched {
                    Some(Launched::Started) => {
                        blocked = true;
                        self.forget_pending(&item, bot);
                        continue;
                    }
                    Some(Launched::Gone) => {
                        tracing::debug!(bot = bot.0, "no scheduled run: the bot is gone");
                        blocked = true;
                        continue;
                    }
                    Some(Launched::Busy) => {
                        tracing::debug!(bot = bot.0, "the bot is busy: the run waits");
                        blocked = true;
                    }
                    None => {}
                }
                match &item {
                    DueItem::Schedule(schedule) => {
                        self.pending.lock().unwrap().insert(schedule.id, due);
                    }
                    DueItem::Look => {
                        self.pending_look.lock().unwrap().insert(bot, due);
                    }
                }
            }
        }
    }

    /// Tests only: a tick whose look-arounds could not be read; what waits must survive it.
    #[doc(hidden)]
    pub async fn tick_with_unreadable_look_arounds(self: &Arc<Self>) {
        let now = (self.clock)();
        let zone = self.zone();
        let schedules = self
            .service
            .store()
            .list_enabled_schedules()
            .unwrap_or_default();
        self.tick_with(now, &zone, schedules, None).await;
    }

    /// Tests only: the occurrence of `bot`'s look-around that waits for its chat.
    #[doc(hidden)]
    pub fn waiting_look_around(&self, bot: BotId) -> Option<Timestamp> {
        self.pending_look.lock().unwrap().get(&bot).copied()
    }

    fn forget_pending(&self, item: &DueItem, bot: BotId) {
        match item {
            DueItem::Schedule(schedule) => {
                self.pending.lock().unwrap().remove(&schedule.id);
            }
            DueItem::Look => {
                self.pending_look.lock().unwrap().remove(&bot);
            }
        }
    }

    /// What is due of `bot`'s look-around (docs/design.md §84): the same rules as
    /// [`examine`](Self::examine) for a schedule that repeats, from the occurrences after the
    /// moment it was turned on (`handled_until`).
    async fn examine_look(
        &self,
        bot: BotId,
        state: &LookAroundState,
        zone: &TimeZone,
        now: Timestamp,
    ) -> Option<Timestamp> {
        let mut handled = state
            .handled_until
            .parse::<Timestamp>()
            .unwrap_or(Timestamp::UNIX_EPOCH);
        let latest = state.every.latest_due(zone, now);
        let waiting = self.pending_look.lock().unwrap().get(&bot).copied();
        if let Some(old) = waiting {
            if old <= handled {
                // Done with meanwhile (the frequency was changed, or it was turned off and on).
                self.pending_look.lock().unwrap().remove(&bot);
            } else if latest.is_none_or(|l| l > old) {
                // The next occurrence came before the bot was free.
                self.pending_look.lock().unwrap().remove(&bot);
                self.record_look_skip(bot, old, RunOutcome::SkippedBusy)
                    .await;
                handled = old;
            }
        }
        let due = latest?;
        if due <= handled {
            return None;
        }
        let still_waiting = self.pending_look.lock().unwrap().get(&bot) == Some(&due);
        let too_late = now.duration_since(due).as_secs() > state.every.grace().as_secs() as i64;
        if too_late {
            // Unlike a schedule's (docs/design.md §77), a look-around that waited for the bot
            // gives up after its grace as well: Friday's 19:00 must not run on Saturday.
            if still_waiting {
                self.pending_look.lock().unwrap().remove(&bot);
                self.record_look_skip(bot, due, RunOutcome::SkippedBusy)
                    .await;
            } else {
                self.record_look_skip(bot, due, RunOutcome::SkippedMissed)
                    .await;
            }
            return None;
        }
        Some(due)
    }

    async fn record_look_skip(&self, bot: BotId, due: Timestamp, outcome: RunOutcome) {
        let result = crate::blocking_core(&self.service, move |s| {
            s.store().record_look_around_skip(bot, due, outcome)
        })
        .await;
        if let Err(e) = result {
            tracing::warn!(error = %e, bot = bot.0, "could not record a skipped look-around");
        }
    }

    /// What is due of `schedule`: the occurrence to run, or `None` when there is nothing to do
    /// now (not due, done with, too late and recorded as missed, or an older one that the bot
    /// was too busy for, recorded as skipped).
    async fn examine(
        &self,
        schedule: &ScheduleRecord,
        zone: &TimeZone,
        now: Timestamp,
    ) -> Option<Timestamp> {
        let mut handled = schedule
            .handled_until
            .parse::<Timestamp>()
            .unwrap_or(Timestamp::UNIX_EPOCH);
        let latest = schedule.timing.latest_due(zone, now);
        let waiting = self.pending.lock().unwrap().get(&schedule.id).copied();
        if let Some(old) = waiting {
            if old <= handled {
                // Done with meanwhile (the timing was edited, or it was turned off and on).
                self.pending.lock().unwrap().remove(&schedule.id);
            } else if latest.is_none_or(|l| l > old) {
                // The next occurrence came before the bot was free: this one is skipped
                // (docs/design.md §77 "重なり").
                self.pending.lock().unwrap().remove(&schedule.id);
                self.record_skip(schedule, old, RunOutcome::SkippedBusy)
                    .await;
                handled = old;
            }
        }
        let due = latest?;
        if due <= handled {
            return None;
        }
        // One that has waited for the bot was in time when it was first looked at.
        let still_waiting = self.pending.lock().unwrap().get(&schedule.id) == Some(&due);
        let late = now.duration_since(due);
        let too_late = late.as_secs() > schedule.timing.grace().as_secs() as i64;
        // A `once` has no next occurrence to overtake it: it gives up after its grace, as
        // skipped for the busy bot (and goes, with the owner told).
        if still_waiting && too_late && schedule.timing.kind == ScheduleKind::Once {
            self.pending.lock().unwrap().remove(&schedule.id);
            self.record_skip(schedule, due, RunOutcome::SkippedBusy)
                .await;
            return None;
        }
        if !still_waiting && too_late {
            self.record_skip(schedule, due, RunOutcome::SkippedMissed)
                .await;
            return None;
        }
        Some(due)
    }

    /// Records an occurrence that is not run, and that it is done with; a `once` schedule goes
    /// after it.
    async fn record_skip(&self, schedule: &ScheduleRecord, due: Timestamp, outcome: RunOutcome) {
        let (id, bot, once) = (
            schedule.id,
            schedule.bot_id,
            schedule.timing.kind == ScheduleKind::Once,
        );
        let due_at = due.to_string();
        let result = crate::blocking_core(&self.service, move |s| {
            let store = s.store();
            store.insert_skipped_run(id, &due_at, outcome)?;
            store.set_schedule_handled_until(id, &due_at)?;
            if once {
                // It will not come round again: the owner is told it did not run.
                store.set_schedule_alert(bot)?;
                store.delete_schedule_by_id(id)?;
            }
            Ok(())
        })
        .await;
        if let Err(e) = result {
            tracing::warn!(error = %e, schedule = id, "could not record a skipped scheduled run");
        }
    }

    /// Starts the run of `schedule` for the occurrence `due`; what was due before it is done
    /// with from then on.
    async fn start(&self, schedule: &ScheduleRecord, zone: &TimeZone, due: Timestamp) -> Launched {
        let launched = start_run(
            &self.service,
            &self.hub,
            zone,
            schedule,
            due,
            false,
            Some(due),
        )
        .await;
        if let Launched::Busy = launched {
            tracing::debug!(schedule = schedule.id, "the bot is busy: the run waits");
        }
        launched
    }

    /// The task: waits, ticks every [`TICK`] until `shutdown`.
    pub fn spawn(self: Arc<Self>, shutdown: CancellationToken) -> JoinHandle<()> {
        tokio::spawn(async move {
            self.sweep_interrupted().await;
            tokio::select! {
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(INITIAL_DELAY) => {}
            }
            let mut ticker = tokio::time::interval(TICK);
            ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = ticker.tick() => {}
                }
                tokio::select! {
                    _ = shutdown.cancelled() => break,
                    _ = self.tick() => {}
                }
            }
        })
    }
}

/// Starts the scheduler for the server: [`Scheduler::new`] on the app's service and chat hub,
/// run until the app's shutdown.
pub fn spawn(state: &AppState) -> JoinHandle<()> {
    // The tidy-ups of the bots' memory make their empty working directories beside the
    // server's own database (docs/design.md §84): a test's temporary database gives a temporary
    // folder, an in-memory one gives none (a run then fails). What a stopped server left there
    // is swept, but not what another server running now has.
    if let Some(dir) = state
        .service
        .store()
        .file_path()
        .and_then(|p| p.parent().map(|d| d.join("bot-tidy")))
    {
        state.claude_chat.tidies.set_default_workdir(dir);
        let hub = Arc::clone(&state.claude_chat);
        drop(tokio::task::spawn_blocking(move || {
            hub.tidies.sweep_workdir()
        }));
    }
    Scheduler::new(Arc::clone(&state.service), Arc::clone(&state.claude_chat))
        .spawn(state.shutdown.clone())
}

/// Starts a run of `schedule` for `due` in its bot's chat. When it began: `handled_until` moves
/// to `handled` (a scheduled run; a manual run leaves it), the run is recorded, and a task of
/// its own waits for the end, records it (failures, the alert, turning the schedule off) and,
/// for a scheduled `once`, deletes the schedule.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn start_run(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    zone: &TimeZone,
    schedule: &ScheduleRecord,
    due: Timestamp,
    manual: bool,
    handled: Option<Timestamp>,
) -> Launched {
    let bot = schedule.bot_id;
    let sid = schedule.id;
    // The bot's folder and chat; a bot that is gone has neither.
    let found = crate::blocking_core(service, move |s| {
        let Some(record) = s.store().get_bot(bot)? else {
            return Ok(None);
        };
        let chat = s.store().default_bot_claude_chat(bot)?;
        Ok(Some((s.bot_cwd(&record.folder), chat.id)))
    })
    .await;
    let (cwd, chat) = match found {
        Ok(Some(found)) => found,
        Ok(None) => return Launched::Gone,
        Err(e) => {
            tracing::warn!(error = %e, bot = bot.0, "could not read the bot of a scheduled run");
            return Launched::Gone;
        }
    };
    let due_label = local_label(zone, due);
    let once_at = (!manual && schedule.timing.kind == ScheduleKind::Once)
        .then(|| schedule.timing.once_at.clone())
        .flatten();
    let run = UnattendedRun::schedule(
        sid,
        due_label,
        manual,
        run_prompt(
            &local_label(zone, due),
            &schedule.prompt,
            once_at.as_deref(),
        ),
    );
    let command = service.config().suggestions.command.clone();
    let handle = match hub
        .begin_unattended(ChatOwner::Bot(bot), chat, &cwd, &command, run)
        .await
    {
        Ok(handle) => handle,
        Err(BeginError::Busy) => return Launched::Busy,
        Err(BeginError::Gone(reason)) => {
            tracing::debug!(%reason, bot = bot.0, "a scheduled run could not begin");
            return Launched::Gone;
        }
    };
    // The run is going: the occurrence is done with, and the run is on record.
    let due_at = due.to_string();
    let handled_at = handled.map(|h| h.to_string());
    let recorded = crate::blocking_core(service, move |s| {
        let store = s.store();
        let run = store.start_schedule_run(sid, &due_at, manual)?;
        if let Some(handled_at) = handled_at {
            store.set_schedule_handled_until(sid, &handled_at)?;
        }
        Ok(run)
    })
    .await;
    let run_id = match recorded {
        Ok(run) => run,
        Err(e) => {
            tracing::warn!(error = %e, schedule = sid, "could not record the start of a run");
            None
        }
    };
    let delete_after = !manual && schedule.timing.kind == ScheduleKind::Once;
    let service = Arc::clone(service);
    let mut handle = handle;
    // A run whose task is cancelled is written as cancelled, not left running.
    if let Some(run_id) = run_id {
        let cancel_service = Arc::clone(&service);
        handle.on_cancel(move |_| {
            // Not on the async thread this runs on (a dropped run is in a task); a record that
            // cannot be written is left to the start-up sweep.
            let write = move || {
                let _ = cancel_service.store().finish_schedule_run_counting(
                    run_id,
                    RunOutcome::Failed,
                    Some("cancelled"),
                    false,
                );
            };
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                drop(runtime.spawn_blocking(write));
            }
        });
    }
    tokio::spawn(async move {
        let record_service = Arc::clone(&service);
        handle
            .finish(&cwd, move |report| async move {
                let Some(run_id) = run_id else {
                    return false;
                };
                let detail = match report.outcome {
                    RunOutcome::Failed => report.reason.clone(),
                    RunOutcome::Denied => Some(denials_json(&report.denials)),
                    _ => None,
                };
                let outcome = report.outcome;
                // A run the owner stopped is not the schedule's failure.
                let count = report.reason.as_deref() != Some("stopped");
                let finished = crate::blocking_core(&record_service, move |s| {
                    s.store().finish_schedule_run_counting(
                        run_id,
                        outcome,
                        detail.as_deref(),
                        count,
                    )
                })
                .await;
                match finished {
                    // Deleted while it ran: nothing to record.
                    Ok(finished) => finished.disabled && !finished.schedule_gone,
                    Err(e) => {
                        tracing::warn!(error = %e, "could not record the end of a scheduled run");
                        false
                    }
                }
            })
            .await;
        if delete_after {
            let _ =
                crate::blocking_core(&service, move |s| s.store().delete_schedule_by_id(sid)).await;
        }
    });
    Launched::Started
}

/// The denials as the JSON array a run's `detail` holds.
pub(crate) fn denials_json(denials: &[Denial]) -> String {
    serde_json::to_string(denials).unwrap_or_else(|_| "[]".to_string())
}

/// Starts a look-around of `bot` (docs/design.md §84) for the occurrence `due` (now, for a run
/// the owner asked for) in its chat. The focus and the dismissed suggestions are read now, so a
/// run that waited for the chat is given what the owner has set since. When it began: the
/// occurrences up to `handled` are done with (a run of the clock's; a manual run leaves them),
/// and a task of its own waits for the end and records it (the last result, the failures, the
/// bot's mark, turning it off).
///
/// Public for tests only (`doc(hidden)`; the server calls it from the scheduler and the route).
/// A run of the clock's is refused ([`Launched::Gone`]) when the look-around was turned off, or
/// its occurrences were passed (it was turned on or its frequency changed), since the tick looked.
#[doc(hidden)]
pub async fn start_look_around(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    zone: &TimeZone,
    bot: BotId,
    due: Timestamp,
    manual: bool,
    handled: Option<Timestamp>,
) -> Launched {
    let found = crate::blocking_core(service, move |s| {
        let store = s.store();
        let Some(record) = store.get_bot(bot)? else {
            return Ok(None);
        };
        let chat = store.default_bot_claude_chat(bot)?;
        let state = store.get_look_around(bot)?;
        let dismissed = store.list_dismissed_suggestions(bot, DISMISSED_TOLD)?;
        Ok(Some((s.bot_cwd(&record.folder), chat.id, state, dismissed)))
    })
    .await;
    let (cwd, chat, state, dismissed) = match found {
        Ok(Some(found)) => found,
        Ok(None) => return Launched::Gone,
        Err(e) => {
            tracing::warn!(error = %e, bot = bot.0, "could not read the bot of a look-around");
            return Launched::Gone;
        }
    };
    if !manual {
        let passed = state
            .handled_until
            .parse::<Timestamp>()
            .is_ok_and(|handled_until| handled_until >= due);
        if !state.enabled || passed {
            return Launched::Gone;
        }
    }
    // A run the owner asked for covers what the clock has made due by now: the same hour's
    // occurrence does not run again right after it, and one that waited for the chat is done
    // with (the scheduler forgets it, as it does any that is at or before `handled_until`).
    let handled = if manual {
        state.every.latest_due(zone, due)
    } else {
        handled
    };
    let at = local_label(zone, due);
    let prompt = serpiff_core::bot::look_around_prompt(&at, &state.focus, &dismissed);
    let run = UnattendedRun::look_around(at, manual, prompt);
    let command = service.config().suggestions.command.clone();
    let mut handle = match hub
        .begin_unattended(ChatOwner::Bot(bot), chat, &cwd, &command, run)
        .await
    {
        Ok(handle) => handle,
        Err(BeginError::Busy) => return Launched::Busy,
        Err(BeginError::Gone(reason)) => {
            tracing::debug!(%reason, bot = bot.0, "a look-around could not begin");
            return Launched::Gone;
        }
    };
    // The run is going: the occurrence is done with, and the run is on record.
    let recorded = crate::blocking_core(service, move |s| {
        s.store().start_look_around_run(bot, handled)
    })
    .await;
    let run_id = match recorded {
        Ok(run) => run,
        Err(e) => {
            tracing::warn!(error = %e, bot = bot.0, "could not record the start of a look-around");
            None
        }
    };
    // A run whose task is cancelled is written as cancelled, not left running.
    if let Some(run_id) = run_id {
        let cancel_service = Arc::clone(service);
        handle.on_cancel(move |_| {
            let write = move || {
                let _ = cancel_service.store().record_look_around_end(
                    bot,
                    run_id,
                    &LookAroundEnd {
                        outcome: RunOutcome::Failed,
                        reason: Some("cancelled".to_string()),
                        suggestions: None,
                        count: false,
                    },
                );
            };
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                drop(runtime.spawn_blocking(write));
            }
        });
    }
    let service = Arc::clone(service);
    tokio::spawn(async move {
        let record_service = Arc::clone(&service);
        handle
            .finish(&cwd, move |report| async move {
                let Some(run_id) = run_id else {
                    return false;
                };
                let end = LookAroundEnd {
                    outcome: report.outcome,
                    reason: report.reason.clone(),
                    suggestions: report.suggestions,
                    // A run the owner stopped is not the look-around's failure.
                    count: report.reason.as_deref() != Some("stopped"),
                };
                match crate::blocking_core(&record_service, move |s| {
                    s.store().record_look_around_end(bot, run_id, &end)
                })
                .await
                {
                    Ok(disabled) => disabled,
                    Err(e) => {
                        tracing::warn!(error = %e, "could not record the end of a look-around");
                        false
                    }
                }
            })
            .await;
    });
    Launched::Started
}
