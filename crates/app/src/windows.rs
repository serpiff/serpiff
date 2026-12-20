//! The app's windows (docs/design.md §89 「Review と Develop を別々のウィンドウで同時に出す」):
//! two slots, `main` and `second`, and everything the rest of the app needs to know about them.
//!
//! All of the state lives in one [`Windows`] behind one `Mutex` ([`WindowsState`], managed state):
//! which slots are open, the mode each shows (as the page reported it), which slot has the focus
//! and which had it last, the menu items' values the pages sent (kept per slot, put back on the
//! menu when the focus moves), and the first-show flags of each window (§17 「ウィンドウ状態」).
//! Every decision is a plain method or function on that state so it is tested without a window.
//! The lock is never held across a call into Tauri.

use std::sync::Mutex;

use serde::Serialize;
use serpiff_core::app_windows::{self, LABEL_MAIN, LABEL_SECOND, SavedWindow, WindowMode};
use serpiff_i18n::Message;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

/// The event each open window receives when a window opens or closes (or its mode changes). The
/// payload is that window's own [`Role`].
pub const WINDOWS_CHANGED_EVENT: &str = "serpiff:windows-changed";
/// The event the window that `open_in_other_window` targets receives; the payload is what the
/// caller passed, as it is.
pub const OPEN_IN_WINDOW_EVENT: &str = "serpiff:open-in-window";

/// Whether the app opens a second window (docs/design.md §89, §109): macOS only.
pub const CAN_OPEN_NEW_WINDOW: bool = cfg!(target_os = "macos");

/// Whether the app has a Dock badge (docs/design.md §34, §109): macOS only.
pub const CAN_SET_DOCK_BADGE: bool = cfg!(target_os = "macos");

/// One of the two window slots; its label is the window's label.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Slot {
    Main,
    Second,
}

impl Slot {
    pub const ALL: [Slot; 2] = [Slot::Main, Slot::Second];

    pub fn label(self) -> &'static str {
        match self {
            Slot::Main => LABEL_MAIN,
            Slot::Second => LABEL_SECOND,
        }
    }

    pub fn from_label(label: &str) -> Option<Slot> {
        Slot::ALL.into_iter().find(|s| s.label() == label)
    }

    pub fn other(self) -> Slot {
        match self {
            Slot::Main => Slot::Second,
            Slot::Second => Slot::Main,
        }
    }

    fn index(self) -> usize {
        match self {
            Slot::Main => 0,
            Slot::Second => 1,
        }
    }
}

/// What the page asks for with `window_role` and gets with `serpiff:windows-changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Role {
    pub label: &'static str,
    /// The mode the window is fixed to: `Some` while two windows are open, `None` for one.
    pub fixed_mode: Option<&'static str>,
    /// The window was opened from the menu and its page has not asked for its role yet: it is new,
    /// so the page must not apply the CLI open request the server still holds (§89 「CLI から開く要求」).
    /// A window made at startup, and a page that asks again (a reload), get `false`.
    pub fresh: bool,
    /// Whether this app can open a second window ([`CAN_OPEN_NEW_WINDOW`]): the page draws its `Open … in New Window` button only
    /// where it can. The app says it itself because the page may be in a browser on another OS than the app's (§90, §109).
    pub can_open_new_window: bool,
    /// Whether the app has an icon badge to set ([`CAN_SET_DOCK_BADGE`]); the page calls `setBadgeCount` only then.
    pub can_set_dock_badge: bool,
    /// What the other window handed over (`open_in_other_window`) before this page asked for its role, so before it listened
    /// to `serpiff:open-in-window`: only in the answer of the page's own `window_role` (the latest one if several came).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<serde_json::Value>,
}

/// The Window menu's `Open … in New Window` item: its text and whether it can be chosen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NewWindowMenu {
    pub message: Message,
    pub enabled: bool,
}

/// The menu items' values for the window the menu follows (the focused one).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MenuValues {
    pub new_window: NewWindowMenu,
    pub close_session_enabled: bool,
}

/// The `Open … in New Window` item for a window showing `mode` while `open_count` windows exist:
/// it names the other mode, and only one window can be added to one.
pub fn new_window_menu(mode: WindowMode, open_count: usize) -> NewWindowMenu {
    NewWindowMenu {
        message: match mode {
            WindowMode::Review => Message::MenuWindowOpenDevelopInNewWindow,
            WindowMode::Develop => Message::MenuWindowOpenReviewInNewWindow,
        },
        enabled: open_count == 1,
    }
}

/// `Develop` / `Review`, as the title and the `?mode=` of the URL spell it.
fn mode_title(mode: WindowMode) -> &'static str {
    match mode {
        WindowMode::Review => "Review",
        WindowMode::Develop => "Develop",
    }
}

/// The window title: `base` while one window is open, `base — Develop` / `base — Review` while two
/// are (§89 「ウィンドウの枠」), so the macOS Window menu tells them apart. The same English
/// names in every language.
pub fn full_title(base: &str, open_count: usize, mode: WindowMode) -> String {
    if open_count >= 2 {
        format!("{base} — {}", mode_title(mode))
    } else {
        base.to_string()
    }
}

/// The title of the window in `slot`: `serpiff`, with the mode behind it while two windows are
/// open (docs/design.md §89 「ウィンドウの枠」). The slot need not be registered yet (a window
/// about to be built): its count and mode are read as they will be.
pub fn slot_title(app: &AppHandle, slot: Slot) -> String {
    let (count, mode) =
        with(app, |w| (w.open_count(), w.mode_of(slot))).unwrap_or((1, WindowMode::Review));
    full_title("serpiff", count, mode)
}

