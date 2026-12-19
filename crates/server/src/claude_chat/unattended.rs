//! A bot's unattended run (docs/design.md §77, §80, §81, §84): the chat's conversation is continued by a
//! process with the unattended arguments, sent the run's prompt (a schedule's, or the report of
//! workers that stopped), and read until its turn ends. The
//! owner is not watching: nothing is asked, what was denied is reported, and the process is
//! stopped quietly at the end so that the owner's next message starts the usual one.
//!
//! The run has two halves so that "run now" can answer once the run has *started*:
//! [`ClaudeChatHub::begin_unattended`] takes the chat (it is refused with [`BeginError::Busy`]
//! when anything else is going), tells the web the run began, and starts the process; the
//! [`RunHandle`] it returns waits for the end ([`RunHandle::finish`]).

use std::future::Future;

use serpiff_core::claude_chat::{
    self as chat_core, Denial, EndedRun, GithubEventBrief, RunPhase, TurnResult, WorkerBrief,
};
use serpiff_core::store::RunOutcome;

use super::*;

/// How long a scheduled run may last (docs/design.md §77).
pub(super) const RUN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// The model of a bot's conversation the hub has no choice of (docs/design.md §76).
pub const DEFAULT_MODEL: &str = "opus";

/// What woke the bot.
#[derive(Debug, Clone)]
pub enum Trigger {
    /// A schedule's occurrence (docs/design.md §77).
    Schedule {
        schedule_id: i64,
        /// The local wall time of the occurrence, `YYYY-MM-DD HH:MM`.
        due: String,
        /// A "run now" of the owner, not the clock.
        manual: bool,
    },
    /// Workers the bot asked for have stopped (docs/design.md §80).
    Worker {
        /// The local wall time of the report, `YYYY-MM-DD HH:MM`.
        at: String,
        /// Whose reports the run is given.
        workers: Vec<WorkerBrief>,
    },
    /// Things happened on GitHub that the bot was asked to be told of (docs/design.md §81).
    Github {
        /// The local wall time of the run, `YYYY-MM-DD HH:MM`.
        at: String,
        /// What the run is given.
        events: Vec<GithubEventBrief>,
    },
    /// The bot's look-around (docs/design.md §84).
    LookAround {
        /// The local wall time of the run (the occurrence's, or now for a "run now"),
        /// `YYYY-MM-DD HH:MM`.
        at: String,
        /// A "run now" of the owner, not the clock.
        manual: bool,
    },
}

impl Trigger {
    /// The schedule this is a run of, if it is one.
    pub fn schedule_id(&self) -> Option<i64> {
        match self {
            Trigger::Schedule { schedule_id, .. } => Some(*schedule_id),
            Trigger::Worker { .. } | Trigger::Github { .. } | Trigger::LookAround { .. } => None,
        }
    }

    /// The end of the run as the chat remembers it: the fields of the `ended` event
    /// ([`Self::event`]) and `after`. Made from that event itself, with every field named, so
    /// that a field added to `ScheduledRun` is a compile error here rather than a field a
    /// carried line silently lacks.
    fn ended_run(&self, report: &RunReport, disabled: bool, after: Option<String>) -> EndedRun {
        let ServerEvent::ScheduledRun {
            phase: _,
            trigger,
            schedule_id,
            due,
            manual,
            outcome,
            reason,
            denials,
            disabled,
            workers,
            events,
        } = self.event(RunPhase::Ended, Some((report, disabled)))
        else {
            unreachable!("`event` makes a `ScheduledRun`");
        };
        EndedRun {
            trigger,
            schedule_id,
            due,
            manual,
            outcome: outcome.unwrap_or_default(),
            reason,
            denials: denials.unwrap_or_default(),
            disabled,
            workers,
            events,
            after,
        }
    }

