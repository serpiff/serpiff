//! `serpiff` desktop app: a thin Tauri v2 shell around the same
//! `serpiff-server` the CLI (`src/main.rs`) uses, wrapping it in its own
//! window instead of a browser tab. See docs/design.md §17 「アプリ
//! （Tauri）」 for the full contract this file implements.
//!
//! **No window-less ghost processes**: every point where the server or the
//! window could fail to come up (`config::load`, generating the startup
//! token, `serve_with` itself, building the window) logs the error, shows a
//! blocking native dialog naming `app.log`, and calls `AppHandle::exit(1)`
//! — never just logs and carries on. Without this, a failure before
//! `on_listening` ever creates a window (a locked/corrupt DB, a bind
//! failure) — or `WebviewWindowBuilder::build()` itself failing — would
//! leave a window-less process that `run()` never has a reason to end, and
//! `tauri-plugin-single-instance` would then make every further launch
//! just silently focus nothing, until someone found and killed the ghost.
//!
//! `windows_subsystem = "windows"` (release builds only — a debug build
//! keeps its console, for `tracing`'s stderr output and normal `cargo run`
//! ergonomics) suppresses the console window Windows would otherwise open
//! alongside the app's own window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serpiff_core::app_windows::WindowMode;
use serpiff_core::config::Dirs;
use serpiff_i18n::{Lang, Message};
use serpiff_server::ServeOptions;
use tauri::async_runtime::JoinHandle;
use tauri::webview::WebviewWindowBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use tracing_subscriber::fmt::writer::MakeWriterExt;

mod app_dialogs;
use windows::{CloseKind, Gone, Reveal, Slot};

mod chrome_extension;
#[cfg(target_os = "macos")]
mod fullscreen_close;
#[cfg(windows)]
mod hidden_console;
mod licenses_window;
#[cfg(unix)]
mod login_path;
mod menu;
#[cfg(target_os = "macos")]
mod open_at_login;
#[cfg(target_os = "macos")]
mod pty_host;
mod ui_lang;
mod updater;
mod whats_new;
mod windows;
mod zoom;
#[cfg(target_os = "macos")]
mod zoom_key;

/// Enables or disables the `Session > Close Session` item (docs/design.md §17 「メニュー」,
/// §109).
///
/// The value belongs to the calling window; the menu shows the focused window's (docs/design.md
/// §89 「ウィンドウの枠」).
#[tauri::command]
fn set_close_session_enabled(app: AppHandle, window: WebviewWindow, enabled: bool) {
    let Some(slot) = Slot::from_label(window.label()) else {
        return;
    };
    windows::with(&app, |w| w.set_close_session_enabled(slot, enabled));
    menu::apply_window_items(&app);
}

/// The stage of a running update (`{"phase":"downloading","percent":42}` …), `null` when none
/// runs: a window opened during the update asks once after it listens for `updater://state`
/// (docs/design.md §89).
#[tauri::command]
fn updater_phase(app: AppHandle) -> Option<updater::Phase> {
    updater::current_phase(&app)
}

/// The slot of the window that called a command.
fn caller_slot(window: &WebviewWindow) -> Result<Slot, String> {
    Slot::from_label(window.label())
        .ok_or_else(|| format!("{} is not an app window", window.label()))
}

/// The calling window's slot and, while two windows are open, the mode it is fixed to
/// (docs/design.md §89 「web が自分の立場を知る」). The page asks at startup and then follows
/// `serpiff:windows-changed`, whose payload has the same shape.
#[tauri::command]
fn window_role(
    app: AppHandle,
    window: WebviewWindow,
    mode: Option<String>,
) -> Result<windows::Role, String> {
    let slot = caller_slot(&window)?;
    // The mode the page starts in, for a window whose first report has not come (the menu's text and the title follow).
    let started = mode
        .as_deref()
        .and_then(WindowMode::parse)
        .and_then(|m| windows::with(&app, |w| w.init_mode(slot, m)))
        .unwrap_or(false);
    let role = windows::with(&app, |w| w.take_role(slot))
        .ok_or_else(|| "the window state is not available".to_string())?;
    if started {
        windows::changed(&app);
    }
    Ok(role)
}

/// The mode the calling window is fixed to, or `null`: `window_role` without its side effects (it uses up the `fresh` and the
/// `pending` of the answer), for a page that asks again after a failure (docs/design.md §89).
#[tauri::command]
fn window_fixed_mode(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Option<&'static str>, String> {
    let slot = caller_slot(&window)?;
    windows::with(&app, |w| w.role(slot).fixed_mode)
        .ok_or_else(|| "the window state is not available".to_string())
}

/// The calling window's mode changed (`review` / `develop`): the app remembers it for the menu's
/// text, the saved windows, the title and the CLI's requests (docs/design.md §89).
#[tauri::command]
fn report_mode(app: AppHandle, window: WebviewWindow, mode: String) -> Result<(), String> {
    let slot = caller_slot(&window)?;
    let mode = WindowMode::parse(&mode).ok_or_else(|| format!("unknown mode {mode:?}"))?;
    if windows::with(&app, |w| w.set_mode(slot, mode)).unwrap_or(false) {
        windows::changed(&app);
    }
    Ok(())
}

/// Shows the other window in front and hands it `payload` as the event
/// `serpiff:open-in-window` (docs/design.md §89: the page decides what it holds). Only while two
/// windows are open.
#[tauri::command]
fn open_in_other_window(
    app: AppHandle,
    window: WebviewWindow,
    payload: serde_json::Value,
) -> Result<(), String> {
    let slot = caller_slot(&window)?;
    let other = slot.other();
    if windows::with(&app, |w| w.open_count() < 2).unwrap_or(true) {
        return Err("only one window is open".to_string());
    }
    reveal_window_now(&app, other, true);
    // A window that has not asked for its role yet is not listening: it gets the payload with that answer.
    let Some(payload) = windows::with(&app, |w| w.deliver(other, payload)).flatten() else {
        return Ok(());
    };
    app.emit_to(other.label(), windows::OPEN_IN_WINDOW_EVENT, payload)
        .map_err(|e| e.to_string())
}

/// The in-screen button next to the mode toggle (docs/design.md §89 「画面の中の入口」): the same as the menu's
/// `Open … in New Window` for the calling window, which is the one the new window takes the other mode of. `mode` is the mode
/// the page shows, for a window whose report has not come yet (as `window_role`'s). Only while one window is open.
#[tauri::command]
fn open_new_window(
    app: AppHandle,
    window: WebviewWindow,
    mode: Option<String>,
) -> Result<(), String> {
    let slot = caller_slot(&window)?;
    if let Some(m) = mode.as_deref().and_then(WindowMode::parse) {
        windows::with(&app, |w| w.init_mode(slot, m));
    }
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        app.run_on_main_thread(move || open_additional_window(&handle, Some(slot)))
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        // The page does not offer the button there (`Role::can_open_new_window`); this only answers a call that comes anyway.
        Err("a second window is opened on macOS only".to_string())
    }
}

/// Shows the calling window in front (docs/design.md §89 「CLI から開く要求」: the page that
/// applied a request asks for it; and, on a hidden start, the consent gate that draws the
/// agreement, §17 「ログイン時の起動」).
#[tauri::command]
fn focus_self(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    let slot = caller_slot(&window)?;
    reveal_window_now(&app, slot, true);
    Ok(())
}

/// Zooms the view in (the same as the View menu's `Zoom In`): the keys the menu's accelerator cannot match on Windows (`Ctrl++`,
/// and the `=` of a JIS keyboard, docs/design.md §57 「操作」, §109), which the page catches and hands over. Only a window of the app.
#[tauri::command]
fn zoom_in(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    caller_slot(&window)?;
    let handle = app.clone();
    app.run_on_main_thread(move || menu::zoom_in_by_key(&handle))
        .map_err(|e| e.to_string())
}

/// Quits the app: the consent screen's `同意しない` (docs/design.md §22 「使用許諾契約書と
/// プライバシーポリシーへの同意」 「同意画面」). The same exit as the menu's Quit and the fatal
/// startup errors, so `RunEvent::ExitRequested` / `Exit` below cancel the server and wait for it.
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// Saves the page's `serpiff-` localStorage (`entries`: a JSON object of strings) so the next
/// launch can restore it (docs/design.md §64 「保存」). The app checks the size and shape again
/// (the page is checked too, but it is not trusted); a bad value is refused and logged, not saved.
///
/// A sync command: Tauri runs it on the main thread in the order the IPC messages arrive, and
/// `LocalStorageControl::set` numbers the call right here, so the last call to arrive wins. Only
/// the write is awaited off the main thread; its failure is logged (the page gets no answer).
#[tauri::command]
fn save_local_storage(app: AppHandle, entries: String) -> Result<(), String> {
    if let Err(e) = serpiff_core::app_local_storage::validate(&entries) {
        tracing::warn!(error = %e, "refusing to save the page's local storage");
        return Err(e);
    }
    let Some(control) = app.try_state::<Arc<serpiff_server::LocalStorageControl>>() else {
        return Err("the local storage control is not available".to_string());
    };
    // The startup read failed: the saved value may still be in the database, so the page's
    // defaults must not replace it (docs/design.md §64 「戻し方」). Logged once, not per call.
    if control.writes_refused() {
        static LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !LOGGED.swap(true, Ordering::SeqCst) {
            tracing::warn!(
                "not saving the page's local storage: reading the saved one failed at startup"
            );
        }
        return Err("the saved local storage could not be read at startup".to_string());
    }
    let write = control.set(entries);
    tauri::async_runtime::spawn(async move {
        if let Err(e) = write.await {
            tracing::warn!(error = %e, "failed to save the page's local storage");
        }
    });
    Ok(())
}

/// The event that tells every window the app's display preferences changed (docs/design.md §102
/// 「2 つのウィンドウ」). The payload is the whole saved object as a JSON text (a string, the same
/// as `save_app_prefs` returns).
const APP_PREFS_CHANGED_EVENT: &str = "app-prefs-changed";

/// Lays `patch` (a JSON object of strings, booleans, numbers and nulls: the changed keys) over the
/// saved display preferences and saves it (docs/design.md §102 「保存」). Returns the whole saved
/// object as JSON text and sends it to every window as `app-prefs-changed`. A bad patch, a result
/// over 16 KiB, a failed write, or a launch whose startup read failed is an `Err` (nothing saved).
#[tauri::command]
async fn save_app_prefs(app: AppHandle, patch: String) -> Result<String, String> {
    let Some(control) = app.try_state::<Arc<serpiff_server::AppPrefsControl>>() else {
        return Err("the app prefs control is not available".to_string());
    };
    if control.writes_refused() {
        static LOGGED: AtomicBool = AtomicBool::new(false);
        if !LOGGED.swap(true, Ordering::SeqCst) {
            tracing::warn!("not saving the app prefs: reading the saved ones failed");
        }
        return Err("the saved app prefs could not be read".to_string());
    }
    // The events are sent from inside the serialized write, so they go out in the order the
    // database was written in (docs/design.md §102 「2 つのウィンドウ」).
    let emitter = app.clone();
    let write = control.save(patch, move |saved| {
        for label in windows::open_labels(&emitter) {
            if let Err(e) = emitter.emit_to(label, APP_PREFS_CHANGED_EVENT, saved) {
                tracing::warn!(error = %e, label, "failed to send the app prefs");
            }
        }
    });
    let saved = write.await.map_err(|e| {
        tracing::warn!(error = %e, "failed to save the app prefs");
        e.to_string()
    })?;
    Ok(saved)
}

