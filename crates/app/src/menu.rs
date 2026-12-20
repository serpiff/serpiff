//! The app's menus (docs/design.md §17 「メニュー」, §109): the macOS application menu, and the
//! menu bar of a Windows window (`bar.rs`; File / Session / View / Help, built from the same ids,
//! texts and handlers).
//!
//! macOS: Tauri's default menu (`Menu::default`, tauri 2.12.1 `menu/menu.rs`) is
//! reproduced item for item, with two differences: a `Session` submenu sits
//! between View and Window, and `Close Window` moves from ⌘W to ⇧⌘W (a
//! `PredefinedMenuItem` can't change its accelerator, so it is a plain
//! `MenuItem` that closes the focused window itself — `CloseRequested` still runs, which
//! on macOS only hides the window; see docs/design.md §17 「常駐とログイン時の起動」).
//!
//! Adding another item that the page reacts to: put it in `WEB_ITEMS` (menu
//! id -> event name) and build it in `build`. `on_menu_event` forwards the
//! event to the focused window (docs/design.md §89); the page listens through `lib/tauri.ts`.
//! Enabling/disabling an item from the page goes through
//! `set_close_session_enabled`-style commands, which must also be listed in
//! `build.rs` and granted in `on_listening`'s `add_capability`. The values the pages send are
//! kept per window (`windows.rs`) and put on the items by [`apply_window_items`] whenever the
//! focus or the windows change.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serpiff_core::ui_zoom;
use serpiff_i18n::{Lang, Message, UiLanguage};
use serpiff_server::{LanguageControl, ZoomControl};
#[cfg(target_os = "macos")]
use tauri::menu::Menu;
#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadata, HELP_SUBMENU_ID, PredefinedMenuItem, WINDOW_SUBMENU_ID};
use tauri::menu::{CheckMenuItem, MenuEvent, MenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::licenses_window::{self, Page};
#[cfg(target_os = "macos")]
use crate::open_at_login;
use crate::updater::{self, MenuState, Origin};
use crate::windows;
use crate::zoom;

/// Compiled on macOS too, so that its layout is tested (and checked by clippy) there; only Windows builds the bar.
mod bar;
#[cfg(not(target_os = "macos"))]
pub use bar::build;

const CLOSE_SESSION_ID: &str = "session-close";
const CHECK_UPDATES_ID: &str = "app-check-for-updates";
/// Debug builds only (docs/design.md §67): restarts the way an update does, marking the
/// conversations to resume.
#[cfg(target_os = "macos")]
const RESTART_AND_RESUME_ID: &str = "debug-restart-and-resume";
#[cfg(target_os = "macos")]
const OPEN_AT_LOGIN_ID: &str = "app-open-at-login";
const LANGUAGE_AUTO_ID: &str = "app-language-auto";
const LANGUAGE_EN_ID: &str = "app-language-en";
const LANGUAGE_JA_ID: &str = "app-language-ja";
const ZOOM_ACTUAL_ID: &str = "view-actual-size";
const ZOOM_IN_ID: &str = "view-zoom-in";
const ZOOM_OUT_ID: &str = "view-zoom-out";
/// What `Zoom In` is built with: physical `=` with ⇧⌘ (muda's own default for the predefined
/// item). `zoom_key::show_plus_on_zoom_in` looks for exactly this and replaces it.
#[cfg(target_os = "macos")]
pub(crate) const ZOOM_IN_PLACEHOLDER_ACCELERATOR: &str = "CmdOrCtrl+Shift+Equal";
const CLOSE_WINDOW_ID: &str = "window-close";
/// The Window menu's copy of `Close Window` (macOS; the Windows menu bar has no Window menu).
const CLOSE_WINDOW_WINDOW_ID: &str = "window-close-in-window-menu";
/// `Window > Open Develop in New Window` / `Open Review in New Window` (docs/design.md §89).
#[cfg(target_os = "macos")]
const OPEN_NEW_WINDOW_ID: &str = "window-open-new";
const THIRD_PARTY_LICENSES_ID: &str = "help-third-party-licenses";
const LICENSE_AGREEMENT_ID: &str = "help-license-agreement";
const PRIVACY_POLICY_ID: &str = "help-privacy-policy";
const CHROME_EXTENSION_ID: &str = "help-chrome-extension";

/// The language names shown in `serpiff > Language`: each in its own language in both UIs, so
/// they are not dictionary entries (docs/design.md §44 「言語の決め方」).
const LANGUAGE_NAME_EN: &str = "English";
const LANGUAGE_NAME_JA: &str = "日本語";

/// The `ui_language` a `serpiff > Language` item chooses.
fn language_for_id(id: &str) -> Option<UiLanguage> {
    match id {
        LANGUAGE_AUTO_ID => Some(UiLanguage::Auto),
        LANGUAGE_EN_ID => Some(UiLanguage::En),
        LANGUAGE_JA_ID => Some(UiLanguage::Ja),
        _ => None,
    }
}

/// The `serpiff > Language` item that stands for `ui_language`.
fn id_for_language(language: UiLanguage) -> &'static str {
    match language {
        UiLanguage::Auto => LANGUAGE_AUTO_ID,
        UiLanguage::En => LANGUAGE_EN_ID,
        UiLanguage::Ja => LANGUAGE_JA_ID,
    }
}

