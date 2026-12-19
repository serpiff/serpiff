//! The view zoom of the app's webviews (docs/design.md §57 「表示の拡大・縮小」): the current
//! percentage, and applying it to a window. The choosing (the View menu, `menu.rs`) is
//! macOS-only; the startup application and the extra windows are not.

use std::sync::{Arc, Mutex};

use serpiff_core::ui_zoom;
use serpiff_server::ZoomControl;
use tauri::{AppHandle, Manager, WebviewWindow};

/// The zoom now in force, in percent (one of [`ui_zoom::STEPS`]), and whether the saved zoom has
/// been read yet. 100 and not loaded until [`load_saved`] runs at startup; until then the menu
/// and the ⌘= key change nothing (a change would be written over the saved zoom that has not
/// been read).
pub struct ZoomState(Mutex<(u32, bool)>);

impl Default for ZoomState {
    fn default() -> Self {
        Self(Mutex::new((ui_zoom::DEFAULT, false)))
    }
}

/// Whether the saved zoom has been read ([`load_saved`]). False when the state is not managed.
#[cfg(target_os = "macos")]
pub fn is_loaded(app: &AppHandle) -> bool {
    app.try_state::<ZoomState>()
        .is_some_and(|state| state.0.lock().unwrap().1)
}

/// The zoom now in force (100 when the state is not managed).
pub fn current(app: &AppHandle) -> u32 {
    app.try_state::<ZoomState>()
        .map_or(ui_zoom::DEFAULT, |state| state.0.lock().unwrap().0)
}

/// Records the zoom now in force. Does nothing when the state is not managed.
pub fn set_current(app: &AppHandle, percent: u32) {
    if let Some(state) = app.try_state::<ZoomState>() {
        state.0.lock().unwrap().0 = percent;
    }
}

/// The saved zoom, read from the embedded server's store and recorded as the one in force. 100
/// when it cannot be read. Called from `on_listening`, where `ZoomControl` is already bound.
pub fn load_saved(app: &AppHandle) -> u32 {
    let saved = match app.try_state::<Arc<ZoomControl>>() {
        Some(control) => control.get().unwrap_or_else(|e| {
            tracing::warn!(error = %e, "failed to read the saved view zoom; using 100%");
            ui_zoom::DEFAULT
        }),
        None => ui_zoom::DEFAULT,
    };
    if let Some(state) = app.try_state::<ZoomState>() {
        *state.0.lock().unwrap() = (saved, true);
    }
    saved
}

/// Sets `window`'s zoom to `percent`. WKWebView's `pageZoom` (macOS 11 and later); a failure is
/// logged and the window stays as it was.
pub fn apply(window: &WebviewWindow, percent: u32) {
    if let Err(e) = window.set_zoom(f64::from(percent) / 100.0) {
        tracing::warn!(error = %e, window = window.label(), percent, "failed to set the view zoom");
    }
}
