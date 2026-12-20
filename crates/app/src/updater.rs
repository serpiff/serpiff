//! Update checks (docs/design.md §17 「自動更新」): `tauri-plugin-updater` against the
//! `latest.json` of the public release, a dialog in the page when a newer version exists, and the
//! `Check for Updates…` menu item (macOS only; the automatic check runs on every platform).
//!
//! Two entry points share [`check`]: the automatic one ([`spawn_auto`]: once after the window
//! is up, then every 24 hours, release builds only) and the menu. Only one check or download runs
//! at a time: a second request finds [`UpdaterState`] busy and does nothing, and the menu item is
//! disabled for the whole run, so a click is never silently dropped. The user always decides when
//! to install (unsent drafts live only in the page and die with the relaunch).
//!
//! Conversations that are answering or waiting for a permission answer are marked just before the
//! restart and resumed by the next start (docs/design.md §67): the dialog says how many, and
//! [`mark_chats`] writes the marks. A Quit marks them too (`main.rs`, on
//! `RunEvent::ExitRequested` or `RunEvent::Exit`), but as `quit` marks the next start only offers
//! (docs/design.md §67 "Quit のあとの再開").
//!
//! The dialogs are the page's own, asked through `app_dialogs` (docs/design.md §48 「アプリ内の
//! 確認と知らせ」): the calls are asynchronous and return when the user has answered. The restart
//! after a successful install is `AppHandle::request_restart`, which goes through
//! `RunEvent::ExitRequested` / `Exit`, so `main.rs` stops the embedded server exactly as it does
//! for Quit before the process is replaced. The installed copy is only ever replaced when this
//! process runs from an `.app` bundle: the plugin installs over the executable's parent
//! directory otherwise, which for `cargo run` would be `target/debug`.
//!
//! From `Update Now` until the process exits, the page covers itself with the loading overlay
//! (§17 「更新の間の表示」, §7): the stages go to every open window as the `updater://state`
//! event ([`Phase`]), and a failure sends `idle` before its dialog. The page only mirrors them.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use serpiff_i18n::{Lang, Message};
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_updater::UpdaterExt;

use crate::app_dialogs::{self, Kind};

/// Set to check this URL instead of `plugins.updater.endpoints` (release builds too). The
/// signature is still verified against the app's public key, so a different source cannot
/// install a forged update.
pub const ENDPOINT_ENV: &str = "SERPIFF_UPDATER_ENDPOINT";

/// Between automatic checks.
const AUTO_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// How often the automatic loop wakes to compare the wall clock with the last check. The
/// monotonic clock behind `tokio::time::sleep` stands still while the Mac sleeps, so one 24-hour
/// sleep could stretch over days.
const AUTO_WAKE: Duration = Duration::from_secs(60 * 60);

/// Limit for the request that asks for `latest.json`. Not applied to the download.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);

/// Before the first automatic check, so the window (shown at the latest after
/// `SHOW_FALLBACK` in `main.rs`) is up when a dialog appears.
const AUTO_FIRST_DELAY: Duration = Duration::from_secs(10);

/// Who asked for the check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// The timer: quiet unless there is something to offer.
    Auto,
    /// `Check for Updates…`: always answers, including failures.
    Menu,
}

/// What the menu item shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuState {
    Idle,
    /// Checking: unchanged label, not clickable.
    Checking,
    Downloading,
}

pub fn menu_label(lang: Lang, state: MenuState) -> &'static str {
    match state {
        MenuState::Downloading => Message::MenuAppDownloadingUpdate,
        MenuState::Idle | MenuState::Checking => Message::MenuAppCheckUpdates,
    }
    .text(lang)
}

pub fn menu_enabled(state: MenuState) -> bool {
    state == MenuState::Idle
}

/// The event the windows listen to while the app updates itself (§17).
pub const STATE_EVENT: &str = "updater://state";