/// Menu items whose selection is forwarded to the page: (menu id, event name).
const WEB_ITEMS: &[(&str, &str)] = &[(CLOSE_SESSION_ID, "menu://close-session")];

/// The `Close Session` item, kept so the page can enable/disable it.
pub struct CloseSessionItem(MenuItem<Wry>);

/// The `Check for Updates…` item (docs/design.md §17 「自動更新」), kept so its label and
/// enabled state follow the update run.
pub struct UpdaterItem(MenuItem<Wry>);

/// The `Open … in New Window` item (docs/design.md §89), kept so its text and enabled state
/// follow the focused window's mode, the number of windows and the language.
#[cfg(target_os = "macos")]
pub struct NewWindowItem(MenuItem<Wry>);

/// The `Open at Login` item (docs/design.md §17 「常駐とログイン時の起動」), kept so its check
/// can be set from the LaunchAgent file after every toggle.
#[cfg(target_os = "macos")]
pub struct OpenAtLoginItem(CheckMenuItem<Wry>);

/// The three `serpiff > Language` items (docs/design.md §44 「メニュー」), kept so their checks
/// follow the `ui_language` setting, and the setting the server last reported.
struct LanguageMenu {
    items: [CheckMenuItem<Wry>; 3],
    /// What the language hook last passed (`Auto`, the default, until it first does): the
    /// checks are put back to this when choosing a language fails.
    reported: Mutex<UiLanguage>,
    /// How many times an item has been clicked: a failed write restores the checks only when
    /// no newer click has happened since.
    clicks: AtomicU64,
}

impl LanguageMenu {
    /// Checks exactly the item of `language`.
    fn show(&self, language: UiLanguage) {
        let checked = id_for_language(language);
        for item in &self.items {
            if let Err(e) = item.set_checked(item.id().as_ref() == checked) {
                tracing::warn!(error = %e, "failed to set a Language menu check");
            }
        }
    }
}

/// The three View zoom items (docs/design.md §57 「操作」), kept so their enabled states follow
/// the zoom in force: `Actual Size` is off at 100%, `Zoom In` at the top step and `Zoom Out` at
/// the bottom one.
struct ZoomMenu {
    actual: MenuItem<Wry>,
    zoom_in: MenuItem<Wry>,
    zoom_out: MenuItem<Wry>,
}

impl ZoomMenu {
    fn show(&self, percent: u32) {
        let states = [
            (&self.actual, percent != ui_zoom::DEFAULT),
            (&self.zoom_in, ui_zoom::zoom_in(percent).is_some()),
            (&self.zoom_out, ui_zoom::zoom_out(percent).is_some()),
        ];
        for (item, enabled) in states {
            if let Err(e) = item.set_enabled(enabled) {
                tracing::warn!(error = %e, "failed to set a zoom menu item's enabled state");
            }
        }
    }
}

/// A menu element whose text follows the display language.
enum Target {
    Item(MenuItem<Wry>),
    Check(CheckMenuItem<Wry>),
    Sub(Submenu<Wry>),
    #[cfg(target_os = "macos")]
    Predefined(PredefinedMenuItem<Wry>),
}

impl Target {
    fn set_text(&self, text: &str) -> tauri::Result<()> {
        match self {
            Target::Item(i) => i.set_text(text),
            Target::Check(i) => i.set_text(text),
            Target::Sub(i) => i.set_text(text),
            #[cfg(target_os = "macos")]
            Target::Predefined(i) => i.set_text(text),
        }
    }
}

/// The text of `message` in `lang`; `{name}` is the app's `productName`.
fn label(message: Message, lang: Lang, name: &str) -> String {
    message.format(lang, &[("name", name)])
}

/// The language the menu shows and every element that follows it (docs/design.md §44
/// 「メニュー」). The menu is built before the server (`tauri::Builder::menu`), so it starts in
/// English and `set_language` rewrites it once the server has read the setting. Items are
/// rewritten with `set_text`, never rebuilt, so their enabled and checked states stay.
struct Localized {
    lang: Lang,
    /// `productName`, for the `{name}` of About / Hide / Quit.
    name: String,
    /// What `Check for Updates…` currently shows (it follows `lang` and this).
    updater: MenuState,
    entries: Vec<(Target, Message)>,
}

/// Managed state holding [`Localized`].
struct MenuLocale(Mutex<Localized>);

/// Records `item`, wrapped by `target`, as an element that follows the language.
fn track<T: Clone>(
    entries: &mut Vec<(Target, Message)>,
    target: impl FnOnce(T) -> Target,
    item: &T,
    message: Message,
) {
    entries.push((target(item.clone()), message));
}