    /// The event that tells the web the run began or ended.
    fn event(&self, phase: RunPhase, end: Option<(&RunReport, bool)>) -> ServerEvent {
        let (outcome, reason, denials, disabled) = match end {
            Some((report, disabled)) => (
                Some(report.outcome.as_str().to_string()),
                report.reason.clone(),
                Some(report.denials.clone()),
                disabled,
            ),
            None => (None, None, None, false),
        };
        match self {
            Trigger::Schedule {
                schedule_id,
                due,
                manual,
            } => ServerEvent::ScheduledRun {
                phase,
                trigger: chat_core::RunTrigger::Schedule,
                schedule_id: Some(*schedule_id),
                due: due.clone(),
                manual: *manual,
                outcome,
                reason,
                denials,
                disabled,
                workers: Vec::new(),
                events: Vec::new(),
            },
            Trigger::Worker { at, workers } => ServerEvent::ScheduledRun {
                phase,
                trigger: chat_core::RunTrigger::Worker,
                schedule_id: None,
                due: at.clone(),
                manual: false,
                outcome,
                reason,
                denials,
                disabled,
                workers: workers.clone(),
                events: Vec::new(),
            },
            Trigger::Github { at, events } => ServerEvent::ScheduledRun {
                phase,
                trigger: chat_core::RunTrigger::Github,
                schedule_id: None,
                due: at.clone(),
                manual: false,
                outcome,
                reason,
                denials,
                disabled,
                workers: Vec::new(),
                events: events.clone(),
            },
            Trigger::LookAround { at, manual } => ServerEvent::ScheduledRun {
                phase,
                trigger: chat_core::RunTrigger::LookAround,
                schedule_id: None,
                due: at.clone(),
                manual: *manual,
                outcome,
                reason,
                denials,
                disabled,
                workers: Vec::new(),
                events: Vec::new(),
            },
        }
    }
}

/// What an unattended run is.
#[derive(Debug, Clone)]
pub struct UnattendedRun {
    pub trigger: Trigger,
    /// The whole text sent to `claude`: the marker line, the owner's prompt (or the reports) and
    /// the reminder.
    pub prompt: String,
}

impl UnattendedRun {
    /// A run of a schedule's occurrence (docs/design.md §77).
    pub fn schedule(schedule_id: i64, due: String, manual: bool, prompt: String) -> Self {
        UnattendedRun {
            trigger: Trigger::Schedule {
                schedule_id,
                due,
                manual,
            },
            prompt,
        }
    }

    /// A look-around of the bot (docs/design.md §84) at the local time `at`.
    pub fn look_around(at: String, manual: bool, prompt: String) -> Self {
        UnattendedRun {
            trigger: Trigger::LookAround { at, manual },
            prompt,
        }
    }
}

/// Why a run could not begin.
#[derive(Debug)]
pub enum BeginError {
    /// The chat is answering, waiting for a permission, being rewound or started or stopped,
    /// has background tasks, or has a run already: try again later.
    Busy,
    /// The bot or the chat is gone (deleted, or the server is shutting down).
    Gone(String),
}

/// How a run ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunReport {
    /// `Ok`, `NoReply`, `Failed` or `Denied`.
    pub outcome: RunOutcome,
    /// The one-line reason of a failure.
    pub reason: Option<String>,
    pub denials: Vec<Denial>,
    /// A look-around's reply: how many suggestions it ends with (docs/design.md §84); `None` for
    /// any other run, and for one that failed or said nothing.
    pub suggestions: Option<usize>,
}

/// What the run is waiting for.
pub(super) struct UnattendedInfo {
    /// The schedule the run is of; `None` for a worker report's or a GitHub run.
    schedule_id: Option<i64>,
    /// Who waits for the end of the process's turn; set once the process is up.
    end_tx: Option<oneshot::Sender<RunEnd>>,
    /// An answer the owner had not seen was waiting when the run began (`done`); a run that
    /// says nothing leaves it. Cleared when the owner connects.
    pub(super) done_before: bool,
    /// Which run this is ([`RunHandle`]): a run that ends late must not touch the next one's
    /// state.
    run_id: u64,
    /// The owner interrupted the run.
    pub(super) interrupted: bool,
}

impl UnattendedInfo {
    /// The run's process is up and the run waits for its end.
    pub(super) fn has_process(&self) -> bool {
        self.end_tx.is_some()
    }
}

/// How the run's process ended, as the reader or a stop saw it.
pub(super) enum RunEnd {
    /// The turn's `result`. `account_error`: an API failure only the user can fix was told.
    Result {
        turn: TurnResult,
        account_error: bool,
    },
    /// The process ended by itself.
    Exited(String),
    /// A stop of the conversation (New chat, `stop`, the bot's deletion, shutdown).
    Stopped,
}

impl State {
    /// Tells the web the run ended, and with `keep` remembers the end for the conversation
    /// ([`State::run_ends`], docs/design.md §77).
    fn emit_run_end(
        &mut self,
        run: &UnattendedRun,
        report: &RunReport,
        disabled: bool,
        keep: bool,
    ) {
        self.emit(&ended_event(run, report, disabled), keep);
        if keep {
            self.note_run_end(|after| run.trigger.ended_run(report, disabled, after));
        }
    }

    /// Tells the run that is waiting how its process ended (once).
    pub(super) fn end_unattended(&mut self, end: RunEnd) {
        if let Some(info) = &mut self.unattended
            && let Some(tx) = info.end_tx.take()
        {
            let _ = tx.send(end);
        }
    }

