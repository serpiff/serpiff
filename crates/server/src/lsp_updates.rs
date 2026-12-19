//! Update checks for the installed language servers (Issue #1033, docs/design.md §8
//! 「入っている言語サーバーの更新」): which of the six servers serpiff installs has a newer
//! version, kept in memory and served by `GET /api/lsp/updates`.
//!
//! Three places start a check: the app's background loop ([`spawn_checker`], not in
//! `serpiffd serve`), `POST /api/lsp/updates/check` (the Setup button) and nothing else. One
//! check runs at a time ([`LspUpdateState::run_check`]): a request that arrives while one is
//! running waits for it and shares its result.
//!
//! Everything that reaches outside (the registries, `rustup check`, the installed version
//! probes, the consent flag) is behind [`UpdateEnv`], so the tests run the whole check
//! against fakes.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use axum::Json;
use axum::extract::State;
use serde::Serialize;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

use serpiff_core::lsp::LspLanguage;
use serpiff_core::lsp_update::{self, Fetcher, RustupCheck};
use serpiff_core::timestamp::format_rfc3339;

use crate::routes::setup::probe_ok_version;
use crate::state::{AppState, Event};

/// The first automatic check, after the server starts.
const FIRST_DELAY: Duration = Duration::from_secs(10);
/// How often the loop wakes to compare the wall clock (the monotonic clock stops while the
/// machine sleeps; docs/design.md §17 「自動更新」).
const WAKE: Duration = Duration::from_secs(60 * 60);
/// How long after a check the next automatic one is due.
const INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// Only languages started within this many seconds are checked automatically (30 days).
const RECENT_SECS: i64 = 30 * 24 * 60 * 60;
/// The `note` of Rust's entry: a key the web translates (docs/design.md §44), meaning that
/// `rustup update <channel>` also upgrades rustc and cargo.
const RUST_NOTE: &str = "rust_toolchain";

/// One language with a newer version (`languages.<id>` of `GET /api/lsp/updates`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    /// The command `POST /api/lsp/{lang}/update` runs, shown on the confirmation step.
    pub update_command: String,
    /// A key for an addition to the confirmation step (`rust_toolchain`: rustc and cargo are
    /// updated too); the web translates it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// `GET /api/lsp/updates` and `POST /api/lsp/updates/check`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdatesResponse {
    /// RFC 3339 (UTC) of the last check in which at least one lookup succeeded, `null` before the first.
    pub checked_at: Option<String>,
    pub checking: bool,
    /// Only the languages that have a newer version.
    pub languages: BTreeMap<String, UpdateInfo>,
}

/// How a whole check ended, told to the web in the `outcome` of `POST /api/lsp/updates/check`
/// (not in `GET`): the web must not guess it from `checked_at`, which has a one-second
/// resolution and does not move for a check that reached nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckOutcome {
    /// At least one lookup succeeded (`checked_at` moved to this check's time). A call that only
    /// waited for another check's end also reports this: that check's own outcome is not kept.
    Checked,
    /// Languages were looked up and every lookup failed (offline).
    Unreachable,
    /// No target: none enabled and `state: ok`, or every one turned out not installed.
    NothingToCheck,
    /// The consent is missing, so nothing was sent.
    Withheld,
}

/// `POST /api/lsp/updates/check`: the same body as `GET`, plus how the check ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckResponse {
    #[serde(flatten)]
    pub updates: UpdatesResponse,
    pub outcome: CheckOutcome,
}

/// What one language's check found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Not `state: ok` (or Rust not from a rustup channel): nothing to look up.
    NotInstalled,
    /// The consent is missing, so nothing was sent.
    Withheld,
    /// The lookup succeeded and the installed version is the newest.
    UpToDate,
    /// The lookup succeeded and a newer version exists.
    Update(UpdateInfo),
}