/// The `Language` submenu (docs/design.md §44 「メニュー」; `serpiff > Language` on macOS, `File > Language` on
/// Windows) and the [`LanguageMenu`] state that keeps its checks. Auto is checked until the server reports the
/// setting (its default). The submenu's title and Auto follow the display language (they are put in `entries`);
/// the two language names are shown in their own language and never change.
fn language_submenu(
    app: &AppHandle,
    text: &impl Fn(Message) -> String,
    entries: &mut Vec<(Target, Message)>,
) -> tauri::Result<Submenu<Wry>> {
    let language_auto = CheckMenuItem::with_id(
        app,
        LANGUAGE_AUTO_ID,
        text(Message::MenuAppLanguageAuto),
        true,
        true,
        None::<&str>,
    )?;
    track(
        entries,
        Target::Check,
        &language_auto,
        Message::MenuAppLanguageAuto,
    );
    let language_en = CheckMenuItem::with_id(
        app,
        LANGUAGE_EN_ID,
        LANGUAGE_NAME_EN,
        true,
        false,
        None::<&str>,
    )?;
    let language_ja = CheckMenuItem::with_id(
        app,
        LANGUAGE_JA_ID,
        LANGUAGE_NAME_JA,
        true,
        false,
        None::<&str>,
    )?;
    let language_menu = Submenu::with_items(
        app,
        text(Message::MenuAppLanguage),
        true,
        &[&language_auto, &language_en, &language_ja],
    )?;
    track(
        entries,
        Target::Sub,
        &language_menu,
        Message::MenuAppLanguage,
    );
    app.manage(LanguageMenu {
        items: [language_auto, language_en, language_ja],
        reported: Mutex::new(UiLanguage::Auto),
        clicks: AtomicU64::new(0),
    });
    Ok(language_menu)
}

