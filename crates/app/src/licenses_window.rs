//! The `Help` windows that show a page of the web build: `Third-Party Licenses`
//! (docs/design.md §22 「依存のライセンス」) and `License Agreement` /
//! `Privacy Policy` (§22 「使用許諾契約書とプライバシーポリシーへの同意」).
//!
//! The pages are `third-party-licenses.html` (`third-party-licenses.ja.html` in Japanese) and
//! `legal.html?doc=eula|privacy` in the web build, served by the embedded server like the rest of the UI.
//! Each opens in its own window with its own label (`licenses`, `legal-eula`,
//! `legal-privacy`), so the review window keeps its state and an open
//! document is brought to the front instead of opened twice. Those labels are
//! deliberately absent from `on_listening`'s `add_capability` (which names
//! the app windows only): a page that shows license or agreement texts needs no Tauri
//! IPC, and gets none.

use std::net::SocketAddr;

use serpiff_i18n::{Lang, Message};
use tauri::webview::WebviewWindowBuilder;
use tauri::{AppHandle, Manager, WebviewUrl};

/// A page this module can open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page {
    ThirdPartyLicenses,
    LicenseAgreement,
    PrivacyPolicy,
}

impl Page {
    pub const ALL: [Page; 3] = [
        Page::ThirdPartyLicenses,
        Page::LicenseAgreement,
        Page::PrivacyPolicy,
    ];

    fn label(self) -> &'static str {
        match self {
            Page::ThirdPartyLicenses => "licenses",
            Page::LicenseAgreement => "legal-eula",
            Page::PrivacyPolicy => "legal-privacy",
        }
    }

    /// The path in `lang`. Only the licenses page has one file per language (the build writes
    /// both, docs/design.md §44 "アプリの窓の題とライセンスのページ"); `legal.html` picks its
    /// language in the page.
    fn path(self, lang: Lang) -> &'static str {
        match (self, lang) {
            (Page::ThirdPartyLicenses, Lang::En) => "/third-party-licenses.html",
            (Page::ThirdPartyLicenses, Lang::Ja) => "/third-party-licenses.ja.html",
            (Page::LicenseAgreement | Page::PrivacyPolicy, _) => "/legal.html",
        }
    }

    /// The `?doc=` of `legal.html`; `None` for the licenses page.
    fn doc(self) -> Option<&'static str> {
        match self {
            Page::ThirdPartyLicenses => None,
            Page::LicenseAgreement => Some("eula"),
            Page::PrivacyPolicy => Some("privacy"),
        }
    }

    /// The window title in `lang`: the Help menu's word for the page.
    fn title(self, lang: Lang) -> &'static str {
        match self {
            Page::ThirdPartyLicenses => Message::MenuHelpThirdPartyLicenses,
            Page::LicenseAgreement => Message::MenuHelpLicenseAgreement,
            Page::PrivacyPolicy => Message::MenuHelpPrivacyPolicy,
        }
        .text(lang)
    }

    /// The name for the log, which is always English.
    fn log_name(self) -> &'static str {
        self.title(Lang::En)
    }
}

/// The embedded server's address, kept so the menu can build the page URL.
pub struct ServerAddr(pub SocketAddr);

fn page_url(addr: SocketAddr, page: Page, lang: Lang) -> tauri::Url {
    let query = page.doc().map_or(String::new(), |d| format!("?doc={d}"));
    format!("http://{addr}{}{query}", page.path(lang))
        .parse()
        .expect("addr and path make a valid URL")
}

/// Whether `url` is `page` itself (an in-page `#anchor` included), in either language: the
/// licenses window is moved to the other file when the language changes, and that move goes
/// through `on_navigation`. Compared by scheme/host/port/path (and `doc` for the legal pages),
/// like `is_own_origin` in `main.rs`.
fn is_page(url: &tauri::Url, addr: SocketAddr, page: Page) -> bool {
    let doc = url
        .query_pairs()
        .find(|(k, _)| k == "doc")
        .map(|(_, v)| v.into_owned());
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(addr.port())
        && Lang::ALL.iter().any(|&l| url.path() == page.path(l))
        && doc.as_deref() == page.doc()
}

/// Closes the page window that is the focused one, and says whether it did.
/// `Close Window` and `Close Session` act on the focused app window, so with such a window in
/// front the menu calls this first and stops when it returns `true`.
pub fn close_if_focused(app: &AppHandle) -> bool {
    for page in Page::ALL {
        let Some(window) = app.get_webview_window(page.label()) else {
            continue;
        };
        if window.is_focused().unwrap_or(false) {
            let _ = window.close();
            return true;
        }
    }
    false
}