/// What is installed for a language: its version, and for Rust the rustup channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Installed {
    pub version: String,
    /// Rust only: the channel (`stable-aarch64-apple-darwin`, ...) of the active toolchain.
    pub rust_channel: Option<String>,
}

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// Everything a check reaches outside for — see the module doc.
#[derive(Clone)]
pub struct UpdateEnv {
    /// Registry lookups.
    pub fetcher: Fetcher,
    /// The installed version of a language whose server is `state: ok`; `None` when it is
    /// not ok, not enabled, or has no version that can be read.
    pub installed: Arc<dyn Fn(LspLanguage) -> BoxFuture<Option<Installed>> + Send + Sync>,
    /// `rustup check`'s line of a toolchain.
    pub rustup_check: Arc<dyn Fn(String) -> BoxFuture<Result<RustupCheck, String>> + Send + Sync>,
    /// Whether anything may be sent: the consent flag, read right before each lookup
    /// (docs/design.md §8 「いつ確かめるか」 「同意のゲート」).
    pub may_send: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl UpdateEnv {
    /// The real environment of `state`.
    pub fn real(state: &AppState) -> UpdateEnv {
        let lsp = Arc::clone(&state.lsp);
        let service = Arc::clone(&state.service);
        let consent = state.consent.clone();
        UpdateEnv {
            fetcher: lsp_update::reqwest_fetcher(),
            installed: Arc::new(move |language| {
                let lsp = Arc::clone(&lsp);
                let command = server_command(service.config(), language);
                Box::pin(async move { installed_version(&lsp, language, &command).await })
            }),
            rustup_check: Arc::new(|toolchain| {
                Box::pin(async move {
                    // 0 is "up to date" and 100 "an update is available"; 1 is an error.
                    // `--no-self-update` leaves out rustup's own line, which would make it 100.
                    let stdout = run_output("rustup", &["check", "--no-self-update"], &[0, 100])
                        .await
                        .ok_or_else(|| "rustup check failed".to_string())?;
                    lsp_update::parse_rustup_check(&stdout, &toolchain)
                        .ok_or_else(|| format!("rustup check has no line for {toolchain}"))
                })
            }),
            // No gate (before distribution, or a test): sending is fine.
            may_send: Arc::new(move || {
                consent
                    .as_deref()
                    .is_none_or(|flag| flag.load(Ordering::Acquire))
            }),
        }
    }

    /// The command `POST /api/lsp/{lang}/update` runs for `language`. Rust's depends on the
    /// channel of the active toolchain, read now; an error says why there is none.
    pub async fn update_command(&self, language: LspLanguage) -> Result<String, String> {
        if language == LspLanguage::Rust {
            let channel = (self.installed)(language)
                .await
                .and_then(|i| i.rust_channel)
                .ok_or_else(|| {
                    "rust-analyzer does not come from a rustup channel toolchain".to_string()
                })?;
            return language
                .update_command(Some(&channel))
                .ok_or_else(|| "no update command".to_string());
        }
        language
            .update_command(None)
            .ok_or_else(|| format!("{} has no update command", language.id()))
    }

    /// Checks one language. `Err`: the lookup failed (it stops nothing else).
    pub async fn check_language(&self, language: LspLanguage) -> Result<Outcome, String> {
        let Some(installed) = (self.installed)(language).await else {
            return Ok(Outcome::NotInstalled);
        };
        // Read right before the request (docs/design.md §8): a withdrawal since the check
        // began stops the rest.
        if !(self.may_send)() {
            return Ok(Outcome::Withheld);
        }
        if language == LspLanguage::Rust {
            let Some(channel) = installed.rust_channel else {
                return Ok(Outcome::NotInstalled);
            };
            let check = (self.rustup_check)(channel.clone()).await?;
            // rustup decides whether a channel has an update (a nightly keeps its version
            // number from day to day). Only a latest that semver says is strictly older than
            // the installed version vetoes it.
            let older = lsp_update::is_latest_older_semver(&installed.version, &check.version);
            if !check.update_available || older {
                return Ok(Outcome::UpToDate);
            }
            // A pre-release (nightly, beta) carries its date, so "1.99.0-nightly → 1.99.0-nightly"
            // reads as two days and the web's `Later` for today's does not hide tomorrow's.
            return Ok(Outcome::Update(UpdateInfo {
                current: lsp_update::with_date(&installed.version, check.current_date.as_deref()),
                latest: lsp_update::with_date(&check.version, check.date.as_deref()),
                update_command: language
                    .update_command(Some(&channel))
                    .ok_or_else(|| "no update command".to_string())?,
                note: Some(RUST_NOTE.to_string()),
            }));
        }
        let latest = lsp_update::fetch_latest(&self.fetcher, language).await?;
        if !lsp_update::is_newer(&installed.version, &latest) {
            return Ok(Outcome::UpToDate);
        }
        Ok(Outcome::Update(UpdateInfo {
            current: installed.version,
            latest,
            update_command: language
                .update_command(None)
                .ok_or_else(|| "no update command".to_string())?,
            note: None,
        }))
    }
}

/// `[lsp.servers.<id>].command` of `language`.
fn server_command(config: &serpiff_core::config::Config, language: LspLanguage) -> String {
    let servers = &config.lsp.servers;
    match language {
        LspLanguage::Go => &servers.go,
        LspLanguage::TypeScript => &servers.typescript,
        LspLanguage::Rust => &servers.rust,
        LspLanguage::Kotlin => &servers.kotlin,
        LspLanguage::Swift => &servers.swift,
        LspLanguage::Java => &servers.java,
        LspLanguage::CSharp => &servers.csharp,
        LspLanguage::Python => &servers.python,
        LspLanguage::Cpp => &servers.cpp,
        LspLanguage::Perl => &servers.perl,
    }
    .command
    .clone()
}

/// The installed version of `language` when its server is `state: ok` (the probe `GET
/// /api/setup` runs): the program's own version for Go, TypeScript, Python and Perl; C#'s
/// from `dotnet tool list -g`; Rust's with the channel of the active toolchain.
async fn installed_version(
    lsp: &serpiff_core::lsp::LspManager,
    language: LspLanguage,
    command: &str,
) -> Option<Installed> {
    if !lsp.is_language_enabled(language) {
        return None;
    }
    let version = probe_ok_version(lsp, language, command).await?;
    match language {
        LspLanguage::CSharp => {
            let stdout = run_output("dotnet", &["tool", "list", "-g"], &[0]).await?;
            Some(Installed {
                version: lsp_update::parse_dotnet_tool_list(&stdout)?,
                rust_channel: None,
            })
        }
        LspLanguage::Rust => {
            // Only rustup's own proxy follows a rustup channel (docs/design.md §8 「対象」): a
            // rust-analyzer from Homebrew or mise, or a `command` pointing elsewhere, does not.
            if !lsp_update::is_rustup_proxy(command) {
                return None;
            }
            let stdout = run_output("rustup", &["show", "active-toolchain"], &[0]).await?;
            Some(Installed {
                version: version?,
                rust_channel: Some(lsp_update::rust_channel(&stdout)?),
            })
        }
        _ => Some(Installed {
            version: version?,
            rust_channel: None,
        }),
    }
}

/// `tool args...`'s stdout when it exits with one of `ok_codes` within
/// [`lsp_update::FETCH_TIMEOUT`] (`rustup check` asks the network itself); `None` otherwise.
/// The tool is resolved like the install does ([`serpiff_lsp::resolve_tool_command`]).
async fn run_output(tool: &str, args: &[&str], ok_codes: &[i32]) -> Option<String> {
    let cmd = serpiff_lsp::resolve_tool_command(tool).ok()?;
    let mut command = cmd.command();
    command
        .args(args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(lsp_update::FETCH_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    output
        .status
        .code()
        .is_some_and(|code| ok_codes.contains(&code))
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Puts `checking` back and announces the end of a check, however the check ended —
/// finished, or its future dropped (the client went away, the loop was cancelled).
struct EndGuard<'a> {
    checking: &'a AtomicBool,
    events: broadcast::Sender<Event>,
}

impl Drop for EndGuard<'_> {
    fn drop(&mut self) {
        self.checking.store(false, Ordering::Release);
        let _ = self.events.send(Event::LspUpdatesUpdated);
    }
}

#[derive(Default)]
struct Inner {
    checked_at: Option<String>,
    languages: BTreeMap<String, UpdateInfo>,
    /// Per language, bumped when an update of it finishes ([`LspUpdateState::after_update`]). A
    /// check keeps the numbers it saw when it began and drops the result of a language whose number
    /// moved: it may have read the version before the update replaced the binary, and would put
    /// the entry back that the update just took out.
    generation: BTreeMap<String, u64>,
}

/// The result of the last check and the single-flight lock — `AppState::lsp_updates`.
#[derive(Default)]
pub struct LspUpdateState {
    inner: Mutex<Inner>,
    /// Held while a check runs; a second request waits on it instead of running another.
    run_lock: tokio::sync::Mutex<()>,
    checking: AtomicBool,
    /// Wakes the app's loop ([`spawn_checker`]) ahead of its hourly look.
    wake: tokio::sync::Notify,
}

impl LspUpdateState {
    /// The consent was just given: the loop looks now, not at its next hourly wake (a check withheld
    /// for want of it would otherwise wait up to an hour).
    pub fn wake_after_consent(&self) {
        self.wake.notify_one();
    }

    /// The body of `GET /api/lsp/updates`.
    pub fn snapshot(&self) -> UpdatesResponse {
        let inner = self.inner.lock().unwrap();
        UpdatesResponse {
            checked_at: inner.checked_at.clone(),
            checking: self.checking.load(Ordering::Acquire),
            languages: inner.languages.clone(),
        }
    }

    /// Checks `targets` concurrently (one failure stops no other) and replaces their entries
    /// with the findings. Does nothing but wait when a check is already running, so the caller
    /// then reads that check's result. Sends [`Event::LspUpdatesUpdated`] when it starts and
    /// when it ends, also when the future is dropped halfway ([`EndGuard`]). `checked_at`
    /// moves only when at least one language's lookup succeeded, so an offline machine does not
    /// show "Checked just now". Returns how the check ended ([`CheckOutcome`]); a call that only
    /// waited for another check's end returns `Checked` (that check's own caller decides about a
    /// retry).
    pub async fn run_check(
        &self,
        env: &UpdateEnv,
        targets: &[LspLanguage],
        events: &broadcast::Sender<Event>,
        now_secs: i64,
    ) -> CheckOutcome {
        let _run = match self.run_lock.try_lock() {
            Ok(guard) => guard,
            Err(_) => {
                drop(self.run_lock.lock().await);
                return CheckOutcome::Checked;
            }
        };
        let began_at = self.inner.lock().unwrap().generation.clone();
        self.checking.store(true, Ordering::Release);
        let _ = events.send(Event::LspUpdatesUpdated);
        // Dropped before `_run` (reverse declaration order): `checking` is false, and the
        // end is announced, by the time a waiter wakes.
        let _end = EndGuard {
            checking: &self.checking,
            events: events.clone(),
        };
        let results = futures_util::future::join_all(targets.iter().map(|&language| async move {
            let result = env.check_language(language).await;
            if let Err(reason) = &result {
                tracing::warn!(language = language.id(), %reason, "language server update check failed");
            }
            (language, result)
        }))
        .await;
        let mut inner = self.inner.lock().unwrap();
        let mut succeeded = false;
        let mut failed = false;
        let mut withheld = false;
        for (language, result) in results {
            let moved = inner.generation.get(language.id()) != began_at.get(language.id());
            if moved && matches!(result, Ok(Outcome::Update(_) | Outcome::UpToDate)) {
                // An update of this language finished while the lookup ran: the answer may be of
                // the old version, so it is not used. The lookup itself did succeed, which is
                // what `checked_at` and the outcome record. (NotInstalled and Withheld are
                // handled below as always.)
                succeeded = true;
                inner.checked_at = Some(format_rfc3339(now_secs));
                continue;
            }
            match result {
                Ok(Outcome::Update(info)) => {
                    succeeded = true;
                    inner.checked_at = Some(format_rfc3339(now_secs));
                    inner.languages.insert(language.id().to_string(), info);
                }
                Ok(Outcome::UpToDate) => {
                    succeeded = true;
                    inner.checked_at = Some(format_rfc3339(now_secs));
                    inner.languages.remove(language.id());
                }
                Ok(Outcome::NotInstalled) => {
                    inner.languages.remove(language.id());
                }
                // Nothing was sent, and a failed lookup keeps what the last check found.
                Ok(Outcome::Withheld) => withheld = true,
                Err(_) => failed = true,
            }
        }
        if succeeded {
            CheckOutcome::Checked
        } else if failed {
            CheckOutcome::Unreachable
        } else if withheld {
            CheckOutcome::Withheld
        } else {
            CheckOutcome::NothingToCheck
        }
    }

    /// After a successful update of `language`: reads its version again and drops its entry
    /// unless the version is still older than the one found (Rust's entry always goes: rustup
    /// said the channel was updated).
    pub async fn after_update(&self, env: &UpdateEnv, language: LspLanguage) {
        // First, so a check that began before this (and may have read the old version) is
        // discarded for this language whatever order things finish in. No lock is held across the
        // awaits here or in a check, so neither waits for the other.
        *self
            .inner
            .lock()
            .unwrap()
            .generation
            .entry(language.id().to_string())
            .or_insert(0) += 1;
        let installed = (env.installed)(language).await;
        let mut inner = self.inner.lock().unwrap();
        let still_older = match (language, installed, inner.languages.get(language.id())) {
            (LspLanguage::Rust, _, _) => false,
            (_, Some(installed), Some(info)) => {
                lsp_update::is_newer(&installed.version, &info.latest)
            }
            _ => false,
        };
        if !still_older {
            inner.languages.remove(language.id());
        }
    }
}

/// `GET /api/lsp/updates`.
pub(crate) async fn get_updates(State(state): State<AppState>) -> Json<UpdatesResponse> {
    Json(state.lsp_updates.snapshot())
}

/// `POST /api/lsp/updates/check`: the Setup button. Checks every update target that is
/// enabled and `state: ok`, whether or not the automatic check is on (pressing it is the
/// explicit act), and answers with [`get_updates`]'s body once done. A check already running
/// is waited for, not repeated. It sends nothing while the consent is missing: the consent
/// gate already answers 403 before this runs, and [`UpdateEnv::may_send`] reads the flag
/// again right before each lookup.
pub(crate) async fn post_check(State(state): State<AppState>) -> Json<CheckResponse> {
    // On a task of its own, like the install: a client that disconnects must not cancel the
    // check halfway (its results would be dropped).
    let task_state = state.clone();
    let handle = tokio::spawn(async move {
        let env = UpdateEnv::real(&task_state);
        let targets = manual_targets(&task_state);
        task_state
            .lsp_updates
            .run_check(&env, &targets, &task_state.events, crate::now_unix())
            .await
    });
    // A task that did not finish (a panic) left nothing to report: read as checked.
    let outcome = handle.await.unwrap_or(CheckOutcome::Checked);
    Json(CheckResponse {
        updates: state.lsp_updates.snapshot(),
        outcome,
    })
}

/// Which languages a check covers: the update targets whose language is enabled. The
/// automatic check also needs the language to have started within 30 days
/// ([`started_recently`]); whether the server is `state: ok` is decided by
/// [`UpdateEnv::installed`] when each is checked.
pub fn manual_targets(state: &AppState) -> Vec<LspLanguage> {
    LspLanguage::ALL
        .into_iter()
        .filter(|l| lsp_update::is_update_target(*l) && state.lsp.is_language_enabled(*l))
        .collect()
}

/// Whether `last_started` (`lsp_last_started` of the DB) has `language` started within
/// 30 days of `now_secs`.
pub fn started_recently(
    last_started: &BTreeMap<String, String>,
    language: LspLanguage,
    now_secs: i64,
) -> bool {
    last_started
        .get(language.id())
        .and_then(|t| serpiff_core::timestamp::parse_rfc3339_nanos(t))
        .map(|nanos| (nanos / 1_000_000_000) as i64)
        .is_some_and(|started| now_secs - started <= RECENT_SECS)
}

/// Whether 24 hours have passed since the last automatic check (or there has been none).
/// A last check in the future (the clock was set back) counts as due. Like the app updater's.
pub fn auto_due(last: Option<SystemTime>, now: SystemTime) -> bool {
    match last {
        None => true,
        Some(last) => now
            .duration_since(last)
            .map_or(true, |elapsed| elapsed >= INTERVAL),
    }
}

/// The languages the automatic check looks up: none while the setting is off or nothing may
/// be sent (the consent is missing); otherwise the enabled update targets that started within
/// 30 days. Whether each server is `state: ok` is decided when it is checked
/// ([`UpdateEnv::installed`]). Empty means "do not count this as a check".
pub fn auto_targets(
    setting_on: bool,
    may_send: bool,
    enabled: &[LspLanguage],
    last_started: &BTreeMap<String, String>,
    now_secs: i64,
) -> Vec<LspLanguage> {
    if !setting_on || !may_send {
        return Vec::new();
    }
    enabled
        .iter()
        .copied()
        .filter(|l| started_recently(last_started, *l, now_secs))
        .collect()
}

/// One automatic check. `false` when there was nothing to check (the setting is off, the
/// consent is missing, or no language has started within 30 days, as on a first start before
/// anything ran) or no lookup succeeded; the loop then tries again at its next wake, an hour
/// later.
async fn auto_check(state: &AppState, env: &UpdateEnv) -> bool {
    let setting_on = crate::blocking_core(&state.service, |s| s.store().lsp_update_check())
        .await
        .unwrap_or(true);
    let now = crate::now_unix();
    let last_started = crate::blocking_core(&state.service, |s| s.store().lsp_last_started())
        .await
        .unwrap_or_default();
    let targets = auto_targets(
        setting_on,
        (env.may_send)(),
        &manual_targets(state),
        &last_started,
        now,
    );
    if targets.is_empty() {
        return false;
    }
    // A round in which every lookup failed (offline right after start, say) is not a check:
    // the loop tries again at its next wake, an hour later.
    state
        .lsp_updates
        .run_check(env, &targets, &state.events, now)
        .await
        == CheckOutcome::Checked
}

/// The app's loop: the first check 10 seconds after start, then whenever 24 hours have passed
/// since the last one, looking at the wall clock once an hour. The time of the last check is
/// only in memory, so every start checks again. Ends with `shutdown`.
pub(crate) fn spawn_checker(
    state: AppState,
    shutdown: CancellationToken,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        tokio::select! {
            () = shutdown.cancelled() => return,
            () = tokio::time::sleep(FIRST_DELAY) => {}
        }
        let mut last: Option<SystemTime> = None;
        loop {
            let now = SystemTime::now();
            if auto_due(last, now) {
                let env = UpdateEnv::real(&state);
                tokio::select! {
                    () = shutdown.cancelled() => return,
                    ran = auto_check(&state, &env) => {
                        if ran {
                            last = Some(now);
                        }
                    }
                }
            }
            tokio::select! {
                () = shutdown.cancelled() => return,
                () = tokio::time::sleep(WAKE) => {}
                () = state.lsp_updates.wake.notified() => {}
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn installed(version: &str) -> Option<Installed> {
        Some(Installed {
            version: version.to_string(),
            rust_channel: None,
        })
    }

    /// An environment over fixed data: `installed` per language, the body each registry URL
    /// answers, and a counter of lookups.
    fn fake_env(
        installed_by: Vec<(LspLanguage, Option<Installed>)>,
        bodies: Vec<(&'static str, Result<String, String>)>,
        allowed: Arc<AtomicBool>,
        fetches: Arc<AtomicUsize>,
    ) -> UpdateEnv {
        UpdateEnv {
            fetcher: Arc::new(move |url: String| {
                fetches.fetch_add(1, Ordering::SeqCst);
                let body = bodies
                    .iter()
                    .find(|(u, _)| *u == url)
                    .map(|(_, b)| b.clone())
                    .unwrap_or_else(|| Err(format!("unexpected url {url}")));
                Box::pin(async move { body })
            }),
            installed: Arc::new(move |language| {
                let found = installed_by
                    .iter()
                    .find(|(l, _)| *l == language)
                    .and_then(|(_, i)| i.clone());
                Box::pin(async move { found })
            }),
            rustup_check: Arc::new(|toolchain| {
                Box::pin(async move {
                    lsp_update::parse_rustup_check(
                        "stable-aarch64-apple-darwin - Update available : 1.97.0 (a 2026-08-01) -> 1.98.1 (b 2026-09-01)\n",
                        &toolchain,
                    )
                    .ok_or_else(|| "no line".to_string())
                })
            }),
            may_send: Arc::new(move || allowed.load(Ordering::SeqCst)),
        }
    }

    const GO_URL: &str = "https://proxy.golang.org/golang.org/x/tools/gopls/@latest";
    const TS_URL: &str = "https://registry.npmjs.org/typescript/latest";

    #[tokio::test]
    async fn a_check_records_newer_versions_and_survives_one_failure() {
        let env = fake_env(
            vec![
                (LspLanguage::Go, installed("v0.23.0")),
                (LspLanguage::TypeScript, installed("7.0.2")),
                (LspLanguage::Python, installed("0.0.84")),
            ],
            vec![
                (GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string())),
                (TS_URL, Ok(r#"{"version":"7.0.2"}"#.to_string())),
                ("https://pypi.org/pypi/ty/json", Err("HTTP 503".to_string())),
            ],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        let state = LspUpdateState::default();
        let (tx, mut rx) = broadcast::channel(8);
        let ran = state
            .run_check(
                &env,
                &[
                    LspLanguage::Go,
                    LspLanguage::TypeScript,
                    LspLanguage::Python,
                ],
                &tx,
                0,
            )
            .await;
        assert_eq!(ran, CheckOutcome::Checked);
        let snapshot = state.snapshot();
        assert!(!snapshot.checking);
        assert_eq!(snapshot.checked_at.as_deref(), Some("1970-01-01T00:00:00Z"));
        assert_eq!(snapshot.languages.len(), 1);
        let go = &snapshot.languages["go"];
        assert_eq!(go.current, "v0.23.0");
        assert_eq!(go.latest, "v0.24.0");
        assert_eq!(
            go.update_command,
            "go install golang.org/x/tools/gopls@latest"
        );
        assert_eq!(go.note, None);
        // started + ended
        assert!(matches!(rx.try_recv(), Ok(Event::LspUpdatesUpdated)));
        assert!(matches!(rx.try_recv(), Ok(Event::LspUpdatesUpdated)));
    }

    #[tokio::test]
    async fn nothing_is_sent_without_consent() {
        let fetches = Arc::new(AtomicUsize::new(0));
        let env = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string()))],
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&fetches),
        );
        let state = LspUpdateState::default();
        let (tx, _rx) = broadcast::channel(8);
        state.run_check(&env, &[LspLanguage::Go], &tx, 0).await;
        assert_eq!(fetches.load(Ordering::SeqCst), 0);
        assert!(state.snapshot().languages.is_empty());
    }

    #[tokio::test]
    async fn a_language_that_is_not_ok_is_not_looked_up() {
        let fetches = Arc::new(AtomicUsize::new(0));
        let env = fake_env(
            vec![(LspLanguage::Go, None)],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::clone(&fetches),
        );
        let state = LspUpdateState::default();
        let (tx, _rx) = broadcast::channel(8);
        state.run_check(&env, &[LspLanguage::Go], &tx, 0).await;
        assert_eq!(fetches.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_failed_lookup_keeps_the_last_finding_and_a_clean_one_clears_it() {
        let state = LspUpdateState::default();
        let (tx, _rx) = broadcast::channel(8);
        let allowed = Arc::new(AtomicBool::new(true));
        let found = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string()))],
            Arc::clone(&allowed),
            Arc::default(),
        );
        state.run_check(&found, &[LspLanguage::Go], &tx, 0).await;
        assert_eq!(state.snapshot().languages.len(), 1);
        let failing = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Err("offline".to_string()))],
            Arc::clone(&allowed),
            Arc::default(),
        );
        state.run_check(&failing, &[LspLanguage::Go], &tx, 1).await;
        assert_eq!(state.snapshot().languages.len(), 1);
        let current = fake_env(
            vec![(LspLanguage::Go, installed("v0.24.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string()))],
            allowed,
            Arc::default(),
        );
        state.run_check(&current, &[LspLanguage::Go], &tx, 2).await;
        assert!(state.snapshot().languages.is_empty());
    }

    #[tokio::test]
    async fn rust_follows_rustup_and_carries_a_note() {
        let env = fake_env(
            vec![(
                LspLanguage::Rust,
                Some(Installed {
                    version: "1.97.0".to_string(),
                    rust_channel: Some("stable-aarch64-apple-darwin".to_string()),
                }),
            )],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        let Ok(Outcome::Update(info)) = env.check_language(LspLanguage::Rust).await else {
            panic!("rustup said an update is available");
        };
        assert_eq!(info.current, "1.97.0");
        assert_eq!(info.latest, "1.98.1");
        assert_eq!(
            info.update_command,
            "rustup update stable-aarch64-apple-darwin"
        );
        assert_eq!(info.note.as_deref(), Some("rust_toolchain"));
        assert_eq!(
            env.update_command(LspLanguage::Rust).await.as_deref(),
            Ok("rustup update stable-aarch64-apple-darwin")
        );
        // Newer than rustup's own latest (installed by hand): no veto-less offer.
        let ahead = fake_env(
            vec![(
                LspLanguage::Rust,
                Some(Installed {
                    version: "1.99.0".to_string(),
                    rust_channel: Some("stable-aarch64-apple-darwin".to_string()),
                }),
            )],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        assert_eq!(
            ahead.check_language(LspLanguage::Rust).await,
            Ok(Outcome::UpToDate)
        );
    }

    #[tokio::test]
    async fn a_nightly_with_the_same_version_number_still_gets_the_update_rustup_reports() {
        let mut env = fake_env(
            vec![(
                LspLanguage::Rust,
                Some(Installed {
                    version: "1.99.0-nightly".to_string(),
                    rust_channel: Some("nightly-aarch64-apple-darwin".to_string()),
                }),
            )],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        env.rustup_check = Arc::new(|toolchain| {
            Box::pin(async move {
                lsp_update::parse_rustup_check(
                    "nightly-aarch64-apple-darwin - update available : 1.99.0-nightly (aaaa 2026-09-20) -> 1.99.0-nightly (bbbb 2026-09-21)\n",
                    &toolchain,
                )
                .ok_or_else(|| "no line".to_string())
            })
        });
        let Ok(Outcome::Update(info)) = env.check_language(LspLanguage::Rust).await else {
            panic!("the nightly has an update");
        };
        assert_eq!(
            info.update_command,
            "rustup update nightly-aarch64-apple-darwin"
        );
        // Both sides carry their date, so the two nightlies differ and a `Later` for today's
        // does not hide tomorrow's.
        assert_eq!(info.current, "1.99.0-nightly (2026-09-20)");
        assert_eq!(info.latest, "1.99.0-nightly (2026-09-21)");
    }

    #[tokio::test]
    async fn checked_at_moves_only_when_a_lookup_succeeded() {
        let allowed = Arc::new(AtomicBool::new(true));
        let state = LspUpdateState::default();
        let (tx, _rx) = broadcast::channel(8);
        // Offline: every lookup fails.
        let offline = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Err("offline".to_string()))],
            Arc::clone(&allowed),
            Arc::default(),
        );
        state
            .run_check(&offline, &[LspLanguage::Go], &tx, 100)
            .await;
        assert_eq!(state.snapshot().checked_at, None);
        // Nothing may be sent: not a check either.
        let withheld = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![],
            Arc::new(AtomicBool::new(false)),
            Arc::default(),
        );
        state
            .run_check(&withheld, &[LspLanguage::Go], &tx, 200)
            .await;
        assert_eq!(state.snapshot().checked_at, None);
        let online = fake_env(
            vec![(LspLanguage::Go, installed("v0.24.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string()))],
            allowed,
            Arc::default(),
        );
        state.run_check(&online, &[LspLanguage::Go], &tx, 300).await;
        assert_eq!(
            state.snapshot().checked_at.as_deref(),
            Some(format_rfc3339(300).as_str())
        );
    }

    #[tokio::test]
    async fn run_check_reports_whether_any_lookup_succeeded() {
        let state = LspUpdateState::default();
        let (tx, _rx) = broadcast::channel(8);
        let allowed = Arc::new(AtomicBool::new(true));
        let offline = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Err("offline".to_string()))],
            Arc::clone(&allowed),
            Arc::default(),
        );
        assert_eq!(
            state.run_check(&offline, &[LspLanguage::Go], &tx, 1).await,
            CheckOutcome::Unreachable
        );
        let mixed = fake_env(
            vec![
                (LspLanguage::Go, installed("v0.23.0")),
                (LspLanguage::TypeScript, installed("7.0.2")),
            ],
            vec![
                (GO_URL, Err("offline".to_string())),
                (TS_URL, Ok(r#"{"version":"7.0.2"}"#.to_string())),
            ],
            Arc::clone(&allowed),
            Arc::default(),
        );
        assert_eq!(
            state
                .run_check(&mixed, &[LspLanguage::Go, LspLanguage::TypeScript], &tx, 2)
                .await,
            CheckOutcome::Checked
        );
        let withheld = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![],
            Arc::new(AtomicBool::new(false)),
            Arc::default(),
        );
        assert_eq!(
            state.run_check(&withheld, &[LspLanguage::Go], &tx, 3).await,
            CheckOutcome::Withheld
        );
    }

    #[tokio::test]
    async fn the_outcome_does_not_depend_on_checked_at() {
        let state = LspUpdateState::default();
        let (tx, _rx) = broadcast::channel(8);
        let allowed = Arc::new(AtomicBool::new(true));
        // No target at all.
        let env = fake_env(vec![], vec![], Arc::clone(&allowed), Arc::default());
        assert_eq!(
            state.run_check(&env, &[], &tx, 1).await,
            CheckOutcome::NothingToCheck
        );
        // Every target turned out not installed.
        assert_eq!(
            state.run_check(&env, &[LspLanguage::Go], &tx, 1).await,
            CheckOutcome::NothingToCheck
        );
        assert_eq!(state.snapshot().checked_at, None);
        // Two successful checks in the same second: both say Checked though checked_at stays.
        let ok = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.23.0"}"#.to_string()))],
            Arc::clone(&allowed),
            Arc::default(),
        );
        let first = state.run_check(&ok, &[LspLanguage::Go], &tx, 5).await;
        let at = state.snapshot().checked_at;
        let second = state.run_check(&ok, &[LspLanguage::Go], &tx, 5).await;
        assert_eq!(
            (first, second),
            (CheckOutcome::Checked, CheckOutcome::Checked)
        );
        assert_eq!(state.snapshot().checked_at, at);
    }

    #[test]
    fn the_check_response_adds_the_outcome_to_the_updates_body() {
        let response = CheckResponse {
            updates: UpdatesResponse {
                checked_at: None,
                checking: false,
                languages: BTreeMap::new(),
            },
            outcome: CheckOutcome::NothingToCheck,
        };
        let json = serde_json::to_value(&response).unwrap();
        assert_eq!(json["outcome"], "nothing_to_check");
        assert_eq!(json["checking"], false);
        assert!(json["languages"].is_object());
        let get = serde_json::to_value(&response.updates).unwrap();
        assert!(get.get("outcome").is_none());
    }

    #[tokio::test]
    async fn a_dropped_check_puts_checking_back_and_announces_the_end() {
        let state = Arc::new(LspUpdateState::default());
        let (tx, mut rx) = broadcast::channel(8);
        let mut stuck = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        stuck.fetcher = Arc::new(|_| Box::pin(std::future::pending()));
        let task = {
            let (state, stuck, tx) = (Arc::clone(&state), stuck.clone(), tx.clone());
            tokio::spawn(async move { state.run_check(&stuck, &[LspLanguage::Go], &tx, 0).await })
        };
        while !state.snapshot().checking {
            tokio::task::yield_now().await;
        }
        assert!(matches!(rx.try_recv(), Ok(Event::LspUpdatesUpdated)));
        task.abort();
        let _ = task.await;
        assert!(!state.snapshot().checking);
        assert!(matches!(rx.try_recv(), Ok(Event::LspUpdatesUpdated)));
        // The lock is free again: a new check runs.
        let ok = fake_env(
            vec![(LspLanguage::Go, installed("v0.24.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string()))],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        assert_eq!(
            state.run_check(&ok, &[LspLanguage::Go], &tx, 1).await,
            CheckOutcome::Checked
        );
    }

    #[test]
    fn auto_targets_need_the_setting_consent_and_a_recent_start() {
        let mut started = BTreeMap::new();
        started.insert("go".to_string(), "2026-11-01T00:00:00Z".to_string());
        started.insert("python".to_string(), "2026-09-01T00:00:00Z".to_string());
        let now = 1_794_182_400;
        let enabled = [LspLanguage::Go, LspLanguage::Python, LspLanguage::Perl];
        assert_eq!(
            auto_targets(true, true, &enabled, &started, now),
            [LspLanguage::Go]
        );
        assert!(auto_targets(false, true, &enabled, &started, now).is_empty());
        assert!(auto_targets(true, false, &enabled, &started, now).is_empty());
        // First start, no record yet: empty (the loop tries again an hour later).
        assert!(auto_targets(true, true, &enabled, &BTreeMap::new(), now).is_empty());
        assert!(auto_targets(true, true, &[], &started, now).is_empty());
    }

    #[tokio::test]
    async fn rust_without_a_channel_has_no_update_command() {
        let env = fake_env(
            vec![(LspLanguage::Rust, installed("1.98.1"))],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        assert_eq!(
            env.check_language(LspLanguage::Rust).await,
            Ok(Outcome::NotInstalled)
        );
        assert!(env.update_command(LspLanguage::Rust).await.is_err());
    }

    #[tokio::test]
    async fn after_an_update_the_entry_goes_unless_still_older() {
        let allowed = Arc::new(AtomicBool::new(true));
        let state = LspUpdateState::default();
        let (tx, _rx) = broadcast::channel(8);
        let before = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string()))],
            Arc::clone(&allowed),
            Arc::default(),
        );
        state.run_check(&before, &[LspLanguage::Go], &tx, 0).await;
        let unchanged = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![],
            Arc::clone(&allowed),
            Arc::default(),
        );
        state.after_update(&unchanged, LspLanguage::Go).await;
        assert_eq!(state.snapshot().languages.len(), 1);
        let updated = fake_env(
            vec![(LspLanguage::Go, installed("v0.24.0"))],
            vec![],
            allowed,
            Arc::default(),
        );
        state.after_update(&updated, LspLanguage::Go).await;
        assert!(state.snapshot().languages.is_empty());
    }

    #[tokio::test]
    async fn a_check_that_began_before_an_update_does_not_put_the_entry_back() {
        let allowed = Arc::new(AtomicBool::new(true));
        let state = Arc::new(LspUpdateState::default());
        let (tx, _rx) = broadcast::channel(8);
        let first = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![(GO_URL, Ok(r#"{"Version":"v0.24.0"}"#.to_string()))],
            Arc::clone(&allowed),
            Arc::default(),
        );
        state.run_check(&first, &[LspLanguage::Go], &tx, 0).await;
        assert_eq!(state.snapshot().languages.len(), 1);

        // A second check reads the old version, then waits at the registry.
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_in = Arc::clone(&gate);
        let mut slow = first.clone();
        slow.fetcher = Arc::new(move |_| {
            let gate = Arc::clone(&gate_in);
            Box::pin(async move {
                gate.notified().await;
                Ok(r#"{"Version":"v0.24.0"}"#.to_string())
            })
        });
        let running = {
            let (state, tx) = (Arc::clone(&state), tx.clone());
            tokio::spawn(async move { state.run_check(&slow, &[LspLanguage::Go], &tx, 5).await })
        };
        while !state.snapshot().checking {
            tokio::task::yield_now().await;
        }
        // The update finishes meanwhile and takes the entry out.
        let updated = fake_env(
            vec![(LspLanguage::Go, installed("v0.24.0"))],
            vec![],
            allowed,
            Arc::default(),
        );
        state.after_update(&updated, LspLanguage::Go).await;
        assert!(state.snapshot().languages.is_empty());
        gate.notify_one();
        // It finishes, and its stale finding is dropped (no deadlock: nothing is held across).
        // The lookup did succeed, so `checked_at` moves to this check's time.
        assert_eq!(running.await.unwrap(), CheckOutcome::Checked);
        assert!(state.snapshot().languages.is_empty());
        assert_eq!(
            state.snapshot().checked_at.as_deref(),
            Some("1970-01-01T00:00:05Z")
        );
        // A check that begins afterwards is trusted again.
        state.run_check(&updated, &[LspLanguage::Go], &tx, 9).await;
        assert!(state.snapshot().languages.is_empty());
    }

    #[tokio::test]
    async fn a_dropped_stale_result_counts_only_when_the_lookup_succeeded() {
        let allowed = Arc::new(AtomicBool::new(true));
        let state = Arc::new(LspUpdateState::default());
        let (tx, _rx) = broadcast::channel(8);
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_in = Arc::clone(&gate);
        // Go is not installed (its result is NotInstalled, not a lookup).
        let mut env = fake_env(
            vec![(LspLanguage::Go, None)],
            vec![],
            allowed,
            Arc::default(),
        );
        let installed_in = Arc::clone(&env.installed);
        env.installed = Arc::new(move |language| {
            let (gate, installed_in) = (Arc::clone(&gate_in), Arc::clone(&installed_in));
            Box::pin(async move {
                gate.notified().await;
                installed_in(language).await
            })
        });
        let running = {
            let (state, tx, env) = (Arc::clone(&state), tx.clone(), env.clone());
            tokio::spawn(async move { state.run_check(&env, &[LspLanguage::Go], &tx, 5).await })
        };
        while !state.snapshot().checking {
            tokio::task::yield_now().await;
        }
        state
            .after_update(&env_with_installed_none(), LspLanguage::Go)
            .await;
        gate.notify_one();
        assert_eq!(running.await.unwrap(), CheckOutcome::NothingToCheck);
        assert_eq!(state.snapshot().checked_at, None);
    }

    fn env_with_installed_none() -> UpdateEnv {
        fake_env(
            vec![(LspLanguage::Go, None)],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        )
    }

    #[tokio::test]
    async fn the_consent_wakes_the_loop_ahead_of_its_hourly_look() {
        let state = LspUpdateState::default();
        state.wake_after_consent();
        // The permit is kept for a loop that is not waiting yet, and wakes it at once.
        tokio::time::timeout(Duration::from_secs(1), state.wake.notified())
            .await
            .expect("woken");
    }

    #[tokio::test]
    async fn a_second_check_waits_for_the_running_one() {
        let state = Arc::new(LspUpdateState::default());
        let (tx, _rx) = broadcast::channel(8);
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_in = Arc::clone(&gate);
        let mut slow = fake_env(
            vec![(LspLanguage::Go, installed("v0.23.0"))],
            vec![],
            Arc::new(AtomicBool::new(true)),
            Arc::default(),
        );
        slow.fetcher = Arc::new(move |_| {
            let gate = Arc::clone(&gate_in);
            Box::pin(async move {
                gate.notified().await;
                Ok(r#"{"Version":"v0.24.0"}"#.to_string())
            })
        });
        let first = {
            let (state, slow, tx) = (Arc::clone(&state), slow.clone(), tx.clone());
            tokio::spawn(async move { state.run_check(&slow, &[LspLanguage::Go], &tx, 0).await })
        };
        while !state.snapshot().checking {
            tokio::task::yield_now().await;
        }
        let second = {
            let (state, slow, tx) = (Arc::clone(&state), slow.clone(), tx.clone());
            tokio::spawn(async move { state.run_check(&slow, &[LspLanguage::Go], &tx, 5).await })
        };
        tokio::task::yield_now().await;
        gate.notify_one();
        assert_eq!(first.await.unwrap(), CheckOutcome::Checked);
        assert_eq!(second.await.unwrap(), CheckOutcome::Checked);
        assert_eq!(
            state.snapshot().checked_at.as_deref(),
            Some("1970-01-01T00:00:00Z")
        );
    }

    #[test]
    fn started_within_30_days() {
        let mut map = BTreeMap::new();
        map.insert("go".to_string(), "2026-11-01T00:00:00Z".to_string());
        map.insert("python".to_string(), "2026-09-01T00:00:00Z".to_string());
        map.insert("perl".to_string(), "garbage".to_string());
        // 2026-11-09T00:00:00Z
        let now = 1_794_182_400;
        assert!(started_recently(&map, LspLanguage::Go, now));
        assert!(!started_recently(&map, LspLanguage::Python, now));
        assert!(!started_recently(&map, LspLanguage::Perl, now));
        assert!(!started_recently(&map, LspLanguage::Rust, now));
    }

    #[test]
    fn auto_check_is_due_after_24_hours() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(auto_due(None, t0));
        assert!(!auto_due(Some(t0), t0 + Duration::from_secs(3600)));
        assert!(auto_due(Some(t0), t0 + INTERVAL));
        // The clock was set back.
        assert!(auto_due(Some(t0 + Duration::from_secs(10)), t0));
    }

    #[test]
    fn the_response_leaves_out_an_absent_note() {
        let info = UpdateInfo {
            current: "1".into(),
            latest: "2".into(),
            update_command: "x".into(),
            note: None,
        };
        let json = serde_json::to_value(&info).unwrap();
        assert!(json.get("note").is_none());
    }
}