/// The saved display preferences now (JSON text), `None` when there is no row (docs/design.md
/// §102 「読み方」). A failed read is an `Err` (logged; it does not mark the launch). Reads the
/// database off the main thread.
#[tauri::command]
async fn load_app_prefs(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(control) = app.try_state::<Arc<serpiff_server::AppPrefsControl>>() else {
            return Err("the app prefs control is not available".to_string());
        };
        control.get().map_err(|e| {
            tracing::warn!(error = %e, "failed to read the app prefs");
            e.to_string()
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What `main`'s hidden-console allocation found before anything else ran
/// (Windows only) — remembered here so `setup` can log it once logging
/// exists. See `hidden_console`'s doc.
#[cfg(windows)]
static HIDDEN_CONSOLE: std::sync::OnceLock<hidden_console::Outcome> = std::sync::OnceLock::new();

/// What `main`'s login-shell `PATH` import found before anything else ran
/// (Unix only) — remembered here so `setup` can log it once logging exists.
/// See `login_path`'s doc.
#[cfg(unix)]
static LOGIN_PATH: std::sync::OnceLock<login_path::Outcome> = std::sync::OnceLock::new();

/// How many cargo build-script directories `main`'s call to
/// `serpiff_server::cargo_path::apply` removed from this process's own
/// `PATH` before anything else ran (Windows only) — remembered here so
/// `setup` can log it once logging exists. docs/design.md §109 「開発用ビルドの
/// PATH」, Issue #1657.
#[cfg(windows)]
static REMOVED_BUILD_DIRS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

/// Whether this process was started by the login item, or by a `serp` run with `SERPIFF_START_HIDDEN=1` (docs/design.md §30,
/// §107: the same variable; macOS only; always `false` elsewhere):
/// the windows are built and the pages load, but nothing shows them until a reveal
/// ([`reveal_windows_now`]). Read once at startup; each window's own first-show state is in
/// `windows.rs` (docs/design.md §89: per window).
static LAUNCHED_AT_LOGIN: AtomicBool = AtomicBool::new(false);

/// The variable the login item sets (docs/design.md §17 「常駐とログイン時の起動」, §30).
pub(crate) const LAUNCHED_AT_LOGIN_ENV: &str = "SERPIFF_LAUNCHED_AT_LOGIN";

/// `SERPIFF_LAUNCHED_AT_LOGIN`'s value: only `1` means a login launch.
#[cfg(any(target_os = "macos", test))]
fn is_login_launch(value: Option<&std::ffi::OsStr>) -> bool {
    value == Some(std::ffi::OsStr::new("1"))
}

/// The `SERPIFF_HOME` the dev build (identifier `com.serpiff.dev`) sets for itself so it runs
/// beside the installed app with its own data (docs/design.md §17 「開発版との同時起動」).
/// `None` when it should stay as it is: another identifier, `SERPIFF_HOME` already given (an
/// empty one counts as unset), or no usable base. `base` is the `HOME` of Unix (the directory is
/// `~/.local/share/serpiff-dev`) or, with `windows`, the `LOCALAPPDATA` (`%LOCALAPPDATA%\serpiff-dev`,
/// docs/design.md §109) — [`DEV_HOME_BASE_ENV`] names which one the caller reads.
fn dev_serpiff_home(
    identifier: &str,
    serpiff_home: Option<&std::ffi::OsStr>,
    base: Option<&std::ffi::OsStr>,
    windows: bool,
) -> Option<PathBuf> {
    if identifier != "com.serpiff.dev" || serpiff_home.is_some_and(|v| !v.is_empty()) {
        return None;
    }
    let base = Path::new(base.filter(|h| !h.is_empty())?);
    Some(if windows {
        base.join("serpiff-dev")
    } else {
        base.join(".local/share/serpiff-dev")
    })
}

/// The environment variable [`dev_serpiff_home`]'s `base` is read from.
const DEV_HOME_BASE_ENV: &str = if cfg!(windows) {
    "LOCALAPPDATA"
} else {
    "HOME"
};

/// Managed state: the running server's shutdown token, filled in by
/// `on_listening` once `serve_with` actually binds. `None` beforehand (a
/// window `CloseRequested` arriving improbably early) is simply ignored —
/// there is nothing to cancel yet, and `serve_with`'s own task will still
/// be waited on before the process exits (see [`ServerTask`]).
struct ServerShutdown(Mutex<Option<CancellationToken>>);

/// The flag of `ServeOptions::keep_terminals`.
struct KeepTerminals(Arc<std::sync::atomic::AtomicBool>);

/// Whether an exit request is an update's restart, after which the terminals' shells stay
/// (docs/design.md §99); every other exit stops them.
fn keeps_terminals(code: Option<i32>) -> bool {
    code == Some(tauri::RESTART_EXIT_CODE)
}

/// Managed state: the `serve_with` task's `JoinHandle`. Taken (not just
/// read) by [`wait_for_server_exit`], so it's awaited at most once even
/// though both a window event and `RunEvent::Exit` can reach that function.
struct ServerTask(Mutex<Option<JoinHandle<anyhow::Result<()>>>>);

/// Managed state: the `serpiff://` links the OS handed to the app
/// (`RunEvent::Opened`, docs/design.md §37). Managed before the event loop
/// starts, so a link that launched the app is not lost: it waits in the
/// channel until `serve_with` starts reading `receiver` (taken once, by
/// `setup`) after the server listens. Links that arrive while the app is
/// quitting go nowhere once the server task has ended.
struct OpenLinks {
    sender: tokio::sync::mpsc::UnboundedSender<String>,
    receiver: Mutex<Option<tokio::sync::mpsc::UnboundedReceiver<String>>>,
}

impl OpenLinks {
    fn new() -> Self {
        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
        Self {
            sender,
            receiver: Mutex::new(Some(receiver)),
        }
    }
}

/// How long the exit path waits for `serve_with` to return — graceful HTTP
/// shutdown plus [`serpiff_core::lsp::LspManager::stop_all`] giving every
/// session's `gopls` a clean `shutdown`/`exit` — before giving up and
/// letting the process exit anyway. Trade-off: a `git` call or a `gopls`
/// past this point is abandoned to `crates/lsp`'s `kill_on_drop(true)`
/// fallback (a bare kill once the process drops) instead of a clean
/// teardown; closing the app must never hang indefinitely on one stuck
/// session.
const EXIT_TIMEOUT: Duration = Duration::from_secs(5);

/// How long the main window may stay hidden waiting for its first page
/// load before `on_listening` shows it regardless (see there). Note that
/// on macOS a *failed* first navigation never reports `Finished` (WebView2
/// does), so an error page there waits this long to appear.
const SHOW_FALLBACK: Duration = Duration::from_secs(5);

/// How long after the first page load's `Finished` the window waits before
/// showing itself — a couple of frames for WebView2 to actually paint what
/// it just finished loading (see `on_listening`'s `on_page_load`).
const FIRST_PAINT_GRACE: Duration = Duration::from_millis(120);

/// What the window-state plugin saves: everything but `VISIBLE` (see where the plugin is added). The Windows update saves it by hand
/// ([`updater`]'s `before_installer_exit`) because `process::exit` skips `RunEvent::Exit`.
pub(crate) fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    tauri_plugin_window_state::StateFlags::all() - tauri_plugin_window_state::StateFlags::VISIBLE
}

/// The links of a launch: its arguments' ([`links_in_args`]), except those an update's relaunch repeats. The installer starts the
/// new version with the old process's own arguments (`/ARGS`, tauri-plugin-updater), so a process that a Chrome link started would
/// open that old link again. `repeated`: the links [`updater::take_relaunch_mark`] named; a different link in the arguments is a
/// new one (a second launch cannot be told from the relaunch otherwise).
#[cfg(any(not(target_os = "macos"), test))]
fn links_for_launch<S: AsRef<std::ffi::OsStr>>(
    args: impl IntoIterator<Item = S>,
    repeated: &[String],
) -> Vec<String> {
    let mut links = links_in_args(args);
    links.retain(|link| !repeated.contains(link));
    links
}

/// The `serpiff://` links among a process's arguments (docs/design.md §37, §109): Windows starts the app with the link
/// as an argument (`"serpiff.exe" "%1"`, which is what the scheme's registry entry says), both a first launch and the second
/// process that single-instance hands over. The scheme is matched without regard to case, as URLs are. The server checks
/// the rest of each link (a command line can be typed by anyone, so nothing here trusts it more than a link).
#[cfg(any(not(target_os = "macos"), test))]
pub(crate) fn links_in_args<S: AsRef<std::ffi::OsStr>>(
    args: impl IntoIterator<Item = S>,
) -> Vec<String> {
    // The first argument is the executable.
    args.into_iter()
        .skip(1)
        .filter_map(|arg| arg.as_ref().to_str().map(str::to_owned))
        .filter(|arg| {
            arg.get(..SCHEME_PREFIX.len())
                .is_some_and(|head| head.eq_ignore_ascii_case(SCHEME_PREFIX))
        })
        .collect()
}

/// What a `serpiff://` link starts with.
#[cfg(any(not(target_os = "macos"), test))]
const SCHEME_PREFIX: &str = "serpiff://";

/// Hands links to the server like macOS's `RunEvent::Opened` does (`OpenLinks`). Fails only when the server task has ended:
/// quitting.
#[cfg(not(target_os = "macos"))]
fn send_links(app: &AppHandle, links: Vec<String>) {
    let open_links = app.state::<OpenLinks>();
    for link in links {
        let _ = open_links.sender.send(link);
    }
}

/// Windows: the deep-link plugin, which writes the scheme's registration for a copy the installer did not (`register_scheme`).
/// The links themselves are read from the arguments ([`links_in_args`]), not from the plugin, whose single-argument rule
/// would miss a second argument added by the browser.
#[cfg(windows)]
fn with_deep_link(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.plugin(tauri_plugin_deep_link::init())
}

#[cfg(not(windows))]
fn with_deep_link(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
}

/// Makes this copy the handler of `serpiff://` for the user if it is not yet (Windows; docs/design.md §37, §109). The
/// NSIS installer writes the registration (HKCU for the per-user install, `plugins.deep-link` in tauri.windows.conf.json); this is for
/// a copy that was not installed that way (an unpacked release build) or whose key was removed. A debug build never writes it,
/// so a development run does not take the scheme away from the installed app.
#[cfg(windows)]
fn register_scheme(app: &tauri::App) {
    use tauri_plugin_deep_link::DeepLinkExt;
    if cfg!(debug_assertions) {
        return;
    }
    let links = app.deep_link();
    match links.is_registered("serpiff") {
        Ok(true) => {}
        Ok(false) => match links.register("serpiff") {
            Ok(()) => tracing::info!("registered the serpiff:// scheme for this copy"),
            Err(e) => tracing::warn!(error = %e, "failed to register the serpiff:// scheme"),
        },
        Err(e) => tracing::warn!(error = %e, "failed to read the serpiff:// registration"),
    }
}

fn main() {
    // The pty host (docs/design.md §99): this executable started again to own the
    // terminal's shells. Before anything else, and without Tauri.
    #[cfg(target_os = "macos")]
    if let Some(code) = pty_host::run_if_requested(std::env::args_os()) {
        std::process::exit(code);
    }

    // Expanded once: the identifier is read below, and `build` takes it at the end.
    let context = tauri::generate_context!();

    // Before anything spawns a child (the Setup probes run within moments
    // of startup): give this windowless process a console with no window,
    // so children and grandchildren inherit it instead of flashing their
    // own — Issue #67, see `hidden_console`.
    #[cfg(windows)]
    let _ = HIDDEN_CONSOLE.set(hidden_console::allocate());

    // Whether the login item started this process (docs/design.md §17 「常駐と
    // ログイン時の起動」). Read and removed here, before any thread exists: the
    // variable must not reach children, and a restart after an update (which
    // inherits the environment) must not look like a login launch.
    //
    // SAFETY: `remove_var` is `unsafe` in edition 2024; like `login_path::import`
    // below it runs while this is still the only thread of the process.
    #[cfg(target_os = "macos")]
    {
        let launched = is_login_launch(std::env::var_os(LAUNCHED_AT_LOGIN_ENV).as_deref());
        LAUNCHED_AT_LOGIN.store(launched, Ordering::SeqCst);
    }
    // Removed on every platform: only macOS acts on it (`LAUNCHED_AT_LOGIN` stays `false` elsewhere, §109), but a
    // value that came in from the parent must not reach the children (shells, the `serp` the app starts) either way.
    unsafe { std::env::remove_var(LAUNCHED_AT_LOGIN_ENV) };

    // A bot's id (docs/design.md §80) is for the bot's own `claude`, which the chat hub gives it:
    // one in the app's own environment must not reach any child (shells, suggestions, setup
    // scripts).
    //
    // SAFETY: still the only thread, as above.
    unsafe { std::env::remove_var("SERPIFF_BOT_ID") };

    // The dev build's data location (docs/design.md §17): before the first read of
    // `SERPIFF_HOME` (`serpiff_core::config::dirs()` in `setup`, `init_logging`), all of which
    // run inside `build`/`run` below.
    //
    // SAFETY: like `login_path::import` below, this runs while the process still has a single
    // thread (nothing above spawns one).
    if let Some(dir) = dev_serpiff_home(
        &context.config().identifier,
        std::env::var_os("SERPIFF_HOME").as_deref(),
        std::env::var_os(DEV_HOME_BASE_ENV).as_deref(),
        cfg!(windows),
    ) {
        unsafe { std::env::set_var("SERPIFF_HOME", dir) };
    }

    // Also before anything spawns a child, and before `tauri::Builder`:
    // launched from Finder/Dock, this process starts with launchd's bare
    // `PATH`, missing Homebrew's `gh` and `go install`'s `gopls` (Issue
    // #115) — see `login_path`. This must run before any other thread
    // exists in the process.
    //
    // SAFETY: this runs while the process still has a single thread —
    // nothing above it (`generate_context!`, the hidden console's plain FFI
    // call, the login-item variable's removal, the dev build's
    // `SERPIFF_HOME`) spawns one. `login_path::import` itself
    // only calls `std::env::set_var` after joining every helper thread it
    // spawned internally (see its own doc), so by the time this call
    // returns, no other thread has ever raced a `PATH` read against this
    // write.
    #[cfg(unix)]
    let _ = LOGIN_PATH.set(unsafe { login_path::import() });

    // Windows dev builds only (docs/design.md §109 「開発用ビルドの PATH」, Issue
    // #1657): `cargo run` / `tauri dev` push ~130 build-script directories
    // (whisper-rs-sys) onto this process's own `PATH`, long enough to break
    // `cmd.exe`'s command lookup (the Storybook build, terminal shims). Drop
    // them from this process's `PATH` itself, not a child's, so both this
    // process's own PATH search (language servers, `pwsh`, `tailscale.exe`)
    // and every child it spawns see the same, shortened `PATH`. Must run
    // before any other thread exists, same as `login_path::import` above —
    // nothing above this line spawns one either.
    //
    // SAFETY: still the only thread in the process.
    #[cfg(windows)]
    let _ = REMOVED_BUILD_DIRS.set(unsafe { serpiff_server::cargo_path::apply() });

    // The macOS application menu, or the menu bar of a Windows window (docs/design.md §17 「メニュー」, §109): a menu
    // is set explicitly on both, and the one Tauri would add by itself is not wanted.
    let builder = tauri::Builder::default()
        .menu(menu::build)
        .on_menu_event(menu::on_event);
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // A second launch finds the first instance's windows instead of
            // starting a second, independent server (each process binds
            // its own random port and token) — bring the existing windows
            // forward instead (shown if hidden, restored if minimized; the one
            // that had the focus last in front, docs/design.md §89).
            //
            // Windows hands a `serpiff://` link over as the second process's argument (macOS as
            // `RunEvent::Opened`, below; docs/design.md §37, §109).
            #[cfg(not(target_os = "macos"))]
            send_links(app, links_in_args(argv));
            #[cfg(target_os = "macos")]
            let _ = argv;
            reveal_windows(app);
        }))
        // The plugin only *saves* state for `main` and `second`; restoring is this
        // file's job (`on_page_load` in `on_listening`). Its own restore
        // runs on `on_window_ready` — before the page has loaded — and
        // (a) with `VISIBLE` it would `show()` the blank white pre-render
        // window right there, at the default geometry and then again at
        // the restored one, and (b) restoring "maximized" is a
        // `SW_MAXIMIZE`, which displays a hidden window for an instant even
        // without `VISIBLE`. So: no initial restore at all, and `VISIBLE`
        // left out of what gets saved/restored.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags())
                .skip_initial_state(windows::Slot::Main.label())
                .skip_initial_state(windows::Slot::Second.label())
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    // Windows only: registers the `serpiff://` scheme of a release copy the installer did not set up (docs/design.md §37, §109).
    let builder = with_deep_link(builder);
    builder
        // Configured by `plugins.updater` in tauri.conf.json; driven from `updater.rs` only (the
        // page's capability does not grant the plugin's commands).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            set_close_session_enabled,
            zoom_in,
            quit_app,
            save_local_storage,
            save_app_prefs,
            load_app_prefs,
            app_dialogs::get_app_dialogs,
            app_dialogs::answer_app_dialog,
            window_role,
            window_fixed_mode,
            open_new_window,
            report_mode,
            open_in_other_window,
            focus_self,
            updater_phase
        ])
        .manage(ServerShutdown(Mutex::new(None)))
        .manage(ServerTask(Mutex::new(None)))
        .manage(OpenLinks::new())
        .manage(updater::UpdaterState::default())
        .manage(app_dialogs::AppDialogs::default())
        // Before `setup`: the first dialogs (migration, configuration, token) read it, and have
        // no recorded language yet, so they get the OS's (docs/design.md §44).
        .manage(ui_lang::UiLang::default())
        .manage(zoom::ZoomState::default())
        .manage(windows::WindowsState::default())
        .setup(setup)
        .on_window_event(|window, event| {
            // The license and agreement windows pass through (they are not slots).
            let Some(slot) = Slot::from_label(window.label()) else {
                return;
            };
            let app = window.app_handle();
            match event {
                WindowEvent::Focused(focused) => windows::on_focus(app, slot, *focused),
                WindowEvent::CloseRequested { api, .. } => {
                    let kind =
                        windows::with(app, |w| w.begin_close(slot)).unwrap_or(CloseKind::Last);
                    match kind {
                        // Two windows: this one is destroyed, not hidden, so the other one can
                        // switch modes again (docs/design.md §89 「閉じる・出す・終了」).
                        CloseKind::Destroy => {}
                        // macOS: closing the only window just hides it; the app stays resident
                        // and the server keeps running. Quit is ⌘Q (docs/design.md §17
                        // 「常駐とログイン時の起動」).
                        #[cfg(target_os = "macos")]
                        CloseKind::Last => {
                            api.prevent_close();
                            // In full screen: leave it first, hide at `didExit`
                            // (docs/design.md §17 「ウィンドウを閉じても終わらない」, #1098).
                            fullscreen_close::on_close_requested(window);
                        }
                        #[cfg(not(target_os = "macos"))]
                        CloseKind::Last => {
                            let _ = &api;
                            stop_with_window(app)
                        }
                    }
                }
                WindowEvent::Destroyed => {
                    #[cfg(target_os = "macos")]
                    fullscreen_close::forget(window.label());
                    match windows::with(app, |w| w.destroyed(slot)).unwrap_or(Gone::StopApp) {
                        Gone::StopApp => stop_with_window(app),
                        Gone::Closed => {
                            // Its app dialogs (§48) go to the window that stays.
                            app_dialogs::reassign(app, slot, slot.other());
                            windows::changed(app);
                        }
                        Gone::Nothing => {}
                    }
                }
                _ => {}
            }
        })
        .build(context)
        .expect("error building the serpiff application")
        .run(|app_handle, event| {
            // macOS hands `serpiff://` links over as `Opened`, both to a
            // process launched by the link and to the one already running
            // (single-instance only sees second *processes*, which LaunchServices
            // does not start for the same bundle). The server validates them.
            #[cfg(target_os = "macos")]
            if let RunEvent::Opened { urls } = &event {
                let links = app_handle.state::<OpenLinks>();
                for url in urls {
                    // Fails only when the server task has ended: quitting.
                    let _ = links.sender.send(url.to_string());
                }
            }
            // Dock click (macOS). `has_visible_windows` is ignored: a license window in front
            // or a minimized window also counts, and the reveal is harmless on a visible window.
            // Every hidden window comes back, the one that had the focus last in front
            // (docs/design.md §89).
            #[cfg(target_os = "macos")]
            if matches!(event, RunEvent::Reopen { .. }) {
                reveal_windows_now(app_handle);
            }
            // Alongside `on_window_event` above: on Windows / Linux the
            // window's own `Destroyed` is the normal path, but on macOS
            // closing only hides the window, so `RunEvent::ExitRequested` /
            // `Exit` (⌘Q, Quit) are the normal way the server stops there;
            // they also cover this file's own `AppHandle::exit` calls on a
            // fatal startup error. `cancel_server` is
            // idempotent either way. Only `Exit` — the actual last moment
            // before the process would otherwise terminate — blocks on the
            // server actually stopping; `main` has no code after
            // `.run(...)`, so blocking here delays process exit until it's
            // safe. Both events also block, for at most `QUIT_MARK_TIMEOUT`
            // (2 s), on writing the Quit marks before the server is stopped.
            if let RunEvent::ExitRequested { code, .. } = &event {
                // The restart exit (the update's, whose marks `request_restart`'s caller has
                // written) must not leave `quit` marks: the `Exit` that follows is told so.
                // Any other request is a Quit (`app.exit`, the last window going): the marks
                // are written before the server stops, while the chats' processes still tell
                // which are answering (docs/design.md §67 "Quit のあとの再開").
                if keeps_terminals(*code) {
                    // Before the cancel: the server reads it when it ends.
                    if let Some(keep) = app_handle.try_state::<KeepTerminals>() {
                        keep.0.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    QUIT_MARK_DONE.store(true, std::sync::atomic::Ordering::SeqCst);
                } else {
                    mark_chats_for_quit(app_handle);
                }
                cancel_server(app_handle);
            }
            if matches!(event, RunEvent::Exit) {
                // ⌘Q, the menu's Quit and a logout on macOS reach the app only as `Exit`
                // (`applicationWillTerminate:`, tao 0.37.1), never as `ExitRequested`.
                mark_chats_for_quit(app_handle);
                cancel_server(app_handle);
                wait_for_server_exit(app_handle);
            }
        });
}