/// Sets the title of every open window, on the main thread. Called whenever the windows change:
/// the mode in the title follows the count.
fn sync_titles(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        for slot in open_slots(&handle) {
            if let Some(window) = window_of(&handle, slot) {
                let _ = window.set_title(&slot_title(&handle, slot));
            }
        }
    });
}

/// The URL a window of `mode` loads: `base` with `mode=review|develop` added to its query (the
/// query it has stays). No `mode`: `base` as it is.
pub fn window_url(base: &tauri::Url, mode: Option<WindowMode>) -> tauri::Url {
    let mut url = base.clone();
    if let Some(mode) = mode {
        url.query_pairs_mut().append_pair("mode", mode.as_str());
    }
    url
}

/// The windows to create at startup, `main` first, from the saved `app_windows` text: both
/// slots with the modes that were saved, or the one `main` with no mode (the page decides).
pub fn startup_windows(saved: Option<&str>) -> Vec<(Slot, Option<WindowMode>)> {
    match app_windows::parse(saved) {
        Some([main, second]) => vec![
            (Slot::Main, Some(main.mode)),
            (Slot::Second, Some(second.mode)),
        ],
        None => vec![(Slot::Main, None)],
    }
}

/// What a close request does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseKind {
    /// Two windows are open: this one is destroyed (not hidden), and the other one stays.
    Destroy,
    /// The only window: as before (§17 「ウィンドウを閉じても終わらない」).
    Last,
}

/// What a window's `Destroyed` means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gone {
    /// The last window: the server stops.
    StopApp,
    /// One of two was closed by the user: the other one is alone now.
    Closed,
    /// One of two went away without a close request (the app is quitting): nothing to do, and
    /// the saved set stays as it was.
    Nothing,
}

/// What a reveal (a Dock click, a second launch, an open request) does to one window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reveal {
    /// Never shown and not ready: nothing now; the page's load or the fallback shows it.
    Nothing,
    /// Never shown, and ready: the first-show procedure.
    FirstShow,
    /// Already shown once: unhide, show, unminimize and focus.
    Show,
}

/// A slot's state.
#[derive(Debug, Default, Clone)]
struct SlotState {
    open: bool,
    /// The mode the page last reported (or the one the window was created for); `None` until
    /// either, which counts as Review.
    mode: Option<WindowMode>,
    close_session_enabled: bool,
    /// A login launch hides the window until something reveals it.
    login_hold: bool,
    /// The first-show procedure has run.
    first_shown: bool,
    /// The first page load has finished.
    page_loaded: bool,
    /// The safety net of `on_listening` has run its check.
    fallback_passed: bool,
    /// A close request found two windows open: the `Destroyed` that follows is a close.
    closing: bool,
    /// Opened from the menu, and the page has not asked for its role yet ([`Role::fresh`]).
    fresh: bool,
    /// The page has asked for its role (it listens to the events now).
    role_asked: bool,
    /// [`Role::pending`], with when it was handed over.
    pending: Option<(std::time::Instant, serde_json::Value)>,
}

/// How long a handed-over action waits for the page's role question before it is stale.
const PENDING_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(15);

/// All the window state. See the module doc.
#[derive(Debug, Default)]
pub struct Windows {
    slots: [SlotState; 2],
    /// How many windows each slot has had; a window of an older generation must not act on
    /// the state of the newer one that took its slot (a close and reopen within the seconds a
    /// delayed show is still pending).
    generations: [u64; 2],
    /// What `app_windows` was last known to hold (`None`: not known yet), so only a changed
    /// value is written.
    saved: Option<Option<String>>,
    focused: Option<Slot>,
    last_focused: Option<Slot>,
    /// The second window of a start with two, made when the first one's page has loaded.
    deferred_second: Option<(Slot, Option<WindowMode>)>,
}

impl Windows {
    fn slot(&self, slot: Slot) -> &SlotState {
        &self.slots[slot.index()]
    }

    fn slot_mut(&mut self, slot: Slot) -> &mut SlotState {
        &mut self.slots[slot.index()]
    }

    /// The open slots, `main` first.
    pub fn open_slots(&self) -> Vec<Slot> {
        Slot::ALL
            .into_iter()
            .filter(|s| self.slot(*s).open)
            .collect()
    }

    pub fn open_count(&self) -> usize {
        self.open_slots().len()
    }

