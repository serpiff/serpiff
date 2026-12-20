//! The menu bar of a Windows window (docs/design.md §17 「メニュー」, §109): File / Session / View / Help, built from
//! the same ids, dictionary texts and handlers as the macOS menu (`menu.rs`). What macOS keeps in the App menu moves
//! to File (`Language`, `Exit`) and Help (`Check for Updates…`, `About`). There is no Edit menu (the page's own
//! clipboard keys work in the webview), no Window menu (no second window, §89), and no `Open at Login` (§17: the app
//! ends when its window closes).
//!
//! The accelerators are Ctrl ones (`CmdOrCtrl`). A menu accelerator takes its key before the page sees it, so a page
//! that wants `Ctrl+W` itself (a terminal's readline) does not get it; `Close Session` has it by the design. `Close
//! Window` has none.
//!
//! The layout is plain data ([`SECTIONS`]), so which items the bar has, and their keys, are tested without a window
//! (the module is compiled on macOS too for that; only Windows builds the bar).
#![cfg_attr(target_os = "macos", allow(dead_code))]

use serpiff_i18n::{Lang, Message};
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use super::{
    CHECK_UPDATES_ID, CHROME_EXTENSION_ID, CLOSE_SESSION_ID, CLOSE_WINDOW_ID, CloseSessionItem,
    LICENSE_AGREEMENT_ID, Localized, MenuLocale, PRIVACY_POLICY_ID, THIRD_PARTY_LICENSES_ID,
    Target, UpdaterItem, ZOOM_ACTUAL_ID, ZOOM_IN_ID, ZOOM_OUT_ID, ZoomMenu, label,
    language_submenu, track,
};
use crate::updater::{self, MenuState};

const EXIT_ID: &str = "file-exit";
const ABOUT_ID: &str = "help-about";

/// One item of the bar that a click is handled for by id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ItemSpec {
    id: &'static str,
    message: Message,
    accelerator: Option<&'static str>,
    /// Whether it can be chosen when built. `Close Session` and the zoom items wait for the page and for the saved
    /// zoom (`apply_window_items`, `sync_zoom`).
    enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Entry {
    Item(ItemSpec),
    /// `File > Language` (`language_submenu`).
    Language,
    /// `Help > Check for Updates…`: its text follows the update run as well as the language.
    CheckForUpdates,
    Separator,
}

const fn item(
    id: &'static str,
    message: Message,
    accelerator: Option<&'static str>,
    enabled: bool,
) -> Entry {
    Entry::Item(ItemSpec {
        id,
        message,
        accelerator,
        enabled,
    })
}

struct Section {
    heading: Message,
    entries: &'static [Entry],
}

/// The bar, left to right.
const SECTIONS: &[Section] = &[
    Section {
        heading: Message::MenuFile,
        entries: &[
            // No key: closing the last window ends the app and stops the terminals and chats, so a slip from Ctrl+W must not do
            // it (Alt+F4 is the system's).
            item(CLOSE_WINDOW_ID, Message::MenuFileCloseWindow, None, true),
            Entry::Language,
            Entry::Separator,
            item(EXIT_ID, Message::MenuFileExit, None, true),
        ],
    },
    Section {
        heading: Message::MenuSession,
        entries: &[item(
            CLOSE_SESSION_ID,
            Message::MenuSessionClose,
            Some("CmdOrCtrl+W"),
            false,
        )],
    },
    Section {
        heading: Message::MenuView,
        entries: &[
            item(
                ZOOM_ACTUAL_ID,
                Message::MenuViewActualSize,
                Some("CmdOrCtrl+0"),
                false,
            ),
            // Windows matches the accelerator against the virtual key: `Equal` is VK_OEM_PLUS, so this is Ctrl+= on a US keyboard
            // (and Ctrl+; on a JIS one). Ctrl++ and the JIS `=` come to the page as keys, which hands them to `zoom_in`
            // (`web/src/lib/zoomKeys.ts`).
            item(
                ZOOM_IN_ID,
                Message::MenuViewZoomIn,
                Some("CmdOrCtrl+Equal"),
                false,
            ),
            item(
                ZOOM_OUT_ID,
                Message::MenuViewZoomOut,
                Some("CmdOrCtrl+Minus"),
                false,
            ),
        ],
    },
    Section {
        heading: Message::MenuHelp,
        entries: &[
            Entry::CheckForUpdates,
            item(
                CHROME_EXTENSION_ID,
                Message::MenuHelpChromeExtension,
                None,
                true,
            ),
            Entry::Separator,
            item(
                THIRD_PARTY_LICENSES_ID,
                Message::MenuHelpThirdPartyLicenses,
                None,
                true,
            ),
            item(
                LICENSE_AGREEMENT_ID,
                Message::MenuHelpLicenseAgreement,
                None,
                true,
            ),
            item(
                PRIVACY_POLICY_ID,
                Message::MenuHelpPrivacyPolicy,
                None,
                true,
            ),
            Entry::Separator,
            item(ABOUT_ID, Message::MenuAppAbout, None, true),
        ],
    },
];