#[cfg(target_os = "macos")]
pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    // muda labels About/Hide/Quit with `NSRunningApplication::localizedName`
    // when no text is given. That is `CFBundleName` (`serpiff`) inside the
    // bundle, but the executable name (`serpiff` too since #467, but not
    // tied to `productName`) for a debug build run outside one, so the labels
    // use `productName` instead. Every other predefined item gets its text
    // from the dictionary too, so the whole menu follows the setting (§44).
    let name = pkg_info.name.clone();
    let lang = Lang::En;
    let text = |m: Message| label(m, lang, &name);
    let mut entries: Vec<(Target, Message)> = Vec::new();

    // Disabled until the page reports an open session.
    let close_session = MenuItem::with_id(
        app,
        CLOSE_SESSION_ID,
        text(Message::MenuSessionClose),
        false,
        Some("CmdOrCtrl+W"),
    )?;
    track(
        &mut entries,
        Target::Item,
        &close_session,
        Message::MenuSessionClose,
    );
    app.manage(CloseSessionItem(close_session.clone()));

    // `serpiff > Check for Updates…` (docs/design.md §17 「自動更新」): disabled while a check or
    // download runs (`updater::check` drives it). Not in `entries`: its text depends on the
    // update state as well as the language.
    let check_updates = MenuItem::with_id(
        app,
        CHECK_UPDATES_ID,
        updater::menu_label(lang, MenuState::Idle),
        true,
        None::<&str>,
    )?;
    app.manage(UpdaterItem(check_updates.clone()));

    // `serpiff > Open at Login`: checked from the LaunchAgent file's existence, here and after
    // each toggle (`toggle_open_at_login`).
    let open_at_login = CheckMenuItem::with_id(
        app,
        OPEN_AT_LOGIN_ID,
        text(Message::MenuAppOpenAtLogin),
        true,
        open_at_login::is_enabled(app),
        None::<&str>,
    )?;
    track(
        &mut entries,
        Target::Check,
        &open_at_login,
        Message::MenuAppOpenAtLogin,
    );
    app.manage(OpenAtLoginItem(open_at_login.clone()));

    let language_menu = language_submenu(app, &text, &mut entries)?;

    // The default menu has `close_window` in both File and Window; only one
    // may own ⇧⌘W (a duplicate key equivalent is ambiguous), so File keeps
    // the accelerator and Window's copy has none.
    let close_window_file = MenuItem::with_id(
        app,
        CLOSE_WINDOW_ID,
        text(Message::MenuFileCloseWindow),
        true,
        Some("Shift+CmdOrCtrl+W"),
    )?;
    track(
        &mut entries,
        Target::Item,
        &close_window_file,
        Message::MenuFileCloseWindow,
    );
    // Starts as the Review window's item; `apply_window_items` follows the focused window.
    let open_new_window = MenuItem::with_id(
        app,
        OPEN_NEW_WINDOW_ID,
        text(Message::MenuWindowOpenDevelopInNewWindow),
        false,
        None::<&str>,
    )?;
    app.manage(NewWindowItem(open_new_window.clone()));
    let close_window_window = MenuItem::with_id(
        app,
        CLOSE_WINDOW_WINDOW_ID,
        text(Message::MenuWindowCloseWindow),
        true,
        None::<&str>,
    )?;
    track(
        &mut entries,
        Target::Item,
        &close_window_window,
        Message::MenuWindowCloseWindow,
    );

    let chrome_extension = MenuItem::with_id(
        app,
        CHROME_EXTENSION_ID,
        text(Message::MenuHelpChromeExtension),
        true,
        None::<&str>,
    )?;
    track(
        &mut entries,
        Target::Item,
        &chrome_extension,
        Message::MenuHelpChromeExtension,
    );
    let third_party_licenses = MenuItem::with_id(
        app,
        THIRD_PARTY_LICENSES_ID,
        text(Message::MenuHelpThirdPartyLicenses),
        true,
        None::<&str>,
    )?;
    track(
        &mut entries,
        Target::Item,
        &third_party_licenses,
        Message::MenuHelpThirdPartyLicenses,
    );
    let license_agreement = MenuItem::with_id(
        app,
        LICENSE_AGREEMENT_ID,
        text(Message::MenuHelpLicenseAgreement),
        true,
        None::<&str>,
    )?;
    track(
        &mut entries,
        Target::Item,
        &license_agreement,
        Message::MenuHelpLicenseAgreement,
    );
    let privacy_policy = MenuItem::with_id(
        app,
        PRIVACY_POLICY_ID,
        text(Message::MenuHelpPrivacyPolicy),
        true,
        None::<&str>,
    )?;
    track(
        &mut entries,
        Target::Item,
        &privacy_policy,
        Message::MenuHelpPrivacyPolicy,
    );

    // The predefined items, each with its dictionary text.
    let about = PredefinedMenuItem::about(
        app,
        Some(&text(Message::MenuAppAbout)),
        Some(about_metadata),
    )?;
    track(
        &mut entries,
        Target::Predefined,
        &about,
        Message::MenuAppAbout,
    );
    let services = PredefinedMenuItem::services(app, Some(&text(Message::MenuAppServices)))?;
    track(
        &mut entries,
        Target::Predefined,
        &services,
        Message::MenuAppServices,
    );
    let hide = PredefinedMenuItem::hide(app, Some(&text(Message::MenuAppHide)))?;
    track(
        &mut entries,
        Target::Predefined,
        &hide,
        Message::MenuAppHide,
    );
    let hide_others =
        PredefinedMenuItem::hide_others(app, Some(&text(Message::MenuAppHideOthers)))?;
    track(
        &mut entries,
        Target::Predefined,
        &hide_others,
        Message::MenuAppHideOthers,
    );
    let quit = PredefinedMenuItem::quit(app, Some(&text(Message::MenuAppQuit)))?;
    track(
        &mut entries,
        Target::Predefined,
        &quit,
        Message::MenuAppQuit,
    );
    let undo = PredefinedMenuItem::undo(app, Some(&text(Message::MenuEditUndo)))?;
    track(
        &mut entries,
        Target::Predefined,
        &undo,
        Message::MenuEditUndo,
    );
    let redo = PredefinedMenuItem::redo(app, Some(&text(Message::MenuEditRedo)))?;
    track(
        &mut entries,
        Target::Predefined,
        &redo,
        Message::MenuEditRedo,
    );
    let cut = PredefinedMenuItem::cut(app, Some(&text(Message::MenuEditCut)))?;
    track(&mut entries, Target::Predefined, &cut, Message::MenuEditCut);
    let copy = PredefinedMenuItem::copy(app, Some(&text(Message::MenuEditCopy)))?;
    track(
        &mut entries,
        Target::Predefined,
        &copy,
        Message::MenuEditCopy,
    );
    let paste = PredefinedMenuItem::paste(app, Some(&text(Message::MenuEditPaste)))?;
    track(
        &mut entries,
        Target::Predefined,
        &paste,
        Message::MenuEditPaste,
    );
    let select_all = PredefinedMenuItem::select_all(app, Some(&text(Message::MenuEditSelectAll)))?;
    track(
        &mut entries,
        Target::Predefined,
        &select_all,
        Message::MenuEditSelectAll,
    );
    // `View > Actual Size / Zoom In / Zoom Out` (docs/design.md §57): plain items that the app
    // handles itself (`change_zoom`), not muda's predefined ones, which only send a selector
    // to the first responder (no enabled state, no saved zoom). Built disabled: all
    // three are off until `sync_zoom` decides them from the saved zoom.
    let zoom_actual = MenuItem::with_id(
        app,
        ZOOM_ACTUAL_ID,
        text(Message::MenuViewActualSize),
        false,
        Some("CmdOrCtrl+0"),
    )?;
    track(
        &mut entries,
        Target::Item,
        &zoom_actual,
        Message::MenuViewActualSize,
    );
    // Tauri's accelerator strings are physical keys, so the item starts as the predefined
    // item's ⇧⌘= (muda's own default for the predefined item); `zoom_key::show_plus_on_zoom_in`
    // rewrites it to the logical "+" with ⌘ (shown as ⌘+, like Safari) once the menu is
    // installed.
    let zoom_in = MenuItem::with_id(
        app,
        ZOOM_IN_ID,
        text(Message::MenuViewZoomIn),
        false,
        Some(ZOOM_IN_PLACEHOLDER_ACCELERATOR),
    )?;
    track(
        &mut entries,
        Target::Item,
        &zoom_in,
        Message::MenuViewZoomIn,
    );
    let zoom_out = MenuItem::with_id(
        app,
        ZOOM_OUT_ID,
        text(Message::MenuViewZoomOut),
        false,
        Some("CmdOrCtrl+Minus"),
    )?;
    track(
        &mut entries,
        Target::Item,
        &zoom_out,
        Message::MenuViewZoomOut,
    );
    app.manage(ZoomMenu {
        actual: zoom_actual.clone(),
        zoom_in: zoom_in.clone(),
        zoom_out: zoom_out.clone(),
    });
    let fullscreen = PredefinedMenuItem::fullscreen(app, Some(&text(Message::MenuViewFullscreen)))?;
    track(
        &mut entries,
        Target::Predefined,
        &fullscreen,
        Message::MenuViewFullscreen,
    );
    let minimize = PredefinedMenuItem::minimize(app, Some(&text(Message::MenuWindowMinimize)))?;
    track(
        &mut entries,
        Target::Predefined,
        &minimize,
        Message::MenuWindowMinimize,
    );
    let zoom = PredefinedMenuItem::maximize(app, Some(&text(Message::MenuWindowZoom)))?;
    track(
        &mut entries,
        Target::Predefined,
        &zoom,
        Message::MenuWindowZoom,
    );

    // The submenus' headings. The app menu's own heading stays `productName`.
    let file_menu = Submenu::with_items(app, text(Message::MenuFile), true, &[&close_window_file])?;
    track(&mut entries, Target::Sub, &file_menu, Message::MenuFile);
    let edit_menu = Submenu::with_items(
        app,
        text(Message::MenuEdit),
        true,
        &[
            &undo,
            &redo,
            &PredefinedMenuItem::separator(app)?,
            &cut,
            &copy,
            &paste,
            &select_all,
        ],
    )?;
    track(&mut entries, Target::Sub, &edit_menu, Message::MenuEdit);
    let view_menu = Submenu::with_items(
        app,
        text(Message::MenuView),
        true,
        &[
            &zoom_actual,
            &zoom_in,
            &zoom_out,
            &PredefinedMenuItem::separator(app)?,
            &fullscreen,
        ],
    )?;
    track(&mut entries, Target::Sub, &view_menu, Message::MenuView);
    let session_menu =
        Submenu::with_items(app, text(Message::MenuSession), true, &[&close_session])?;
    track(
        &mut entries,
        Target::Sub,
        &session_menu,
        Message::MenuSession,
    );
    let window_menu = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        text(Message::MenuWindow),
        true,
        &[
            &minimize,
            &zoom,
            &PredefinedMenuItem::separator(app)?,
            &open_new_window,
            &close_window_window,
        ],
    )?;
    track(&mut entries, Target::Sub, &window_menu, Message::MenuWindow);
    let help_menu = Submenu::with_id_and_items(
        app,
        HELP_SUBMENU_ID,
        text(Message::MenuHelp),
        true,
        &[
            &chrome_extension,
            &PredefinedMenuItem::separator(app)?,
            &third_party_licenses,
            &license_agreement,
            &privacy_policy,
        ],
    )?;
    track(&mut entries, Target::Sub, &help_menu, Message::MenuHelp);

    app.manage(MenuLocale(Mutex::new(Localized {
        lang,
        name: name.clone(),
        updater: MenuState::Idle,
        entries,
    })));

    let menu = Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                pkg_info.name.clone(),
                true,
                &[
                    &about,
                    &check_updates,
                    &open_at_login,
                    &language_menu,
                    &PredefinedMenuItem::separator(app)?,
                    &services,
                    &PredefinedMenuItem::separator(app)?,
                    &hide,
                    &hide_others,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?,
            &file_menu,
            &edit_menu,
            &view_menu,
            &session_menu,
            &window_menu,
            &help_menu,
        ],
    )?;
    if cfg!(debug_assertions) {
        add_debug(app, &menu)?;
    }
    Ok(menu)
}