    /// The slot a new window takes: `main` if free, else `second`; `None` when both are open.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn free_slot(&self) -> Option<Slot> {
        Slot::ALL.into_iter().find(|s| !self.slot(*s).open)
    }

    /// The mode of `slot` (Review until a page or the creation says otherwise).
    pub fn mode_of(&self, slot: Slot) -> WindowMode {
        self.slot(slot).mode.unwrap_or(WindowMode::Review)
    }

    /// The slot the menu and the CLI's requests act on: the focused window, else the one that
    /// had the focus last, else the first open one. A window being closed (§89: destroyed once another stays) is
    /// not chosen while another one is open: what is aimed at it (an app dialog, §48) would be left in a window that is gone.
    pub fn target(&self) -> Option<Slot> {
        let open = |s: &Slot| self.slot(*s).open && !self.slot(*s).closing;
        self.focused
            .filter(open)
            .or(self.last_focused.filter(open))
            .or_else(|| Slot::ALL.into_iter().find(|s| open(s)))
            .or_else(|| self.open_slots().first().copied())
    }

    /// The role of `slot`.
    pub fn role(&self, slot: Slot) -> Role {
        Role {
            label: slot.label(),
            fixed_mode: (self.open_count() >= 2).then(|| self.mode_of(slot).as_str()),
            fresh: self.slot(slot).fresh,
            can_open_new_window: CAN_OPEN_NEW_WINDOW,
            can_set_dock_badge: CAN_SET_DOCK_BADGE,
            pending: None,
        }
    }

    /// The role a page's own `window_role` question gets: like [`role`](Self::role), and the page
    /// has asked now, so a later question (a reload) is not `fresh`.
    pub fn take_role(&mut self, slot: Slot) -> Role {
        self.take_role_at(slot, std::time::Instant::now())
    }

    /// [`take_role`](Self::take_role) at `now`: what was handed over more than [`PENDING_MAX_AGE`] before is dropped.
    pub fn take_role_at(&mut self, slot: Slot, now: std::time::Instant) -> Role {
        let mut role = self.role(slot);
        let state = self.slot_mut(slot);
        state.fresh = false;
        state.role_asked = true;
        role.pending = state
            .pending
            .take()
            .filter(|(at, _)| now.saturating_duration_since(*at) <= PENDING_MAX_AGE)
            .map(|(_, payload)| payload);
        role
    }

    /// The page of `slot` started loading (a first load or a reload): it listens to nothing until it asks for its
    /// role again, so what is handed over meanwhile is kept for that answer.
    pub fn page_started(&mut self, slot: Slot) {
        self.slot_mut(slot).role_asked = false;
    }

    /// Keeps the second window of a start with two until the first one's page has loaded.
    pub fn defer_second(&mut self, slot: Slot, mode: Option<WindowMode>) {
        self.deferred_second = Some((slot, mode));
    }

    /// The deferred second window, once: the caller that gets it makes it.
    pub fn take_deferred_second(&mut self) -> Option<(Slot, Option<WindowMode>)> {
        self.deferred_second.take()
    }

    /// What the other window hands `slot`: `Some(payload)` to send now, or `None` when the page has not asked for its role yet
    /// (it is not listening): the payload is kept (a later one replaces it) and goes with its `window_role` answer.
    pub fn deliver(&mut self, slot: Slot, payload: serde_json::Value) -> Option<serde_json::Value> {
        let state = self.slot_mut(slot);
        if state.role_asked {
            Some(payload)
        } else {
            state.pending = Some((std::time::Instant::now(), payload));
            None
        }
    }

    /// The mode the page of `slot` shows when it first asks for its role, for a slot whose mode is not known yet (the
    /// page's report has not come): the app would count it as Review. Not while two windows are open. Whether it changed.
    pub fn init_mode(&mut self, slot: Slot, mode: WindowMode) -> bool {
        if self.open_count() >= 2 || self.slot(slot).mode.is_some() {
            return false;
        }
        self.slot_mut(slot).mode = Some(mode);
        true
    }

    /// `slot` was opened from the menu: its page's first `window_role` answer is `fresh`.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn mark_fresh(&mut self, slot: Slot) {
        self.slot_mut(slot).fresh = true;
    }

    /// The open windows as the `app_windows` setting holds them.
    pub fn saved_value(&self) -> Option<String> {
        let open: Vec<SavedWindow> = self
            .open_slots()
            .into_iter()
            .map(|s| SavedWindow {
                label: s.label().to_string(),
                mode: self.mode_of(s),
            })
            .collect();
        app_windows::to_setting(&open)
    }

    /// The menu items' values for the focus target; `None` when no window is open.
    pub fn menu_values(&self) -> Option<MenuValues> {
        let target = self.target()?;
        let state = self.slot(target);
        Some(MenuValues {
            new_window: new_window_menu(self.mode_of(target), self.open_count()),
            close_session_enabled: state.close_session_enabled,
        })
    }

    /// The generation of the window now in `slot`.
    pub fn generation(&self, slot: Slot) -> u64 {
        self.generations[slot.index()]
    }

    /// Records what `app_windows` holds now (read at startup).
    pub fn set_saved(&mut self, saved: Option<String>) {
        self.saved = Some(saved);
    }

    /// A write failed: what `app_windows` holds is unknown, so the next [`take_save`](Self::take_save)
    /// returns the value again.
    pub fn forget_saved(&mut self) {
        self.saved = None;
    }

    /// The `app_windows` value to write now: `Some(value)` (`value` `None` removes the row) only
    /// when it differs from what was last written or read.
    pub fn take_save(&mut self) -> Option<Option<String>> {
        let value = self.saved_value();
        if self.saved.as_ref() == Some(&value) {
            return None;
        }
        self.saved = Some(value.clone());
        Some(value)
    }

    /// Opens `slot` with a fresh state. `login_hold`: the window stays hidden until revealed.
    pub fn register(&mut self, slot: Slot, mode: Option<WindowMode>, login_hold: bool) {
        self.generations[slot.index()] += 1;
        *self.slot_mut(slot) = SlotState {
            open: true,
            mode,
            login_hold,
            ..SlotState::default()
        };
    }

    /// Forgets `slot` (a window that failed to build, or one that was closed).
    pub fn unregister(&mut self, slot: Slot) {
        *self.slot_mut(slot) = SlotState::default();
        if self.focused == Some(slot) {
            self.focused = None;
        }
        if self.last_focused == Some(slot) {
            self.last_focused = None;
        }
    }

    /// The focus moved to / away from `slot`.
    pub fn focus_changed(&mut self, slot: Slot, focused: bool) {
        if focused {
            self.focused = Some(slot);
            self.last_focused = Some(slot);
        } else if self.focused == Some(slot) {
            self.focused = None;
        }
    }

    /// The page of `slot` sent the value of its `Close Session` item.
    pub fn set_close_session_enabled(&mut self, slot: Slot, enabled: bool) {
        self.slot_mut(slot).close_session_enabled = enabled;
    }

    /// The page of `slot` reported its mode. Whether it changed. Not while two windows are open:
    /// each is fixed to its mode and the app already knows it (a page that restarted with the
    /// other window's stored mode must not overwrite its slot's).
    pub fn set_mode(&mut self, slot: Slot, mode: WindowMode) -> bool {
        if self.open_count() >= 2 {
            return false;
        }
        let state = self.slot_mut(slot);
        let changed = state.mode != Some(mode);
        state.mode = Some(mode);
        changed
    }

    /// A close request of `slot`.
    pub fn begin_close(&mut self, slot: Slot) -> CloseKind {
        // Only while another window stays: a second close that arrives before the first one's
        // `Destroyed` (both closed at once) leaves the last window to the one-window close.
        let another_stays = self
            .open_slots()
            .into_iter()
            .any(|s| s != slot && !self.slot(s).closing);
        if another_stays && self.slot(slot).open {
            self.slot_mut(slot).closing = true;
            CloseKind::Destroy
        } else {
            CloseKind::Last
        }
    }

    /// `slot`'s window is gone. Forgets it only when it was closed with another one open.
    pub fn destroyed(&mut self, slot: Slot) -> Gone {
        if self.open_count() <= 1 {
            return Gone::StopApp;
        }
        if self.slot(slot).closing {
            self.unregister(slot);
            Gone::Closed
        } else {
            Gone::Nothing
        }
    }

    /// The first page load of `slot` finished. Whether the page's load may show the window (not
    /// while a login launch holds it).
    pub fn page_loaded(&mut self, slot: Slot, generation: u64) -> bool {
        if self.generation(slot) != generation {
            return false;
        }
        let state = self.slot_mut(slot);
        state.page_loaded = true;
        !state.login_hold
    }

    /// Claims the first show of `slot`: true for the one caller that gets to run it.
    pub fn claim_first_show(&mut self, slot: Slot, generation: u64) -> bool {
        if self.generation(slot) != generation {
            return false;
        }
        let state = self.slot_mut(slot);
        !std::mem::replace(&mut state.first_shown, true)
    }

    /// The safety net's check of `slot` ran. Whether it must show the window now (not for a
    /// login launch, and not once something has shown it).
    pub fn fallback_passed(&mut self, slot: Slot, generation: u64) -> bool {
        if self.generation(slot) != generation {
            return false;
        }
        let state = self.slot_mut(slot);
        state.fallback_passed = true;
        !state.login_hold && !state.first_shown
    }

    /// A reveal of `slot`. Before the first show it turns a login launch into a normal one, and
    /// shows only once the page has loaded: a window shown earlier paints blank (#67). A normal
    /// launch whose page has loaded already has its show scheduled by the load, so the reveal
    /// leaves it (it would skip the grace).
    pub fn reveal(&mut self, slot: Slot) -> Reveal {
        let state = self.slot_mut(slot);
        if state.first_shown {
            return Reveal::Show;
        }
        let was_login = std::mem::replace(&mut state.login_hold, false);
        if state.page_loaded && !was_login && !state.fallback_passed {
            return Reveal::Nothing;
        }
        if state.page_loaded || state.fallback_passed {
            Reveal::FirstShow
        } else {
            Reveal::Nothing
        }
    }
}