/// Loads config the same way the CLI does, starts logging, generates a
/// fresh startup token, and spawns the embedded server — `on_listening`
/// (called from inside `serve_with` once it's actually bound) does the
/// rest: creating the window and stashing the shutdown token.
///
/// Never returns `Err`: Tauri turns a `setup` error into a bare panic, which
/// in a windowed release build (`windows_subsystem = "windows"`, no
/// console) goes nowhere a user would ever see — a fatal error here instead
/// logs, shows a dialog, and requests `app_handle.exit(1)` itself, then
/// returns `Ok(())` (see this file's own top doc).
fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // Directories and logging come before `config::load()` (which can
    // itself fail) so that even a config error is logged somewhere findable
    // rather than only to a console a windowed release build doesn't have.
    let dirs = serpiff_core::config::dirs();
    // Data left by the pre-rename version moves first (docs/design.md §25):
    // `app.log` is among the moved items, so this precedes `init_logging`;
    // the outcome is logged right after it, and a failed database move is
    // fatal (reported below, once there is a log to name).
    let migration = serpiff_core::migrate::migrate_legacy_data(&dirs);
    let log_path = init_logging(&dirs);
    match &migration {
        Ok(report) => report.log(),
        Err(e) => tracing::error!(error = %e, "failed to migrate the data of the previous version"),
    }
    // Keeps the folder of people who loaded the Chrome extension with "Load unpacked" current
    // (docs/design.md §37 「配布」). Off the setup thread: it reads and writes ~15 small files, and a failure only gets logged.
    {
        let dirs = dirs.clone();
        std::thread::spawn(move || {
            let _ = chrome_extension::export_logged(&dirs);
        });
    }
    #[cfg(windows)]
    tracing::info!(
        outcome = ?HIDDEN_CONSOLE.get(),
        "hidden console (Windows 11 24H2+; children inherit it instead of opening windows)"
    );
    // Logged every time on Windows, even when nothing was removed: a 0 here
    // is how a drift in `cargo_path`'s comparison (a changed `target`
    // layout, say) would show up, instead of silently logging nothing.
    // docs/design.md §109 「開発用ビルドの PATH」, Issue #1657.
    #[cfg(windows)]
    if let Some(&removed) = REMOVED_BUILD_DIRS.get() {
        tracing::info!(
            removed_build_dirs = removed,
            "dropped cargo build-script directories from PATH (Issue #1657)"
        );
    }
    #[cfg(unix)]
    match LOGIN_PATH.get() {
        Some(login_path::Outcome::Imported { path }) => {
            tracing::info!(path = %path, "imported PATH from the login shell (Issue #115)");
        }
        Some(login_path::Outcome::Failed(reason)) => {
            tracing::warn!(
                reason = %reason,
                "failed to import PATH from the login shell (Issue #115); gh/gopls may not be found"
            );
        }
        outcome => {
            tracing::info!(?outcome, "login shell PATH import (Issue #115)");
        }
    }
    let app_handle = app.handle().clone();

    if let Err(e) = migration {
        show_fatal_error_dialog(
            &app_handle,
            &log_path,
            Message::DialogFatalMigrateFailed,
            &e.to_string(),
        );
        app_handle.exit(1);
        return Ok(());
    }

    let config = match serpiff_core::config::load() {
        Ok(config) => config,
        Err(e) => {
            tracing::error!(error = %e, "failed to load configuration");
            show_fatal_error_dialog(
                &app_handle,
                &log_path,
                Message::DialogFatalLoadConfigFailed,
                &e.to_string(),
            );
            app_handle.exit(1);
            return Ok(());
        }
    };
    let db_path = serpiff_core::config::db_path(&dirs);

    let token = match generate_token() {
        Ok(token) => token,
        Err(e) => {
            tracing::error!(error = %e, "failed to generate a startup token");
            show_fatal_error_dialog(
                &app_handle,
                &log_path,
                Message::DialogFatalTokenFailed,
                &e.to_string(),
            );
            app_handle.exit(1);
            return Ok(());
        }
    };
    let token_for_options = token.clone();

    let window_app_handle = app_handle.clone();
    let window_log_path = log_path.clone();
    let error_app_handle = app_handle.clone();
    let open_app_handle = app_handle.clone();
    let cli_errors_app_handle = app_handle.clone();
    let language_app_handle = app_handle.clone();
    // Read (and deleted) once per launch, whatever the web does with it (docs/design.md §17
    // 「更新の後の変更点の表示」).
    let whats_new = whats_new::hook(whats_new::take_mark(&dirs.state, env!("CARGO_PKG_VERSION")));
    // The link that launched the app (Windows hands it over as an argument; macOS as `Opened`). Not the one an update's
    // relaunch repeats. The mark is taken on every launch so that it never outlives the one it was written for.
    let repeated = updater::take_relaunch_mark(&dirs.state).unwrap_or_default();
    #[cfg(not(target_os = "macos"))]
    send_links(
        &app_handle,
        links_for_launch(std::env::args_os(), &repeated),
    );
    #[cfg(target_os = "macos")]
    let _ = repeated;
    #[cfg(windows)]
    register_scheme(app);
    // Links that arrived since launch wait in the channel until the server listens.
    let link_receiver = app.state::<OpenLinks>().receiver.lock().unwrap().take();
    // The App menu's `Language` writes `ui_language` through this, bound by the server at
    // startup (docs/design.md §44 「メニュー」).
    let language_control = Arc::new(serpiff_server::LanguageControl::new());
    app.manage(Arc::clone(&language_control));
    // The View menu's zoom saves `ui_zoom` through this, and `on_listening` reads the saved one
    // (docs/design.md §57 「保存」).
    let zoom_control = Arc::new(serpiff_server::ZoomControl::new());
    app.manage(Arc::clone(&zoom_control));
    // The page's `serpiff-` localStorage is saved through this, and `on_listening` restores the
    // saved one into the window (docs/design.md §64).
    let local_storage_control = Arc::new(serpiff_server::LocalStorageControl::new());
    app.manage(Arc::clone(&local_storage_control));
    // The display preferences are saved through this and embedded into every window when it is
    // created (docs/design.md §102).
    let app_prefs_control = Arc::new(serpiff_server::AppPrefsControl::new());
    app.manage(Arc::clone(&app_prefs_control));
    // The open windows are saved through this and read back when the windows are created
    // (docs/design.md §89 「覚えておく枠と mode」).
    let app_windows_control = Arc::new(serpiff_server::AppWindowsControl::new());
    app.manage(Arc::clone(&app_windows_control));
    // The update dialog counts the conversations an update interrupts, the restart marks them,
    // and the server resumes them at its next start (docs/design.md §67).
    let chat_resume_control = Arc::new(serpiff_server::ChatResumeControl::new());
    app.manage(Arc::clone(&chat_resume_control));
    // Set when the app exits for an update's restart: the terminals' shells are then kept
    // (docs/design.md §99).
    let keep_terminals = Arc::new(std::sync::atomic::AtomicBool::new(false));
    app.manage(KeepTerminals(Arc::clone(&keep_terminals)));
    // ⌘= for the US layout (docs/design.md §57 「操作」); `setup` runs on the main thread.
    #[cfg(target_os = "macos")]
    zoom_key::install(app.handle());

    // `config.port` is deliberately ignored — docs/design.md §17
    //「ポート」: the app always asks for an OS-assigned port (`0`), so two
    // instances (or a stray CLI `serve` left running) never fight over one
    // fixed port.
    let join_handle: JoinHandle<anyhow::Result<()>> = tauri::async_runtime::spawn(async move {
        let result = serpiff_server::serve_with(
            config,
            db_path,
            ServeOptions {
                port: 0,
                open: false,
                auth_token: Some(token_for_options),
                kind: serpiff_core::server_file::ServerKind::App,
                server_file: Some(serpiff_core::server_file::server_file_path(&dirs)),
                open_session: Some(open_session_hook(open_app_handle)),
                cli_errors: Some(cli_errors_hook(cli_errors_app_handle)),
                whats_new: Some(whats_new),
                // docs/design.md §44: the menu follows the setting's language.
                language: Some(language_hook(language_app_handle)),
                language_control: Some(language_control),
                zoom_control: Some(zoom_control),
                local_storage_control: Some(local_storage_control),
                app_prefs_control: Some(app_prefs_control),
                app_windows_control: Some(app_windows_control),
                chat_resume_control: Some(chat_resume_control),
                keep_terminals: Some(keep_terminals),
                // The app ends via its own exit path, not ctrl-c counting.
                shutdown: None,
                external_opens: link_receiver,
                pty_host_dir: Some(dirs.state.clone()),
            },
            move |addr, storybook_addr, shutdown| {
                on_listening(
                    window_app_handle,
                    addr,
                    storybook_addr,
                    shutdown,
                    token,
                    window_log_path,
                )
            },
        )
        .await;

        // Covers both a failure BEFORE `on_listening` ever ran (no window
        // exists at all) and one AFTER (the window is open, but the server
        // backing it just died) — either way, the process must not linger:
        // see this file's own top doc.
        if let Err(e) = &result {
            tracing::error!(error = %e, "server exited with an error");
            show_fatal_error_dialog(
                &error_app_handle,
                &log_path,
                Message::DialogFatalServerStopped,
                &e.to_string(),
            );
            // `AppHandle::exit` only requests an exit (posts to the event
            // loop) — it doesn't block — so calling it from here, off the
            // main thread, is safe.
            error_app_handle.exit(1);
        }
        result
    });

    *app.state::<ServerTask>().0.lock().unwrap() = Some(join_handle);

    Ok(())
}