/// Rewrites every menu text into `lang` (docs/design.md §44 「メニュー」), keeping each item's
/// enabled and checked state, and checks the `Language` item of `setting`. Called by the
/// server's language hook at startup and when the setting or the resolved language changes; hops
/// to the main thread (muda's menu items), so it may be called from any thread. The Debug menu is
/// not translated.
pub fn set_language(app: &AppHandle, setting: UiLanguage, lang: Lang) {
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || apply_language(&handle, setting, lang)) {
        tracing::warn!(error = %e, "failed to schedule changing the menu language");
    }
}

/// [`set_language`] on the main thread.
fn apply_language(app: &AppHandle, setting: UiLanguage, lang: Lang) {
    if let Some(menu) = app.try_state::<LanguageMenu>() {
        *menu.reported.lock().unwrap() = setting;
        menu.show(setting);
    }
    let Some(locale) = app.try_state::<MenuLocale>() else {
        return;
    };
    {
        let mut locale = locale.0.lock().unwrap();
        locale.lang = lang;
        for (target, message) in &locale.entries {
            if let Err(e) = target.set_text(&label(*message, lang, &locale.name)) {
                tracing::warn!(error = %e, key = message.key(), "failed to change a menu text");
            }
        }
        if let Some(item) = app.try_state::<UpdaterItem>() {
            let _ = item.0.set_text(updater::menu_label(lang, locale.updater));
        }
    }
    // The `Open … in New Window` text depends on the focused window too, so it is not one of
    // the fixed entries above.
    apply_window_items(app);
}