    /// Whether the run going on the chat is run number `run_id`.
    fn is_run(&self, run_id: u64) -> bool {
        self.unattended.as_ref().is_some_and(|i| i.run_id == run_id)
    }

    /// Whether anything else is going on the chat (docs/design.md §77): then a run waits.
    fn busy_for_run(&self) -> bool {
        self.busy
            || !self.permissions.is_empty()
            || self.rewinding
            || self.rewind_proc
            || !self.pending_rewinds.is_empty()
            || self.starting
            || self.replacing
            || self.stopping > 0
            || self.tasks > 0
            || self.unattended.is_some()
    }
}

/// The arguments of a scheduled run's `claude` (docs/design.md §77): a bot's own (§76) with the
/// mode `dontAsk` (what is not allowed is denied, never asked), the unattended `--settings`
/// (no hooks, nothing but reading and the bot's memory), and neither the user's permission list
/// nor MCP servers.
pub(super) fn chat_args_unattended(
    model: &str,
    effort: &str,
    resume: Option<&Resume>,
) -> Vec<String> {
    let mut args = claude_chat::claude_args(model, "dontAsk", effort, resume, None);
    args.push("--settings".to_string());
    args.push(serpiff_core::bot::UNATTENDED_SETTINGS.to_string());
    args.push("--setting-sources".to_string());
    args.push("project,local".to_string());
    args.push("--strict-mcp-config".to_string());
    args
}

/// A run that began. [`finish`](Self::finish) waits for its end; dropping it without that (the
/// task that holds it is cancelled) ends the run as failed with the reason `cancelled`. Once the
/// record has begun, the drop does not call `on_cancel` (the record keeps running, and a second
/// write would replace its result). The `ended` the web is sent is still `cancelled`; the
/// record (the database) keeps the real result.
pub struct RunHandle {
    chat: Arc<Chat>,
    /// This run's number, the one in the chat's [`UnattendedInfo`] while it is the run going.
    run_id: u64,
    run: UnattendedRun,
    /// [`State::forgets`] when the run took the chat: if it moved by the end, the conversation
    /// was forgotten meanwhile (a New chat or stop that came after the run's result, while the
    /// record was written: the stop then ran in the branch where nothing moves, so `by_owner` is
    /// not set). The run's end is neither told nor kept: the web was emptied by `forgotten` and
    /// would show a lone line on it (docs/design.md §77).
    forgets_at: u64,
    /// The generation of the run's process; `None` when no process was started.
    generation: Option<u64>,
    rx: Option<oneshot::Receiver<RunEnd>>,
    /// The run failed before a process could answer (its reason).
    early: Option<String>,
    timeout: Duration,
    grace: Duration,
    finished: bool,
    /// The run's `ended` was told already (a stop's, before its record): a drop tells no second.
    told: bool,
    /// The run's record was begun (docs/design.md §77): it goes on writing when this handle is
    /// dropped, so a drop calls no `on_cancel`, which would write over the result it writes.
    recording: bool,
    /// What a run that is dropped writes of itself (the caller's record of the run), unless its
    /// record was begun already.
    on_cancel: Option<Box<dyn FnOnce(RunReport) + Send>>,
}

impl Drop for RunHandle {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let told = self.told;
        let report = failed("cancelled".to_string());
        let proc = {
            let mut state = self.chat.state.lock().unwrap_or_else(|e| e.into_inner());
            let ours = state.is_run(self.run_id);
            let proc = match self.generation {
                // Taken as a stop takes it: the generation moves on, nothing it says counts,
                // and it is still ours until it has ended.
                Some(g) if state.generation == g => {
                    ClaudeChatHub::take_proc_locked(&self.chat, &mut state, Some(g)).0
                }
                _ => None,
            };
            if ours {
                state.unattended = None;
                state.busy = false;
            }
            if !told && state.forgets == self.forgets_at {
                state.emit_run_end(&self.run, &report, false, ours);
            }
            proc
        };
        if let Some(proc) = proc {
            proc.kill.cancel();
        }
        self.chat.flush();
        if let Some(on_cancel) = self.on_cancel.take()
            && !self.recording
        {
            on_cancel(report);
        }
    }
}

fn ended_event(run: &UnattendedRun, report: &RunReport, disabled: bool) -> ServerEvent {
    run.trigger.event(RunPhase::Ended, Some((report, disabled)))
}

impl RunHandle {
    /// The schedule this run is of; `None` for a worker report's run.
    pub fn schedule_id(&self) -> Option<i64> {
        self.run.trigger.schedule_id()
    }