/// The hook for `POST /api/open-requests` (docs/design.md §7 "セッションを開く間の
/// 表示", §30 "`--open`"), run each time a request is accepted or ends. With one window: brings it
/// to the front ([`reveal_windows_now`], like the single-instance handler; a hidden window is
/// shown) and tells the web to fetch `GET /api/open` by dispatching `serpiff:open`. With two
/// (§89 「CLI から開く要求」): dispatches `serpiff:open` on both and shows neither; the page that
/// applies the request asks for itself to be shown (`focus_self`). Never navigates or reloads
/// (unsent drafts survive). When no window exists yet it does nothing; an event dispatched
/// before the page has loaded is lost, but the state is in the server and the page fetches it
/// after it loads. Runs on the main thread.
fn open_session_hook(app_handle: AppHandle) -> serpiff_server::OpenSessionHook {
    Arc::new(move || {
        let handle = app_handle.clone();
        let result = app_handle.run_on_main_thread(move || {
            let open = windows::open_windows(&handle);
            if open.is_empty() {
                tracing::info!("open requested but no window exists yet");
                return;
            }
            if open.len() == 1 {
                reveal_windows_now(&handle);
            }
            for window in open {
                if let Err(e) = window.eval("window.dispatchEvent(new Event('serpiff:open'))") {
                    tracing::warn!(error = %e, "failed to notify the window of an open request");
                }
            }
        });
        if let Err(e) = result {
            tracing::warn!(error = %e, "failed to schedule opening the session window");
        }
    })
}

/// The hook for a change of the display language (docs/design.md §44 「メニュー」): rewrites the
/// menu's texts and the checks of its `Language` submenu, and the title and the page of the
/// licenses windows (the app windows' title does not depend on the language). The server calls it once at startup, before `on_listening` builds the
/// window, and again whenever the setting or the resolved language changes. Also dispatches
/// `serpiff:language-updated` on every open window, so the web (which has no SSE stream before
/// consent) fetches `/api/language` again.
fn language_hook(app_handle: AppHandle) -> serpiff_server::LanguageHook {
    Arc::new(move |setting, lang| {
        // Every platform: the native dialogs follow it too (docs/design.md §44).
        ui_lang::set(&app_handle, lang);
        menu::set_language(&app_handle, setting, lang);
        // Before consent the web has no SSE stream, so tell it to fetch `/api/language` again.
        // No window yet (the hook also runs at startup, before `on_listening`): nothing to tell.
        let handle = app_handle.clone();
        let result = app_handle.run_on_main_thread(move || {
            // The windows follow the language too (docs/design.md §44). A window that does not
            // exist yet is skipped: the hook also runs at startup.
            licenses_window::set_language(&handle, lang);
            for window in windows::open_windows(&handle) {
                if let Err(e) =
                    window.eval("window.dispatchEvent(new Event('serpiff:language-updated'))")
                {
                    tracing::warn!(error = %e, "failed to notify the window of a language change");
                }
            }
        });
        if let Err(e) = result {
            tracing::warn!(error = %e, "failed to schedule the language change notification");
        }
    })
}

/// The `POST /api/cli-errors` hook (docs/design.md §32): brings the focused window (the one that
/// had the focus last, if none has it, §89) to the front and tells the web to fetch the queued
/// failures by dispatching `serpiff:cli-errors`. Never navigates or reloads (unsent drafts
/// survive). When no window exists yet it does nothing: the failure is already queued, and the
/// page fetches it after it loads. Runs on the main thread.
fn cli_errors_hook(app_handle: AppHandle) -> serpiff_server::CliErrorsHook {
    Arc::new(move || {
        let handle = app_handle.clone();
        let result = app_handle.run_on_main_thread(move || {
            let Some(slot) = windows::target_slot(&handle) else {
                tracing::info!("cli error queued but no window exists yet");
                return;
            };
            let Some(window) = windows::window_of(&handle, slot) else {
                return;
            };
            reveal_window_now(&handle, slot, true);
            if let Err(e) = window.eval("window.dispatchEvent(new Event('serpiff:cli-errors'))") {
                tracing::warn!(error = %e, "failed to notify the window of a cli error");
            }
        });
        if let Err(e) = result {
            tracing::warn!(error = %e, "failed to schedule showing the cli error");
        }
    })
}