/// The stage of the update, as the payload of [`STATE_EVENT`]: `{"phase":"downloading","percent":42}`
/// (`percent` is left out when the total size is unknown), `{"phase":"installing"}`,
/// `{"phase":"relaunching"}`, `{"phase":"idle"}` (the update failed or was cut short; uncover the
/// page).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "phase", rename_all = "lowercase")]
pub enum Phase {
    Downloading {
        #[serde(skip_serializing_if = "Option::is_none")]
        percent: Option<u8>,
    },
    Installing,
    Relaunching,
    Idle,
}

/// Integer percent of `downloaded` out of `total`, capped at 100. `None` if the total is unknown
/// or zero.
pub fn percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|t| *t > 0)?;
    let pct = (u128::from(downloaded) * 100 / u128::from(total)).min(100);
    Some(pct as u8)
}

/// Accumulates the download's chunks and says when the page needs a new `%`.
#[derive(Debug, Default)]
pub struct Progress {
    downloaded: u64,
    /// The last percent sent; `Some(None)` after the start (no `%` yet).
    last: Option<Option<u8>>,
}

impl Progress {
    /// The first state, sent when the download starts.
    pub fn start(&mut self) -> Phase {
        self.last = Some(None);
        Phase::Downloading { percent: None }
    }

    /// Adds a chunk; `Some` only when the integer percent differs from the last one sent.
    pub fn advance(&mut self, chunk: u64, total: Option<u64>) -> Option<Phase> {
        self.downloaded = self.downloaded.saturating_add(chunk);
        let now = percent(self.downloaded, total);
        if self.last == Some(now) {
            return None;
        }
        self.last = Some(now);
        Some(Phase::Downloading { percent: now })
    }
}

/// Tells every open window the stage (docs/design.md §89). A failure to send is logged and does
/// not stop the update.
fn emit_phase(app: &AppHandle, phase: Phase) {
    if let Some(state) = app.try_state::<UpdaterState>() {
        *state.last_phase.lock().unwrap() = Some(phase);
    }
    for label in crate::windows::open_labels(app) {
        if let Err(e) = app.emit_to(label, STATE_EVENT, phase) {
            tracing::warn!(error = %e, ?phase, label, "failed to send the update state");
        }
    }
}

/// The last stage sent, for a window that opened during the update and has not heard the earlier
/// ones (docs/design.md §89); the page asks once, right after it starts listening (the
/// `updater_phase` command). `None` before an update and after it ended (`idle`).
pub fn current_phase(app: &AppHandle) -> Option<Phase> {
    app.try_state::<UpdaterState>()
        .and_then(|s| *s.last_phase.lock().unwrap())
        .filter(|p| *p != Phase::Idle)
}

/// Managed state: whether a check or download is running, and the version the user put off.
#[derive(Default)]
pub struct UpdaterState {
    busy: AtomicBool,
    later: Mutex<Option<String>>,
    /// When the last check began (any origin); the automatic loop measures from here.
    last_check: Mutex<Option<SystemTime>>,
    /// The last stage sent ([`emit_phase`]), for a window that opens during the update.
    last_phase: Mutex<Option<Phase>>,
}

impl UpdaterState {
    /// `true` if the caller now owns the run.
    fn try_begin(&self) -> bool {
        !self.busy.swap(true, Ordering::SeqCst)
    }

    fn end(&self) {
        self.busy.store(false, Ordering::SeqCst);
    }

    fn mark_checked(&self, at: SystemTime) {
        *self.last_check.lock().unwrap() = Some(at);
    }

    /// Puts `last_check` back (a check that turned out not to count: see `check`).
    fn restore_last_check(&self, last: Option<SystemTime>) {
        *self.last_check.lock().unwrap() = last;
    }

    fn last_check(&self) -> Option<SystemTime> {
        *self.last_check.lock().unwrap()
    }

    fn put_off(&self, version: &str) {
        *self.later.lock().unwrap() = Some(version.to_string());
    }

    fn is_put_off(&self, version: &str) -> bool {
        self.later.lock().unwrap().as_deref() == Some(version)
    }
}

/// Whether a found `version` stays unmentioned: an automatic check does not ask again about a
/// version the user put off (until the next launch); the menu always asks.
pub fn suppressed(origin: Origin, put_off: bool) -> bool {
    origin == Origin::Auto && put_off
}

