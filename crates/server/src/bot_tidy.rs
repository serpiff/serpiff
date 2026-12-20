//! The tidy-up of a bot's memory (Issue #1351, docs/design.md §84): a one-shot `claude` with no
//! tools is given the memory's files and returns a draft, serpiff checks the draft
//! ([`serpiff_core::bot_tidy::check_draft`]) and writes it with a version stored first.
//!
//! The scheduler's tick ([`tick`]) starts the daily run (local time 4:00 or later, once a day,
//! only when memory changed, only while the bot's chat is free); `POST .../memory/tidy` starts
//! one at once ([`start`]). A run is a task of its own, so a tick never waits for it. At most one
//! run per bot ([`TidyRuns`]); deleting the bot and shutting the server down cancel it, and a
//! cancelled run writes nothing.
//!
//! Races (docs/design.md §84): the draft is made from a read of the files; before anything is
//! written they are read again under the bots' lock and must hash the same, or the draft is thrown
//! away ([`TidyEnd::Discarded`]). That covers a save from the screen, a restore, and a bot that
//! wrote earlier. A bot writing in the instant between the second read and the renames is not
//! guarded: the version stored just before keeps what was there.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::Timestamp;
use jiff::tz::TimeZone;
use serpiff_core::bot_memory::{TidyApply, TidyRead};
use serpiff_core::bot_tidy;
use serpiff_core::session::SessionService;
use serpiff_core::store::{BotId, TidyEnd, TidyState};
use serpiff_core::suggestions::output::one_line;
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

use crate::claude_chat::{BOT_ID_ENV, ClaudeChatHub};

/// The first hour (local) the daily tidy-up may run.
pub const DAILY_HOUR: i8 = 4;

/// The tidy-ups that are running, one per bot.
pub struct TidyRuns {
    running: Mutex<HashMap<BotId, (u64, CancellationToken)>>,
    next: AtomicU64,
    /// Set at shutdown: nothing starts any more.
    closed: AtomicBool,
    /// Bots whose deletion has begun: no run starts for them.
    deleting: Mutex<HashSet<BotId>>,
    timeout_ms: AtomicU64,
    /// Where each run makes its empty working directory. `None` until the server sets it
    /// ([`set_default_workdir`](Self::set_default_workdir)): a run that has no place fails, so a
    /// test never makes directories in the real data folder unless it asks to.
    workdir: Mutex<Option<PathBuf>>,
}

impl Default for TidyRuns {
    fn default() -> Self {
        TidyRuns {
            running: Mutex::new(HashMap::new()),
            next: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            deleting: Mutex::new(HashSet::new()),
            timeout_ms: AtomicU64::new(bot_tidy::TIMEOUT_SECS * 1000),
            workdir: Mutex::new(None),
        }
    }
}

/// The right to run the tidy-up of one bot; dropping it frees the bot for the next.
pub struct TidyGuard {
    runs: Arc<TidyRuns>,
    bot: BotId,
    id: u64,
    token: CancellationToken,
}

impl Drop for TidyGuard {
    fn drop(&mut self) {
        let mut running = self.runs.running.lock().unwrap();
        if running.get(&self.bot).is_some_and(|(id, _)| *id == self.id) {
            running.remove(&self.bot);
        }
    }
}

impl TidyRuns {
    /// Whether a tidy-up of the bot is running.
    pub fn is_running(&self, bot: BotId) -> bool {
        self.running.lock().unwrap().contains_key(&bot)
    }

