//! The language of the app's own native surface: the dialogs (docs/design.md §44 "アプリの
//! ダイアログの文言（Issue #861）"), the window titles and the page the licenses window shows
//! (§44 "アプリの窓の題とライセンスのページ（Issue #879）").
//!
//! The server decides the language and tells the app through the language hook
//! (`main.rs`'s `language_hook`), which records it here. A dialog shown before the hook has ever
//! run (the data migration, the configuration and the startup token, which all come before the
//! server reads its settings) gets the OS language instead: the one exception to "only use what
//! the server decided", limited to the time when there is no setting yet.

use std::sync::Mutex;

use serpiff_i18n::Lang;
use tauri::{AppHandle, Manager};

/// The language the server last reported; `None` until the hook has run once.
#[derive(Default)]
pub struct UiLang(Mutex<Option<Lang>>);

/// Records the language the server reported. Does nothing when the state is not managed.
pub fn set(app: &AppHandle, lang: Lang) {
    if let Some(state) = app.try_state::<UiLang>() {
        *state.0.lock().unwrap() = Some(lang);
    }
}

/// The language to show a dialog or a window title in: the one the server last reported, or the OS language when
/// there is none yet (or the state is not managed).
pub fn current(app: &AppHandle) -> Lang {
    app.try_state::<UiLang>()
        .and_then(|state| *state.0.lock().unwrap())
        .unwrap_or_else(Lang::from_os)
}