/// Called once, from inside `serve_with`, right after it binds — so the
/// window is created only once the server can actually accept a
/// connection (creating it any earlier would mean its first load races the
/// listener and could hit connection-refused). Stashes `shutdown` in
/// managed state before creating the windows, then builds `main` (and `second`, when the
/// previous run ended with two windows, docs/design.md §89) pointed at
/// `http://127.0.0.1:<port>/?token=<token>` — the same query-param
/// convention `web/src/api/token.ts` expects (docs/design.md §17).
fn on_listening(
    app_handle: AppHandle,
    addr: SocketAddr,
    storybook_addr: SocketAddr,
    shutdown: CancellationToken,
    token: String,
    log_path: PathBuf,
) {
    *app_handle.state::<ServerShutdown>().0.lock().unwrap() = Some(shutdown);
    // The saved view zoom (docs/design.md §57 「保存」), before any window can open: the license
    // windows (Help menu) need the server's address, which is set right below, and take the
    // zoom in force when they open.
    zoom::load_saved(&app_handle);
    app_handle.manage(licenses_window::ServerAddr(addr));

    let base_url = format!("http://{addr}/?token={token}");
    let base_url: tauri::Url = match base_url.parse() {
        Ok(url) => url,
        Err(e) => {
            // Logs `%addr`, NOT the URL — it carries the startup token in
            // its query string, and this API's own auth story
            // (docs/design.md §17) is precisely about that token never
            // leaking. Unreachable in practice (`addr` is always a valid
            // `127.0.0.1:<port>` and `token` is hex), but still a
            // window-less-ghost case (see this file's top doc) if left
            // unhandled.
            tracing::error!(error = %e, %addr, "built an unparsable window URL");
            show_fatal_error_dialog(
                &app_handle,
                &log_path,
                Message::DialogFatalInvalidWindowUrl,
                &e.to_string(),
            );
            app_handle.exit(1);
            return;
        }
    };
    // The web UI's native directory picker (`dialog:allow-open`) and the queue of
    // the app's own dialogs (`allow-get-app-dialogs` / `allow-answer-app-dialog`;
    // confirmations are the page's own dialog, so the plugin's `message` is not
    // granted, docs/design.md §17 「IPC」, §48 「アプリ内の確認と知らせ」) need a
    // capability that names this window's origin. It is
    // added here at run time, not in a static capabilities file, because the
    // port changes on every launch — a static `remote` URL would have to be
    // `127.0.0.1:*`. `addr` alone is granted (`local(false)`: not the
    // `tauri://` origin the default would also cover), and only to window
    // `main` and `second`, so this stays before the windows are built.
    //
    // In tauri 2.12.1 a bad permission identifier or remote URL makes
    // `add_capability` panic (`Resolved::resolve(..).unwrap()`), and it never
    // returns `Err` at all. Both are constants here, so a typo shows up as a
    // panic on the very first launch. The `if let Err` is a precaution for a
    // future tauri that does return `Err`: log and carry on, losing only the
    // dialogs and the Session menu bridge.
    if let Err(e) = app_handle.add_capability(
        tauri::ipc::CapabilityBuilder::new("main-page")
            .local(false)
            .remote(format!("http://{addr}"))
            .window(Slot::Main.label())
            .window(Slot::Second.label())
            .permission("dialog:allow-open")
            // Menu bridge (docs/design.md §17 「メニュー」): the page listens
            // for menu events and toggles `Close Session` via our own command
            // (a remote origin reaches app commands only through a capability).
            .permission("core:event:allow-listen")
            .permission("core:event:allow-unlisten")
            .permission("allow-set-close-session-enabled")
            .permission("allow-zoom-in")
            // The window's role and the other window (docs/design.md §89).
            .permission("allow-window-role")
            .permission("allow-window-fixed-mode")
            .permission("allow-open-new-window")
            .permission("allow-report-mode")
            .permission("allow-open-in-other-window")
            .permission("allow-focus-self")
            .permission("allow-updater-phase")
            .permission("allow-quit-app")
            // The app's own dialogs are shown by the page (docs/design.md §48 「アプリ内の確認と知らせ」).
            .permission("allow-get-app-dialogs")
            .permission("allow-answer-app-dialog")
            // The app's saved localStorage (docs/design.md §64 「保存」).
            .permission("allow-save-local-storage")
            // The app's display preferences (docs/design.md §102).
            .permission("allow-save-app-prefs")
            .permission("allow-load-app-prefs")
            // Dock badge (docs/design.md §34 「アプリのアイコンのバッジ」): the page
            // shows the review-request count with `setBadgeCount` (macOS;
            // the call fails harmlessly on Windows and the page ignores it).
            .permission("core:window:allow-set-badge-count"),
    ) {
        tracing::warn!(error = %e, "failed to add the page capability; the directory picker, the app's dialogs and the Close Session menu item are unavailable");
    }

    // The display preferences' startup read marks the launch when it fails (docs/design.md §102
    // 「保存」): every save is then refused. Its result is what the first window embeds (the
    // windows after it read for themselves).
    let startup_prefs_script = app_handle
        .try_state::<Arc<serpiff_server::AppPrefsControl>>()
        .and_then(|control| match control.get_at_startup() {
            Ok(saved) => serpiff_core::app_prefs::prefs_script(Ok(saved.as_deref())),
            Err(e) => {
                tracing::warn!(error = %e, "failed to read the app prefs at startup; not saving them this launch");
                None
            }
        });
    // The saved localStorage, put back by a script that runs before the page's own (docs/design.md
    // §64 「戻し方」), into the first window only (§89: a second would overwrite the live,
    // shared localStorage with the database's older value). Read here, before the window exists;
    // a read error or a broken value means nothing to restore (after a read error the control
    // also refuses the page's saves).
    let restore_script = app_handle
        .try_state::<Arc<serpiff_server::LocalStorageControl>>()
        .and_then(|control| match control.get() {
            Ok(saved) => serpiff_core::app_local_storage::restore_script(
                &format!("http://{addr}"),
                saved.as_deref(),
            ),
            Err(e) => {
                tracing::warn!(error = %e, "failed to read the saved local storage");
                None
            }
        });

    app_handle.manage(windows::WindowEnv {
        addr,
        storybook_addr,
        base_url,
    });

    // One window, or two when the previous run ended with two (docs/design.md §89 「覚えておく枠と
    // mode」). All are registered before the first is built, so the state already says how many
    // there are (titles, the roles the pages ask for).
    let saved = windows::load_saved(&app_handle);
    windows::with(&app_handle, |w| w.set_saved(saved.clone()));
    let start = windows::startup_windows(saved.as_deref());
    let login_launch = LAUNCHED_AT_LOGIN.load(Ordering::SeqCst);
    windows::with(&app_handle, |w| {
        for (slot, mode) in &start {
            w.register(*slot, *mode, login_launch);
        }
    });
    for (i, (slot, mode)) in start.into_iter().enumerate() {
        let script = if i == 0 { restore_script.clone() } else { None };
        if i > 0 {
            // The second window waits for the first one's page (§89 「localStorage の共有」): the first one's restore script
            // puts the saved `serpiff-` entries back (§64) before its page runs, and a second page that ran before that would
            // start from an empty localStorage and write its defaults over them. Also hidden for a login launch (the
            // registration holds it).
            windows::with(&app_handle, |w| w.defer_second(slot, mode));
            spawn_deferred_second_fallback(&app_handle);
            continue;
        }
        match create_window(
            &app_handle,
            slot,
            mode,
            script,
            Some(startup_prefs_script.clone()),
        ) {
            Ok(_) => {}
            Err(e) => {
                tracing::error!(error = %e, "failed to create the main window");
                show_fatal_error_dialog(
                    &app_handle,
                    &log_path,
                    Message::DialogFatalOpenWindowFailed,
                    &e.to_string(),
                );
                app_handle.exit(1);
                return;
            }
        }
    }
    // The titles, the roles and the menu come from the latest state (docs/design.md §89).
    windows::changed(&app_handle);
    menu::sync_zoom(&app_handle);
    // Update checks (docs/design.md §17 「自動更新」): once per process, after a delay that
    // lets the window show first; release builds only.
    updater::spawn_auto(app_handle.clone());
}

/// How long the second window of a start with two waits for the first one's page before it is made anyway.
const SECOND_WINDOW_WAIT: Duration = Duration::from_secs(10);

/// Makes the second window of a start with two, if it is still waiting: called when the first window's first page load has
/// finished, and by the time limit, whichever comes first (the one that takes it makes it). A failure leaves one window: the
/// saved pair is then written over by one window, as if the second had never been saved.
fn create_deferred_second(app_handle: &AppHandle) {
    let Some((slot, mode)) = windows::with(app_handle, |w| w.take_deferred_second()).flatten()
    else {
        return;
    };
    let handle = app_handle.clone();
    let result = app_handle.run_on_main_thread(move || {
        // Closed meanwhile (a quit): nothing to make.
        if windows::with(&handle, |w| w.open_slots().contains(&slot)) != Some(true) {
            return;
        }
        if let Err(e) = create_window(&handle, slot, mode, None, None) {
            tracing::error!(error = %e, label = slot.label(), "failed to create the second window");
            windows::with(&handle, |w| w.unregister(slot));
            windows::changed(&handle);
        }
    });
    if let Err(e) = result {
        tracing::warn!(error = %e, "failed to schedule creating the second window");
    }
}

/// The time limit of [`create_deferred_second`].
fn spawn_deferred_second_fallback(app_handle: &AppHandle) {
    let app = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SECOND_WINDOW_WAIT).await;
        create_deferred_second(&app);
    });
}

/// `Window > Open Develop in New Window` / `Open Review in New Window` (docs/design.md §89):
/// opens the other mode in the free slot while one window is open. The window that was open is
/// fixed to the mode it shows from then on (the pages hear `serpiff:windows-changed`). Main
/// thread (a menu event).
#[cfg(target_os = "macos")]
pub(crate) fn open_additional_window(app_handle: &AppHandle, from: Option<Slot>) {
    if windows::with(app_handle, |w| w.open_count() != 1).unwrap_or(true) {
        return;
    }
    // The one window may be hidden (closed on macOS): bring it back before its neighbour opens.
    reveal_windows_now(app_handle);
    let Some((slot, mode)) = windows::with(app_handle, |w| {
        if w.open_count() != 1 {
            return None;
        }
        let slot = w.free_slot()?;
        // The window the button was pressed in, else the focused one (the menu).
        let from = from
            .filter(|s| w.open_slots().contains(s))
            .or_else(|| w.target())?;
        let mode = w.mode_of(from).other();
        w.register(slot, Some(mode), false);
        w.mark_fresh(slot);
        Some((slot, mode))
    })
    .flatten() else {
        return;
    };
    if let Err(e) = create_window(app_handle, slot, Some(mode), None, None) {
        tracing::error!(error = %e, label = slot.label(), "failed to open a new window");
        windows::with(app_handle, |w| w.unregister(slot));
    }
    windows::changed(app_handle);
}