    /// What to do with the run's record if this handle is dropped before it ends. Not called
    /// when the drop comes after the record was begun: that record writes the result.
    pub fn on_cancel(&mut self, f: impl FnOnce(RunReport) + Send + 'static) {
        self.on_cancel = Some(Box::new(f));
    }

    /// Waits for the end of the run, stops its process quietly, lets `record` write the result
    /// (it says whether this failure turned the schedule off; a run ended by a stop does not
    /// use the answer, as a stop is not counted), then frees the chat and tells the web the run
    /// ended. A run ended by a stop (the conversation is forgotten; not an interrupt) frees the
    /// chat and tells its end before the record (docs/design.md §77). `folder` is the bot's
    /// folder (denied paths are shown relative to it). Nothing is recorded when the hub is being
    /// stopped (the next start's sweep records the run as interrupted).
    pub async fn finish<F, Fut>(mut self, folder: &Path, record: F) -> RunReport
    where
        F: FnOnce(RunReport) -> Fut,
        Fut: Future<Output = bool>,
    {
        let end = match (self.early.take(), self.rx.take()) {
            (Some(reason), _) => Err(reason),
            (None, Some(rx)) => match tokio::time::timeout(self.timeout, rx).await {
                Ok(Ok(end)) => Ok(end),
                // The sender went away with the state (the chat was dropped).
                Ok(Err(_)) => Err("stopped".to_string()),
                Err(_) => Err("timeout".to_string()),
            },
            (None, None) => Err("stopped".to_string()),
        };
        let report = match end {
            Err(reason) => failed(reason),
            Ok(RunEnd::Stopped) => failed("stopped".to_string()),
            Ok(RunEnd::Exited(reason)) => failed(if reason.is_empty() {
                "exited".to_string()
            } else {
                format!("exited: {reason}")
            }),
            Ok(RunEnd::Result {
                turn,
                account_error,
            }) => {
                let denials: Vec<Denial> = turn
                    .denials
                    .iter()
                    .map(|(tool, input)| claude_chat::denial_of(tool, input, folder))
                    .collect();
                let (outcome, reason) = if turn.is_error || account_error {
                    let text = one_line(&turn.text);
                    let reason = if account_error {
                        "account_error".to_string()
                    } else if text.is_empty() {
                        turn.subtype.clone()
                    } else {
                        text
                    };
                    (RunOutcome::Failed, Some(reason))
                } else if !denials.is_empty() {
                    (RunOutcome::Denied, None)
                } else if claude_chat::is_quiet_reply(&turn.text) {
                    (RunOutcome::NoReply, None)
                } else {
                    (RunOutcome::Ok, None)
                };
                let suggestions = matches!(self.run.trigger, Trigger::LookAround { .. })
                    .then(|| suggestions_of(outcome, &turn.text))
                    .flatten();
                RunReport {
                    outcome,
                    reason,
                    denials,
                    suggestions,
                }
            }
        };
        // Stop the process, quietly: its generation moves on, so nothing it says counts and no
        // `exited` is told. The run's own end must not find the run waiting any more.
        let (proc, done_before, interrupted) = {
            let mut state = self.chat.state.lock().unwrap();
            let ours = state.is_run(self.run_id);
            let done_before = ours && state.unattended.as_ref().is_some_and(|i| i.done_before);
            let interrupted = ours && state.unattended.as_ref().is_some_and(|i| i.interrupted);
            if ours && let Some(info) = &mut state.unattended {
                info.end_tx = None;
            }
            let proc = match self.generation {
                Some(g) if state.generation == g => {
                    ClaudeChatHub::take_proc_locked(&self.chat, &mut state, Some(g)).0
                }
                _ => None,
            };
            (proc, done_before, interrupted)
        };
        // The owner stopped it: the conversation was forgotten, and the chat is theirs at once.
        let by_owner = report.reason.as_deref() == Some("stopped");
        // An interrupt by the owner ends the turn with an error: not the schedule's failure
        // either (recorded as a stop; the conversation goes on, so the end is kept).
        let mut report = report;
        let interrupted_by_owner = interrupted
            && report.outcome == RunOutcome::Failed
            && report.reason.as_deref() != Some("timeout")
            && !by_owner;
        if interrupted_by_owner {
            report.reason = Some("stopped".to_string());
        }
        if let Some(proc) = proc {
            reap(proc, self.grace).await;
        }
        if by_owner {
            // Before the record: a `start` right after the stop must not be refused. The end is
            // told in the same lock that lets go, so the next run's `started` cannot arrive
            // before it (docs/design.md §77). A stop is recorded as no count, so it never turns
            // the schedule off: `disabled` is known without the record. Not kept: the
            // conversation was forgotten, and a replay that begins with the end of a run that is
            // not in it would show a lone line.
            {
                let mut state = self.chat.state.lock().unwrap();
                if state.is_run(self.run_id) {
                    state.unattended = None;
                    state.busy = false;
                }
                state.emit_run_end(&self.run, &report, false, false);
                self.told = true;
            }
            self.chat.flush();
        }
        // The hub is going away (shutdown, the bot's deletion): nothing is recorded; the next
        // start's sweep fails the run as interrupted.
        let going = self.chat.state.lock().unwrap().stopped;
        let disabled = if going {
            false
        } else {
            self.recording = true;
            record(report.clone()).await
        };

        {
            let mut state = self.chat.state.lock().unwrap();
            // Only while it is still this run that is going: another run, or the owner's own
            // turn, may have taken the chat while the record was written.
            if state.is_run(self.run_id) {
                state.unattended = None;
                state.busy = false;
                // An answer nobody saw is marked as for any answer (docs/design.md §59); a run
                // that said nothing leaves the mark the owner had not seen yet alone, and one
                // the owner stopped or interrupted marks nothing. Nor does a run whose
                // conversation was forgotten meanwhile (`forgets_at`): the answers the mark
                // points at are gone, and the forget already cleared it.
                if state.forgets == self.forgets_at {
                    let reports = report.outcome != RunOutcome::NoReply
                        && report.reason.as_deref() != Some("stopped");
                    state.done = (done_before && state.sub.is_none())
                        || (reports && state.sub.is_none() && !state.stopped);
                }
            }
            // Told in the lock that lets go (docs/design.md §77). After a stop (not an
            // interrupt) it was told above, not kept.
            // Not told when the conversation was forgotten meanwhile (see `forgets_at`).
            if !by_owner && state.forgets == self.forgets_at {
                state.emit_run_end(&self.run, &report, disabled, true);
            }
        }
        self.chat.flush();
        self.finished = true;
        report
    }
}