/// Whether a check from `origin` may run while the app windows are visible (`window_visible`) or is not
/// on screen (docs/design.md §17 「自動更新との関係」): the automatic one waits for the window to
/// be shown (hidden, or minimized, which `is_visible` also reports as not visible), since a
/// dialog nobody sees helps no one and unsent drafts rule out installing unasked; the next wake
/// tries again. The menu always runs.
pub fn check_allowed(origin: Origin, window_visible: bool) -> bool {
    origin == Origin::Menu || window_visible
}

/// Whether 24 hours have passed since the last check (or there has been none). A last check in
/// the future (the clock was set back) counts as due rather than waiting out the difference.
pub fn auto_due(last: Option<SystemTime>, now: SystemTime) -> bool {
    match last {
        None => true,
        Some(last) => now
            .duration_since(last)
            .map_or(true, |elapsed| elapsed >= AUTO_INTERVAL),
    }
}

/// The `.app` directory `exe` lives in (`<name>.app/Contents/MacOS/<exe>`), if any. The plugin
/// installs over this directory; for any other layout it would use the executable's parent.
pub fn app_bundle_dir(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let in_bundle = macos.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && bundle.extension()? == "app";
    in_bundle.then(|| bundle.to_path_buf())
}

/// Whether this process may replace itself: on macOS only from inside an `.app`.
///
/// The path comes from `tauri::utils::platform::current_exe`, the same call the plugin's
/// `build()` uses to pick the install directory. It errors for a path through a symlink, and
/// then `build()` fails too, so nothing would be installed. A copy running under App
/// Translocation sits on a read-only, separate device; the plugin's swap fails there before it
/// replaces anything.
fn can_replace_self() -> bool {
    if !cfg!(target_os = "macos") {
        return true;
    }
    tauri::utils::platform::current_exe().is_ok_and(|exe| app_bundle_dir(&exe).is_some())
}

/// The URL from [`ENDPOINT_ENV`]: `None` when unset or blank (use the configured endpoints).
///
/// `plugins.updater.dangerousInsecureTransportProtocol` is on in tauri.conf.json because the
/// plugin only checks the scheme and has no per-builder switch, and a hands-on check serves
/// `latest.json` over plain `http://localhost`. The fixed endpoint is https, so the setting only
/// matters for an override, and this function is where it is narrowed: https, or http to a
/// loopback host.
pub fn endpoint_override(value: Option<&str>) -> Result<Option<Url>, String> {
    let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let url = value
        .parse::<Url>()
        .map_err(|e| format!("{ENDPOINT_ENV} is not a valid URL: {e}"))?;
    if !endpoint_allowed(&url) {
        return Err(format!(
            "{ENDPOINT_ENV} must be an https URL, or an http URL to localhost"
        ));
    }
    Ok(Some(url))
}

/// `https`, or `http` whose host is `localhost`, `127.0.0.0/8` or `::1`.
fn endpoint_allowed(url: &Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => match url.host_str() {
            Some(host) => {
                let host = host.trim_start_matches('[').trim_end_matches(']');
                host.eq_ignore_ascii_case("localhost")
                    || host
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.is_loopback())
            }
            None => false,
        },
        _ => false,
    }
}

/// How many conversations an update now would interrupt (0 before the server has started).
fn resumable_chats(app: &AppHandle) -> usize {
    app.try_state::<std::sync::Arc<serpiff_server::ChatResumeControl>>()
        .map_or(0, |control| control.count())
}

