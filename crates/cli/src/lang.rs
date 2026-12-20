//! The language of `serp`'s messages (docs/design.md §44 "`serp` の文言（Issue #858）").
//!
//! The server writes the language in use to `server.json`; `serp` uses the one it read there.
//! While it has not read one (the server is not running, or `server.json` is unreadable) it asks
//! the OS, the one exception to "only use what the server decided". Once a `server.json` of a live
//! process has been read in a run, that language is kept for the rest of the run (so a message
//! after `wait_for_start` follows the language of the server that just came up). A leftover of a
//! dead process is not remembered.

#[cfg(not(test))]
use std::sync::Mutex;

use std::path::Path;

use serpiff_core::server_file::{self, ServerFile};
use serpiff_i18n::{Lang, Message};

/// The language of the `server.json` of a live process read in this run; `None` until one has
/// been read.
#[cfg(not(test))]
static SERVER_LANG: Mutex<Option<Lang>> = Mutex::new(None);

// The unit tests of one process run side by side (this per-thread copy only holds for a test that
// runs on one thread: not for a `multi_thread` tokio test), so each test thread (a `#[tokio::test]` runs
// on its own) keeps its own, and a test that reads a `server.json` does not change the language
// of the others.
#[cfg(test)]
thread_local! {
    static SERVER_LANG: std::cell::Cell<Option<Lang>> = const { std::cell::Cell::new(None) };
}

#[cfg(not(test))]
fn set_remembered(lang: Lang) {
    *SERVER_LANG.lock().unwrap_or_else(|e| e.into_inner()) = Some(lang);
}

#[cfg(not(test))]
fn remembered() -> Option<Lang> {
    *SERVER_LANG.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
fn set_remembered(lang: Lang) {
    SERVER_LANG.with(|c| c.set(Some(lang)));
}

#[cfg(test)]
pub(crate) fn remembered() -> Option<Lang> {
    SERVER_LANG.with(|c| c.get())
}

/// The language to use for a `server.json` read (`None`: not read), asking the OS when there is
/// none. Pure apart from the OS lookup, which is injected.
pub fn pick(server: Option<&ServerFile>, os: impl FnOnce() -> Lang) -> Lang {
    server.map_or_else(os, |s| s.language)
}

/// Remembers the language of a `server.json` whose process is alive, for the rest of the run.
/// The caller has checked that its pid is alive.
pub fn remember(server: &ServerFile) {
    set_remembered(pick(Some(server), Lang::from_os));
}

/// The language of the `server.json` at `path` when it can be read and names a live process
/// (`alive`), so a stale file from a crash does not decide. Reads the file only: no request.
fn language_of_file(path: &Path, alive: impl Fn(u32) -> bool) -> Option<Lang> {
    let file = server_file::read(path).ok().flatten()?;
    alive(file.pid).then_some(file.language)
}

/// Tries [`language_of_file`] on the real `server.json` once per run, before anything has been
/// connected to (usage errors come first), and remembers what it found. Not in the unit tests,
/// which must not read the developer's own state directory.
#[cfg(not(test))]
fn try_server_file_once() {
    use std::sync::atomic::{AtomicBool, Ordering};
    static TRIED: AtomicBool = AtomicBool::new(false);
    if TRIED.swap(true, Ordering::SeqCst) {
        return;
    }
    let path = server_file::server_file_path(&serpiff_core::config::dirs());
    if let Some(lang) = language_of_file(&path, crate::proc::pid_alive) {
        set_remembered(lang);
    }
}

#[cfg(test)]
fn try_server_file_once() {}

/// The language `serp` speaks now: the remembered server language, else (read once from
/// `server.json`, when the server is running) that one, else the OS's.
pub fn current() -> Lang {
    if remembered().is_none() {
        try_server_file_once();
    }
    remembered().unwrap_or_else(Lang::from_os)
}

/// A message in the language `serp` speaks now ([`current`]). Pure functions that a test
/// calls take the language as an argument and use `Message::format` directly instead.
pub fn t(message: Message, params: &[(&str, &str)]) -> String {
    message.format(current(), params)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serpiff_core::server_file::ServerKind;

    fn file(language: Lang) -> ServerFile {
        ServerFile {
            pid: 1,
            kind: ServerKind::Serve,
            port: 1,
            token: None,
            version: "0".to_string(),
            api: Some(1),
            language,
        }
    }

    #[test]
    fn a_read_server_file_decides_and_otherwise_the_os_does() {
        assert_eq!(
            pick(Some(&file(Lang::Ja)), || panic!("asked the OS")),
            Lang::Ja
        );
        assert_eq!(
            pick(Some(&file(Lang::En)), || panic!("asked the OS")),
            Lang::En
        );
        assert_eq!(pick(None, || Lang::Ja), Lang::Ja);
        assert_eq!(pick(None, || Lang::En), Lang::En);
    }

    #[test]
    fn a_live_server_file_decides_before_any_connection() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("server.json");
        assert_eq!(language_of_file(&path, |_| true), None);
        server_file::write(&path, &file(Lang::Ja)).unwrap();
        assert_eq!(language_of_file(&path, |_| true), Some(Lang::Ja));
        // A file of a dead process is a leftover.
        assert_eq!(language_of_file(&path, |_| false), None);
    }

    #[test]
    fn the_language_read_last_is_the_one_kept() {
        // One test owns the static: the order matters.
        remember(&file(Lang::Ja));
        assert_eq!(current(), Lang::Ja);
        remember(&file(Lang::En));
        assert_eq!(current(), Lang::En);
    }
}