fn failed(reason: String) -> RunReport {
    RunReport {
        outcome: RunOutcome::Failed,
        reason: Some(reason),
        denials: Vec::new(),
        suggestions: None,
    }
}

impl ClaudeChatHub {
    /// Begins a scheduled run in the bot's chat: takes the chat, tells the web, stops the
    /// current process quietly and starts the run's (with the conversation resumed when the chat
    /// has one) and sends `run.prompt`. Nothing is changed when the chat is busy, or another
    /// Claude Code process has the conversation open ([`BeginError::Busy`]). A failure after the
    /// chat was taken is the [`RunHandle`]'s outcome, not an error here.
    pub async fn begin_unattended(
        &self,
        owner: impl Into<ChatOwner>,
        chat_id: ChatId,
        cwd: &Path,
        command: &str,
        run: UnattendedRun,
    ) -> Result<RunHandle, BeginError> {
        self.begin_unattended_with(owner, chat_id, cwd, command, run, None)
            .await
    }

    /// [`begin_unattended`](Self::begin_unattended) that calls `on_delivered` once the run's text
    /// has been given to its process (never when the run fails before that, nor when it is
    /// refused): a worker's report is deleted there (docs/design.md §80).
    pub async fn begin_unattended_with(
        &self,
        owner: impl Into<ChatOwner>,
        chat_id: ChatId,
        cwd: &Path,
        command: &str,
        run: UnattendedRun,
        on_delivered: Option<Box<dyn FnOnce() + Send>>,
    ) -> Result<RunHandle, BeginError> {
        let mut on_delivered = on_delivered;
        let owner = owner.into();
        let gone = |e: anyhow::Error| BeginError::Gone(e.to_string());
        // As a resume reads the row: a chat the hub does not have yet holds its conversation.
        let restore = self.restore_for(owner, chat_id, cwd).await.map_err(gone)?;
        let transcript_missing = restore.as_ref().is_some_and(|r| r.transcript_missing);
        // A first look, changing nothing: is the chat free, and does another process have the
        // conversation open (docs/design.md §47: never a second process on one transcript)?
        let (busy, seen_session) = self
            .with_chat(owner, chat_id, cwd, restore, |_, state| {
                (state.busy_for_run(), state.session_id.clone())
            })
            .map_err(gone)?;
        if busy {
            return Err(BeginError::Busy);
        }
        if let Some(id) = seen_session
            .as_deref()
            .filter(|id| claude_chat::valid_session_id(id))
            && self.open_elsewhere(id).await
        {
            return Err(BeginError::Busy);
        }
        let schedule_id = run.trigger.schedule_id();
        let started_event = run.trigger.event(RunPhase::Started, None);
        static RUN_IDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let run_id = RUN_IDS.fetch_add(1, Ordering::SeqCst) + 1;
        let taken = self
            .with_chat(owner, chat_id, cwd, None, |chat, state| {
                // Checked and taken under one lock: nothing slips in between.
                if state.busy_for_run() || state.session_id != seen_session {
                    return None;
                }
                state.unattended = Some(UnattendedInfo {
                    schedule_id,
                    end_tx: None,
                    done_before: state.done,
                    run_id,
                    interrupted: false,
                });
                // The web hears of the run before anything else of it.
                state.emit(&started_event, true);
                // The chat's own choice when it has one; a bot's defaults otherwise.
                let model = state
                    .chosen_model
                    .clone()
                    .filter(|m| claude_chat::valid_model(m))
                    .unwrap_or_else(|| DEFAULT_MODEL.to_string());
                let effort = state.effort_or_default();
                Some((
                    Arc::clone(chat),
                    model,
                    effort,
                    state.generation,
                    state.forgets,
                ))
            })
            .map_err(gone)?;
        let Some((chat, model, effort, seen_generation, forgets_at)) = taken else {
            return Err(BeginError::Busy);
        };
        chat.flush();
        let mut handle = RunHandle {
            chat: Arc::clone(&chat),
            run_id,
            run: run.clone(),
            forgets_at,
            generation: None,
            rx: None,
            early: None,
            timeout: Duration::from_millis(self.unattended_timeout_ms.load(Ordering::SeqCst)),
            grace: self.stop_grace,
            finished: false,
            told: false,
            recording: false,
            on_cancel: None,
        };
        if transcript_missing {
            handle.early = Some("transcript_missing".to_string());
            return Ok(handle);
        }
        // A bot's folder is made ready, or the run fails without touching the conversation.
        if let Err(failure) = self.prepare_owner(owner).await {
            handle.early = Some(if failure.code == "bot_folder_missing" {
                failure.code.to_string()
            } else {
                format!("{}: {}", failure.code, failure.message)
            });
            return Ok(handle);
        }
        // Tests stop here to do something to the chat while the folder is being prepared.
        let gate = self.unattended_gate.lock().unwrap().clone();
        if let Some((reached, go)) = gate {
            reached.notify_one();
            go.notified().await;
        }

        // The process of the conversation as it is goes quietly: the web is told nothing of it
        // (no `exited`), the conversation's id stays. A stop or a New chat that came since the
        // chat was taken (the generation moved) wins: nothing is started.
        let taken_proc = {
            let mut state = chat.state.lock().unwrap();
            if state.stopped || state.generation != seen_generation || state.stopping > 0 {
                None
            } else {
                let (proc, _) = Self::take_proc_locked(&chat, &mut state, None);
                state.end_init_waits(|| WaitEnd::Replaced);
                Some((proc, state.generation))
            }
        };
        let Some((old, after_take)) = taken_proc else {
            handle.early = Some("stopped".to_string());
            return Ok(handle);
        };
        if let Some(old) = old {
            reap(old, self.stop_grace).await;
        }
        // Two processes must not share the conversation.
        Self::wait_reaped(&chat).await;

        let text = run.prompt.clone();
        // Made outside the lock (docs/design.md §47).
        let html = serpiff_core::suggestions::render::render_chat(&text).html;
        let mut delivered = false;
        // The process is started outside the lock (the host is asked, and the answer awaited):
        // what is decided under it is looked at again once the process is in hand.
        let planned = {
            let state = chat.state.lock().unwrap();
            if state.stopped || state.generation != after_take {
                // A stop came meanwhile: it won.
                Err("stopped".to_string())
            } else {
                // The conversation as it is now, not as it was when the chat was taken.
                let resume = state
                    .session_id
                    .clone()
                    .filter(|id| claude_chat::valid_session_id(id))
                    .map(|session_id| Resume {
                        session_id,
                        fork: false,
                    });
                let args = chat_args_unattended(&model, &effort, resume.as_ref());
                Ok((resume, args))
            }
        };
        let spawned = match planned {
            Err(reason) => Err(reason),
            Ok((resume, args)) => match self
                .spawn_for(&chat, PipeKind::Unattended, command, &args)
                .await
            {
                Err(reason) => Err(reason),
                Ok(spawned) => {
                    let mut state = chat.state.lock().unwrap();
                    if state.stopped || state.generation != after_take {
                        // A stop (or a start) came while it was being started: it won, and
                        // the process is not wanted. Nothing was sent to it.
                        self.discard_spawned(&chat, spawned);
                        Err("stopped".to_string())
                    } else {
                        state.generation += 1;
                        let generation = state.generation;
                        state.first_init = false;
                        state.started_alias = None;
                        state.account_error = false;
                        state.rewind_to = None;
                        // A resumed process's cost continues the earlier one's: no base.
                        state.last_total_cost = if resume.is_some() { None } else { Some(0.0) };
                        state.proc = Some(spawned.run(&chat, generation, self.stop_grace));
                        let (tx, rx) = oneshot::channel();
                        if let Some(info) = &mut state.unattended {
                            info.end_tx = Some(tx);
                        }
                        // The prompt does not name the chat: the owner's first message does.
                        let uuid = uuid::Uuid::new_v4().to_string();
                        let line = input::user_message(&text, &uuid, Vec::new());
                        let title_empty = std::mem::replace(&mut state.title_empty, false);
                        let _ = deliver(&mut state, Ok((text, uuid, Vec::new(), line, html)));
                        delivered = state.proc.is_some();
                        state.title_empty = title_empty;
                        Ok((generation, rx))
                    }
                }
            },
        };
        match spawned {
            Ok((generation, rx)) => {
                handle.generation = Some(generation);
                handle.rx = Some(rx);
            }
            Err(reason) => handle.early = Some(reason),
        }
        chat.flush();
        // The text is with the process: what it stands for is not owed any more.
        if delivered && let Some(done) = on_delivered.take() {
            done();
        }
        Ok(handle)
    }