/// Managed state: the one `Mutex` of the window state.
#[derive(Default)]
pub struct WindowsState(Mutex<Windows>);

/// Managed state, set once the server listens: what building a window needs.
pub struct WindowEnv {
    pub addr: std::net::SocketAddr,
    pub storybook_addr: std::net::SocketAddr,
    /// `http://<addr>/?token=<token>` (§17 「起動トークン」); the token must never be logged.
    pub base_url: tauri::Url,
}

/// Runs `f` on the window state (a poisoned lock is used as it is). Does nothing and returns
/// `None` when the state is not managed.
pub fn with<R>(app: &AppHandle, f: impl FnOnce(&mut Windows) -> R) -> Option<R> {
    let state = app.try_state::<WindowsState>()?;
    let mut guard = state.0.lock().unwrap_or_else(|e| e.into_inner());
    Some(f(&mut guard))
}

/// The open windows' labels, `main` first.
pub fn open_labels(app: &AppHandle) -> Vec<&'static str> {
    with(app, |w| w.open_slots())
        .unwrap_or_default()
        .into_iter()
        .map(Slot::label)
        .collect()
}

/// The window of `slot`, if it exists.
pub fn window_of(app: &AppHandle, slot: Slot) -> Option<WebviewWindow> {
    app.get_webview_window(slot.label())
}

/// The open slots, `main` first.
pub fn open_slots(app: &AppHandle) -> Vec<Slot> {
    with(app, |w| w.open_slots()).unwrap_or_default()
}

/// The slot the menu and the CLI's requests act on (see [`Windows::target`]).
pub fn target_slot(app: &AppHandle) -> Option<Slot> {
    with(app, |w| w.target()).flatten()
}

/// The window of [`target_slot`].
pub fn target_window(app: &AppHandle) -> Option<WebviewWindow> {
    window_of(app, target_slot(app)?)
}

/// The open windows, `main` first.
pub fn open_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    open_slots(app)
        .into_iter()
        .filter_map(|s| window_of(app, s))
        .collect()
}