/// Builds the window of `slot` (`main` or `second`) with every setting the windows share
/// (docs/design.md §17 「ウィンドウ状態」, §89): hidden until its page has loaded, the
/// navigation limits, the restored geometry. `mode` goes into the URL as `?mode=`. The slot is
/// registered in [`windows::WindowsState`] before this is called. `restore_script` (the saved
/// localStorage, §64) goes only into the first window built at startup, and `startup_prefs_script`
/// (`Some`: the display preferences' script from the startup read) too; `None` reads them now.
fn create_window(
    app_handle: &AppHandle,
    slot: Slot,
    mode: Option<WindowMode>,
    restore_script: Option<String>,
    startup_prefs_script: Option<Option<String>>,
) -> tauri::Result<WebviewWindow> {
    let env = app_handle.state::<windows::WindowEnv>();
    let addr = env.addr;
    // The window of this slot now: a delayed show of an older one must not take its place.
    let generation = windows::with(app_handle, |w| w.generation(slot)).unwrap_or(0);
    let storybook_addr = env.storybook_addr;
    // Only a request to this server's own origin (`http://127.0.0.1:<port>`
    // — `addr` itself) may navigate the window in place; anything else (a
    // GitHub link, an external URL a future feature might render) opens in
    // the system browser instead and is refused here — see
    // docs/design.md §17 「外部リンク」. Compared field-by-field
    // (scheme/host/port), not a string prefix match, so e.g.
    // `http://127.0.0.1.evil.example/` can't be mistaken for this origin.
    //
    // #161 stage 2 (docs/design.md §21 "実装（段階 2）"): confirmed against
    // the actual wry 0.57.0 / tauri-runtime-wry 2.12.1 source that
    // `on_navigation` (this closure) DOES fire for a subframe's own
    // navigation on macOS (WKWebView's `decidePolicyForNavigationAction`,
    // which wry never filters by `WKNavigationAction.targetFrame`/
    // `isMainFrame` — `wry-0.57.0/src/wkwebview/navigation.rs`'s
    // `navigation_policy`) and on Linux (webkitgtk's `decide-policy` for
    // `PolicyDecisionType::NavigationAction`, likewise unfiltered by frame —
    // `wry-0.57.0/src/webkitgtk/mod.rs`'s `connect_decide_policy`), but NOT
    // on Windows (wry only wires WebView2's main-frame-only
    // `add_NavigationStarting`, never the separate iframe-only
    // `add_FrameNavigationStarting` — `wry-0.57.0/src/webview2/mod.rs`).
    // Without allowing the storybook build listener's own origin here, the
    // Storybook iframes (`docs/design.md §21 "web"`) would fail to load on
    // macOS/Linux AND additionally pop the system browser on every attempt
    // (the same "not my origin" branch below fires for a cancelled subframe
    // navigation too — wry/tauri's `on_navigation` gives no way to tell a
    // subframe's own navigation apart from a top-level one, only the URL).
    //
    // That last point is exactly why this checks the storybook origin's
    // path too, not just scheme/host/port: this app's own "Open in browser"
    // link (`docs/design.md §21 "web"`) points at that SAME origin's
    // `index.html`, via the ordinary `openExternal`/`location.assign`
    // convention above — if the bare origin were allowed here, that would
    // ALSO be let through as an in-window top-level navigation (nothing
    // here can tell "the iframe's own load" and "our own top-level
    // `location.assign`" apart), replacing the whole window with the PR's
    // static Storybook build. Restricting the allow-list to the one path
    // the iframes themselves ever load (`/iframe.html`, `<url>iframe.html?
    // id=…&viewMode=story` — never used by "Open in browser", which always
    // targets `index.html`) keeps that impossible while still letting the
    // iframes render in place. A sandboxed iframe with no
    // `allow-top-navigation` (docs/design.md §21) can't itself trigger a
    // top-level navigation at all regardless — the browser refuses that
    // before any navigation delegate is even invoked — so the only way this
    // origin's `iframe.html` path can ever reach a TOP-level navigation is
    // this app's own code, which never assigns it there.
    let initial_title = windows::slot_title(app_handle, slot);
    let mut builder = WebviewWindowBuilder::new(
        app_handle,
        slot.label(),
        WebviewUrl::External(windows::window_url(&env.base_url, mode)),
    )
    .title(initial_title)
    .inner_size(1280.0, 800.0)
    // The header bar fits at this width at 100%, whatever is open under it (docs/design.md
    // §7「ヘッダーバーの幅」; zoomed widths: §57).
    // Web's minimum diff column for docking the sidebar (`lib/sidebarLayout.ts`, §13) is a
    // separate number.
    .min_inner_size(800.0, 500.0)
    // Created hidden and shown from `on_page_load` below: otherwise
    // Windows paints a blank white window the moment it exists (before
    // WebView2 has drawn anything), and `tauri-plugin-window-state`
    // then moves it to last time's position — two white flashes at
    // every launch (2026-09-22, from the real release build). The
    // plugin's own `VISIBLE` flag is off for the same reason (see
    // `main`).
    .visible(false)
    // Files dragged in from Finder must reach the page as an HTML5 `drop` (the Claude chat's
    // attachments, docs/design.md §63). With Tauri's native drag-drop handler on, it returns
    // true and WKWebView's own `performDragOperation` is never called, so the page gets no
    // `drop`. Off, wry calls super and the page receives the `File`s as a browser does
    // (wry 0.57 `wkwebview/drag_drop.rs`, tauri-runtime-wry 2.12.1). Nothing here uses the
    // native `DragDrop` event.
    .disable_drag_drop_handler()
    // Keep the page alive while the window is hidden: WebKit throttles a hidden view's
    // timers and may discard the page after about five minutes, losing drafts and stopping
    // the Dock badge's polling (docs/design.md §17 「隠れている間もページを生かす」).
    // Harmless on Windows / Linux, where a closed window ends the app, so not cfg'd.
    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
    .on_page_load(move |window, payload| {
        // `Finished` fires for every top-level navigation, not just the
        // first — only the first one (window still hidden) may show
        // and focus, or a later reload would yank focus from whatever
        // the user switched to.
        // [`first_show`] decides below (on the main thread) whether it is
        // still the first; a login launch never shows from here until a
        // reveal has asked for it (see `reveal_window_now`). The state is
        // per window (docs/design.md §89).
        if payload.event() == tauri::webview::PageLoadEvent::Started {
            // The page that is loading is not listening to the app's events until it asks for its role again.
            if let Some(slot) = Slot::from_label(window.label()) {
                windows::with(window.app_handle(), |w| w.page_started(slot));
            }
            return;
        }
        if payload.event() != tauri::webview::PageLoadEvent::Finished {
            return;
        }
        let Some(slot) = Slot::from_label(window.label()) else {
            return;
        };
        // The loaded flag is set before the login hold is read, under the one lock a
        // reveal also takes, so one of the two sees the other.
        let shows = windows::with(window.app_handle(), |w| w.page_loaded(slot, generation))
            .unwrap_or(false);
        // The first window's page is loaded, and with it its restored localStorage (§64): the second one can start.
        if slot == Slot::Main {
            create_deferred_second(window.app_handle());
        }
        if shows {
            // Geometry was restored right after `build()` (see below),
            // before the page loaded, so it rendered at its final size
            // and `show()` puts a finished page on screen. Maximized /
            // fullscreen come after `show()`: `maximize()` on a hidden
            // window is a `SW_MAXIMIZE` that displays it for an
            // instant, and any resize *after* rendering leaves WebView2
            // a blank frame to repaint — both flashed on the real
            // release build (2026-09-22). Maximizing a visible,
            // already-drawn window is the ordinary maximize.
            //
            // `Finished` (WebView2's `NavigationCompleted`) can arrive a
            // frame or two before the page has actually been painted,
            // and showing in that gap still flashed the background now
            // and then — so the show is deferred by `FIRST_PAINT_GRACE`
            // (on the main thread, for the plugin's lock — see the
            // restore below). The themed background colour set after
            // `build()` covers whatever is left of that gap.
            let window = window.clone();
            let app_handle = window.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(FIRST_PAINT_GRACE).await;
                let _ = app_handle.run_on_main_thread(move || {
                    first_show(&window, generation, true);
                });
            });
        }
    })
    .on_navigation(move |navigate_url| {
        if is_own_origin(navigate_url, addr)
            || is_storybook_iframe_url(navigate_url, storybook_addr.port())
        {
            return true;
        }
        // Review "m6" (2): only ever escape to the system browser for an
        // http(s) URL. wry's `on_navigation` fires for a subframe's own
        // navigation on macOS/Linux (this function's own doc above) —
        // completely unprompted by any click, e.g. a story embedding a
        // `<script>` that redirects its own iframe, or a nested iframe
        // inside it. A custom scheme (a story linking `mailto:`,
        // `vscode://`, or anything else an OS handler is registered
        // for) reaching `tauri_plugin_opener::open_url` would launch
        // that external handler — possible from content nobody asked to
        // open, only content that happened to render. Every OTHER
        // scheme is simply refused in-window with no side effect at
        // all: not opened, not logged as a failure (there was no
        // attempt), just `false`.
        if navigate_url.scheme() == "http" || navigate_url.scheme() == "https" {
            let target = navigate_url.to_string();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = tauri_plugin_opener::open_url(&target, None::<&str>) {
                    tracing::warn!(error = %e, url = %target, "failed to open external link");
                }
            });
        }
        false
    });
    // Main frame only, before the page's scripts: tauri-2.12.1 `webview/mod.rs`
    // `initialization_script` sets `for_main_frame_only: true` (the doc comment in
    // `webview_window.rs` saying "all frames" is wrong; `initialization_script_for_all_frames`
    // is the other one), and wry-0.57.0 `wkwebview/mod.rs` turns that into a `WKUserScript` with
    // `AtDocumentStart` and `forMainFrameOnly`.
    if let Some(script) = restore_script {
        builder = builder.initialization_script(script);
    }
    // The display preferences, into every window (the second one too; docs/design.md §102
    // 「読み方」). The first window gets what the startup read found (`Some`), so the two never
    // disagree; the others read now. A failed read adds nothing and is logged; it does not mark
    // the launch (only the startup read does).
    let prefs_script = startup_prefs_script.unwrap_or_else(|| {
        let control = app_handle.try_state::<Arc<serpiff_server::AppPrefsControl>>()?;
        // The startup read failed: no window of this launch gets a value, so they all use localStorage (§102 「保存」).
        if control.writes_refused() {
            return None;
        }
        let saved = control.get().map_err(|e| {
            tracing::warn!(error = %e, "failed to read the app prefs for a new window");
        });
        serpiff_core::app_prefs::prefs_script(saved.as_ref().map(|s| s.as_deref()).map_err(|_| ()))
    });
    if let Some(script) = prefs_script {
        builder = builder.initialization_script(script);
    }
    let window = builder.build()?;
    // Hide a closed full-screen window only after the exit has finished (§17).
    #[cfg(target_os = "macos")]
    {
        let window = window.clone();
        if let Err(e) = app_handle.run_on_main_thread(move || {
            fullscreen_close::observe_exit(&window);
        }) {
            tracing::warn!(error = %e, "failed to schedule observing full screen exit");
        }
    }
    // The zoom in force (read at the top of `on_listening`; docs/design.md §57 「保存」)
    // goes onto the new window right away, before it is shown, so no 100% screen should
    // flash up. Tauri's builder has no initial zoom (only `zoom_hotkeys_enabled`, which
    // stays off), so this is `set_zoom`: it is sent to the main thread after `build()`
    // has started the load, so it lands while the page is still loading, and `show()`
    // comes later (on the first finished load). On the main thread, reading the zoom
    // there, so a change made with ⌘= in the meantime is not overwritten by an older
    // value.
    {
        let window = window.clone();
        let handle = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            zoom::apply(&window, zoom::current(&handle));
        });
    }
    // Size/position now, while hidden and before the page loads,
    // so WebView2 lays the page out at its final size and the
    // eventual `show()` needs no repaint (a resize after rendering
    // shows a blank frame). Maximized/fullscreen wait for
    // `on_page_load` above. The plugin remembers each label's state separately, so the two
    // windows come back where they were (docs/design.md §89).
    //
    // On the main thread, not here (this runs on a tokio worker,
    // inside `serve_with`'s `on_listening`, or in a menu event): `restore_state` holds
    // the plugin's cache lock while it queries monitors, which
    // from another thread means waiting on the main thread — and
    // the main thread may at that very moment be in the plugin's
    // own window-ready hook, waiting on that same lock. That
    // deadlocked the app before its first log line (2026-09-22).
    {
        let window = window.clone();
        let _ = app_handle.run_on_main_thread(move || {
            use tauri_plugin_window_state::{StateFlags, WindowExt};
            let _ = window
                .restore_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::DECORATIONS);
            // The colour WebView2 paints before (and between) the
            // page's own frames — white by default, which is what
            // showed through as a flash on the dark theme. Matched
            // to `web/src/index.css`'s `--bg` for the OS theme, so
            // any frame the page hasn't painted yet is the page's
            // own background instead.
            let dark = window
                .theme()
                .map(|t| t == tauri::Theme::Dark)
                .unwrap_or(false);
            let bg = if dark {
                tauri::window::Color(0x0d, 0x11, 0x17, 0xff)
            } else {
                tauri::window::Color(0xff, 0xff, 0xff, 0xff)
            };
            let _ = window.set_background_color(Some(bg));
        });
    }
    // Safety net for the hidden-until-loaded window above: if the
    // page never reports `Finished` (a WebView2 failure this code
    // can't see), show it anyway after a moment rather than leave
    // an invisible process that single-instance would then keep
    // "focusing" (see this file's top doc).
    let fallback_app_handle = app_handle.clone();
    let fallback_window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHOW_FALLBACK).await;
        // Stored under the lock a reveal also takes, which decides: not for a login launch
        // (it stays hidden until revealed), and not once anything has shown the window.
        let shows = windows::with(&fallback_app_handle, |w| {
            w.fallback_passed(slot, generation)
        })
        .unwrap_or(false);
        if shows {
            // Main thread, for the same lock reason as above.
            let _ = fallback_app_handle.run_on_main_thread(move || {
                if first_show(&fallback_window, generation, true) {
                    tracing::warn!("page load never finished; showed the window anyway");
                }
            });
        }
    });
    Ok(window)
}

/// The first-show procedure (docs/design.md §17 「ウィンドウ状態」): `show()`, then the maximized /
/// fullscreen restore, then focus (`focus`; a reveal of several windows focuses one). Runs at most once per window (see
/// [`windows::Windows::claim_first_show`], for the window of `generation`); returns whether this call did it. Main thread only
/// (the plugin's lock, see `create_window`).
fn first_show(window: &WebviewWindow, generation: u64, focus: bool) -> bool {
    use tauri_plugin_window_state::{StateFlags, WindowExt};
    let Some(slot) = Slot::from_label(window.label()) else {
        return false;
    };
    if !windows::with(window.app_handle(), |w| {
        w.claim_first_show(slot, generation)
    })
    .unwrap_or(false)
    {
        return false;
    }
    let _ = window.show();
    let _ = window.restore_state(StateFlags::MAXIMIZED | StateFlags::FULLSCREEN);
    if focus {
        let _ = window.set_focus();
    }
    true
}

/// Brings the windows to the front, from any thread (schedules [`reveal_windows_now`]). The one
/// way anything but a page's own load shows a window (docs/design.md §17 「常駐とログイン時の
/// 起動」): a second launch, an open request, a Dock click.
fn reveal_windows(app: &AppHandle) {
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || {
        reveal_windows_now(&handle);
    }) {
        tracing::warn!(error = %e, "failed to schedule showing the windows");
    }
}

/// [`reveal_windows`] on the main thread: every open window is shown (a hidden one comes back),
/// and the one that has the focus, or had it last, ends up in front (docs/design.md §89 「閉じる・
/// 出す・終了」).
fn reveal_windows_now(app: &AppHandle) {
    let target = windows::target_slot(app);
    for slot in windows::open_slots(app) {
        if Some(slot) != target {
            reveal_window_now(app, slot, false);
        }
    }
    if let Some(slot) = target {
        reveal_window_now(app, slot, true);
    }
}