/// Destroys the page windows if open. Called when the last app window closes, so the
/// process ends (it only exits once no window is left).
pub fn destroy(app: &AppHandle) {
    for page in Page::ALL {
        if let Some(window) = app.get_webview_window(page.label()) {
            let _ = window.destroy();
        }
    }
}

/// The language of the licenses page `url` is, `None` for any other URL.
fn licenses_url_lang(url: &tauri::Url) -> Option<Lang> {
    Lang::ALL
        .into_iter()
        .find(|&l| url.path() == Page::ThirdPartyLicenses.path(l))
}

/// Whether the licenses window showing `current` must move to the page of `lang`: only when it
/// is on the other language's file. A URL that is not a licenses page is left alone.
fn needs_move(current: &tauri::Url, lang: Lang) -> bool {
    licenses_url_lang(current).is_some_and(|l| l != lang)
}

/// Follows a change of the display language (docs/design.md §44 "アプリの窓の題とライセンスのページ"):
/// retitles the open windows and moves the licenses window to the page of `lang` when it shows
/// the other one (the scroll position is lost). Main thread; closed windows are skipped.
///
/// The decision reads `window.url()`, so when the language changes twice in a short time the
/// WKWebView's URL may not yet reflect the earlier `navigate` and the second move can be missed.
/// That is rare (the hook comes serially, once per settings re-read) and accepted: no state is
/// kept for it.
pub fn set_language(app: &AppHandle, lang: Lang) {
    for page in Page::ALL {
        let Some(window) = app.get_webview_window(page.label()) else {
            continue;
        };
        let _ = window.set_title(page.title(lang));
        if page != Page::ThirdPartyLicenses {
            continue;
        }
        let Some(addr) = app.try_state::<ServerAddr>().map(|s| s.0) else {
            continue;
        };
        let moves = window.url().is_ok_and(|current| needs_move(&current, lang));
        if moves && let Err(e) = window.navigate(page_url(addr, page, lang)) {
            tracing::warn!(error = %e, "failed to move the licenses window to the new language");
        }
    }
}