pub fn on_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    // A license / agreement window (docs/design.md §22) in front: ⌘W / ⇧⌘W close it, not an app window (on Windows it has no menu, so Alt+F4 / × close it).
    if (is_close_window(id) || id == CLOSE_SESSION_ID) && licenses_window::close_if_focused(app) {
        return;
    }
    #[cfg(target_os = "macos")]
    if on_macos_only_event(app, id) {
        return;
    }
    #[cfg(not(target_os = "macos"))]
    if bar::on_event(app, id) {
        return;
    }
    if id == CLOSE_WINDOW_ID {
        if let Some(window) = windows::target_window(app) {
            // `close` (not `destroy`) so `CloseRequested` runs, as it does for the
            // title-bar button: with one window on macOS that only hides it (the app stays
            // resident, the server keeps running); with two it destroys this one (§89); on
            // Windows the last window closing ends the app.
            let _ = window.close();
        }
    } else if id == THIRD_PARTY_LICENSES_ID {
        licenses_window::open(app, Page::ThirdPartyLicenses);
    } else if id == LICENSE_AGREEMENT_ID {
        licenses_window::open(app, Page::LicenseAgreement);
    } else if id == PRIVACY_POLICY_ID {
        licenses_window::open(app, Page::PrivacyPolicy);
    } else if id == CHROME_EXTENSION_ID {
        open_chrome_web_store();
    } else if let Some(language) = language_for_id(id) {
        choose_language(app, language);
    } else if let Some(change) = zoom_change_for_id(id) {
        change_zoom(app, change);
    } else if id == CHECK_UPDATES_ID {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { updater::check(&app, Origin::Menu).await });
    } else if let Some((_, name)) = WEB_ITEMS.iter().find(|(item, _)| *item == id)
        && let Some(label) = windows::target_slot(app).map(windows::Slot::label)
    {
        let _ = app.emit_to(label, name, ());
    }
}

/// Whether `id` is a `Close Window` item (the Window menu has a second one on macOS).
fn is_close_window(id: &str) -> bool {
    id == CLOSE_WINDOW_ID || (cfg!(target_os = "macos") && id == CLOSE_WINDOW_WINDOW_ID)
}

/// The macOS menu's own items: the Window menu's `Close Window` and `Open … in New Window`, `Open at Login` and the
/// debug restart. Whether `id` was one of them.
#[cfg(target_os = "macos")]
fn on_macos_only_event(app: &AppHandle, id: &str) -> bool {
    if id == CLOSE_WINDOW_WINDOW_ID {
        if let Some(window) = windows::target_window(app) {
            let _ = window.close();
        }
    } else if id == OPEN_NEW_WINDOW_ID {
        crate::open_additional_window(app, None);
    } else if id == OPEN_AT_LOGIN_ID {
        toggle_open_at_login(app);
    } else if id == RESTART_AND_RESUME_ID && cfg!(debug_assertions) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { updater::restart_and_resume(&app).await });
    } else {
        return false;
    }
    true
}

/// What a View zoom item asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ZoomChange {
    Actual,
    In,
    Out,
}

fn zoom_change_for_id(id: &str) -> Option<ZoomChange> {
    match id {
        ZOOM_ACTUAL_ID => Some(ZoomChange::Actual),
        ZOOM_IN_ID => Some(ZoomChange::In),
        ZOOM_OUT_ID => Some(ZoomChange::Out),
        _ => None,
    }
}

/// The step `change` leads to from `current`; `None` when there is nowhere to go (a disabled
/// item, or the ⌘= key at the top step).
fn zoom_target(current: u32, change: ZoomChange) -> Option<u32> {
    let target = match change {
        ZoomChange::Actual => Some(ui_zoom::DEFAULT),
        ZoomChange::In => ui_zoom::zoom_in(current),
        ZoomChange::Out => ui_zoom::zoom_out(current),
    };
    target.filter(|target| *target != current)
}

/// A View zoom item was chosen (docs/design.md §57). Applies the new zoom to every webview at
/// once, brings the items' enabled states to it and saves it through the server's
/// [`ZoomControl`] off the main thread. Main thread (menu event, key monitor).
fn change_zoom(app: &AppHandle, change: ZoomChange) {
    // Before the saved zoom is read nothing is known to change from (and a write would land on
    // top of the saved value).
    if !zoom::is_loaded(app) {
        return;
    }
    let Some(percent) = zoom_target(zoom::current(app), change) else {
        return;
    };
    zoom::set_current(app, percent);
    for window in app.webview_windows().values() {
        zoom::apply(window, percent);
    }
    sync_zoom_items(app, percent);
    let Some(control) = app.try_state::<Arc<ZoomControl>>() else {
        return;
    };
    // Numbered here, on the main thread, so the order of choices is the order of writes.
    let write = control.set(percent);
    tauri::async_runtime::spawn(async move {
        if let Err(e) = write.await {
            // The zoom stays in force until the app quits; the next launch uses the saved one.
            tracing::warn!(error = %e, percent, "failed to save the view zoom");
        }
    });
}