    /// Makes a run wait at the gate after its folder is prepared: `reached` is told when it is
    /// there, and `go` lets it on (tests).
    #[doc(hidden)]
    pub fn set_unattended_gate(&self, reached: Arc<Notify>, go: Arc<Notify>) {
        *self.unattended_gate.lock().unwrap() = Some((reached, go));
    }

    /// Whether the bot's chat is busy as a run sees it (docs/design.md §77 "塞がり"): answering,
    /// waiting for a permission, rewinding, starting, stopping, with a task in the background,
    /// or in a run. The tidy-up of memory (docs/design.md §84) waits for it to be free. A chat
    /// the hub does not hold has no process, so it is free.
    pub fn bot_chat_busy(&self, bot: serpiff_core::store::BotId, chat: ChatId) -> bool {
        self.get(ChatOwner::Bot(bot), chat)
            .is_some_and(|chat| chat.state.lock().unwrap().busy_for_run())
    }

    /// Whether an unattended run of either kind is going on the bot's chat.
    pub fn run_going(&self, owner: impl Into<ChatOwner>, chat: ChatId) -> bool {
        self.get(owner.into(), chat)
            .is_some_and(|chat| chat.state.lock().unwrap().unattended.is_some())
    }

    /// The schedule whose run is going on the bot's chat, if one is (a worker report's run is of
    /// no schedule).
    pub fn running_schedule(&self, owner: impl Into<ChatOwner>, chat: ChatId) -> Option<i64> {
        let chat = self.get(owner.into(), chat)?;
        let state = chat.state.lock().unwrap();
        state.unattended.as_ref().and_then(|info| info.schedule_id)
    }
}