/// Whether any window is visible (the update's automatic checks wait for one, §17 「自動更新」).
pub fn any_visible(app: &AppHandle) -> bool {
    open_windows(app)
        .iter()
        .any(|w| w.is_visible().unwrap_or(false))
}

/// The focus moved.
pub fn on_focus(app: &AppHandle, slot: Slot, focused: bool) {
    with(app, |w| w.focus_changed(slot, focused));
    crate::menu::apply_window_items(app);
}

/// Records and applies a change in the set of windows or in a window's mode: every open window
/// hears its own role, the titles and the menu follow, and the set is saved to `app_windows`
/// (§89). Any thread; the work that touches windows and the menu runs on the main thread.
pub fn changed(app: &AppHandle) {
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || changed_now(&handle)) {
        tracing::warn!(error = %e, "failed to schedule applying a window change");
    }
}

/// [`changed`] on the main thread.
fn changed_now(app: &AppHandle) {
    let Some((roles, saved)) = with(app, |w| {
        let roles: Vec<Role> = w.open_slots().into_iter().map(|s| w.role(s)).collect();
        (roles, w.take_save())
    }) else {
        return;
    };
    for role in roles {
        if let Err(e) = app.emit_to(role.label, WINDOWS_CHANGED_EVENT, role.clone()) {
            tracing::warn!(error = %e, label = role.label, "failed to send the window roles");
        }
    }
    sync_titles(app);
    crate::menu::apply_window_items(app);
    if let Some(value) = saved {
        save(app, value);
    }
}

/// Writes the open windows to `app_windows` (`None` removes the row), off the main thread.
fn save(app: &AppHandle, value: Option<String>) {
    let Some(control) = app.try_state::<std::sync::Arc<serpiff_server::AppWindowsControl>>() else {
        return;
    };
    let write = control.set(value);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = write.await {
            tracing::warn!(error = %e, "failed to save the open windows");
            // What the row holds is not known now: the next change writes it again.
            with(&app, |w| w.forget_saved());
        }
    });
}