/// Marks the conversations that are answering, waiting for a permission answer or running
/// background tasks, to be resumed by the next start (docs/design.md §67). Done before
/// `request_restart` (`Update`) or before the server is stopped for a Quit (`Quit`, `main.rs`); the server's shutdown (`RunEvent::Exit`)
/// then stops and reaps their processes, so the new process does not find the sessions open. A
/// failure is only logged: the restart or the exit goes on without resuming.
pub(crate) async fn mark_chats(app: &AppHandle, kind: serpiff_core::store::ChatResumeKind) {
    let Some(control) = app.try_state::<std::sync::Arc<serpiff_server::ChatResumeControl>>() else {
        return;
    };
    // An exit before the server has started (a fatal startup error) has nothing to mark.
    if !control.is_bound() {
        tracing::debug!("not marking the conversations: the server has not started");
        return;
    }
    match control.mark(kind).await {
        Ok(0) => {}
        Ok(n) => tracing::info!(
            chats = n,
            "marked the conversations to resume after the restart or the next start"
        ),
        Err(e) => tracing::warn!(error = %e, "failed to mark the conversations to resume"),
    }
}

/// Points stdout and stderr at `/dev/null` just before `request_restart` (docs/design.md §67,
/// Issue #1191). The restart spawns the same executable and the new process inherits these
/// descriptors; under `tauri dev` the old process's end of the pipe is gone once it exits, so the
/// new one's first log line would fail to write and panic. Any failure is only logged (to the
/// log file; stderr is the thing being replaced): the restart goes on.
#[cfg(unix)]
fn detach_stdio() {
    use std::os::fd::AsRawFd;
    let null = match std::fs::OpenOptions::new().write(true).open("/dev/null") {
        Ok(file) => file,
        Err(e) => {
            tracing::warn!(error = %e, "failed to open /dev/null before the restart");
            return;
        }
    };
    for fd in [libc::STDOUT_FILENO, libc::STDERR_FILENO] {
        // SAFETY: `dup2` only needs an open source descriptor (`null` is, until it is dropped
        // below) and a valid target number; it replaces the target atomically.
        if unsafe { libc::dup2(null.as_raw_fd(), fd) } < 0 {
            tracing::warn!(
                fd,
                "failed to point a standard stream at /dev/null before the restart"
            );
        }
    }
}

/// Windows has no such inherited pipe to cut (docs/design.md §67); nothing to do.
#[cfg(not(unix))]
fn detach_stdio() {}

/// The debug menu's "Restart and Resume (Debug)": the restart of an update, without one
/// (docs/design.md §67).
pub async fn restart_and_resume(app: &AppHandle) {
    mark_chats(app, serpiff_core::store::ChatResumeKind::Update).await;
    detach_stdio();
    app.request_restart();
}

/// Starts the automatic checks: Apple Silicon macOS release builds started from an `.app`. A
/// development build must not replace itself with a release, and `latest.json` lists only
/// `darwin-aarch64`, so any other target would fail with `TargetNotFound` every time.
pub fn spawn_auto(app: AppHandle) {
    if cfg!(debug_assertions) || !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return;
    }
    if !can_replace_self() {
        tracing::info!("not running from an app bundle; automatic update checks are off");
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(AUTO_FIRST_DELAY).await;
        loop {
            let last = app.try_state::<UpdaterState>().and_then(|s| s.last_check());
            if auto_due(last, SystemTime::now()) {
                check(&app, Origin::Auto).await;
            }
            tokio::time::sleep(AUTO_WAKE).await;
        }
    });
}

