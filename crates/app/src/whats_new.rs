//! The mark that an update is just done (docs/design.md §17 「更新の後の変更点の表示」): the old
//! version writes `<state>/updated-to` with the new version right before the relaunch, and the
//! new one reads it (and deletes it) at launch. The mark's functions take the directory, so
//! tests do not touch the real state directory.

use std::path::Path;
use std::sync::{Arc, Mutex};

/// The mark's file name inside `<state>`.
const MARK_FILE: &str = "updated-to";

/// Writes `version` as the mark. The caller only logs a failure: the update goes on.
pub fn write_mark(state_dir: &Path, version: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(state_dir)?;
    std::fs::write(state_dir.join(MARK_FILE), version)
}

/// Reads the mark and deletes it whenever it could be read. The version to show is the mark's
/// content (surrounding whitespace trimmed) only when it equals `own_version`; a different one
/// (the install failed and the old version started), no mark or an unreadable one is `None`.
pub fn take_mark(state_dir: &Path, own_version: &str) -> Option<String> {
    let path = state_dir.join(MARK_FILE);
    let content = std::fs::read_to_string(&path);
    // Whatever made it unreadable (not UTF-8, a directory), try to delete it; only a missing
    // file needs nothing.
    if !matches!(&content, Err(e) if e.kind() == std::io::ErrorKind::NotFound)
        && let Err(e) = std::fs::remove_file(&path)
    {
        tracing::warn!(error = %e, "failed to delete the updated-to mark");
    }
    let content = content.ok()?;
    let version = content.trim();
    (version == own_version).then(|| version.to_string())
}

/// The `GET /api/whats-new` hook: gives the version once, then nothing.
pub fn hook(version: Option<String>) -> serpiff_server::WhatsNewHook {
    let slot = Arc::new(Mutex::new(version));
    Arc::new(move || slot.lock().unwrap_or_else(|e| e.into_inner()).take())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_mark_shows_nothing() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(take_mark(dir.path(), "0.2.7"), None);
    }

    #[test]
    fn a_restart_of_the_same_version_without_a_mark_shows_nothing() {
        let dir = tempfile::tempdir().unwrap();
        write_mark(dir.path(), "0.2.7").unwrap();
        assert!(take_mark(dir.path(), "0.2.7").is_some());
        assert_eq!(take_mark(dir.path(), "0.2.7"), None);
    }

    #[test]
    fn an_unreadable_mark_shows_nothing_but_is_deleted() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(MARK_FILE), [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(take_mark(dir.path(), "0.2.7"), None);
        assert!(!dir.path().join(MARK_FILE).exists());
    }

    #[test]
    fn a_mark_of_our_version_is_taken_and_deleted() {
        let dir = tempfile::tempdir().unwrap();
        write_mark(dir.path(), "0.2.7").unwrap();
        assert_eq!(take_mark(dir.path(), "0.2.7").as_deref(), Some("0.2.7"));
        assert!(!dir.path().join(MARK_FILE).exists());
        // The relaunch after that has no mark.
        assert_eq!(take_mark(dir.path(), "0.2.7"), None);
    }

    #[test]
    fn a_mark_of_another_version_shows_nothing_but_is_deleted() {
        let dir = tempfile::tempdir().unwrap();
        write_mark(dir.path(), "0.2.8").unwrap();
        assert_eq!(take_mark(dir.path(), "0.2.7"), None);
        assert!(!dir.path().join(MARK_FILE).exists());
    }

    #[test]
    fn surrounding_whitespace_is_ignored() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(MARK_FILE), " 0.2.7\n").unwrap();
        assert_eq!(take_mark(dir.path(), "0.2.7").as_deref(), Some("0.2.7"));
    }

    #[test]
    fn write_creates_the_directory() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        write_mark(&state, "0.2.7").unwrap();
        assert_eq!(take_mark(&state, "0.2.7").as_deref(), Some("0.2.7"));
    }

    #[test]
    fn the_hook_gives_the_version_once() {
        let take = hook(Some("0.2.7".into()));
        assert_eq!(take().as_deref(), Some("0.2.7"));
        assert_eq!(take(), None);
        assert_eq!(hook(None)(), None);
    }
}