/// Brings one window to the front (`focus`: also gives it the focus; the others of a reveal of
/// all windows only come back). Never shown yet: the first-show procedure, but only once the page
/// has loaded (a window shown before that paints blank, #67). If it has not, the reveal turns a
/// login launch into a normal one and leaves the show to the page's `Finished` (+
/// [`FIRST_PAINT_GRACE`]) or the [`SHOW_FALLBACK`] net — unless that net has already passed (a
/// login launch skipped it), when the reveal shows the window itself (the decision is
/// [`windows::Windows::reveal`]). Otherwise: unhide the app (macOS, for ⌘H), show, unminimize,
/// focus. Does nothing before the window exists (before the server listens). Main thread.
fn reveal_window_now(app: &AppHandle, slot: Slot, focus: bool) {
    let Some(window) = windows::window_of(app, slot) else {
        // Not made yet (the second window of a start with two waits for the first one's page): the reveal still lets go of
        // a login launch's hold, so that the window shows once it is made.
        windows::with(app, |w| w.reveal(slot));
        return;
    };
    let generation = windows::with(app, |w| w.generation(slot)).unwrap_or(0);
    match windows::with(app, |w| w.reveal(slot)).unwrap_or(Reveal::Nothing) {
        Reveal::Nothing => {}
        Reveal::FirstShow => {
            first_show(&window, generation, focus);
        }
        Reveal::Show => {
            // A hide still waiting for the exit from full screen is cancelled (docs/design.md §17).
            #[cfg(target_os = "macos")]
            fullscreen_close::cancel_pending_hide(window.label());
            #[cfg(target_os = "macos")]
            let _ = app.show();
            let _ = window.show();
            let _ = window.unminimize();
            if focus {
                let _ = window.set_focus();
            }
        }
    }
}

/// The Windows update's stop (docs/design.md §109): `Update::install` ends the process right after it starts the installer, so
/// the server (and with it the chats' and terminals' processes) has to be stopped and awaited before it. The `quit` marks
/// are not written (the caller wrote the `update` ones) and the terminals' shells are not kept (§99 is macOS only).
/// Blocking: not for the main thread.
pub(crate) fn stop_server_for_update(app_handle: &AppHandle) {
    QUIT_MARK_DONE.store(true, std::sync::atomic::Ordering::SeqCst);
    cancel_server(app_handle);
    wait_for_server_exit(app_handle);
}

/// The last window is going away: stops the server. The license and agreement windows must not
/// keep the process alive.
fn stop_with_window(app_handle: &AppHandle) {
    // Before the server stops: the marks tell which conversations are answering by their processes (docs/design.md
    // §67 "Quit のあとの再開"). On macOS the window's closing hides it and `ExitRequested` does this; where closing the
    // last window ends the app (Windows) this is the first thing that runs, and `ExitRequested` would be too late.
    mark_chats_for_quit(app_handle);
    cancel_server(app_handle);
    licenses_window::destroy(app_handle);
}

/// Whether `url` is exactly this server's own origin
/// (`http://127.0.0.1:<addr's port>`) — see `on_listening`'s own doc on
/// `on_navigation` for the full "外部リンク" contract this is one half of
/// (docs/design.md §17). Compared field-by-field (scheme/host/port), not a
/// string prefix match, so e.g. `http://127.0.0.1.evil.example/` can't be
/// mistaken for this origin.
fn is_own_origin(url: &tauri::Url, addr: SocketAddr) -> bool {
    url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == Some(addr.port())
}

/// Whether `url` is the Storybook build output listener's own
/// `iframe.html` (docs/design.md §21 "web"/"別オリジン", review "s2" —
/// split out of `on_listening`'s `on_navigation` closure specifically so
/// this is unit-testable on its own, without building a whole window).
/// `storybook_port` is that listener's own bound port
/// (`on_listening`'s `storybook_addr.port()`); see `on_listening`'s own doc
/// for why only this ONE path — not the whole origin — is ever allowed.
///
/// `url.path()` is the `url` crate's own percent-encoded, dot-segment-
/// normalized path (RFC 3986/WHATWG URL "special scheme" normalization runs
/// during `Url::parse` itself, before this function ever sees the result):
/// a literal `..` segment is collapsed away, so `/build_id/../iframe.html`
/// arrives here already as `/iframe.html` — still, correctly, allowed (it's
/// still just the iframe's own file, nothing was gained by the detour). A
/// PERCENT-ENCODED `%2e%2e` collapses the exact same way (review "b5",
/// correcting an earlier claim here that it wouldn't): the `url` crate
/// percent-decodes `%2e` to `.` as part of parsing the path into segments,
/// BEFORE running the WHATWG dot-segment removal algorithm over those
/// segments — verified directly against this workspace's own `url` 2.5.8
/// (`"http://127.0.0.1:5555/build/%2e%2e/iframe.html".parse::<tauri::Url>()`
/// yields `path() == "/iframe.html"`, identical to the literal-`..` case).
/// So there is no bypass via encoding either way — this function only ever
/// decides whether to ALLOW an in-window navigation regardless, never
/// grants filesystem access itself (`storybook_listener::safe_join` is the
/// actual, independent traversal guard on the file-serving side,
/// docs/design.md §21 "別オリジン").
///
/// The query string is deliberately never inspected: `?id=...&viewMode=
/// story` is where a story id lives (never validated against a fixed
/// shape), so a URL like `.../index.html?next=/iframe.html` must NOT match
/// — and doesn't, since `url.path()` for that URL is `/index.html`, not
/// `/iframe.html`. Case-sensitive (no `.to_lowercase()`): the real build
/// output is always exactly lowercase `iframe.html` (Storybook's own fixed
/// filename). On APFS (case-insensitive by default) a differently-cased
/// path does read the same file (#702), but the build never links to it
/// that way — safer to reject it here than to loosen the check to match
/// something the build never produces. A trailing slash (`/iframe.html/`, as if it were a
/// directory) also correctly fails `ends_with("/iframe.html")`.
fn is_storybook_iframe_url(url: &tauri::Url, storybook_port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(storybook_port)
        && url.path().ends_with("/iframe.html")
}

/// Shows a blocking native error dialog (title "serpiff") naming
/// `<dirs.state>/app.log` for the rest of the story, then leaves it to the
/// caller to `AppHandle::exit` — see this file's top doc for why every
/// fatal startup/server path goes through this instead of a log line alone.
/// `message` is the dictionary entry for the failure (with an `{error}` slot),
/// `error` the error's own text, which stays untranslated. The language is the
/// dialogs' (docs/design.md §44): the OS's before the server has reported one.
pub(crate) fn show_fatal_error_dialog(
    app_handle: &AppHandle,
    log_path: &Path,
    message: Message,
    error: &str,
) {
    let lang = ui_lang::current(app_handle);
    app_handle
        .dialog()
        .message(fatal_text(lang, message, error, log_path))
        .title("serpiff")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .blocking_show();
}

/// The fatal dialog's body: the failure, a blank line, then where the log is.
fn fatal_text(lang: Lang, message: Message, error: &str, log_path: &Path) -> String {
    let path = log_path.display().to_string();
    format!(
        "{}\n\n{}",
        message.format(lang, &[("error", error)]),
        Message::DialogFatalSeeLog.format(lang, &[("path", &path)])
    )
}

/// Set once the `quit` marks are written, or when the exit is the update's restart (which writes
/// none): whichever of `ExitRequested` and `Exit` comes first decides, and the other does nothing.
static QUIT_MARK_DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Writes the `quit` marks of the chats that are answering, waiting for a permission answer or
/// running background tasks, once per process (`ExitRequested` and `Exit` can both come; the
/// second time the processes are being stopped). Waits at most [`QUIT_MARK_TIMEOUT`] so that a
/// stuck database does not hold the exit.
fn mark_chats_for_quit(app_handle: &AppHandle) {
    if QUIT_MARK_DONE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let marked = tauri::async_runtime::block_on(async {
        tokio::time::timeout(
            QUIT_MARK_TIMEOUT,
            updater::mark_chats(app_handle, serpiff_core::store::ChatResumeKind::Quit),
        )
        .await
    });
    if marked.is_err() {
        tracing::warn!("timed out marking the conversations to offer at the next start");
    }
}

/// How long a Quit waits for [`mark_chats_for_quit`].
const QUIT_MARK_TIMEOUT: Duration = Duration::from_secs(2);

/// Cancels the server's shutdown token, if it's been stashed yet
/// ([`on_listening`] hasn't necessarily run before the very first exit
/// event in principle). [`CancellationToken::cancel`] is idempotent, so
/// this is safe to call from more than one exit path (see `main`'s own
/// doc).
fn cancel_server(app_handle: &AppHandle) {
    if let Some(token) = app_handle
        .state::<ServerShutdown>()
        .0
        .lock()
        .unwrap()
        .as_ref()
    {
        token.cancel();
    }
}

/// Blocks (with a timeout — see [`EXIT_TIMEOUT`]'s doc) until `serve_with`'s
/// task actually returns, so the process never exits mid-teardown. A no-op
/// if already taken (called more than once) or never set (a fatal setup
/// error returned before ever spawning it).
fn wait_for_server_exit(app_handle: &AppHandle) {
    let handle = app_handle.state::<ServerTask>().0.lock().unwrap().take();
    let Some(handle) = handle else {
        return;
    };

    let result =
        tauri::async_runtime::block_on(async { tokio::time::timeout(EXIT_TIMEOUT, handle).await });
    match result {
        Ok(Ok(Ok(()))) => {}
        // Already logged (and dialoged) by the task itself, in `setup`'s
        // spawn — this is just the ordinary "await the handle" bookkeeping
        // seeing the same outcome again.
        Ok(Ok(Err(_))) => {}
        Ok(Err(join_err)) => tracing::warn!(error = %join_err, "server task panicked"),
        Err(_) => tracing::warn!(
            timeout_secs = EXIT_TIMEOUT.as_secs(),
            "timed out waiting for the server to shut down; exiting anyway"
        ),
    }
}

/// A 32-byte random token, lowercase hex — see docs/design.md §17 「起動
/// トークン」. `getrandom` rather than `rand`: `getrandom` 0.4 is already
/// compiled as part of this workspace's build graph regardless (`cc`/
/// `jobserver`, pulled in by both `tauri-build`'s Windows resource step and
/// `aws-lc-sys`'s build script — see `cargo tree -i getrandom@0.4.3 -p
/// serpiff-app`), so this doesn't add a new crate to the dependency tree,
/// and it's a much smaller, more direct API for "fill this buffer with OS
/// randomness" than pulling in all of `rand` for one call.
fn generate_token() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// `tracing_subscriber` writing to stderr AND `<dirs.state>/app.log`
/// (created if missing). If the log file can't be opened (permissions, a
/// read-only filesystem, …), falls back to stderr alone — never worth
/// failing startup over. Honors `RUST_LOG`, defaulting to `info`, same as
/// the CLI (`src/main.rs`'s `init_tracing`). Returns the log path either
/// way (even on the fallback path) — `setup`'s error dialogs name it
/// regardless of whether logging actually reached it, since it's still the
/// path a user/support request would look at.
fn init_logging(dirs: &Dirs) -> PathBuf {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let log_path = dirs.state.join("app.log");

    let opened = fs::create_dir_all(&dirs.state)
        .and_then(|()| File::options().create(true).append(true).open(&log_path));

    match opened {
        Ok(file) => {
            // `Arc<File>` (not a bare `File`): `MakeWriter` needs to hand
            // out a writer per log line, and `&File`'s `Write` impl is
            // shared-safe (positioned OS writes) — no `tracing-appender`
            // dependency needed for a plain, unrotated file (see
            // docs/design.md §17 「ログ」).
            let writer = std::io::stderr.and(Arc::new(file));
            tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_writer(writer)
                .init();
        }
        Err(e) => {
            tracing_subscriber::fmt().with_env_filter(filter).init();
            tracing::warn!(error = %e, path = %log_path.display(), "failed to open app.log; logging to stderr only");
        }
    }

    log_path
}

#[cfg(test)]
mod links_for_launch_tests {
    use super::links_for_launch;

    const LINK: &str = "serpiff://open?session=3";

    #[test]
    fn an_ordinary_launch_opens_its_link() {
        assert_eq!(links_for_launch(["serpiff.exe", LINK], &[]), [LINK]);
    }

    #[test]
    fn the_launch_an_update_made_drops_the_link_it_repeats() {
        let repeated = [LINK.to_owned()];
        assert!(links_for_launch(["serpiff.exe", LINK], &repeated).is_empty());
        assert!(links_for_launch(["serpiff.exe"], &repeated).is_empty());
    }

    #[test]
    fn a_link_the_update_did_not_repeat_is_opened() {
        let repeated = [LINK.to_owned()];
        let other = "serpiff://open?session=4";
        assert_eq!(links_for_launch(["serpiff.exe", other], &repeated), [other]);
    }
}

#[cfg(test)]
mod links_in_args_tests {
    use super::links_in_args;
    use std::ffi::OsString;