/// ⌘= (the US layout's plain key for "+"; `zoom_key.rs`) on macOS; on Windows the keys the accelerator cannot match, handed over
/// by the page (`zoom_in` in `main.rs`). Main thread.
pub fn zoom_in_by_key(app: &AppHandle) {
    change_zoom(app, ZoomChange::In);
}

fn sync_zoom_items(app: &AppHandle, percent: u32) {
    if let Some(menu) = app.try_state::<ZoomMenu>() {
        menu.show(percent);
    }
}

/// Brings the View zoom items to the zoom in force (`zoom::current`); called after the saved
/// zoom has been read at startup. Any thread (hops to the main thread).
pub fn sync_zoom(app: &AppHandle) {
    let handle = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        sync_zoom_items(&handle, zoom::current(&handle));
        // The menu is installed by now: `Zoom In` gets its ⌘+ (called once, at startup).
        #[cfg(target_os = "macos")]
        if let Some(mtm) = objc2::MainThreadMarker::new()
            && !crate::zoom_key::show_plus_on_zoom_in(mtm)
        {
            tracing::warn!("did not find the Zoom In menu item to give it ⌘+; it keeps ⇧⌘=");
        }
    });
    if let Err(e) = scheduled {
        tracing::warn!(error = %e, "failed to schedule bringing the zoom menu items up to date");
    }
}

/// `Help > Chrome Extension` (docs/design.md §37 「配布」): opens the Chrome Web Store page in the
/// default browser. The same URL is in `web/src/lib/chromeWebStore.ts` (the rail button).
const CHROME_WEB_STORE_URL: &str =
    "https://chromewebstore.google.com/detail/serpiff/khijmbpipkbnfnceldibbgmdbolkchnj";

fn open_chrome_web_store() {
    if let Err(e) = tauri_plugin_opener::open_url(CHROME_WEB_STORE_URL, None::<&str>) {
        tracing::warn!(error = %e, "failed to open the Chrome Web Store page");
    }
}

/// `Open at Login` was clicked. muda has already flipped the check by itself; that is not trusted:
/// the file is toggled (the file's state, not the check, says what "on" was) and the check is
/// set again from the file afterwards, so a failure leaves it as it really is. Main thread (menu
/// event).
#[cfg(target_os = "macos")]
fn toggle_open_at_login(app: &AppHandle) {
    let enable = !open_at_login::is_enabled(app);
    if let Err(message) = open_at_login::set_enabled(app, enable) {
        tracing::warn!(error = %message, enable, "failed to change Open at Login");
        crate::app_dialogs::show(
            app,
            crate::app_dialogs::Kind::OpenAtLoginFailed {
                enable,
                error: message,
            },
        );
    }
    if let Some(item) = app.try_state::<OpenAtLoginItem>() {
        let _ = item.0.set_checked(open_at_login::is_enabled(app));
    }
}

/// A `serpiff > Language` item was clicked (docs/design.md §44 「メニュー」). muda has already
/// flipped that item's check by itself; that is not trusted: exactly the clicked item is checked
/// at once, then `ui_language` is written through the server's [`LanguageControl`] off the main
/// thread (it works before the consent too). On failure (the server not started yet, a store
/// error) the checks go back to what the language hook last reported; on success the hook's
/// next call confirms them. Main thread (menu event).
fn choose_language(app: &AppHandle, language: UiLanguage) {
    let Some(menu) = app.try_state::<LanguageMenu>() else {
        return;
    };
    let Some(control) = app.try_state::<Arc<LanguageControl>>() else {
        // Nothing can write the setting: put the checks back where they were.
        let reported = *menu.reported.lock().unwrap();
        menu.show(reported);
        return;
    };
    menu.show(language);
    let click = menu.clicks.fetch_add(1, Ordering::SeqCst) + 1;
    // Numbered here, on the main thread, so the order of clicks is the order of writes.
    let write = control.set(language);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Err(e) = write.await else {
            return;
        };
        tracing::warn!(error = %e, language = language.as_str(), "failed to change the language");
        let handle = app.clone();
        let restored = app.run_on_main_thread(move || {
            if let Some(menu) = handle.try_state::<LanguageMenu>() {
                // A newer click owns the checks now.
                if menu.clicks.load(Ordering::SeqCst) == click {
                    let reported = *menu.reported.lock().unwrap();
                    menu.show(reported);
                }
            }
        });
        if let Err(e) = restored {
            tracing::warn!(error = %e, "failed to schedule restoring the Language menu checks");
        }
    });
}

/// Called by `updater` as a check or download starts and ends. Callable from any thread, but a
/// call from another thread blocks until the main thread has applied it (muda's menu items), so
/// `updater` wraps it in `run_on_main_thread`.
pub fn set_updater_item(app: &AppHandle, state: MenuState) {
    // The state is kept so a language change can rewrite the label to match.
    let lang = match app.try_state::<MenuLocale>() {
        Some(locale) => {
            let mut locale = locale.0.lock().unwrap();
            locale.updater = state;
            locale.lang
        }
        None => Lang::En,
    };
    if let Some(item) = app.try_state::<UpdaterItem>() {
        let _ = item.0.set_text(updater::menu_label(lang, state));
        let _ = item.0.set_enabled(updater::menu_enabled(state));
    }
}