/// Runs one check (and, if the user agrees, the update). Does nothing if another run is active.
pub async fn check(app: &AppHandle, origin: Origin) {
    // Before taking the run, so a skipped check leaves `last_check` alone and is due again at
    // the next wake. "Can't tell" counts as hidden.
    if !check_allowed(origin, any_window_visible(app)) {
        tracing::debug!("the app windows are hidden; skipping the automatic update check");
        return;
    }
    let Some(state) = app.try_state::<UpdaterState>() else {
        return;
    };
    if !state.try_begin() {
        return;
    }
    let previous_check = state.last_check();
    state.mark_checked(SystemTime::now());
    let mut run = Run {
        app: app.clone(),
        keep_busy: false,
        covered: false,
    };
    run.set_menu(MenuState::Checking);

    let update = match find_update(app).await {
        Ok(update) => update,
        Err(message) => {
            match origin {
                Origin::Auto => tracing::warn!(error = %message, "update check failed"),
                Origin::Menu => {
                    app_dialogs::notify(app, Kind::UpdateCheckFailed { error: message }).await
                }
            }
            return;
        }
    };
    let Some(update) = update else {
        match origin {
            Origin::Auto => tracing::debug!("no update available"),
            Origin::Menu => {
                let current_version = app.package_info().version.to_string();
                app_dialogs::notify(app, Kind::UpToDate { current_version }).await;
            }
        }
        return;
    };

    // The window may have been closed during the check; no dialog behind its back.
    if !check_allowed(origin, any_window_visible(app)) {
        tracing::debug!(version = %update.version, "the app windows are hidden; not asking about the update");
        // Nothing was offered, so the check is still due: the next wake (an hour on) tries
        // again instead of waiting out the 24 hours.
        state.restore_last_check(previous_check);
        return;
    }
    if suppressed(origin, state.is_put_off(&update.version)) {
        tracing::debug!(version = %update.version, "update put off; not asking again this launch");
        return;
    }
    if !app_dialogs::ask_update(
        app,
        &update.version,
        &update.current_version,
        resumable_chats(app),
    )
    .await
    {
        // `Later`, and every way of closing the dialog: not asked again this launch.
        state.put_off(&update.version);
        return;
    }
    // Only now: the menu may still report a newer version from a copy that cannot install it.
    if !can_replace_self() {
        app_dialogs::notify(app, Kind::UpdateNotABundle).await;
        return;
    }

    run.set_menu(MenuState::Downloading);
    tracing::info!(version = %update.version, "downloading the update");
    let mut progress = Progress::default();
    emit_phase(app, progress.start());
    run.covered = true;
    let new_version = update.version.clone();
    let result = async {
        let progress_app = app.clone();
        let bytes = update
            .download(
                move |chunk, total| {
                    if let Some(phase) = progress.advance(chunk as u64, total) {
                        emit_phase(&progress_app, phase);
                    }
                },
                || {},
            )
            .await
            .map_err(|e| e.to_string())?;
        emit_phase(app, Phase::Installing);
        // The install may wait for an administrator password (on the main thread's dialog);
        // keep that off the async workers.
        tokio::task::spawn_blocking(move || update.install(bytes))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())
    }
    .await;
    match result {
        Ok(()) => {
            // Relaunches after `RunEvent::Exit` (the server is stopped by then). The menu item
            // and the busy flag stay as they are: nothing else may start meanwhile.
            run.keep_busy = true;
            emit_phase(app, Phase::Relaunching);
            // The new version shows its changelog once (docs/design.md §17 「更新の後の変更点の
            // 表示」). Only logged on failure: the update goes on.
            if let Err(e) =
                crate::whats_new::write_mark(&serpiff_core::config::dirs().state, &new_version)
            {
                tracing::warn!(error = %e, "failed to write the updated-to mark");
            }
            // Before the restart: `RunEvent::Exit` stops the server, and with it the processes.
            mark_chats(app, serpiff_core::store::ChatResumeKind::Update).await;
            detach_stdio();
            app.request_restart();
        }
        Err(message) => {
            tracing::warn!(error = %message, "update failed");
            // Before the dialog: the page must be usable under it.
            emit_phase(app, Phase::Idle);
            app_dialogs::notify(app, Kind::UpdateFailed { error: message }).await;
        }
    }
}

/// Whether any window is visible (docs/design.md §17 「自動更新」, §89).
fn any_window_visible(app: &AppHandle) -> bool {
    crate::windows::any_visible(app)
}