/// The saved set of windows, read once at startup. `None`: nothing usable is saved.
pub fn load_saved(app: &AppHandle) -> Option<String> {
    let control = app.try_state::<std::sync::Arc<serpiff_server::AppWindowsControl>>()?;
    match control.get() {
        Ok(saved) => saved,
        Err(e) => {
            tracing::warn!(error = %e, "failed to read the saved windows; starting with one");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two(main: WindowMode, second: WindowMode) -> Windows {
        let mut w = Windows::default();
        w.register(Slot::Main, Some(main), false);
        w.register(Slot::Second, Some(second), false);
        w
    }

    fn one(slot: Slot) -> Windows {
        let mut w = Windows::default();
        w.register(slot, None, false);
        w
    }

    #[test]
    fn labels_map_to_slots_and_back() {
        assert_eq!(Slot::from_label("main"), Some(Slot::Main));
        assert_eq!(Slot::from_label("second"), Some(Slot::Second));
        assert_eq!(Slot::from_label("licenses"), None);
        assert_eq!(Slot::Main.other(), Slot::Second);
    }

    #[test]
    fn the_free_slot_prefers_main() {
        let mut w = Windows::default();
        assert_eq!(w.free_slot(), Some(Slot::Main));
        w.register(Slot::Main, None, false);
        assert_eq!(w.free_slot(), Some(Slot::Second));
        w.register(Slot::Second, None, false);
        assert_eq!(w.free_slot(), None);
        // `main` closed, `second` left: the next one is `main` (§89 「ウィンドウの枠」).
        w.unregister(Slot::Main);
        assert_eq!(w.free_slot(), Some(Slot::Main));
    }

    #[test]
    fn the_menu_item_names_the_other_mode_and_is_off_with_two_windows() {
        let review = new_window_menu(WindowMode::Review, 1);
        assert_eq!(review.message, Message::MenuWindowOpenDevelopInNewWindow);
        assert!(review.enabled);
        let develop = new_window_menu(WindowMode::Develop, 1);
        assert_eq!(develop.message, Message::MenuWindowOpenReviewInNewWindow);
        assert!(!new_window_menu(WindowMode::Review, 2).enabled);
        assert!(!new_window_menu(WindowMode::Review, 0).enabled);
    }

    #[test]
    fn the_menu_values_follow_the_focus_target_and_default_to_review() {
        let mut w = one(Slot::Main);
        let values = w.menu_values().unwrap();
        assert_eq!(
            values.new_window.message,
            Message::MenuWindowOpenDevelopInNewWindow
        );
        assert!(!values.close_session_enabled);
        w.slot_mut(Slot::Main).close_session_enabled = true;
        w.set_mode(Slot::Main, WindowMode::Develop);
        let values = w.menu_values().unwrap();
        assert_eq!(
            values.new_window.message,
            Message::MenuWindowOpenReviewInNewWindow
        );
        assert!(values.close_session_enabled);
        assert_eq!(Windows::default().menu_values(), None);
    }

    #[test]
    fn menu_values_are_kept_per_slot_and_follow_the_focus() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        w.slot_mut(Slot::Main).close_session_enabled = true;
        w.slot_mut(Slot::Second).close_session_enabled = false;
        w.focus_changed(Slot::Main, true);
        let values = w.menu_values().unwrap();
        assert!(values.close_session_enabled);
        w.focus_changed(Slot::Main, false);
        w.focus_changed(Slot::Second, true);
        let values = w.menu_values().unwrap();
        assert!(!values.close_session_enabled);
        assert!(!values.new_window.enabled);
    }

    #[test]
    fn the_target_is_the_focused_then_the_last_focused_then_the_first_open() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        assert_eq!(w.target(), Some(Slot::Main));
        w.focus_changed(Slot::Second, true);
        assert_eq!(w.target(), Some(Slot::Second));
        // A licenses window took the focus: the last one still counts.
        w.focus_changed(Slot::Second, false);
        assert_eq!(w.target(), Some(Slot::Second));
        // The last focused one closed.
        w.unregister(Slot::Second);
        assert_eq!(w.target(), Some(Slot::Main));
        assert_eq!(Windows::default().target(), None);
    }

    #[test]
    fn a_window_being_closed_is_not_the_target() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        w.focus_changed(Slot::Second, true);
        assert_eq!(w.target(), Some(Slot::Second));
        assert_eq!(w.begin_close(Slot::Second), CloseKind::Destroy);
        assert_eq!(w.target(), Some(Slot::Main));
        // The only window is still the target, even when it is closing.
        let mut w = one(Slot::Main);
        assert_eq!(w.begin_close(Slot::Main), CloseKind::Last);
        assert_eq!(w.target(), Some(Slot::Main));
    }

    #[test]
    fn a_focus_loss_of_a_window_that_does_not_have_it_changes_nothing() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        w.focus_changed(Slot::Main, true);
        w.focus_changed(Slot::Second, true);
        w.focus_changed(Slot::Main, false);
        assert_eq!(w.target(), Some(Slot::Second));
    }

    #[test]
    fn only_macos_offers_a_second_window() {
        assert_eq!(CAN_OPEN_NEW_WINDOW, cfg!(target_os = "macos"));
        let w = one(Slot::Main);
        assert_eq!(w.role(Slot::Main).can_open_new_window, CAN_OPEN_NEW_WINDOW);
        let json = serde_json::to_value(w.role(Slot::Main)).unwrap();
        assert_eq!(
            json["can_open_new_window"],
            serde_json::json!(CAN_OPEN_NEW_WINDOW)
        );
        assert_eq!(
            json["can_set_dock_badge"],
            serde_json::json!(cfg!(target_os = "macos"))
        );
    }

    #[test]
    fn the_role_is_fixed_only_with_two_windows() {
        let mut w = one(Slot::Main);
        assert_eq!(
            w.role(Slot::Main),
            Role {
                label: "main",
                fixed_mode: None,
                fresh: false,
                can_open_new_window: CAN_OPEN_NEW_WINDOW,
                can_set_dock_badge: CAN_SET_DOCK_BADGE,
                pending: None
            }
        );
        w.register(Slot::Second, Some(WindowMode::Develop), false);
        assert_eq!(w.role(Slot::Main).fixed_mode, Some("review"));
        assert_eq!(w.role(Slot::Second).fixed_mode, Some("develop"));
        assert_eq!(w.role(Slot::Second).label, "second");
    }

    #[test]
    fn a_menu_window_is_fresh_until_its_page_asks_for_its_role() {
        let mut w = one(Slot::Main);
        w.register(Slot::Second, Some(WindowMode::Develop), false);
        assert!(!w.role(Slot::Second).fresh);
        w.mark_fresh(Slot::Second);
        // The event's role does not use it up; the page's own question does, once.
        assert!(w.role(Slot::Second).fresh);
        assert!(w.take_role(Slot::Second).fresh);
        assert!(!w.take_role(Slot::Second).fresh);
        assert!(!w.take_role(Slot::Main).fresh);
    }

    #[test]
    fn what_is_handed_over_before_the_role_question_waits_for_its_answer() {
        let mut w = one(Slot::Main);
        w.register(Slot::Second, Some(WindowMode::Develop), false);
        let a = serde_json::json!({"action": "a"});
        let b = serde_json::json!({"action": "b"});
        assert_eq!(w.deliver(Slot::Second, a), None);
        assert_eq!(w.deliver(Slot::Second, b.clone()), None);
        // The event's role does not carry it; the page's question does, once.
        assert_eq!(w.role(Slot::Second).pending, None);
        assert_eq!(w.take_role(Slot::Second).pending, Some(b.clone()));
        assert_eq!(w.take_role(Slot::Second).pending, None);
        assert_eq!(w.deliver(Slot::Second, b.clone()), Some(b));
    }

    #[test]
    fn a_handed_over_action_that_waited_too_long_is_dropped() {
        let mut w = one(Slot::Main);
        w.register(Slot::Second, Some(WindowMode::Develop), false);
        let _ = w.deliver(Slot::Second, serde_json::json!({"action": "a"}));
        let later = std::time::Instant::now() + PENDING_MAX_AGE + std::time::Duration::from_secs(1);
        assert_eq!(w.take_role_at(Slot::Second, later).pending, None);
    }

    #[test]
    fn a_reloading_page_keeps_what_is_handed_over_for_its_next_answer() {
        let mut w = one(Slot::Main);
        w.register(Slot::Second, Some(WindowMode::Develop), false);
        let _ = w.take_role(Slot::Second);
        w.page_started(Slot::Second);
        let a = serde_json::json!({"action": "a"});
        assert_eq!(w.deliver(Slot::Second, a.clone()), None);
        assert_eq!(w.take_role(Slot::Second).pending, Some(a));
    }

    #[test]
    fn the_deferred_second_window_is_taken_once() {
        let mut w = Windows::default();
        w.defer_second(Slot::Second, Some(WindowMode::Develop));
        assert_eq!(
            w.take_deferred_second(),
            Some((Slot::Second, Some(WindowMode::Develop)))
        );
        assert_eq!(w.take_deferred_second(), None);
    }

    #[test]
    fn the_first_role_question_gives_an_unreported_mode_its_start_value() {
        let mut w = Windows::default();
        w.register(Slot::Main, None, false);
        assert!(w.init_mode(Slot::Main, WindowMode::Develop));
        assert_eq!(w.mode_of(Slot::Main), WindowMode::Develop);
        assert!(!w.init_mode(Slot::Main, WindowMode::Review));
        w.register(Slot::Second, None, false);
        assert!(!w.init_mode(Slot::Second, WindowMode::Develop));
    }

    #[test]
    fn a_reported_mode_is_not_taken_while_two_windows_are_open() {
        let mut w = one(Slot::Main);
        assert!(w.set_mode(Slot::Main, WindowMode::Develop));
        w.register(Slot::Second, Some(WindowMode::Review), false);
        assert!(!w.set_mode(Slot::Second, WindowMode::Develop));
        assert_eq!(w.mode_of(Slot::Second), WindowMode::Review);
        w.unregister(Slot::Second);
        assert!(w.set_mode(Slot::Main, WindowMode::Review));
    }

    #[test]
    fn the_role_serialises_with_the_documented_names() {
        let features = format!(
            r#""can_open_new_window":{},"can_set_dock_badge":{}"#,
            cfg!(target_os = "macos"),
            cfg!(target_os = "macos")
        );
        let w = two(WindowMode::Develop, WindowMode::Review);
        let json = serde_json::to_string(&w.role(Slot::Main)).unwrap();
        assert_eq!(
            json,
            format!(r#"{{"label":"main","fixed_mode":"develop","fresh":false,{features}}}"#)
        );
        let json = serde_json::to_string(&one(Slot::Second).role(Slot::Second)).unwrap();
        assert_eq!(
            json,
            format!(r#"{{"label":"second","fixed_mode":null,"fresh":false,{features}}}"#)
        );
    }

    #[test]
    fn the_title_gets_the_mode_only_with_two_windows() {
        assert_eq!(full_title("serpiff", 1, WindowMode::Develop), "serpiff");
        assert_eq!(
            full_title("serpiff", 2, WindowMode::Develop),
            "serpiff — Develop"
        );
        assert_eq!(
            full_title("serpiff", 2, WindowMode::Review),
            "serpiff — Review"
        );
    }

    #[test]
    fn the_saved_value_exists_only_for_two_windows() {
        assert_eq!(one(Slot::Main).saved_value(), None);
        assert_eq!(
            two(WindowMode::Review, WindowMode::Develop)
                .saved_value()
                .as_deref(),
            Some(r#"[{"label":"main","mode":"review"},{"label":"second","mode":"develop"}]"#)
        );
        // `second` alone is not saved either: it starts as one window.
        assert_eq!(one(Slot::Second).saved_value(), None);
    }

    #[test]
    fn startup_creates_both_windows_only_for_a_saved_pair() {
        assert_eq!(startup_windows(None), vec![(Slot::Main, None)]);
        assert_eq!(startup_windows(Some("[]")), vec![(Slot::Main, None)]);
        let saved = r#"[{"label":"main","mode":"develop"},{"label":"second","mode":"review"}]"#;
        assert_eq!(
            startup_windows(Some(saved)),
            vec![
                (Slot::Main, Some(WindowMode::Develop)),
                (Slot::Second, Some(WindowMode::Review))
            ]
        );
    }

    #[test]
    fn the_url_gets_the_mode_and_keeps_its_query() {
        let base: tauri::Url = "http://127.0.0.1:5555/?token=abc".parse().unwrap();
        assert_eq!(window_url(&base, None), base);
        assert_eq!(
            window_url(&base, Some(WindowMode::Develop)).as_str(),
            "http://127.0.0.1:5555/?token=abc&mode=develop"
        );
        let bare: tauri::Url = "http://127.0.0.1:5555/".parse().unwrap();
        assert_eq!(
            window_url(&bare, Some(WindowMode::Review)).as_str(),
            "http://127.0.0.1:5555/?mode=review"
        );
    }

    #[test]
    fn closing_one_of_two_destroys_it_and_the_last_one_stops_the_app() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        assert_eq!(w.begin_close(Slot::Second), CloseKind::Destroy);
        assert_eq!(w.destroyed(Slot::Second), Gone::Closed);
        assert_eq!(w.open_slots(), vec![Slot::Main]);
        assert_eq!(w.begin_close(Slot::Main), CloseKind::Last);
        assert_eq!(w.destroyed(Slot::Main), Gone::StopApp);
    }

    #[test]
    fn a_destroy_without_a_close_request_is_a_quit_and_leaves_the_set_alone() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        assert_eq!(w.destroyed(Slot::Main), Gone::Nothing);
        assert_eq!(w.destroyed(Slot::Second), Gone::Nothing);
        assert_eq!(w.open_count(), 2);
    }

    #[test]
    fn closing_both_at_once_leaves_the_last_window_to_the_one_window_close() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        assert_eq!(w.begin_close(Slot::Main), CloseKind::Destroy);
        // The second request comes before the first `Destroyed`: it must not be destroyed too.
        assert_eq!(w.begin_close(Slot::Second), CloseKind::Last);
        assert_eq!(w.destroyed(Slot::Main), Gone::Closed);
        assert_eq!(w.open_slots(), vec![Slot::Second]);
    }

    #[test]
    fn a_window_of_an_older_generation_cannot_act_on_the_slot() {
        let mut w = one(Slot::Main);
        let old = w.generation(Slot::Main);
        w.unregister(Slot::Main);
        w.register(Slot::Main, None, false);
        let new = w.generation(Slot::Main);
        assert_ne!(old, new);
        assert!(!w.page_loaded(Slot::Main, old));
        assert!(!w.fallback_passed(Slot::Main, old));
        assert!(!w.claim_first_show(Slot::Main, old));
        assert!(w.claim_first_show(Slot::Main, new));
    }

    #[test]
    fn closing_both_at_once_ends_the_app_with_the_last_destroy() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        assert_eq!(w.begin_close(Slot::Main), CloseKind::Destroy);
        assert_eq!(w.begin_close(Slot::Second), CloseKind::Last);
        assert_eq!(w.destroyed(Slot::Main), Gone::Closed);
        // The survivor is closed as the only window and, when it is destroyed, stops the app.
        assert_eq!(w.destroyed(Slot::Second), Gone::StopApp);
    }

    #[test]
    fn a_failed_write_is_tried_again_by_the_next_change() {
        let mut w = Windows::default();
        w.set_saved(None);
        w.register(Slot::Main, None, false);
        w.register(Slot::Second, Some(WindowMode::Review), false);
        assert!(w.take_save().is_some());
        assert_eq!(w.take_save(), None);
        w.forget_saved();
        assert!(w.take_save().is_some());
    }

    #[test]
    fn only_a_changed_app_windows_value_is_written() {
        let mut w = Windows::default();
        w.set_saved(None);
        w.register(Slot::Main, None, false);
        // One window, nothing saved: no write, however often the mode flips.
        assert_eq!(w.take_save(), None);
        w.set_mode(Slot::Main, WindowMode::Develop);
        assert_eq!(w.take_save(), None);
        w.register(Slot::Second, Some(WindowMode::Review), false);
        let pair = w.take_save().expect("a pair is new");
        assert!(pair.is_some());
        assert_eq!(w.take_save(), None);
        w.unregister(Slot::Second);
        assert_eq!(w.take_save(), Some(None));
        assert_eq!(w.take_save(), None);
    }

    #[test]
    fn a_reported_mode_changes_once() {
        let mut w = one(Slot::Main);
        assert!(w.set_mode(Slot::Main, WindowMode::Review));
        assert!(!w.set_mode(Slot::Main, WindowMode::Review));
        assert!(w.set_mode(Slot::Main, WindowMode::Develop));
        assert_eq!(w.mode_of(Slot::Main), WindowMode::Develop);
    }

    #[test]
    fn a_normal_launch_shows_from_the_page_load_and_a_reveal_leaves_it() {
        let mut w = one(Slot::Main);
        assert_eq!(w.reveal(Slot::Main), Reveal::Nothing);
        assert!(w.page_loaded(Slot::Main, w.generation(Slot::Main)));
        // The load has scheduled the show; the reveal waits for it.
        assert_eq!(w.reveal(Slot::Main), Reveal::Nothing);
        assert!(w.claim_first_show(Slot::Main, w.generation(Slot::Main)));
        assert!(!w.claim_first_show(Slot::Main, w.generation(Slot::Main)));
        assert_eq!(w.reveal(Slot::Main), Reveal::Show);
    }

    #[test]
    fn a_login_launch_waits_for_a_reveal() {
        let mut w = Windows::default();
        w.register(Slot::Main, None, true);
        // The load does not show it.
        assert!(!w.page_loaded(Slot::Main, w.generation(Slot::Main)));
        // Nor does the safety net.
        assert!(!w.fallback_passed(Slot::Main, w.generation(Slot::Main)));
        // The reveal does, once.
        assert_eq!(w.reveal(Slot::Main), Reveal::FirstShow);
        assert!(w.claim_first_show(Slot::Main, w.generation(Slot::Main)));
        assert_eq!(w.reveal(Slot::Main), Reveal::Show);
    }

    #[test]
    fn a_reveal_before_the_load_turns_a_login_launch_normal() {
        let mut w = Windows::default();
        w.register(Slot::Second, None, true);
        assert_eq!(w.reveal(Slot::Second), Reveal::Nothing);
        // The load now shows it by itself.
        assert!(w.page_loaded(Slot::Second, w.generation(Slot::Second)));
    }

    #[test]
    fn the_safety_net_shows_only_a_window_nothing_has_shown() {
        let mut w = one(Slot::Main);
        assert!(w.fallback_passed(Slot::Main, w.generation(Slot::Main)));
        assert!(w.claim_first_show(Slot::Main, w.generation(Slot::Main)));
        let mut w = one(Slot::Main);
        assert!(w.claim_first_show(Slot::Main, w.generation(Slot::Main)));
        assert!(!w.fallback_passed(Slot::Main, w.generation(Slot::Main)));
        // After the net, a reveal of a never-loaded window shows it.
        let mut w = one(Slot::Main);
        w.fallback_passed(Slot::Main, w.generation(Slot::Main));
        assert_eq!(w.reveal(Slot::Main), Reveal::FirstShow);
    }

    #[test]
    fn each_window_has_its_own_first_show() {
        let mut w = two(WindowMode::Review, WindowMode::Develop);
        assert!(w.claim_first_show(Slot::Main, w.generation(Slot::Main)));
        assert!(w.claim_first_show(Slot::Second, w.generation(Slot::Second)));
        // A window opened again in the same slot starts fresh.
        w.unregister(Slot::Second);
        w.register(Slot::Second, Some(WindowMode::Develop), false);
        assert!(w.claim_first_show(Slot::Second, w.generation(Slot::Second)));
    }
}