/// How many suggestions a look-around's reply ends with (docs/design.md §84), `None` when the reply
/// is not read: a failed run has none, and a reply that ends `NO_REPLY` is not shown (the run
/// folds, with or without refusals), whatever the fence in it.
fn suggestions_of(outcome: RunOutcome, text: &str) -> Option<usize> {
    (matches!(outcome, RunOutcome::Ok | RunOutcome::Denied) && !claude_chat::is_quiet_reply(text))
        .then(|| serpiff_core::look_around::parse_suggestions(text).len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_carried_end_has_the_fields_of_the_ended_event() {
        let report = RunReport {
            outcome: RunOutcome::Denied,
            reason: Some("why".into()),
            denials: vec![Denial {
                tool: "Edit".into(),
                target: "SOUL.md".into(),
            }],
            suggestions: None,
        };
        let triggers = [
            Trigger::Schedule {
                schedule_id: 3,
                due: "2026-11-28 09:00".into(),
                manual: true,
            },
            Trigger::Worker {
                at: "2026-11-28 14:05".into(),
                workers: vec![WorkerBrief {
                    name: "a".into(),
                    end: "exited".into(),
                    reason: Some("code 1".into()),
                }],
            },
            Trigger::LookAround {
                at: "2026-11-28 13:00".into(),
                manual: false,
            },
            Trigger::Github {
                at: "2026-11-28 14:05".into(),
                events: vec![GithubEventBrief {
                    kind: "ci_failed".into(),
                    repo: "noi/serpiff".into(),
                    number: 1390,
                }],
            },
        ];
        for trigger in triggers {
            for disabled in [false, true] {
                let mut carried =
                    serde_json::to_value(trigger.ended_run(&report, disabled, Some("u1".into())))
                        .unwrap();
                assert_eq!(carried["after"], "u1");
                carried.as_object_mut().unwrap().remove("after");
                let mut event =
                    serde_json::to_value(trigger.event(RunPhase::Ended, Some((&report, disabled))))
                        .unwrap();
                let fields = event.as_object_mut().unwrap();
                fields.remove("type");
                fields.remove("phase");
                assert_eq!(carried, event);
            }
        }
    }
    use serpiff_core::store::BotId;

    fn value_after<'a>(args: &'a [String], flag: &str) -> &'a str {
        let at = args.iter().position(|a| a == flag).expect(flag);
        &args[at + 1]
    }

    #[test]
    fn the_unattended_args_are_the_bots_with_dont_ask_and_no_user_settings() {
        let resume = Resume {
            session_id: "11111111-2222-4333-8444-555555555555".into(),
            fork: false,
        };
        let args = chat_args_unattended("opus", "medium", Some(&resume));
        assert_eq!(value_after(&args, "--permission-mode"), "dontAsk");
        assert_eq!(value_after(&args, "--model"), "opus");
        assert_eq!(value_after(&args, "--effort"), "medium");
        assert_eq!(value_after(&args, "--resume"), resume.session_id);
        assert_eq!(
            value_after(&args, "--settings"),
            serpiff_core::bot::UNATTENDED_SETTINGS
        );
        assert_eq!(value_after(&args, "--setting-sources"), "project,local");
        assert!(args.iter().any(|a| a == "--strict-mcp-config"));
        assert!(!args.iter().any(|a| a == "--chrome"));
        // What the look-around reads (docs/design.md §84 "無人の回の許可リスト"): in `allow`, and
        // still no `gh api` and no git of another repository.
        let settings: serde_json::Value =
            serde_json::from_str(value_after(&args, "--settings")).unwrap();
        let allow: Vec<&str> = settings["permissions"]["allow"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for rule in [
            "Bash(serp worktree list:*)",
            "Bash(gh pr status:*)",
            "Bash(gh search prs:*)",
            "Bash(gh search issues:*)",
            "Bash(gh pr view:*)",
            "Bash(git log:*)",
        ] {
            assert!(allow.contains(&rule), "{rule}");
        }
        assert!(
            !allow
                .iter()
                .any(|r| r.contains("gh api") || r.contains("git -C"))
        );
        // One `--settings`, never the bot's usual one beside it.
        assert_eq!(args.iter().filter(|a| *a == "--settings").count(), 1);
        assert!(!args.iter().any(|a| a == serpiff_core::bot::BOT_SETTINGS));
        assert!(!args.iter().any(|a| a == "--fork-session"));
        assert!(!args.iter().any(|a| a.starts_with("--append-system-prompt")));
        // The same stream-json plumbing as the chat's.
        let usual = chat_args(
            ChatOwner::Bot(BotId(1)),
            "opus",
            "default",
            "medium",
            None,
            None,
        );
        for flag in [
            "-p",
            "--input-format",
            "--output-format",
            "--permission-prompt-tool",
        ] {
            assert!(
                usual.iter().any(|a| a == flag) && args.iter().any(|a| a == flag),
                "{flag}"
            );
        }
        // A new conversation has no `--resume`.
        assert!(
            !chat_args_unattended("sonnet", "high", None)
                .iter()
                .any(|a| a == "--resume")
        );
        // The usual start of a bot is untouched by all this.
        assert_eq!(
            value_after(&usual, "--settings"),
            serpiff_core::bot::BOT_SETTINGS
        );
        assert_eq!(value_after(&usual, "--permission-mode"), "default");
        assert!(
            !usual
                .iter()
                .any(|a| a == "--strict-mcp-config" || a == "--setting-sources")
        );
    }

    #[test]
    fn a_look_around_counts_the_suggestions_of_a_reply_that_is_read() {
        let fence = "Two.\n\n```serpiff-suggestions\n[{\"title\":\"A\",\"ask\":\"x\"}]\n```\n";
        assert_eq!(suggestions_of(RunOutcome::Ok, fence), Some(1));
        assert_eq!(suggestions_of(RunOutcome::Denied, fence), Some(1));
        assert_eq!(suggestions_of(RunOutcome::Failed, fence), None);
        assert_eq!(suggestions_of(RunOutcome::NoReply, fence), None);
        // A reply that says NO_REPLY is not shown, with or without refusals: nothing is counted.
        let quiet = format!("{fence}\nNO_REPLY");
        assert_eq!(suggestions_of(RunOutcome::Denied, &quiet), None);
        assert_eq!(suggestions_of(RunOutcome::Ok, &quiet), None);
    }
}