/// `Ok(None)`: up to date. `Err`: a message fit for the dialog.
async fn find_update(app: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    let mut builder = app.updater_builder();
    if let Some(url) = endpoint_override(std::env::var(ENDPOINT_ENV).ok().as_deref())? {
        tracing::info!(%url, "checking the endpoint from {ENDPOINT_ENV}");
        builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
    }
    let updater = builder
        .timeout(CHECK_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    let mut update = updater.check().await.map_err(|e| e.to_string())?;
    // `UpdaterBuilder::timeout` reads as covering both the check and the download, but 2.13.2's
    // `check()` builds the `Update` with `timeout: None`, so it does not reach the download.
    // Cleared explicitly anyway: a later version that copied it must not cut a download at 30s.
    if let Some(update) = update.as_mut() {
        update.timeout = None;
    }
    Ok(update)
}

/// Marks the run as active; on drop (any exit path) frees it, restores the menu item and, if the
/// page was covered and no restart is under way (a panic in the download, say), uncovers it.
struct Run {
    app: AppHandle,
    /// Set when `Downloading` was sent: the page is covered until a restart or an `idle`.
    covered: bool,
    /// Set once a restart is under way: the flag and the item stay as they are.
    keep_busy: bool,
}

impl Run {
    fn set_menu(&self, state: MenuState) {
        set_menu(&self.app, state);
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        if self.keep_busy {
            return;
        }
        if self.covered {
            // A failure already sent this before its dialog; a second one changes nothing.
            emit_phase(&self.app, Phase::Idle);
        }
        if let Some(state) = self.app.try_state::<UpdaterState>() {
            state.end();
        }
        set_menu(&self.app, MenuState::Idle);
    }
}

#[cfg(target_os = "macos")]
fn set_menu(app: &AppHandle, state: MenuState) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || crate::menu::set_updater_item(&handle, state));
}