/// Builds the bar. The texts start in English; `set_language` rewrites them once the server has read the setting.
pub fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let name = app.package_info().name.clone();
    let lang = Lang::En;
    let text = |m: Message| label(m, lang, &name);
    let mut entries: Vec<(Target, Message)> = Vec::new();
    let mut zoom: [Option<MenuItem<Wry>>; 3] = [None, None, None];
    let mut submenus: Vec<Submenu<Wry>> = Vec::new();

    for section in SECTIONS {
        let mut items: Vec<Box<dyn IsMenuItem<Wry>>> = Vec::new();
        for entry in section.entries {
            match *entry {
                Entry::Item(spec) => {
                    let built = MenuItem::with_id(
                        app,
                        spec.id,
                        text(spec.message),
                        spec.enabled,
                        spec.accelerator,
                    )?;
                    track(&mut entries, Target::Item, &built, spec.message);
                    match spec.id {
                        CLOSE_SESSION_ID => {
                            app.manage(CloseSessionItem(built.clone()));
                        }
                        ZOOM_ACTUAL_ID => zoom[0] = Some(built.clone()),
                        ZOOM_IN_ID => zoom[1] = Some(built.clone()),
                        ZOOM_OUT_ID => zoom[2] = Some(built.clone()),
                        _ => {}
                    }
                    items.push(Box::new(built));
                }
                Entry::Language => {
                    items.push(Box::new(language_submenu(app, &text, &mut entries)?));
                }
                Entry::CheckForUpdates => {
                    // Not in `entries`: its text depends on the update state as well as the language.
                    let built = MenuItem::with_id(
                        app,
                        CHECK_UPDATES_ID,
                        updater::menu_label(lang, MenuState::Idle),
                        true,
                        None::<&str>,
                    )?;
                    app.manage(UpdaterItem(built.clone()));
                    items.push(Box::new(built));
                }
                Entry::Separator => items.push(Box::new(PredefinedMenuItem::separator(app)?)),
            }
        }
        let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|i| i.as_ref()).collect();
        let submenu = Submenu::with_items(app, text(section.heading), true, &refs)?;
        track(&mut entries, Target::Sub, &submenu, section.heading);
        submenus.push(submenu);
    }

    let [Some(actual), Some(zoom_in), Some(zoom_out)] = zoom else {
        unreachable!("the View section has the three zoom items");
    };
    app.manage(ZoomMenu {
        actual,
        zoom_in,
        zoom_out,
    });
    app.manage(MenuLocale(std::sync::Mutex::new(Localized {
        lang,
        name: name.clone(),
        updater: MenuState::Idle,
        entries,
    })));

    let refs: Vec<&dyn IsMenuItem<Wry>> =
        submenus.iter().map(|s| s as &dyn IsMenuItem<Wry>).collect();
    Menu::with_items(app, &refs)
}

/// The items only this bar has. Whether `id` was one.
pub(super) fn on_event(app: &AppHandle, id: &str) -> bool {
    match id {
        // The same exit as the title bar's last window closing and `quit_app`: `ExitRequested` writes the Quit marks and
        // stops the server.
        EXIT_ID => app.exit(0),
        ABOUT_ID => show_about(app),
        _ => return false,
    }
    true
}

/// The body of the About dialog: the name and version, and the copyright line when the bundle has one.
fn about_text(name: &str, version: &str, copyright: Option<&str>) -> String {
    match copyright.filter(|c| !c.is_empty()) {
        Some(copyright) => format!("{name} {version}\n\n{copyright}"),
        None => format!("{name} {version}"),
    }
}