/// Puts the values of the window the menu follows (the focused one, docs/design.md §89) on the
/// `Close Session` and (macOS) `Open … in New Window` items: what each page sent is kept
/// per window, so this runs when a page sends one, when the focus moves, and when the windows or
/// the language change. Any thread: a call off the main thread hops to it (muda's menu items).
pub fn apply_window_items(app: &AppHandle) {
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || apply_window_items_now(&handle)) {
        tracing::warn!(error = %e, "failed to schedule updating the window menu items");
    }
}

fn apply_window_items_now(app: &AppHandle) {
    // No window (before the first one, or none open): the items stay as they are.
    let Some(values) = windows::with(app, |w| w.menu_values()).flatten() else {
        return;
    };
    if let Some(item) = app.try_state::<CloseSessionItem>() {
        let _ = item.0.set_enabled(values.close_session_enabled);
    }
    #[cfg(target_os = "macos")]
    if let Some(item) = app.try_state::<NewWindowItem>() {
        let lang = app
            .try_state::<MenuLocale>()
            .map_or(Lang::En, |locale| locale.0.lock().unwrap().lang);
        let name = app.package_info().name.clone();
        let _ = item
            .0
            .set_text(label(values.new_window.message, lang, &name));
        let _ = item.0.set_enabled(values.new_window.enabled);
    }
}

/// Adds the Debug menu before Window, which sits second to
/// last (then Help). Called for a debug build only.
#[cfg(target_os = "macos")]
fn add_debug(app: &AppHandle, menu: &Menu<Wry>) -> tauri::Result<()> {
    let restart = MenuItem::with_id(
        app,
        RESTART_AND_RESUME_ID,
        "Restart and Resume (Debug)",
        true,
        None::<&str>,
    )?;
    let debug = Submenu::with_items(app, "Debug", true, &[&restart])?;
    let position = menu.items()?.len().saturating_sub(2);
    menu.insert(&debug, position)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_name_fills_the_name_placeholder() {
        assert_eq!(
            label(Message::MenuAppAbout, Lang::En, "serpiff"),
            "About serpiff"
        );
        assert_eq!(
            label(Message::MenuAppHide, Lang::Ja, "serpiff"),
            "serpiffを隠す"
        );
        assert_eq!(
            label(Message::MenuAppQuit, Lang::Ja, "serpiff"),
            "serpiffを終了"
        );
    }

    #[test]
    fn language_items_map_to_ui_languages_and_back() {
        for language in [UiLanguage::Auto, UiLanguage::En, UiLanguage::Ja] {
            assert_eq!(language_for_id(id_for_language(language)), Some(language));
        }
        assert_eq!(language_for_id(CLOSE_SESSION_ID), None);
    }

    #[test]
    fn zoom_items_map_to_changes() {
        assert_eq!(zoom_change_for_id(ZOOM_ACTUAL_ID), Some(ZoomChange::Actual));
        assert_eq!(zoom_change_for_id(ZOOM_IN_ID), Some(ZoomChange::In));
        assert_eq!(zoom_change_for_id(ZOOM_OUT_ID), Some(ZoomChange::Out));
        assert_eq!(zoom_change_for_id(CLOSE_SESSION_ID), None);
    }

    #[test]
    fn a_zoom_change_that_leads_nowhere_is_no_target() {
        assert_eq!(zoom_target(100, ZoomChange::In), Some(115));
        assert_eq!(zoom_target(100, ZoomChange::Out), Some(85));
        assert_eq!(zoom_target(150, ZoomChange::Actual), Some(100));
        assert_eq!(zoom_target(100, ZoomChange::Actual), None);
        assert_eq!(zoom_target(200, ZoomChange::In), None);
        assert_eq!(zoom_target(75, ZoomChange::Out), None);
    }

    #[test]
    fn the_zoom_accelerators_are_valid() {
        // Tauri drops an accelerator string it cannot parse without a word.
        #[cfg(target_os = "macos")]
        let placeholder = [ZOOM_IN_PLACEHOLDER_ACCELERATOR];
        #[cfg(not(target_os = "macos"))]
        let placeholder: [&str; 0] = [];
        for accelerator in ["CmdOrCtrl+0", "CmdOrCtrl+Minus"]
            .into_iter()
            .chain(placeholder)
        {
            assert!(
                accelerator
                    .parse::<muda::accelerator::Accelerator>()
                    .is_ok(),
                "{accelerator}"
            );
        }
    }

    #[test]
    fn every_menu_text_is_fully_filled_in_every_language() {
        for lang in Lang::ALL {
            for message in Message::ALL.iter().filter(|m| m.key().starts_with("menu.")) {
                let text = label(*message, lang, "serpiff");
                assert!(!text.is_empty(), "{}", message.key());
                assert!(!text.contains(['{', '}']), "{}: {text}", message.key());
            }
        }
    }
}