/// Shows `page`'s window, creating it the first time. Main thread: the menu event.
pub fn open(app: &AppHandle, page: Page) {
    if let Some(window) = app.get_webview_window(page.label()) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let Some(addr) = app.try_state::<ServerAddr>().map(|s| s.0) else {
        tracing::info!(
            "{} requested before the server address was known; ignoring",
            page.log_name()
        );
        return;
    };
    let lang = crate::ui_lang::current(app);
    let built = WebviewWindowBuilder::new(
        app,
        page.label(),
        WebviewUrl::External(page_url(addr, page, lang)),
    )
    .title(page.title(lang))
    .inner_size(900.0, 700.0)
    .min_inner_size(480.0, 320.0)
    // The window never navigates away from the page: a link in a license
    // text (or a `Source:` URL) opens in the system browser instead, as
    // in the main window (docs/design.md §17 「外部リンク」). Only http(s)
    // may leave; any other scheme is refused with no side effect.
    .on_navigation(move |url| {
        if is_page(url, addr, page) {
            return true;
        }
        if matches!(url.scheme(), "http" | "https") {
            let target = url.to_string();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = tauri_plugin_opener::open_url(&target, None::<&str>) {
                    tracing::warn!(error = %e, url = %target, "failed to open external link");
                }
            });
        }
        false
    })
    .build();
    match built {
        Ok(window) => {
            // The Windows menu bar belongs to the app windows: Tauri puts the app's menu on every window, and these two have
            // no use for File / Session / View (docs/design.md §109). A no-op on macOS, where the menu is the application's.
            #[cfg(not(target_os = "macos"))]
            if let Err(e) = window.remove_menu() {
                tracing::warn!(error = %e, "failed to take the menu bar off the {} window", page.log_name());
            }
            // Same zoom as `main` (docs/design.md §57 「保存」).
            crate::zoom::apply(&window, crate::zoom::current(app));
        }
        Err(e) => tracing::warn!(error = %e, "failed to open the {} window", page.log_name()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LICENSES: Page = Page::ThirdPartyLicenses;

    fn addr(port: u16) -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], port))
    }

    fn url(s: &str) -> tauri::Url {
        s.parse().expect("valid url")
    }

    const EN: Lang = Lang::En;
    const JA: Lang = Lang::Ja;

    #[test]
    fn page_url_is_the_html_on_the_servers_origin() {
        assert_eq!(
            page_url(addr(4000), LICENSES, EN).as_str(),
            "http://127.0.0.1:4000/third-party-licenses.html"
        );
        assert_eq!(
            page_url(addr(4000), LICENSES, JA).as_str(),
            "http://127.0.0.1:4000/third-party-licenses.ja.html"
        );
        // The legal pages are the same file in both languages.
        for lang in Lang::ALL {
            assert_eq!(
                page_url(addr(4000), Page::LicenseAgreement, lang).as_str(),
                "http://127.0.0.1:4000/legal.html?doc=eula"
            );
            assert_eq!(
                page_url(addr(4000), Page::PrivacyPolicy, lang).as_str(),
                "http://127.0.0.1:4000/legal.html?doc=privacy"
            );
        }
    }

    #[test]
    fn titles_are_the_help_menus_words_in_each_language() {
        assert_eq!(LICENSES.title(EN), "Third-Party Licenses");
        assert_eq!(LICENSES.title(JA), "サードパーティのライセンス");
        assert_eq!(Page::LicenseAgreement.title(EN), "License Agreement");
        assert_eq!(Page::LicenseAgreement.title(JA), "使用許諾契約書");
        assert_eq!(Page::PrivacyPolicy.title(EN), "Privacy Policy");
        assert_eq!(Page::PrivacyPolicy.title(JA), "プライバシーポリシー");
        assert_eq!(LICENSES.log_name(), "Third-Party Licenses");
    }

    #[test]
    fn is_page_allows_the_page_and_its_anchors_only() {
        let a = addr(4000);
        for lang in Lang::ALL {
            assert!(is_page(&page_url(a, LICENSES, lang), a, LICENSES));
        }
        assert!(is_page(
            &url("http://127.0.0.1:4000/third-party-licenses.html#mit"),
            a,
            LICENSES
        ));
        assert!(is_page(
            &url("http://127.0.0.1:4000/third-party-licenses.ja.html#mit"),
            a,
            LICENSES
        ));
        // The SPA, another port, a lookalike host and another site are not the page.
        assert!(!is_page(&url("http://127.0.0.1:4000/"), a, LICENSES));
        assert!(!is_page(
            &url("http://127.0.0.1:4001/third-party-licenses.html"),
            a,
            LICENSES
        ));
        assert!(!is_page(
            &url("http://127.0.0.1:4001/third-party-licenses.ja.html"),
            a,
            LICENSES
        ));
        assert!(!is_page(
            &url("http://127.0.0.1.evil.example:4000/third-party-licenses.html"),
            a,
            LICENSES
        ));
        assert!(!is_page(
            &url("https://github.com/servo/cssparser"),
            a,
            LICENSES
        ));
    }

    #[test]
    fn a_legal_window_stays_on_its_own_document() {
        let a = addr(4000);
        let eula = Page::LicenseAgreement;
        assert!(is_page(&page_url(a, eula, EN), a, eula));
        assert!(is_page(
            &url("http://127.0.0.1:4000/legal.html?doc=eula#5"),
            a,
            eula
        ));
        assert!(!is_page(&page_url(a, Page::PrivacyPolicy, EN), a, eula));
        assert!(!is_page(&url("http://127.0.0.1:4000/legal.html"), a, eula));
        assert!(!is_page(&page_url(a, eula, EN), a, LICENSES));
        assert!(!is_page(&page_url(a, eula, JA), a, LICENSES));
        // And a legal window cannot go to the licenses page in either language.
        for lang in Lang::ALL {
            assert!(!is_page(&page_url(a, LICENSES, lang), a, eula));
        }
    }

    #[test]
    fn the_licenses_window_moves_only_to_the_other_languages_page() {
        let a = addr(4000);
        let en = page_url(a, LICENSES, EN);
        let ja = page_url(a, LICENSES, JA);
        assert!(!needs_move(&en, EN));
        assert!(needs_move(&en, JA));
        assert!(needs_move(&ja, EN));
        assert!(!needs_move(&ja, JA));
        // An anchor does not change which file it is.
        assert!(needs_move(
            &url("http://127.0.0.1:4000/third-party-licenses.html#mit"),
            JA
        ));
        assert!(!needs_move(
            &url("http://127.0.0.1:4000/third-party-licenses.ja.html#mit"),
            JA
        ));
        // Not a licenses page (blank, legal): left alone.
        assert!(!needs_move(&url("about:blank"), JA));
        assert!(!needs_move(&page_url(a, Page::PrivacyPolicy, EN), JA));
    }

    #[test]
    fn windows_have_distinct_labels() {
        let labels: std::collections::HashSet<_> = Page::ALL.iter().map(|p| p.label()).collect();
        assert_eq!(labels.len(), Page::ALL.len());
    }
}