#[cfg(not(target_os = "macos"))]
fn set_menu(_app: &AppHandle, _state: MenuState) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_automatic_check_waits_for_a_visible_window() {
        assert!(check_allowed(Origin::Auto, true));
        assert!(!check_allowed(Origin::Auto, false));
        assert!(check_allowed(Origin::Menu, true));
        assert!(check_allowed(Origin::Menu, false));
    }

    #[test]
    fn only_automatic_checks_honour_later() {
        assert!(suppressed(Origin::Auto, true));
        assert!(!suppressed(Origin::Auto, false));
        assert!(!suppressed(Origin::Menu, true));
    }

    #[test]
    fn later_is_per_version() {
        let state = UpdaterState::default();
        assert!(!state.is_put_off("0.2.0"));
        state.put_off("0.2.0");
        assert!(state.is_put_off("0.2.0"));
        assert!(!state.is_put_off("0.3.0"));
    }

    #[test]
    fn auto_checks_are_due_after_24_hours_of_wall_clock() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(auto_due(None, t0));
        assert!(!auto_due(Some(t0), t0 + Duration::from_secs(23 * 3600)));
        assert!(auto_due(Some(t0), t0 + AUTO_INTERVAL));
        // The clock moved back: do not wait for it to catch up.
        assert!(auto_due(Some(t0 + Duration::from_secs(5)), t0));
    }

    #[test]
    fn only_a_bundle_layout_counts_as_an_app() {
        let app = |p: &str| app_bundle_dir(Path::new(p));
        assert_eq!(
            app("/Applications/serpiff.app/Contents/MacOS/serpiff"),
            Some(PathBuf::from("/Applications/serpiff.app"))
        );
        assert_eq!(app("/work/serpiff/target/debug/serpiff"), None);
        assert_eq!(app("/work/target/release/serpiff"), None);
        assert_eq!(app("/x/Contents/MacOS/serpiff"), None);
        assert_eq!(app("/x/serpiff.app/Contents/Other/serpiff"), None);
        assert_eq!(app("serpiff"), None);
    }

    #[test]
    fn percent_is_an_integer_capped_at_100() {
        assert_eq!(percent(0, Some(200)), Some(0));
        assert_eq!(percent(99, Some(200)), Some(49));
        assert_eq!(percent(200, Some(200)), Some(100));
        assert_eq!(percent(500, Some(200)), Some(100));
        assert_eq!(percent(u64::MAX, Some(1)), Some(100));
        assert_eq!(percent(10, None), None);
        assert_eq!(percent(10, Some(0)), None);
    }

    #[test]
    fn progress_reports_only_when_the_percent_changes() {
        let down = |percent| Phase::Downloading { percent };
        let mut p = Progress::default();
        assert_eq!(p.start(), down(None));
        assert_eq!(p.advance(1, Some(1000)), Some(down(Some(0))));
        assert_eq!(p.advance(5, Some(1000)), None);
        assert_eq!(p.advance(10, Some(1000)), Some(down(Some(1))));
        assert_eq!(p.advance(3000, Some(1000)), Some(down(Some(100))));
        assert_eq!(p.advance(10, Some(1000)), None);
    }

    #[test]
    fn advance_before_start_still_reports() {
        let mut p = Progress::default();
        assert_eq!(
            p.advance(5, None),
            Some(Phase::Downloading { percent: None })
        );
        assert_eq!(p.advance(5, None), None);
    }

    #[test]
    fn progress_without_a_total_stays_silent() {
        let mut p = Progress::default();
        p.start();
        assert_eq!(p.advance(1000, None), None);
        assert_eq!(p.advance(1000, Some(0)), None);
    }

    #[test]
    fn phases_serialize_as_tagged_objects() {
        let json = |p: Phase| serde_json::to_string(&p).unwrap();
        assert_eq!(
            json(Phase::Downloading { percent: Some(42) }),
            r#"{"phase":"downloading","percent":42}"#
        );
        assert_eq!(
            json(Phase::Downloading { percent: None }),
            r#"{"phase":"downloading"}"#
        );
        assert_eq!(json(Phase::Installing), r#"{"phase":"installing"}"#);
        assert_eq!(json(Phase::Relaunching), r#"{"phase":"relaunching"}"#);
        assert_eq!(json(Phase::Idle), r#"{"phase":"idle"}"#);
    }

    #[test]
    fn only_one_run_at_a_time() {
        let state = UpdaterState::default();
        assert!(state.try_begin());
        assert!(!state.try_begin());
        state.end();
        assert!(state.try_begin());
    }

    #[test]
    fn endpoint_override_is_optional_and_validated() {
        assert_eq!(endpoint_override(None), Ok(None));
        assert_eq!(endpoint_override(Some("  ")), Ok(None));
        let url = endpoint_override(Some(" https://example.test/latest.json "))
            .unwrap()
            .unwrap();
        assert_eq!(url.as_str(), "https://example.test/latest.json");
        assert!(endpoint_override(Some("not a url")).is_err());
    }

    #[test]
    fn http_is_accepted_only_for_loopback() {
        for ok in [
            "http://localhost:8000/latest.json",
            "http://LOCALHOST/latest.json",
            "http://127.0.0.1:8000/latest.json",
            "http://127.1.2.3/latest.json",
            "http://[::1]:8000/latest.json",
            "https://example.test/latest.json",
        ] {
            assert!(endpoint_override(Some(ok)).unwrap().is_some(), "{ok}");
        }
        for bad in [
            "http://example.test/latest.json",
            "http://localhost.evil.test/latest.json",
            "http://192.168.0.1/latest.json",
            "http://0.0.0.0/latest.json",
            "ftp://localhost/latest.json",
            "file:///tmp/latest.json",
        ] {
            assert!(endpoint_override(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_menu_item_is_clickable_only_when_idle() {
        assert_eq!(menu_label(Lang::En, MenuState::Idle), "Check for Updates…");
        assert_eq!(
            menu_label(Lang::En, MenuState::Checking),
            "Check for Updates…"
        );
        assert_eq!(
            menu_label(Lang::En, MenuState::Downloading),
            "Downloading Update…"
        );
        assert_eq!(menu_label(Lang::Ja, MenuState::Idle), "アップデートを確認…");
        assert_eq!(
            menu_label(Lang::Ja, MenuState::Checking),
            "アップデートを確認…"
        );
        assert_eq!(
            menu_label(Lang::Ja, MenuState::Downloading),
            "アップデートをダウンロード中…"
        );
        assert!(menu_enabled(MenuState::Idle));
        assert!(!menu_enabled(MenuState::Checking));
        assert!(!menu_enabled(MenuState::Downloading));
    }
}