    /// Takes the turn of `bot`: `None` when a run is going (or the server is shutting down).
    fn begin(self: &Arc<Self>, bot: BotId) -> Option<TidyGuard> {
        let mut running = self.running.lock().unwrap();
        if self.closed.load(Ordering::SeqCst)
            || running.contains_key(&bot)
            || self.deleting.lock().unwrap().contains(&bot)
        {
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let token = CancellationToken::new();
        running.insert(bot, (id, token.clone()));
        Some(TidyGuard {
            runs: Arc::clone(self),
            bot,
            id,
            token,
        })
    }

    /// Stops the tidy-up of `bot`, if one is running: its process is killed and nothing is written.
    pub fn cancel(&self, bot: BotId) {
        if let Some((_, token)) = self.running.lock().unwrap().get(&bot) {
            token.cancel();
        }
    }

    /// Stops the tidy-up of `bot` and lets none start for it until [`allow`](Self::allow): its
    /// deletion has begun.
    pub fn cancel_and_refuse(&self, bot: BotId) {
        self.deleting.lock().unwrap().insert(bot);
        self.cancel(bot);
    }

    /// Lets tidy-ups start for `bot` again (its deletion did not happen, or is over).
    pub fn allow(&self, bot: BotId) {
        self.deleting.lock().unwrap().remove(&bot);
    }

    /// Stops every tidy-up and lets none start again (server shutdown).
    pub fn cancel_all(&self) {
        self.closed.store(true, Ordering::SeqCst);
        for (_, token) in self.running.lock().unwrap().values() {
            token.cancel();
        }
    }

    /// [`cancel_all`](Self::cancel_all), then waits (a few seconds at most) until every run has
    /// ended, which is after its process group is killed.
    pub async fn cancel_all_and_wait(&self) {
        self.cancel_all();
        for _ in 0..150 {
            if self.running.lock().unwrap().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Gives a run `timeout` instead of three minutes (tests).
    #[doc(hidden)]
    pub fn set_timeout(&self, timeout: Duration) {
        self.timeout_ms
            .store(timeout.as_millis() as u64, Ordering::SeqCst);
    }

    /// Makes the runs' working directories under `dir` instead of serpiff's data folder (tests).
    #[doc(hidden)]
    pub fn set_workdir(&self, dir: PathBuf) {
        *self.workdir.lock().unwrap() = Some(dir);
    }

    /// Uses `dir` for the runs' working directories when none was set. The server calls this
    /// once at start, with a folder beside its own database.
    pub fn set_default_workdir(&self, dir: PathBuf) {
        let mut workdir = self.workdir.lock().unwrap();
        if workdir.is_none() {
            *workdir = Some(dir);
        }
    }

    /// Removes the working directories that runs of a stopped server left: `tidy-<pid>-<id>` of a
    /// process that is gone, and the older `tidy-<id>`, that were last changed over ten minutes
    /// ago. A server that runs now (another `serpiffd` with the same data folder) keeps its own.
    /// Blocking: call it from a blocking task.
    pub fn sweep_workdir(&self) {
        let Some(dir) = self.workdir() else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(rest) = name.strip_prefix("tidy-") else {
                continue;
            };
            let pid = rest
                .split_once('-')
                .and_then(|(pid, _)| pid.parse::<u32>().ok());
            if pid.is_some_and(crate::claude_chat::pid_alive) {
                continue;
            }
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.elapsed().ok())
                .is_some_and(|age| age > Duration::from_secs(600));
            if old {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }

    fn workdir(&self) -> Option<PathBuf> {
        self.workdir.lock().unwrap().clone()
    }
}

/// What [`start`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start {
    Started,
    /// A tidy-up of this bot is running already (or is not to start: the server is stopping, or
    /// the bot is being deleted).
    Running,
    /// A daily run found, once its turn was taken, that there is nothing to do now.
    Skipped,
    NoSuchBot,
}

/// The local date `YYYY-MM-DD` of `now` in `zone`.
pub fn local_date(zone: &TimeZone, now: Timestamp) -> String {
    now.to_zoned(zone.clone()).date().to_string()
}

/// Starts the tidy-up of `bot` in a task of its own and answers at once. `today` is the local
/// date it counts for; `manual`: the owner asked, so a failure does not use up the day. A
/// missing folder is [`serpiff_core::Error::BotFolderMissing`].
pub async fn start(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    bot: BotId,
    today: String,
    manual: bool,
) -> serpiff_core::Result<Start> {
    let located = crate::blocking_core(service, move |s| {
        let Some(record) = s.store().get_bot(bot)? else {
            return Ok(None);
        };
        match s.bot_folder_location(bot)? {
            Some(_) => Ok(Some(())),
            None => Err(serpiff_core::Error::BotFolderMissing(
                s.bot_dir(&record.folder),
            )),
        }
    })
    .await?;
    if located.is_none() {
        return Ok(Start::NoSuchBot);
    }
    let Some(guard) = hub.tidies.begin(bot) else {
        return Ok(Start::Running);
    };
    if !manual {
        // The turn is taken: look again, since an owner's run may have finished (and done the
        // day) between the tick's look and now.
        let day = today.clone();
        let again = crate::blocking_core(service, move |s| {
            let state = s.store().get_tidy_state(bot)?;
            if !state.enabled || state.done_date.as_deref() == Some(day.as_str()) {
                return Ok(Decision::Skip);
            }
            decide(s, bot, &state)
        })
        .await?;
        match again {
            Decision::Run(_) => {}
            Decision::Skip => return Ok(Start::Skipped),
            Decision::Unchanged(hash) => {
                let day = today.clone();
                crate::blocking_core(service, move |s| {
                    s.store().mark_tidy_day_done(bot, &day, &hash)
                })
                .await?;
                return Ok(Start::Skipped);
            }
        }
    }
    let (service, hub) = (Arc::clone(service), Arc::clone(hub));
    tokio::spawn(async move {
        run(&service, &hub, bot, &today, manual, guard).await;
    });
    Ok(Start::Started)
}

/// A run, from reading the files to recording the end.
async fn run(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    bot: BotId,
    today: &str,
    manual: bool,
    guard: TidyGuard,
) {
    let Some(end) = execute(service, hub, bot, today, manual, &guard).await else {
        // Cancelled, or the bot is gone: nothing to record, nothing written.
        return;
    };
    let date = today.to_string();
    let recorded = crate::blocking_core(service, move |s| {
        s.store().record_tidy_end(bot, &date, &end)
    })
    .await;
    match recorded {
        Ok(r) if r.disabled => tracing::warn!(
            bot = bot.0,
            "the tidy-up of a bot's memory failed {} times in a row and is off",
            serpiff_core::store::TIDY_FAILURES_LIMIT
        ),
        Ok(_) => {}
        Err(e) => tracing::warn!(error = %e, bot = bot.0, "could not record a tidy-up"),
    }
}

/// What a run ended in; `None`: cancelled, or there is no bot to write to.
async fn execute(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    bot: BotId,
    today: &str,
    manual: bool,
    guard: &TidyGuard,
) -> Option<TidyEnd> {
    let failed = |reason: String| TidyEnd::Failed {
        reason: one_line(&reason),
        consume_day: !manual,
    };
    let snapshot = match crate::blocking_core(service, move |s| s.memory_tidy_read(bot)).await {
        Ok(TidyRead::Ready(snapshot)) => snapshot,
        Ok(TidyRead::NoSuchBot) => return None,
        Ok(TidyRead::Unfit(reason)) => return Some(failed(reason)),
        Err(e) => return Some(failed(e.to_string())),
    };
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let input = bot_tidy::build_input(today, &nonce, &snapshot.files);
    let command = service.config().suggestions.command.clone();
    let stdout = match run_claude(hub, &command, &input, guard).await {
        Ok(Some(stdout)) => stdout,
        Ok(None) => return None,
        Err(reason) => return Some(failed(reason)),
    };
    let draft = match bot_tidy::parse_output(&stdout) {
        Ok(draft) => draft,
        Err(reason) => return Some(failed(reason)),
    };
    if let Err(reason) = bot_tidy::check_draft(&snapshot.files, &snapshot.blocked, &draft) {
        return Some(failed(reason));
    }
    let plan = bot_tidy::plan(&snapshot.files, &draft);
    let lines = (
        bot_tidy::count_lines(&snapshot.files),
        bot_tidy::count_lines(&bot_tidy::draft_files(&draft)),
    );
    // What a version keeps is what really went, with the reasons the run gave for them.
    let removed = bot_tidy::actual_removed(&snapshot.files, &draft);
    let seen = snapshot.hash.clone();
    let token = guard.token.clone();
    let applied = crate::blocking_core(service, move |s| {
        s.memory_apply_tidy(bot, &seen, &plan, &removed, lines, &|| token.is_cancelled())
    })
    .await;
    match applied {
        Ok(TidyApply::NoSuchBot) | Ok(TidyApply::Cancelled) => None,
        Ok(TidyApply::Changed) => Some(TidyEnd::Discarded),
        Ok(TidyApply::Refused(why)) => Some(failed(format!("the draft cannot be written: {why}"))),
        Ok(TidyApply::VersionTooLarge) => Some(failed(
            "the files are too big to keep a version of".to_string(),
        )),
        Ok(TidyApply::Applied { hash, version }) => Some(TidyEnd::Done {
            outcome: if version.is_some() {
                "tidied"
            } else {
                "no_change"
            },
            hash,
        }),
        Err(e) => Some(failed(e.to_string())),
    }
}

/// An empty directory made for one run and removed after it.
struct Scratch(PathBuf);

impl Scratch {
    fn new(base: &std::path::Path) -> Result<Scratch, String> {
        let dir = base.join(format!(
            "tidy-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir(&dir)
            .map_err(|e| format!("could not make a working directory: {e}"))?;
        Ok(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs `claude` once with [`bot_tidy::claude_args`] in an empty directory of its own, `input` on
/// its stdin, and returns what it printed. `Ok(None)`: cancelled. The process (and anything it
/// started) is killed on a cancel and on the timeout. It never has `SERPIFF_BOT_ID`.
async fn run_claude(
    hub: &ClaudeChatHub,
    command: &str,
    input: &str,
    guard: &TidyGuard,
) -> Result<Option<String>, String> {
    let base = guard
        .runs
        .workdir()
        .ok_or("no working directory is set for the tidy-up")?;
    std::fs::create_dir_all(&base)
        .map_err(|e| format!("could not make {}: {e}", base.display()))?;
    // An empty directory of its own, removed when the run is over.
    let workdir = Scratch::new(&base)?;
    let (program, args) = crate::proc_tree::claude_command(command, &bot_tidy::claude_args());
    let mut cmd = serpiff_lsp::process::tokio_command(program);
    cmd.args(args)
        .current_dir(workdir.0.as_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (name, value) in hub.inherited_env() {
        cmd.env(name, value);
    }
    // The tidy-up has no tools, but it is never given the bot's identity all the same.
    cmd.env_remove(BOT_ID_ENV);
    let program = cmd.as_std().get_program().to_owned();
    let (mut child, tree) = crate::proc_tree::Tree::spawn(&mut cmd).map_err(|e| {
        if let Some(why) = serpiff_lsp::explain_batch_spawn_error(std::path::Path::new(&program), &e)
        {
            why
        } else if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "claude not found: `{command}` is not on PATH (set [suggestions].command in config.toml)"
            )
        } else {
            format!("failed to start `{command}`: {e}")
        }
    })?;
    let mut stdin = child.stdin.take().expect("stdin was piped");
    let text = input.to_string();
    // From its own task: a child that prints before it has read everything must not deadlock us.
    let writer = tokio::spawn(async move {
        let _ = stdin.write_all(text.as_bytes()).await;
        let _ = stdin.shutdown().await;
    });
    let timeout = Duration::from_millis(guard.runs.timeout_ms.load(Ordering::SeqCst));
    let output = tokio::select! {
        _ = guard.token.cancelled() => {
            writer.abort();
            tree.kill();
            return Ok(None);
        }
        waited = tokio::time::timeout(timeout, child.wait_with_output()) => match waited {
            Ok(Ok(output)) => output,
            Ok(Err(e)) => return Err(format!("failed to read from claude: {e}")),
            Err(_) => {
                writer.abort();
                tree.kill();
                return Err(format!("claude timed out after {}s", timeout.as_secs()));
            }
        },
    };
    let _ = writer.await;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if !output.status.success() {
        // `claude` reports most failures as a JSON result with `is_error` and a non-zero exit.
        if let Err(reason) = bot_tidy::parse_output(&stdout)
            && reason.starts_with("claude reported an error")
        {
            return Err(reason);
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let code = output
            .status
            .code()
            .map_or("a signal".to_string(), |c| format!("code {c}"));
        let detail = one_line(&stderr);
        return Err(if detail.is_empty() {
            format!("claude exited with {code}")
        } else {
            format!("claude exited with {code}: {detail}")
        });
    }
    Ok(Some(stdout))
}

/// What the tick does for one bot.
enum Decision {
    /// Nothing to do now.
    Skip,
    /// Memory is as the last tidy-up left it (or has nothing to tidy): the day is done.
    Unchanged(String),
    /// Run it, if the chat is free.
    Run(serpiff_core::store::ChatId),
}

/// The daily tidy-up (docs/design.md §84 "時機"): at local `DAILY_HOUR` or later, every bot that
/// has it on, has not been tidied for today's date, whose memory changed since the last tidy-up
/// and whose chat is free gets a run. Called by the scheduler's tick; it only starts runs.
pub(crate) async fn tick(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    now: Timestamp,
    zone: &TimeZone,
) {
    if now.to_zoned(zone.clone()).hour() < DAILY_HOUR {
        return;
    }
    let today = local_date(zone, now);
    let states = match crate::blocking_core(service, |s| s.store().list_tidy_states()).await {
        Ok(states) => states,
        Err(e) => {
            tracing::warn!(error = %e, "could not read the tidy-up states");
            return;
        }
    };
    for (bot, state) in states {
        if !state.enabled
            || state.done_date.as_deref() == Some(today.as_str())
            || hub.tidies.is_running(bot)
        {
            continue;
        }
        let decided = crate::blocking_core(service, move |s| decide(s, bot, &state)).await;
        match decided {
            Ok(Decision::Skip) => {}
            Ok(Decision::Unchanged(hash)) => {
                let day = today.clone();
                let _ = crate::blocking_core(service, move |s| {
                    s.store().mark_tidy_day_done(bot, &day, &hash)
                })
                .await;
            }
            Ok(Decision::Run(chat)) => {
                if hub.bot_chat_busy(bot, chat) {
                    tracing::debug!(bot = bot.0, "the bot is busy: its tidy-up waits");
                    continue;
                }
                match start(service, hub, bot, today.clone(), false).await {
                    Ok(_) => {}
                    Err(e) => tracing::debug!(error = %e, bot = bot.0, "no tidy-up"),
                }
            }
            Err(e) => tracing::debug!(error = %e, bot = bot.0, "no tidy-up"),
        }
    }
}

fn decide(
    service: &SessionService,
    bot: BotId,
    state: &TidyState,
) -> serpiff_core::Result<Decision> {
    match service.memory_tidy_read(bot)? {
        TidyRead::NoSuchBot => Ok(Decision::Skip),
        // The run fails with the reason, which the owner sees.
        TidyRead::Unfit(_) => Ok(Decision::Run(
            service.store().default_bot_claude_chat(bot)?.id,
        )),
        TidyRead::Ready(snapshot) => {
            if state.last_hash.as_deref() == Some(snapshot.hash.as_str()) || !snapshot.has_content()
            {
                return Ok(Decision::Unchanged(snapshot.hash));
            }
            Ok(Decision::Run(
                service.store().default_bot_claude_chat(bot)?.id,
            ))
        }
    }
}
