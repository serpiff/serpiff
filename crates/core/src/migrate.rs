//! One-time migration of user data from the pre-rename `sabumiru`
//! directories to `serpiff`'s (Issue #363, docs/design.md §25 "移行").
//!
//! The app and `serve` call [`migrate_legacy_data`] at startup, before the
//! database is opened (and, in the app, before `app.log` is opened). Logging
//! may not be set up yet at that point, so the outcome comes back in a
//! [`Report`] that the caller emits with [`Report::log`] once `tracing` is
//! ready.
//!
//! Only items this product created are moved, one by one — never the whole
//! directory: on Windows the installer puts the app itself under
//! `%LOCALAPPDATA%\<productName>`, which overlaps the data directory.

use std::fs;
use std::path::{Path, PathBuf};

use crate::config::{self, Dirs};
use crate::error::Result;
use crate::git::run_git;
use crate::store::{RewrittenWorktree, Store};

/// The pre-rename database file name and its WAL sidecars.
const LEGACY_DB: &str = "sabumiru.db";
/// The refs the pre-rename version left in registered repositories.
const LEGACY_REF_PREFIX: &str = "refs/sabumiru/pr/";

/// Data items (under the data directory) that move as-is.
const DATA_ITEMS: [&str; 9] = [
    "worktrees",
    "lfs",
    "cargo-target",
    "kotlin-lsp",
    "swiftpm-scratch",
    "jdtls",
    "csharp",
    "cpp",
    "storybook",
];

/// How serious a [`Report`] entry is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    /// Something was moved or rewritten.
    Info,
    /// A failure that did not stop the migration.
    Warn,
}

/// What a migration did, in the order it happened, to be logged once
/// `tracing` is up.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    /// Every entry, oldest first.
    pub entries: Vec<(Level, String)>,
}

impl Report {
    fn info(&mut self, line: impl Into<String>) {
        self.entries.push((Level::Info, line.into()));
    }

    fn warn(&mut self, line: impl Into<String>) {
        self.entries.push((Level::Warn, line.into()));
    }

    /// The lines of one level, in order.
    pub fn lines(&self, level: Level) -> impl Iterator<Item = &str> {
        self.entries
            .iter()
            .filter(move |(l, _)| *l == level)
            .map(|(_, line)| line.as_str())
    }

    /// Emits every entry through `tracing`, in the order it happened.
    pub fn log(&self) {
        for (level, line) in &self.entries {
            match level {
                Level::Info => tracing::info!("{line}"),
                Level::Warn => tracing::warn!("{line}"),
            }
        }
    }
}

/// Migrates from the real environment's pre-rename default locations into
/// `new`. Does nothing when `SERPIFF_HOME` is set. Fails only when the
/// database itself could not be moved (starting on an empty database would
/// lose the user's data for good, since the next start finds `serpiff.db`
/// and never migrates again).
pub fn migrate_legacy_data(new: &Dirs) -> Result<Report> {
    match config::legacy_dirs() {
        Some(old) => migrate_from(&old, new),
        None => Ok(Report::default()),
    }
}

/// [`migrate_legacy_data`] with explicit directories.
pub(crate) fn migrate_from(old: &Dirs, new: &Dirs) -> Result<Report> {
    let mut report = Report::default();
    let new_db = new.data.join("serpiff.db");
    // `serpiff.db` existing is the "already migrated" mark, so the database
    // file itself is moved LAST (after its WAL sidecars): a failure midway
    // leaves no `serpiff.db` and the next start retries.
    let db_migrates = !new_db.exists() && old.data.join(LEGACY_DB).exists();

    if db_migrates {
        move_database(&old.data, &new.data, &mut report)?;
    }

    let mut worktrees_moved = false;
    for name in DATA_ITEMS {
        let moved = move_item(&old.data.join(name), &new.data.join(name), &mut report);
        worktrees_moved |= moved && name == "worktrees";
    }
    move_item(
        &old.config.join("config.toml"),
        &new.config.join("config.toml"),
        &mut report,
    );
    move_item(
        &old.state.join("app.log"),
        &new.state.join("app.log"),
        &mut report,
    );

    // Stored paths, worktree links and old refs are fixed whenever the
    // database or the worktrees moved in this run. The prefix rewrite is
    // idempotent; and when `worktrees/` only moves in a later run than the
    // database (the paths were rewritten earlier, to places that did not
    // exist yet), every session worktree under the new root is repaired too,
    // not only the ones rewritten just now.
    if (db_migrates || worktrees_moved) && new_db.exists() {
        rewrite_and_clean(&old.data, &new.data, &new_db, worktrees_moved, &mut report);
    }

    // The Windows state directory lives under the data directory, so state
    // goes first. `remove_dir` only removes an empty directory.
    for dir in [&old.state, &old.config, &old.data] {
        if dir.is_dir() && fs::remove_dir(dir).is_ok() {
            report.info(format!("removed the empty directory {}", dir.display()));
        }
    }
    Ok(report)
}