    const LINK: &str = "serpiff://open?session=3";

    #[test]
    fn a_link_after_the_executable_is_taken() {
        assert_eq!(links_in_args(["serpiff.exe", LINK]), [LINK]);
    }

    #[test]
    fn the_executable_is_never_a_link() {
        assert!(links_in_args([LINK]).is_empty());
    }

    #[test]
    fn no_arguments_and_other_arguments_give_none() {
        assert!(links_in_args(["serpiff.exe"]).is_empty());
        assert!(
            links_in_args(["serpiff.exe", "--flag", "C:\\x\\y", "https://example.com/"]).is_empty()
        );
        assert!(
            links_in_args(["serpiff.exe", "serpiff:", "serpiff:/x", "xserpiff://a"]).is_empty()
        );
    }

    #[test]
    fn the_scheme_is_matched_without_regard_to_case_and_the_link_is_kept_as_it_is() {
        assert_eq!(
            links_in_args(["serpiff.exe", "SERPIFF://Open?Session=3"]),
            ["SERPIFF://Open?Session=3"]
        );
    }

    #[test]
    fn every_link_is_taken_and_the_rest_ignored() {
        assert_eq!(
            links_in_args(["serpiff.exe", "--x", LINK, "serpiff://open?session=4"]),
            [LINK, "serpiff://open?session=4"]
        );
    }

    #[test]
    fn an_argument_that_is_not_utf8_or_is_short_does_not_stop_the_scan() {
        // A multi-byte character at the prefix's length must not panic a byte slice.
        assert!(links_in_args(["serpiff.exe", "日本語日本語日本語", "s"]).is_empty());
        let args: Vec<OsString> = vec!["serpiff.exe".into(), LINK.into()];
        assert_eq!(links_in_args(args), [LINK]);
    }
}

#[cfg(test)]
mod keep_terminals_tests {
    use super::keeps_terminals;

    #[test]
    fn only_the_restart_exit_keeps_the_shells() {
        assert!(keeps_terminals(Some(tauri::RESTART_EXIT_CODE)));
        assert!(!keeps_terminals(None));
        assert!(!keeps_terminals(Some(0)));
        assert!(!keeps_terminals(Some(1)));
    }
}

#[cfg(test)]
mod navigation_tests {
    use super::*;

    fn addr(port: u16) -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], port))
    }

    fn url(s: &str) -> tauri::Url {
        s.parse().expect("valid url")
    }

    // -- is_own_origin ----------------------------------------------------

    #[test]
    fn is_own_origin_matches_the_exact_origin() {
        assert!(is_own_origin(
            &url("http://127.0.0.1:1234/anything"),
            addr(1234)
        ));
    }

    #[test]
    fn is_own_origin_rejects_a_different_port() {
        assert!(!is_own_origin(&url("http://127.0.0.1:1234/"), addr(9999)));
    }

    #[test]
    fn is_own_origin_rejects_a_lookalike_host() {
        assert!(!is_own_origin(
            &url("http://127.0.0.1.evil.example:1234/"),
            addr(1234)
        ));
    }

    #[test]
    fn is_own_origin_rejects_https() {
        assert!(!is_own_origin(&url("https://127.0.0.1:1234/"), addr(1234)));
    }

    // -- is_storybook_iframe_url (review "s2") -----------------------------

    #[test]
    fn is_storybook_iframe_url_matches_a_ready_builds_iframe() {
        assert!(is_storybook_iframe_url(
            &url(
                "http://127.0.0.1:5555/deadbeefcafef00d/iframe.html?id=button--primary&viewMode=story"
            ),
            5555,
        ));
    }

    #[test]
    fn is_storybook_iframe_url_rejects_index_html() {
        assert!(!is_storybook_iframe_url(
            &url("http://127.0.0.1:5555/deadbeefcafef00d/index.html?path=/story/button--primary"),
            5555,
        ));
    }

    #[test]
    fn is_storybook_iframe_url_rejects_a_different_port() {
        assert!(!is_storybook_iframe_url(
            &url("http://127.0.0.1:5555/deadbeefcafef00d/iframe.html"),
            9999,
        ));
    }

    #[test]
    fn is_storybook_iframe_url_rejects_https() {
        assert!(!is_storybook_iframe_url(
            &url("https://127.0.0.1:5555/x/iframe.html"),
            5555
        ));
    }

    #[test]
    fn is_storybook_iframe_url_rejects_a_lookalike_host() {
        assert!(!is_storybook_iframe_url(
            &url("http://127.0.0.1.evil.example:5555/x/iframe.html"),
            5555,
        ));
    }

    #[test]
    fn is_storybook_iframe_url_collapses_a_literal_dotdot_segment_and_still_matches() {
        // The `url` crate normalizes `.`/`..` path segments during parsing
        // itself — this ends up identical to the plain case, not a bypass:
        // it's still just `iframe.html` in the end.
        let parsed = url("http://127.0.0.1:5555/build/../iframe.html");
        assert_eq!(parsed.path(), "/iframe.html");
        assert!(is_storybook_iframe_url(&parsed, 5555));
    }

    #[test]
    fn is_storybook_iframe_url_collapses_a_percent_encoded_dotdot_segment_too() {
        // Review "b5": corrects an earlier, wrong claim that `%2e%2e` isn't
        // collapsed. The `url` crate percent-decodes `%2e` to `.` while
        // splitting the path into segments, BEFORE running the WHATWG
        // dot-segment removal over those segments — so this ends up
        // identical to the literal `..` case above, not a distinct one.
        let parsed = url("http://127.0.0.1:5555/build/%2e%2e/iframe.html");
        assert_eq!(parsed.path(), "/iframe.html");
        assert!(is_storybook_iframe_url(&parsed, 5555));
    }

    #[test]
    fn is_storybook_iframe_url_ignores_iframe_html_appearing_only_in_the_query() {
        assert!(!is_storybook_iframe_url(
            &url("http://127.0.0.1:5555/build/index.html?next=/iframe.html"),
            5555,
        ));
    }

    #[test]
    fn is_storybook_iframe_url_is_case_sensitive() {
        assert!(!is_storybook_iframe_url(
            &url("http://127.0.0.1:5555/build/IFRAME.HTML"),
            5555
        ));
        assert!(!is_storybook_iframe_url(
            &url("http://127.0.0.1:5555/build/Iframe.Html"),
            5555
        ));
    }

    #[test]
    fn is_storybook_iframe_url_rejects_a_trailing_slash_directory_lookalike() {
        assert!(!is_storybook_iframe_url(
            &url("http://127.0.0.1:5555/build/iframe.html/"),
            5555
        ));
    }

    #[test]
    fn is_storybook_iframe_url_matches_at_the_origin_root_with_no_build_id() {
        assert!(is_storybook_iframe_url(
            &url("http://127.0.0.1:5555/iframe.html"),
            5555
        ));
    }
}

#[cfg(test)]
mod login_launch_tests {
    use super::*;

    // -- is_login_launch --------------------------------------------------

    #[test]
    fn is_login_launch_only_for_one() {
        use std::ffi::OsStr;
        assert!(is_login_launch(Some(OsStr::new("1"))));
        assert!(!is_login_launch(Some(OsStr::new("0"))));
        assert!(!is_login_launch(Some(OsStr::new("true"))));
        assert!(!is_login_launch(Some(OsStr::new(""))));
        assert!(!is_login_launch(None));
    }
}

#[cfg(test)]
mod dev_home_tests {
    use super::*;
    use std::ffi::OsStr;

    const DEV: &str = "com.serpiff.dev";

    /// What the dev build's directory is under a Unix home, whatever the OS the test runs on.
    fn unix_dir(home: &str) -> Option<PathBuf> {
        Some(Path::new(home).join(".local/share/serpiff-dev"))
    }

    #[test]
    fn dev_without_serpiff_home_gets_the_dev_dir() {
        let got = dev_serpiff_home(DEV, None, Some(OsStr::new("/Users/x")), false);
        assert_eq!(got, unix_dir("/Users/x"));
    }

    #[test]
    fn dev_on_windows_gets_a_dir_under_local_app_data() {
        let local = "C:\\Users\\x\\AppData\\Local";
        let got = dev_serpiff_home(DEV, None, Some(OsStr::new(local)), true);
        assert_eq!(got, Some(Path::new(local).join("serpiff-dev")));
    }

    /// The real thing, on the OS that has it: `%LOCALAPPDATA%\serpiff-dev`, with Windows' own separators.
    #[cfg(windows)]
    #[test]
    fn dev_on_windows_is_spelled_with_backslashes() {
        let got = dev_serpiff_home(
            DEV,
            None,
            Some(OsStr::new("C:\\Users\\x\\AppData\\Local")),
            cfg!(windows),
        );
        assert_eq!(
            got,
            Some(PathBuf::from("C:\\Users\\x\\AppData\\Local\\serpiff-dev"))
        );
        assert_eq!(DEV_HOME_BASE_ENV, "LOCALAPPDATA");
    }

    #[cfg(not(windows))]
    #[test]
    fn dev_off_windows_reads_home() {
        assert_eq!(DEV_HOME_BASE_ENV, "HOME");
    }

    #[test]
    fn dev_with_an_empty_serpiff_home_counts_as_unset() {
        for windows in [false, true] {
            let got = dev_serpiff_home(
                DEV,
                Some(OsStr::new("")),
                Some(OsStr::new("/Users/x")),
                windows,
            );
            assert!(got.is_some(), "windows: {windows}");
        }
    }

    #[test]
    fn dev_with_a_given_serpiff_home_keeps_it() {
        for windows in [false, true] {
            let got = dev_serpiff_home(
                DEV,
                Some(OsStr::new("/tmp/h")),
                Some(OsStr::new("/Users/x")),
                windows,
            );
            assert_eq!(got, None, "windows: {windows}");
        }
    }

    #[test]
    fn the_release_identifier_sets_nothing() {
        for windows in [false, true] {
            assert_eq!(
                dev_serpiff_home("com.serpiff", None, Some(OsStr::new("/Users/x")), windows),
                None
            );
        }
    }

    #[test]
    fn no_base_or_an_empty_one_sets_nothing() {
        for windows in [false, true] {
            assert_eq!(dev_serpiff_home(DEV, None, None, windows), None);
            assert_eq!(
                dev_serpiff_home(DEV, None, Some(OsStr::new("")), windows),
                None
            );
        }
    }
}

#[cfg(test)]
mod fatal_text_tests {
    use super::*;

    #[test]
    fn english_matches_the_original_texts() {
        let log = Path::new("/tmp/state/app.log");
        assert_eq!(
            fatal_text(Lang::En, Message::DialogFatalMigrateFailed, "boom", log),
            "serpiff failed to migrate the data of the previous version:\nboom\n\nSee the log for details:\n/tmp/state/app.log"
        );
        assert_eq!(
            fatal_text(Lang::En, Message::DialogFatalLoadConfigFailed, "boom", log),
            "serpiff failed to load its configuration:\nboom\n\nSee the log for details:\n/tmp/state/app.log"
        );
        assert_eq!(
            fatal_text(Lang::En, Message::DialogFatalTokenFailed, "boom", log),
            "serpiff failed to generate a startup token:\nboom\n\nSee the log for details:\n/tmp/state/app.log"
        );
        assert_eq!(
            fatal_text(Lang::En, Message::DialogFatalOpenWindowFailed, "boom", log),
            "serpiff failed to open its window:\nboom\n\nSee the log for details:\n/tmp/state/app.log"
        );
        assert_eq!(
            fatal_text(Lang::En, Message::DialogFatalServerStopped, "boom", log),
            "serpiff's server stopped unexpectedly:\nboom\n\nSee the log for details:\n/tmp/state/app.log"
        );
        assert_eq!(
            fatal_text(Lang::En, Message::DialogFatalInvalidWindowUrl, "bad", log),
            "serpiff built an invalid window URL: bad\n\nSee the log for details:\n/tmp/state/app.log"
        );
    }

    #[test]
    fn japanese_and_braces_in_the_error() {
        let log = Path::new("/tmp/state/app.log");
        assert_eq!(
            fatal_text(
                Lang::Ja,
                Message::DialogFatalLoadConfigFailed,
                "{path} x",
                log
            ),
            "設定を読み込めませんでした。\n{path} x\n\n詳しくはログを確認してください：\n/tmp/state/app.log"
        );
        assert_eq!(
            fatal_text(Lang::Ja, Message::DialogFatalInvalidWindowUrl, "bad", log),
            "ウィンドウのURLを正しく作れませんでした（bad）\n\n詳しくはログを確認してください：\n/tmp/state/app.log"
        );
    }
}