/// `Help > About serpiff`: a notice with the version. muda's own About item on Windows is an English-only message box,
/// so this is the plugin's dialog with the title in the display language.
fn show_about(app: &AppHandle) {
    let name = app.package_info().name.clone();
    let version = app.package_info().version.to_string();
    let lang = crate::ui_lang::current(app);
    app.dialog()
        .message(about_text(
            &name,
            &version,
            app.config().bundle.copyright.as_deref(),
        ))
        .title(label(Message::MenuAppAbout, lang, &name))
        .kind(MessageDialogKind::Info)
        .show(|_| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    fn items() -> Vec<ItemSpec> {
        SECTIONS
            .iter()
            .flat_map(|s| s.entries)
            .filter_map(|e| match e {
                Entry::Item(spec) => Some(*spec),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn the_bar_is_file_session_view_help() {
        let headings: Vec<_> = SECTIONS.iter().map(|s| s.heading).collect();
        assert_eq!(
            headings,
            [
                Message::MenuFile,
                Message::MenuSession,
                Message::MenuView,
                Message::MenuHelp
            ]
        );
    }

    #[test]
    fn file_has_close_window_language_and_exit() {
        let file = SECTIONS[0].entries;
        assert_eq!(file.len(), 4);
        assert!(matches!(file[0], Entry::Item(s) if s.id == CLOSE_WINDOW_ID));
        assert_eq!(file[1], Entry::Language);
        assert_eq!(file[2], Entry::Separator);
        assert!(matches!(file[3], Entry::Item(s) if s.id == EXIT_ID));
    }

    #[test]
    fn help_has_the_updates_item_the_links_and_about() {
        let help = SECTIONS[3].entries;
        assert_eq!(help[0], Entry::CheckForUpdates);
        let ids: Vec<_> = help
            .iter()
            .filter_map(|e| match e {
                Entry::Item(s) => Some(s.id),
                _ => None,
            })
            .collect();
        assert_eq!(
            ids,
            [
                CHROME_EXTENSION_ID,
                THIRD_PARTY_LICENSES_ID,
                LICENSE_AGREEMENT_ID,
                PRIVACY_POLICY_ID,
                ABOUT_ID
            ]
        );
    }

    #[test]
    fn the_keys_are_the_documented_ctrl_ones() {
        let key = |id: &str| {
            items()
                .into_iter()
                .find(|s| s.id == id)
                .unwrap()
                .accelerator
        };
        // Closing the window has no key on Windows (see `SECTIONS`).
        assert_eq!(key(CLOSE_WINDOW_ID), None);
        assert_eq!(key(CLOSE_SESSION_ID), Some("CmdOrCtrl+W"));
        assert_eq!(key(ZOOM_ACTUAL_ID), Some("CmdOrCtrl+0"));
        assert_eq!(key(ZOOM_IN_ID), Some("CmdOrCtrl+Equal"));
        assert_eq!(key(ZOOM_OUT_ID), Some("CmdOrCtrl+Minus"));
        assert_eq!(key(EXIT_ID), None);
    }

    #[test]
    fn every_accelerator_parses() {
        // Tauri drops a string it cannot parse without a word.
        for spec in items() {
            if let Some(accelerator) = spec.accelerator {
                assert!(
                    accelerator
                        .parse::<muda::accelerator::Accelerator>()
                        .is_ok(),
                    "{accelerator}"
                );
            }
        }
    }

    #[test]
    fn the_ids_are_distinct() {
        let mut ids: Vec<_> = items().iter().map(|s| s.id).collect();
        ids.push(CHECK_UPDATES_ID);
        let count = ids.len();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), count);
    }

    #[test]
    fn the_items_that_wait_for_the_app_start_disabled() {
        for spec in items() {
            let waits =
                [CLOSE_SESSION_ID, ZOOM_ACTUAL_ID, ZOOM_IN_ID, ZOOM_OUT_ID].contains(&spec.id);
            assert_eq!(spec.enabled, !waits, "{}", spec.id);
        }
    }

    #[test]
    fn the_items_windows_does_not_have_are_not_in_the_bar() {
        // Open at Login (no residency, §17) and the second window (§89) are macOS only (§109).
        for spec in items() {
            assert!(
                !matches!(
                    spec.message,
                    Message::MenuAppOpenAtLogin
                        | Message::MenuWindowOpenDevelopInNewWindow
                        | Message::MenuWindowOpenReviewInNewWindow
                        | Message::MenuAppQuit
                ),
                "{}",
                spec.id
            );
        }
    }

    #[test]
    fn exit_and_about_read_as_the_mock_does() {
        assert_eq!(label(Message::MenuFileExit, Lang::En, "serpiff"), "Exit");
        assert_eq!(label(Message::MenuFileExit, Lang::Ja, "serpiff"), "終了");
        assert_eq!(
            label(Message::MenuAppAbout, Lang::En, "serpiff"),
            "About serpiff"
        );
    }

    #[test]
    fn the_about_text_names_the_version_and_the_copyright() {
        assert_eq!(
            about_text("serpiff", "0.5.7", Some("Copyright (c) 2026 X")),
            "serpiff 0.5.7\n\nCopyright (c) 2026 X"
        );
        assert_eq!(about_text("serpiff", "0.5.7", None), "serpiff 0.5.7");
        assert_eq!(about_text("serpiff", "0.5.7", Some("")), "serpiff 0.5.7");
    }
}