/// Moves `sabumiru.db` and its WAL sidecars into `new_data`, the database
/// file last (so `serpiff.db` appearing means the move finished).
///
/// A destination file is deleted only when the old side has the matching
/// file (Windows' `rename` does not overwrite), and all deletions precede
/// every move, so a failure there loses nothing. A sidecar already at the
/// destination with no old counterpart is kept: it is most likely one an
/// earlier, interrupted run moved (a failed move is rolled back, so this
/// remains only after a killed process or a rollback that itself failed),
/// and deleting it would lose data.
fn move_database(old_data: &Path, new_data: &Path, report: &mut Report) -> Result<()> {
    move_database_with(old_data, new_data, report, |from, to| fs::rename(from, to))
}

/// [`move_database`] with the rename injectable, so a failure of one
/// particular move can be tested. When a move fails, the ones already done in
/// this call are moved back in reverse order, so no half-moved state is left
/// (an old app started again would otherwise meet a stale WAL); if putting
/// one back fails too, the error says which files stayed moved.
fn move_database_with(
    old_data: &Path,
    new_data: &Path,
    report: &mut Report,
    rename: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> Result<()> {
    fs::create_dir_all(new_data)?;
    let pairs: Vec<(PathBuf, PathBuf)> = ["-wal", "-shm", ""]
        .iter()
        .map(|suffix| {
            (
                old_data.join(format!("{LEGACY_DB}{suffix}")),
                new_data.join(format!("serpiff.db{suffix}")),
            )
        })
        .filter(|(from, _)| from.exists())
        .collect();
    for (_, to) in &pairs {
        if to.exists() {
            fs::remove_file(to).map_err(|e| io_context("remove", to, None, e))?;
        }
    }
    let mut done: Vec<&(PathBuf, PathBuf)> = Vec::new();
    for pair in &pairs {
        let (from, to) = pair;
        if let Err(e) = rename(from, to) {
            let mut stuck = Vec::new();
            for (from, to) in done.iter().rev() {
                // Never overwrite something that took the old name meanwhile.
                if from.exists() || fs::rename(to, from).is_err() {
                    stuck.push(to.display().to_string());
                }
            }
            let mut err = io_context("move", from, Some(to), e);
            if !stuck.is_empty() {
                err = std::io::Error::new(
                    err.kind(),
                    format!(
                        "{err}; could not move these back, they stay at the new location: {}",
                        stuck.join(", ")
                    ),
                );
            }
            return Err(err.into());
        }
        done.push(pair);
    }
    for (from, to) in pairs.iter() {
        report.info(moved_line(from, to));
    }
    Ok(())
}

/// An I/O error that names the paths involved.
fn io_context(verb: &str, from: &Path, to: Option<&Path>, e: std::io::Error) -> std::io::Error {
    let what = match to {
        Some(to) => format!(
            "could not {verb} {} to {}: {e}",
            from.display(),
            to.display()
        ),
        None => format!("could not {verb} {}: {e}", from.display()),
    };
    std::io::Error::new(e.kind(), what)
}

/// Renames `from` to `to` (creating `to`'s parent) unless `from` is absent
/// or `to` already exists. Returns whether it moved.
fn move_item(from: &Path, to: &Path, report: &mut Report) -> bool {
    if !from.exists() {
        return false;
    }
    if to.exists() {
        report.info(format!(
            "left {} in place: {} already exists",
            from.display(),
            to.display()
        ));
        return false;
    }
    if let Some(parent) = to.parent()
        && let Err(e) = fs::create_dir_all(parent)
    {
        report.warn(format!(
            "could not create {} to move {}: {e}",
            parent.display(),
            from.display()
        ));
        return false;
    }
    match fs::rename(from, to) {
        Ok(()) => {
            report.info(moved_line(from, to));
            true
        }
        Err(e) => {
            report.warn(format!(
                "could not move {} to {}: {e}",
                from.display(),
                to.display()
            ));
            false
        }
    }
}

fn moved_line(from: &Path, to: &Path) -> String {
    format!("migrated {} to {}", from.display(), to.display())
}

/// After the database moved: rewrite the stored paths, repair the
/// worktrees' links in the reviewed repositories, and delete the old PR
/// refs. Every failure here is a warning (refresh can rebuild a worktree).
fn rewrite_and_clean(
    old_data: &Path,
    new_data: &Path,
    db: &Path,
    worktrees_moved: bool,
    report: &mut Report,
) {
    let store = match Store::open(db) {
        Ok(store) => store,
        Err(e) => {
            report.warn(format!(
                "could not open the migrated database {}: {e}",
                db.display()
            ));
            return;
        }
    };

    let mut targets = match store.rewrite_path_prefix(old_data, new_data) {
        Ok(rewritten) => {
            report.info(format!(
                "rewrote {} stored worktree paths from {} to {}",
                rewritten.len(),
                old_data.display(),
                new_data.display()
            ));
            rewritten
        }
        Err(e) => {
            report.warn(format!("could not rewrite stored paths: {e}"));
            Vec::new()
        }
    };
    // Independent of the rewrite's outcome: `worktrees/` moved in this run
    // only, so a repair skipped here would never happen later.
    if worktrees_moved {
        let root = new_data.join("worktrees");
        match (store.list_repos(), store.list_sessions()) {
            (Ok(repos), Ok(sessions)) => {
                for s in sessions
                    .into_iter()
                    .filter(|s| s.worktree_path.starts_with(&root))
                {
                    if let Some(r) = repos.iter().find(|r| r.id == s.repo_id) {
                        targets.push(RewrittenWorktree {
                            repo_path: r.path.clone(),
                            worktree_path: s.worktree_path,
                        });
                    }
                }
            }
            (Err(e), _) | (_, Err(e)) => {
                report.warn(format!("could not list sessions to repair worktrees: {e}"))
            }
        }
    }
    let mut seen = std::collections::HashSet::new();
    for w in targets {
        if !w.worktree_path.exists() || !seen.insert(w.worktree_path.clone()) {
            continue;
        }
        let path = w.worktree_path.to_string_lossy();
        match run_git(&w.repo_path, &["worktree", "repair", &path]) {
            Ok(_) => report.info(format!("repaired the git worktree link of {path}")),
            Err(e) => report.warn(format!("git worktree repair {path} failed: {e}")),
        }
    }

    match store.list_repos() {
        Ok(repos) => {
            for repo in repos {
                delete_legacy_refs(&repo.path, report);
            }
        }
        Err(e) => report.warn(format!("could not list repositories to clean refs: {e}")),
    }
}

fn delete_legacy_refs(repo: &Path, report: &mut Report) {
    let listed = match run_git(
        repo,
        &["for-each-ref", "--format=%(refname)", LEGACY_REF_PREFIX],
    ) {
        Ok(out) => String::from_utf8_lossy(&out).into_owned(),
        Err(e) => {
            report.warn(format!(
                "could not list {LEGACY_REF_PREFIX}* in {}: {e}",
                repo.display()
            ));
            return;
        }
    };
    let mut deleted = 0;
    for name in listed.lines().filter(|l| !l.is_empty()) {
        match run_git(repo, &["update-ref", "-d", name]) {
            Ok(_) => deleted += 1,
            Err(e) => report.warn(format!(
                "could not delete {name} in {}: {e}",
                repo.display()
            )),
        }
    }
    if deleted > 0 {
        report.info(format!(
            "deleted {deleted} {LEGACY_REF_PREFIX}* refs in {}",
            repo.display()
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::SessionKind;
    use crate::store::{NewRepo, NewSession, WorktreeMode};
    use crate::test_util::{commit_all, init_repo, run, write_file};
    use std::ffi::OsString;
    use tempfile::TempDir;

    fn dirs_in(root: &Path, name: &str) -> Dirs {
        Dirs {
            config: root.join("config").join(name),
            data: root.join("data").join(name),
            state: root.join("state").join(name),
        }
    }

    fn touch(path: &Path, content: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn setup() -> (TempDir, Dirs, Dirs) {
        let root = TempDir::new().unwrap();
        let old = dirs_in(root.path(), "sabumiru");
        let new = dirs_in(root.path(), "serpiff");
        (root, old, new)
    }

    #[test]
    fn legacy_dirs_follow_the_same_shape_and_serpiff_home_disables_them() {
        let env = |home: Option<&'static str>| {
            move |key: &str| match key {
                "HOME" => Some(OsString::from("/h")),
                "SERPIFF_HOME" => home.map(OsString::from),
                _ => None,
            }
        };
        let dirs = config::legacy_dirs_from_env(config::Platform::Unix, env(None)).unwrap();
        assert_eq!(dirs.config, PathBuf::from("/h/.config/sabumiru"));
        assert_eq!(dirs.data, PathBuf::from("/h/.local/share/sabumiru"));
        assert_eq!(dirs.state, PathBuf::from("/h/.local/state/sabumiru"));
        assert_eq!(
            config::legacy_dirs_from_env(config::Platform::Unix, env(Some("/x"))),
            None
        );
    }

    #[test]
    fn moves_items_and_removes_emptied_directories() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        touch(&old.data.join("sabumiru.db-wal"), "wal");
        touch(&old.data.join("sabumiru.db-shm"), "shm");
        touch(&old.data.join("worktrees/r/1/f"), "w");
        touch(&old.data.join("storybook/x"), "s");
        touch(&old.config.join("config.toml"), "port = 1");
        touch(&old.state.join("app.log"), "log");

        let report = migrate_from(&old, &new).unwrap();
        // The fake "db" is not SQLite, so only the path rewrite is warned about.
        assert!(
            report
                .lines(Level::Warn)
                .all(|w| w.contains("migrated database")),
            "{report:?}"
        );

        assert_eq!(
            fs::read_to_string(new.data.join("serpiff.db")).unwrap(),
            "db"
        );
        assert!(
            report
                .lines(Level::Info)
                .any(|l| l.ends_with("serpiff.db-wal"))
        );
        assert!(
            report
                .lines(Level::Info)
                .any(|l| l.ends_with("serpiff.db-shm"))
        );
        assert!(new.data.join("worktrees/r/1/f").exists());
        assert!(new.data.join("storybook/x").exists());
        assert_eq!(
            fs::read_to_string(new.config.join("config.toml")).unwrap(),
            "port = 1"
        );
        assert_eq!(
            fs::read_to_string(new.state.join("app.log")).unwrap(),
            "log"
        );
        assert!(!old.data.exists() && !old.config.exists() && !old.state.exists());
    }

    #[test]
    fn keeps_old_directories_that_still_hold_other_files() {
        let (_root, old, new) = setup();
        touch(&old.config.join("config.toml"), "a");
        touch(&old.config.join("notes.txt"), "user's own");
        migrate_from(&old, &new).unwrap();
        assert!(new.config.join("config.toml").exists());
        assert!(old.config.join("notes.txt").exists());
    }

    #[test]
    fn an_existing_destination_item_is_not_overwritten() {
        let (_root, old, new) = setup();
        touch(&old.config.join("config.toml"), "old");
        touch(&new.config.join("config.toml"), "new");
        touch(&old.data.join("lfs/a"), "old lfs");
        touch(&new.data.join("lfs/b"), "new lfs");
        touch(&old.data.join("jdtls/a"), "moves");

        migrate_from(&old, &new).unwrap();
        assert_eq!(
            fs::read_to_string(new.config.join("config.toml")).unwrap(),
            "new"
        );
        assert_eq!(
            fs::read_to_string(old.config.join("config.toml")).unwrap(),
            "old"
        );
        assert!(new.data.join("lfs/b").exists() && !new.data.join("lfs/a").exists());
        assert!(old.data.join("lfs/a").exists());
        assert!(new.data.join("jdtls/a").exists());
    }

    #[test]
    fn an_existing_new_database_skips_all_database_work() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "old db");
        touch(&new.data.join("serpiff.db"), "new db");
        let report = migrate_from(&old, &new).unwrap();
        assert!(report.lines(Level::Warn).count() == 0);
        assert_eq!(
            fs::read_to_string(new.data.join("serpiff.db")).unwrap(),
            "new db"
        );
        assert_eq!(
            fs::read_to_string(old.data.join("sabumiru.db")).unwrap(),
            "old db"
        );
    }

    #[test]
    fn a_failed_database_move_is_an_error() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        // `remove_file` cannot clear a directory at the destination.
        touch(&old.data.join("sabumiru.db-wal"), "wal");
        touch(&new.data.join("serpiff.db-wal/blocker"), "x");
        assert!(migrate_from(&old, &new).is_err());
    }

    #[test]
    fn nothing_to_migrate_is_a_noop() {
        let (_root, old, new) = setup();
        let report = migrate_from(&old, &new).unwrap();
        assert_eq!(report, Report::default());
        assert!(!new.data.exists());
    }

    #[test]
    fn rewrites_stored_paths_at_component_boundaries() {
        let store = Store::open_in_memory().unwrap();
        let old = Path::new("/old/sabumiru");
        let new = Path::new("/new/serpiff");
        let repo = store
            .insert_repo(&NewRepo {
                path: PathBuf::from("/code/r"),
                owner: "o".into(),
                name: "r".into(),
                worktree_root: Some(PathBuf::from("/old/sabumiru/worktrees")),
            })
            .unwrap();
        let session = |p: &str, n: u64| NewSession {
            repo_id: repo,
            kind: SessionKind::PullRequest { number: n },
            title: None,
            base_ref: "origin/main".into(),
            head_sha: "a".repeat(40).parse().unwrap(),
            merge_base_sha: "b".repeat(40).parse().unwrap(),
            worktree_path: PathBuf::from(p),
            worktree_mode: WorktreeMode::Managed,
        };
        store
            .insert_session(&session("/old/sabumiru/worktrees/r/1", 1))
            .unwrap();
        store
            .insert_session(&session("/old/sabumiru-x/worktrees/r/2", 2))
            .unwrap();
        store.insert_session(&session("/old/sabumiru", 3)).unwrap();

        let rewritten = store.rewrite_path_prefix(old, new).unwrap();
        let paths: Vec<_> = rewritten.iter().map(|w| w.worktree_path.clone()).collect();
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/new/serpiff/worktrees/r/1"),
                PathBuf::from("/new/serpiff")
            ]
        );
        assert!(
            rewritten
                .iter()
                .all(|w| w.repo_path == Path::new("/code/r"))
        );

        let sessions = store.list_sessions().unwrap();
        let got: Vec<_> = sessions.iter().map(|s| s.worktree_path.clone()).collect();
        assert!(got.contains(&PathBuf::from("/old/sabumiru-x/worktrees/r/2")));
        let repo = store.get_repo(repo).unwrap().unwrap();
        assert_eq!(
            repo.worktree_root,
            Some(PathBuf::from("/new/serpiff/worktrees"))
        );
        assert_eq!(repo.path, PathBuf::from("/code/r"));
    }

    #[test]
    fn a_failure_before_moving_anything_leaves_everything_in_place() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        touch(&old.data.join("sabumiru.db-wal"), "wal");
        // Something at the destination that `remove_file` cannot clear.
        touch(&new.data.join("serpiff.db-shm/blocker"), "x");
        touch(&old.data.join("sabumiru.db-shm"), "shm");
        let err = migrate_from(&old, &new).unwrap_err().to_string();
        assert!(err.contains("serpiff.db-shm"), "{err}");
        // The database file moves last, so no `serpiff.db` mark exists yet.
        assert!(!new.data.join("serpiff.db").exists());
        assert!(old.data.join("sabumiru.db").exists());
        assert!(old.data.join("sabumiru.db-wal").exists());
        assert!(old.data.join("sabumiru.db-shm").exists());

        fs::remove_dir_all(new.data.join("serpiff.db-shm")).unwrap();
        let report = migrate_from(&old, &new).unwrap();
        assert_eq!(
            fs::read_to_string(new.data.join("serpiff.db")).unwrap(),
            "db"
        );
        // The fake "db" is not SQLite, so the later path rewrite opens it and
        // SQLite discards the bogus WAL: check the move itself instead.
        assert!(
            report
                .lines(Level::Info)
                .any(|l| l.ends_with("serpiff.db-wal"))
        );
        assert!(!old.data.join("sabumiru.db-wal").exists());
    }

    #[test]
    fn move_database_overwrites_only_sidecars_the_old_side_has() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        touch(&old.data.join("sabumiru.db-shm"), "fresh shm");
        touch(&new.data.join("serpiff.db-wal"), "moved earlier");
        touch(&new.data.join("serpiff.db-shm"), "stale");
        move_database(&old.data, &new.data, &mut Report::default()).unwrap();
        let read = |n: &str| fs::read_to_string(new.data.join(n)).unwrap();
        assert_eq!(read("serpiff.db"), "db");
        assert_eq!(read("serpiff.db-shm"), "fresh shm");
        // No old -wal: the one at the destination is kept, not deleted.
        assert_eq!(read("serpiff.db-wal"), "moved earlier");
    }

    #[test]
    fn move_database_retry_after_the_wal_moved_keeps_it() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        touch(&old.data.join("sabumiru.db-wal"), "wal");
        // A directory named serpiff.db blocks the clearing step: nothing moves.
        fs::create_dir_all(new.data.join("serpiff.db")).unwrap();
        assert!(move_database(&old.data, &new.data, &mut Report::default()).is_err());
        assert_eq!(
            fs::read_to_string(old.data.join("sabumiru.db-wal")).unwrap(),
            "wal"
        );
        fs::remove_dir(new.data.join("serpiff.db")).unwrap();

        // The state an interrupted run leaves: the WAL moved, the body not.
        fs::rename(
            old.data.join("sabumiru.db-wal"),
            new.data.join("serpiff.db-wal"),
        )
        .unwrap();
        move_database(&old.data, &new.data, &mut Report::default()).unwrap();
        let read = |n: &str| fs::read_to_string(new.data.join(n)).unwrap();
        assert_eq!(read("serpiff.db"), "db");
        assert_eq!(read("serpiff.db-wal"), "wal");
    }

    #[test]
    fn a_failed_body_move_puts_the_sidecars_back() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        touch(&old.data.join("sabumiru.db-wal"), "wal");
        touch(&old.data.join("sabumiru.db-shm"), "shm");
        let fail_body = |from: &Path, to: &Path| {
            if to.file_name().unwrap() == "serpiff.db" {
                Err(std::io::Error::other("locked"))
            } else {
                fs::rename(from, to)
            }
        };
        let mut report = Report::default();
        let err = move_database_with(&old.data, &new.data, &mut report, fail_body)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("serpiff.db") && err.contains("locked"),
            "{err}"
        );
        let read = |n: &str| fs::read_to_string(old.data.join(n)).unwrap();
        assert_eq!(read("sabumiru.db"), "db");
        assert_eq!(read("sabumiru.db-wal"), "wal");
        assert_eq!(read("sabumiru.db-shm"), "shm");
        assert!(!new.data.join("serpiff.db-wal").exists());
        assert!(!new.data.join("serpiff.db-shm").exists());
        assert!(report.entries.is_empty());
    }

    #[test]
    fn a_failed_rollback_is_named_in_the_error() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        touch(&old.data.join("sabumiru.db-wal"), "wal");
        // The body fails; putting the WAL back fails too (something took its
        // old name in the meantime).
        let old_wal = old.data.join("sabumiru.db-wal");
        let fail_body = move |from: &Path, to: &Path| {
            if to.file_name().unwrap() == "serpiff.db" {
                fs::create_dir_all(old_wal.join("blocker")).ok();
                Err(std::io::Error::other("locked"))
            } else {
                fs::rename(from, to)
            }
        };
        let err = move_database_with(&old.data, &new.data, &mut Report::default(), fail_body)
            .unwrap_err()
            .to_string();
        assert!(err.contains("stay at the new location"), "{err}");
        assert!(err.contains("serpiff.db-wal"), "{err}");
        assert!(new.data.join("serpiff.db-wal").exists());
    }

    #[test]
    fn the_windows_layout_moves_state_and_leaves_the_data_dirs_own_state_alone() {
        let root = TempDir::new().unwrap();
        let old_data = root.path().join("local/sabumiru");
        let old = Dirs {
            config: root.path().join("roaming/sabumiru"),
            state: old_data.join("state"),
            data: old_data,
        };
        let new_data = root.path().join("local/serpiff");
        let new = Dirs {
            config: root.path().join("roaming/serpiff"),
            state: new_data.join("state"),
            data: new_data,
        };
        touch(&old.state.join("app.log"), "log");
        touch(&old.state.join("other.txt"), "kept");
        migrate_from(&old, &new).unwrap();
        assert!(new.state.join("app.log").exists());
        // Not a migration item: stays, and keeps its parent alive.
        assert!(old.state.join("other.txt").exists());
        assert!(old.data.exists());

        fs::remove_file(old.state.join("other.txt")).unwrap();
        migrate_from(&old, &new).unwrap();
        // State is removed first, which lets the data directory go too.
        assert!(!old.state.exists() && !old.data.exists());
    }

    #[test]
    fn a_second_run_does_nothing() {
        let (_root, old, new) = setup();
        touch(&old.data.join("sabumiru.db"), "db");
        touch(&old.data.join("lfs/a"), "l");
        touch(&old.config.join("config.toml"), "c");
        let first = migrate_from(&old, &new).unwrap();
        assert!(first.lines(Level::Info).count() > 0);
        assert_eq!(migrate_from(&old, &new).unwrap(), Report::default());
    }

    #[test]
    fn legacy_dirs_honor_xdg_windows_and_an_empty_serpiff_home() {
        let env = |vars: &'static [(&'static str, &'static str)]| {
            move |key: &str| {
                vars.iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| OsString::from(*v))
            }
        };
        let dirs = config::legacy_dirs_from_env(
            config::Platform::Unix,
            env(&[
                ("HOME", "/h"),
                ("XDG_CONFIG_HOME", "/c"),
                ("XDG_DATA_HOME", "/d"),
                ("XDG_STATE_HOME", "/s"),
            ]),
        )
        .unwrap();
        assert_eq!(dirs.config, PathBuf::from("/c/sabumiru"));
        assert_eq!(dirs.data, PathBuf::from("/d/sabumiru"));
        assert_eq!(dirs.state, PathBuf::from("/s/sabumiru"));

        let win = config::legacy_dirs_from_env(
            config::Platform::Windows,
            env(&[("APPDATA", "/r"), ("LOCALAPPDATA", "/l")]),
        )
        .unwrap();
        assert_eq!(win.config, PathBuf::from("/r").join("sabumiru"));
        assert_eq!(win.data, PathBuf::from("/l").join("sabumiru"));
        assert_eq!(
            win.state,
            PathBuf::from("/l").join("sabumiru").join("state")
        );

        assert!(
            config::legacy_dirs_from_env(
                config::Platform::Unix,
                env(&[("HOME", "/h"), ("SERPIFF_HOME", "")])
            )
            .is_some()
        );
    }

    /// A real repository with a worktree under the old data directory and
    /// a migratable database that knows it.
    fn legacy_setup_with_worktree() -> (TempDir, Dirs, Dirs, TempDir, crate::git::Repo) {
        let (root, old, new) = setup();
        let (_repo_dir, repo) = init_repo();
        write_file(repo.path(), "a.txt", "1\n");
        commit_all(repo.path(), "init");
        run(repo.path(), &["update-ref", "refs/sabumiru/pr/7", "HEAD"]);
        run(repo.path(), &["update-ref", "refs/sabumiru/pr/8", "HEAD"]);
        run(repo.path(), &["update-ref", "refs/keep/me", "HEAD"]);

        let old_worktree = old.data.join("worktrees/r/1");
        fs::create_dir_all(old_worktree.parent().unwrap()).unwrap();
        run(
            repo.path(),
            &[
                "worktree",
                "add",
                "-q",
                "--detach",
                old_worktree.to_str().unwrap(),
            ],
        );

        let db = old.data.join("sabumiru.db");
        {
            let store = Store::open(&db).unwrap();
            let repo_id = store
                .insert_repo(&NewRepo {
                    path: repo.path().to_path_buf(),
                    owner: "o".into(),
                    name: "r".into(),
                    worktree_root: None,
                })
                .unwrap();
            let head = repo.rev_parse("HEAD").unwrap();
            store
                .insert_session(&NewSession {
                    repo_id,
                    kind: SessionKind::PullRequest { number: 1 },
                    title: None,
                    base_ref: "main".into(),
                    head_sha: head.clone(),
                    merge_base_sha: head,
                    worktree_path: old_worktree.clone(),
                    worktree_mode: WorktreeMode::Managed,
                })
                .unwrap();
        }
        (root, old, new, _repo_dir, repo)
    }

    fn registered(repo: &crate::git::Repo) -> Vec<PathBuf> {
        repo.worktree_registrations()
            .unwrap()
            .into_iter()
            .map(|(_, dir)| dir.canonicalize().unwrap_or(dir))
            .collect()
    }

    #[test]
    fn end_to_end_repairs_the_worktree_and_deletes_old_refs() {
        let (_root, old, new, _repo_dir, repo) = legacy_setup_with_worktree();
        let report = migrate_from(&old, &new).unwrap();
        assert!(report.lines(Level::Warn).count() == 0, "{report:?}");

        let new_worktree = new.data.join("worktrees/r/1");
        assert!(new_worktree.join("a.txt").exists());
        let store = Store::open(&new.data.join("serpiff.db")).unwrap();
        let sessions = store.list_sessions().unwrap();
        assert_eq!(sessions[0].worktree_path, new_worktree);

        // The repository's link now points at the new place: git sees it.
        assert_eq!(
            registered(&repo),
            vec![new_worktree.canonicalize().unwrap()],
            "the old registration must be repaired, not left behind"
        );

        let refs = String::from_utf8(
            run_git(repo.path(), &["for-each-ref", "--format=%(refname)"]).unwrap(),
        )
        .unwrap();
        assert!(!refs.contains("refs/sabumiru/"), "{refs}");
        assert!(refs.contains("refs/keep/me"));
    }

    #[test]
    fn worktrees_moved_in_a_later_run_are_repaired_then() {
        let (_root, old, new, _repo_dir, repo) = legacy_setup_with_worktree();
        // A file where `worktrees/` should go: the database moves, the
        // worktrees do not (their stored paths are rewritten to a place
        // that does not exist yet).
        touch(&new.data.join("worktrees"), "blocker");
        let report = migrate_from(&old, &new).unwrap();
        assert!(old.data.join("worktrees/r/1").exists(), "{report:?}");
        assert!(new.data.join("serpiff.db").exists());

        fs::remove_file(new.data.join("worktrees")).unwrap();
        let report = migrate_from(&old, &new).unwrap();
        assert!(report.lines(Level::Warn).count() == 0, "{report:?}");
        let new_worktree = new.data.join("worktrees/r/1");
        assert!(new_worktree.join("a.txt").exists());
        assert_eq!(
            registered(&repo),
            vec![new_worktree.canonicalize().unwrap()]
        );
    }

    #[test]
    fn a_later_worktrees_move_rewrites_and_repairs_when_the_first_rewrite_was_lost() {
        let (_root, old, new, _repo_dir, repo) = legacy_setup_with_worktree();
        touch(&new.data.join("worktrees"), "blocker");
        migrate_from(&old, &new).unwrap();
        // Undo the rewrite, as if it had failed: the paths still name the old
        // data directory although the database already lives in the new one.
        {
            let store = Store::open(&new.data.join("serpiff.db")).unwrap();
            store.rewrite_path_prefix(&new.data, &old.data).unwrap();
            assert!(
                store.list_sessions().unwrap()[0]
                    .worktree_path
                    .starts_with(&old.data)
            );
        }

        fs::remove_file(new.data.join("worktrees")).unwrap();
        let report = migrate_from(&old, &new).unwrap();
        assert!(report.lines(Level::Warn).count() == 0, "{report:?}");
        let new_worktree = new.data.join("worktrees/r/1");
        let store = Store::open(&new.data.join("serpiff.db")).unwrap();
        assert_eq!(
            store.list_sessions().unwrap()[0].worktree_path,
            new_worktree
        );
        assert_eq!(
            registered(&repo),
            vec![new_worktree.canonicalize().unwrap()]
        );
    }
}
