//! The memory of a bot (Issue #1351, docs/design.md §84): the versions kept before every change
//! to it (a tidy-up, a save or delete from the screen, a restore), and the state of the daily
//! tidy-up. Both belong to a bot and go with it.

use rusqlite::{OptionalExtension, params};

use super::{BotId, NOW_SQL, Store};
use crate::error::Result;

/// Schema v36 (docs/design.md §84 "版と取り消し"). `bot_memory_versions.files` is the whole set
/// before the operation (a JSON array of `{path, content}`: `SOUL.md`, `MEMORY.md`, `memory/**.md`
/// that are text). `after_hash` is the hash of the set right after the operation, so that a later
/// look can tell whether memory has changed since. `bot_memory_tidy` has a row once something was
/// recorded or the owner switched the tidy-up; no row means it is on and has never run.
pub(super) const SCHEMA_V36_SQL: &str = "
CREATE TABLE IF NOT EXISTS bot_memory_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('tidy','edit','delete','restore')),
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    path TEXT,
    files TEXT NOT NULL,
    removed TEXT,
    lines_before INTEGER,
    lines_after INTEGER,
    after_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_bot_memory_versions_bot ON bot_memory_versions(bot_id, id);
CREATE TABLE IF NOT EXISTS bot_memory_tidy (
    bot_id INTEGER PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_at TEXT,
    last_outcome TEXT,
    error TEXT,
    last_hash TEXT,
    done_date TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    retry_date TEXT,
    retries INTEGER NOT NULL DEFAULT 0
);
";

/// Added to schema v37 (the branch is not released): whether the tidy-up is off because it failed
/// [`TIDY_FAILURES_LIMIT`] times in a row (the owner is told; turning it on or off by hand, or a
/// success, clears it).
pub(super) const SCHEMA_V37_TIDY_SQL: &str =
    "ALTER TABLE bot_memory_tidy ADD COLUMN off_by_failures INTEGER NOT NULL DEFAULT 0;";

/// How many versions a bot keeps (the newest).
pub const MEMORY_VERSIONS_KEPT: i64 = 30;
/// How many failures in a row turn the tidy-up off (docs/design.md §84, as §77's schedules).
pub const TIDY_FAILURES_LIMIT: i64 = 5;
/// How many times a day a draft may be thrown away because memory changed under it, before the
/// day is given up as done.
pub const TIDY_RETRIES_PER_DAY: i64 = 3;

/// What an operation on memory was.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryVersionKind {
    Tidy,
    Edit,
    Delete,
    Restore,
}

impl MemoryVersionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryVersionKind::Tidy => "tidy",
            MemoryVersionKind::Edit => "edit",
            MemoryVersionKind::Delete => "delete",
            MemoryVersionKind::Restore => "restore",
        }
    }

    fn parse(s: &str) -> MemoryVersionKind {
        match s {
            "tidy" => MemoryVersionKind::Tidy,
            "edit" => MemoryVersionKind::Edit,
            "delete" => MemoryVersionKind::Delete,
            _ => MemoryVersionKind::Restore,
        }
    }
}

/// A version to store: the set as it was before the operation.
#[derive(Debug, Clone)]
pub struct NewMemoryVersion {
    pub kind: MemoryVersionKind,
    /// The file an edit or a delete is about.
    pub path: Option<String>,
    /// JSON: `[{"path","content"}]`.
    pub files_json: String,
    /// JSON: `[{"text","reason"}]`, for a tidy-up.
    pub removed_json: Option<String>,
    pub lines_before: Option<i64>,
    pub lines_after: Option<i64>,
}

/// A stored version without its files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryVersionRecord {
    pub id: i64,
    pub kind: MemoryVersionKind,
    pub at: String,
    pub path: Option<String>,
    /// JSON, as stored.
    pub removed_json: Option<String>,
    pub lines_before: Option<i64>,
    pub lines_after: Option<i64>,
    pub after_hash: Option<String>,
}

/// A stored version with the set it holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryVersionFull {
    pub record: MemoryVersionRecord,
    /// JSON, as stored.
    pub files_json: String,
}

/// What is known of a bot's tidy-up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TidyState {
    pub enabled: bool,
    /// UTC; when the last tidy-up ended (run or thrown away or failed), not a day marked done
    /// without running.
    pub last_at: Option<String>,
    /// `tidied`, `no_change`, `discarded` or `failed`.
    pub last_outcome: Option<String>,
    /// What went wrong, for `failed`.
    pub error: Option<String>,
    /// The hash of what the last successful tidy-up (or a day marked done) saw of memory.
    pub last_hash: Option<String>,
    /// The local date (`YYYY-MM-DD`) the tidy-up was done for.
    pub done_date: Option<String>,
    pub consecutive_failures: i64,
    pub retry_date: Option<String>,
    pub retries: i64,
    /// Turned off by the failures (not by hand); see [`SCHEMA_V37_TIDY_SQL`].
    pub off_by_failures: bool,
}

impl Default for TidyState {
    fn default() -> Self {
        TidyState {
            enabled: true,
            last_at: None,
            last_outcome: None,
            error: None,
            last_hash: None,
            done_date: None,
            consecutive_failures: 0,
            retry_date: None,
            retries: 0,
            off_by_failures: false,
        }
    }
}

/// How the end of a tidy-up is recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TidyEnd {
    /// Memory was tidied (`tidied`) or the draft changed nothing (`no_change`); `hash` is what
    /// memory is now.
    Done { outcome: &'static str, hash: String },
    /// The draft was thrown away because memory changed under it.
    Discarded,
    /// It failed, with the reason. `consume_day`: a failure of the daily run uses up the day (it
    /// is tried again tomorrow, not at the next tick), so that five failures are five days.
    Failed { reason: String, consume_day: bool },
}

/// What recording an end did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TidyRecorded {
    /// The failure was the last of [`TIDY_FAILURES_LIMIT`]: the tidy-up is now off and the bot
    /// has its mark.
    pub disabled: bool,
    /// A discard that was the last of [`TIDY_RETRIES_PER_DAY`]: the day is done.
    pub gave_up: bool,
}

fn row_to_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryVersionRecord> {
    Ok(MemoryVersionRecord {
        id: r.get(0)?,
        kind: MemoryVersionKind::parse(&r.get::<_, String>(1)?),
        at: r.get(2)?,
        path: r.get(3)?,
        removed_json: r.get(4)?,
        lines_before: r.get(5)?,
        lines_after: r.get(6)?,
        after_hash: r.get(7)?,
    })
}

const VERSION_COLUMNS: &str = "id, kind, at, path, removed, lines_before, lines_after, after_hash";

fn row_to_state(r: &rusqlite::Row<'_>) -> rusqlite::Result<TidyState> {
    Ok(TidyState {
        enabled: r.get::<_, i64>(0)? != 0,
        last_at: r.get(1)?,
        last_outcome: r.get(2)?,
        error: r.get(3)?,
        last_hash: r.get(4)?,
        done_date: r.get(5)?,
        consecutive_failures: r.get(6)?,
        retry_date: r.get(7)?,
        retries: r.get(8)?,
        off_by_failures: r.get::<_, i64>(9)? != 0,
    })
}

const STATE_COLUMNS: &str = "enabled, last_at, last_outcome, error, last_hash, done_date, \
     consecutive_failures, retry_date, retries, off_by_failures";

impl Store {
    /// Stores `version` for the bot and drops the ones beyond the newest
    /// [`MEMORY_VERSIONS_KEPT`]. The id; `None` when the bot is gone.
    pub fn insert_memory_version(
        &self,
        bot: BotId,
        version: &NewMemoryVersion,
    ) -> Result<Option<i64>> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let exists = tx
            .query_row("SELECT 1 FROM bots WHERE id = ?1", params![bot.0], |_| {
                Ok(())
            })
            .optional()?
            .is_some();
        if !exists {
            return Ok(None);
        }
        tx.execute(
            "INSERT INTO bot_memory_versions \
             (bot_id, kind, path, files, removed, lines_before, lines_after) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                bot.0,
                version.kind.as_str(),
                version.path,
                version.files_json,
                version.removed_json,
                version.lines_before,
                version.lines_after
            ],
        )?;
        let id = tx.last_insert_rowid();
        tx.execute(
            "DELETE FROM bot_memory_versions WHERE bot_id = ?1 AND id NOT IN \
             (SELECT id FROM bot_memory_versions WHERE bot_id = ?1 ORDER BY id DESC LIMIT ?2)",
            params![bot.0, MEMORY_VERSIONS_KEPT],
        )?;
        tx.commit()?;
        Ok(Some(id))
    }

    /// Sets what memory was right after the operation of version `id`, and the line count when
    /// it was not known before (a tidy-up). A version that is gone is not an error.
    pub fn set_memory_version_after(
        &self,
        id: i64,
        after_hash: &str,
        lines_after: Option<i64>,
    ) -> Result<()> {
        self.lock().execute(
            "UPDATE bot_memory_versions SET after_hash = ?2, \
             lines_after = COALESCE(?3, lines_after) WHERE id = ?1",
            params![id, after_hash, lines_after],
        )?;
        Ok(())
    }

    /// Removes a version whose operation failed before it changed anything.
    pub fn delete_memory_version(&self, id: i64) -> Result<()> {
        self.lock()
            .execute("DELETE FROM bot_memory_versions WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// The versions of a bot, newest first, without their files.
    pub fn list_memory_versions(&self, bot: BotId) -> Result<Vec<MemoryVersionRecord>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!(
            "SELECT {VERSION_COLUMNS} FROM bot_memory_versions WHERE bot_id = ?1 \
             ORDER BY id DESC"
        ))?;
        let rows = stmt.query_map(params![bot.0], row_to_record)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// One version of a bot, with its files.
    pub fn get_memory_version(&self, bot: BotId, id: i64) -> Result<Option<MemoryVersionFull>> {
        Ok(self
            .lock()
            .query_row(
                &format!(
                    "SELECT {VERSION_COLUMNS}, files FROM bot_memory_versions \
                     WHERE bot_id = ?1 AND id = ?2"
                ),
                params![bot.0, id],
                |r| {
                    Ok(MemoryVersionFull {
                        record: row_to_record(r)?,
                        files_json: r.get(8)?,
                    })
                },
            )
            .optional()?)
    }

    // -- the tidy-up --------------------------------------------------------------------------

    /// A bot's tidy-up state; the defaults (on, never run) when it has none.
    pub fn get_tidy_state(&self, bot: BotId) -> Result<TidyState> {
        Ok(self
            .lock()
            .query_row(
                &format!("SELECT {STATE_COLUMNS} FROM bot_memory_tidy WHERE bot_id = ?1"),
                params![bot.0],
                row_to_state,
            )
            .optional()?
            .unwrap_or_default())
    }

    /// Every bot with its tidy-up state, by bot id.
    pub fn list_tidy_states(&self) -> Result<Vec<(BotId, TidyState)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT b.id, COALESCE(t.enabled, 1), t.last_at, t.last_outcome, t.error, \
             t.last_hash, t.done_date, COALESCE(t.consecutive_failures, 0), t.retry_date, \
             COALESCE(t.retries, 0), COALESCE(t.off_by_failures, 0) FROM bots b LEFT JOIN bot_memory_tidy t ON t.bot_id = b.id \
             ORDER BY b.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                BotId(r.get(0)?),
                TidyState {
                    enabled: r.get::<_, i64>(1)? != 0,
                    last_at: r.get(2)?,
                    last_outcome: r.get(3)?,
                    error: r.get(4)?,
                    last_hash: r.get(5)?,
                    done_date: r.get(6)?,
                    consecutive_failures: r.get(7)?,
                    retry_date: r.get(8)?,
                    retries: r.get(9)?,
                    off_by_failures: r.get::<_, i64>(10)? != 0,
                },
            ))
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Turns a bot's tidy-up on or off. Turning it on forgets the failures that turned it off.
    /// `false` when the bot is gone.
    pub fn set_tidy_enabled(&self, bot: BotId, enabled: bool) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let exists = tx
            .query_row("SELECT 1 FROM bots WHERE id = ?1", params![bot.0], |_| {
                Ok(())
            })
            .optional()?
            .is_some();
        if !exists {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO bot_memory_tidy (bot_id, enabled) VALUES (?1, ?2) \
             ON CONFLICT(bot_id) DO UPDATE SET enabled = ?2, off_by_failures = 0, \
             consecutive_failures = CASE WHEN ?2 = 1 THEN 0 ELSE consecutive_failures END",
            params![bot.0, enabled as i64],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Marks the day `date` done without running (memory has not changed since the last
    /// tidy-up, or has nothing to tidy). The last result stays as it was.
    pub fn mark_tidy_day_done(&self, bot: BotId, date: &str, hash: &str) -> Result<()> {
        self.lock().execute(
            "INSERT INTO bot_memory_tidy (bot_id, done_date, last_hash) VALUES (?1, ?2, ?3) \
             ON CONFLICT(bot_id) DO UPDATE SET done_date = ?2, last_hash = ?3",
            params![bot.0, date, hash],
        )?;
        Ok(())
    }

    /// Records the end of a tidy-up that ran for the day `date`. A failure counts toward
    /// [`TIDY_FAILURES_LIMIT`]: the last one turns the tidy-up off and gives the bot its mark
    /// (`schedule_alert_at`, as §77's schedules do). A discard does not count as a failure; it
    /// leaves the day open for [`TIDY_RETRIES_PER_DAY`] tries.
    pub fn record_tidy_end(&self, bot: BotId, date: &str, end: &TidyEnd) -> Result<TidyRecorded> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let exists = tx
            .query_row("SELECT 1 FROM bots WHERE id = ?1", params![bot.0], |_| {
                Ok(())
            })
            .optional()?
            .is_some();
        if !exists {
            return Ok(TidyRecorded::default());
        }
        tx.execute(
            "INSERT OR IGNORE INTO bot_memory_tidy (bot_id) VALUES (?1)",
            params![bot.0],
        )?;
        let mut recorded = TidyRecorded::default();
        match end {
            TidyEnd::Done { outcome, hash } => {
                tx.execute(
                    &format!(
                        "UPDATE bot_memory_tidy SET last_at = {NOW_SQL}, last_outcome = ?2, \
                         error = NULL, last_hash = ?3, done_date = ?4, consecutive_failures = 0, \
                         retries = 0, off_by_failures = 0 WHERE bot_id = ?1"
                    ),
                    params![bot.0, outcome, hash, date],
                )?;
            }
            TidyEnd::Discarded => {
                let (retry_date, retries): (Option<String>, i64) = tx.query_row(
                    "SELECT retry_date, retries FROM bot_memory_tidy WHERE bot_id = ?1",
                    params![bot.0],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let tries = if retry_date.as_deref() == Some(date) {
                    retries + 1
                } else {
                    1
                };
                recorded.gave_up = tries >= TIDY_RETRIES_PER_DAY;
                tx.execute(
                    &format!(
                        "UPDATE bot_memory_tidy SET last_at = {NOW_SQL}, \
                         last_outcome = 'discarded', error = NULL, retry_date = ?2, \
                         retries = ?3, done_date = CASE WHEN ?4 = 1 THEN ?2 ELSE done_date END \
                         WHERE bot_id = ?1"
                    ),
                    params![bot.0, date, tries, recorded.gave_up as i64],
                )?;
            }
            TidyEnd::Failed {
                reason,
                consume_day,
            } => {
                tx.execute(
                    &format!(
                        "UPDATE bot_memory_tidy SET last_at = {NOW_SQL}, last_outcome = 'failed', \
                         error = ?2, consecutive_failures = consecutive_failures + 1, \
                         done_date = CASE WHEN ?3 = 1 THEN ?4 ELSE done_date END \
                         WHERE bot_id = ?1"
                    ),
                    params![bot.0, reason, *consume_day as i64, date],
                )?;
                let (failures, enabled): (i64, i64) = tx.query_row(
                    "SELECT consecutive_failures, enabled FROM bot_memory_tidy WHERE bot_id = ?1",
                    params![bot.0],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                if failures >= TIDY_FAILURES_LIMIT && enabled != 0 {
                    tx.execute(
                        "UPDATE bot_memory_tidy SET enabled = 0, off_by_failures = 1 WHERE bot_id = ?1",
                        params![bot.0],
                    )?;
                    recorded.disabled = true;
                    // The owner is told only when it is turned off (docs/design.md §84).
                    tx.execute(
                        &format!("UPDATE bots SET schedule_alert_at = {NOW_SQL} WHERE id = ?1"),
                        params![bot.0],
                    )?;
                }
            }
        }
        tx.commit()?;
        Ok(recorded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a_bot(store: &Store, name: &str) -> BotId {
        match store.create_bot(name, &name.to_ascii_lowercase()).unwrap() {
            crate::store::BotCreateOutcome::Created { bot, .. } => bot.id,
            other => panic!("{other:?}"),
        }
    }

    fn version(kind: MemoryVersionKind, files: &str) -> NewMemoryVersion {
        NewMemoryVersion {
            kind,
            path: None,
            files_json: files.to_string(),
            removed_json: None,
            lines_before: None,
            lines_after: None,
        }
    }

    #[test]
    fn versions_keep_the_newest_thirty_per_bot() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let bob = a_bot(&store, "Bob");
        store
            .insert_memory_version(bob, &version(MemoryVersionKind::Edit, "[]"))
            .unwrap();
        let mut ids = Vec::new();
        for i in 0..35 {
            let files = format!("[{i}]");
            ids.push(
                store
                    .insert_memory_version(ann, &version(MemoryVersionKind::Edit, &files))
                    .unwrap()
                    .unwrap(),
            );
        }
        let list = store.list_memory_versions(ann).unwrap();
        assert_eq!(list.len(), 30);
        assert_eq!(list[0].id, ids[34]);
        assert_eq!(list[29].id, ids[5]);
        assert!(store.get_memory_version(ann, ids[4]).unwrap().is_none());
        // Another bot's are not touched, and are not reachable by this bot's id.
        assert_eq!(store.list_memory_versions(bob).unwrap().len(), 1);
        let theirs = store.list_memory_versions(bob).unwrap()[0].id;
        assert!(store.get_memory_version(ann, theirs).unwrap().is_none());
    }

    #[test]
    fn a_version_round_trips_and_gets_its_after_hash() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let mut v = version(
            MemoryVersionKind::Tidy,
            r#"[{"path":"MEMORY.md","content":"a"}]"#,
        );
        v.removed_json = Some(r#"[{"text":"x","reason":"stale"}]"#.to_string());
        v.lines_before = Some(13);
        let id = store.insert_memory_version(ann, &v).unwrap().unwrap();
        store.set_memory_version_after(id, "h1", Some(8)).unwrap();
        let got = store.get_memory_version(ann, id).unwrap().unwrap();
        assert_eq!(got.files_json, v.files_json);
        assert_eq!(got.record.kind, MemoryVersionKind::Tidy);
        assert_eq!(got.record.removed_json, v.removed_json);
        assert_eq!(
            (got.record.lines_before, got.record.lines_after),
            (Some(13), Some(8))
        );
        assert_eq!(got.record.after_hash.as_deref(), Some("h1"));
        // A version of a bot that is gone is not stored.
        assert_eq!(
            store
                .insert_memory_version(BotId(999), &version(MemoryVersionKind::Edit, "[]"))
                .unwrap(),
            None
        );
    }

    #[test]
    fn deleting_a_bot_deletes_its_versions_and_tidy_state() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        store
            .insert_memory_version(ann, &version(MemoryVersionKind::Edit, "[]"))
            .unwrap();
        store.set_tidy_enabled(ann, false).unwrap();
        assert!(store.delete_bot(ann).unwrap());
        let conn = store.lock();
        for table in ["bot_memory_versions", "bot_memory_tidy"] {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{table}");
        }
    }

    #[test]
    fn the_tidy_state_defaults_to_on_and_can_be_switched() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let state = store.get_tidy_state(ann).unwrap();
        assert!(state.enabled && state.last_at.is_none() && state.done_date.is_none());
        assert!(store.set_tidy_enabled(ann, false).unwrap());
        assert!(!store.get_tidy_state(ann).unwrap().enabled);
        assert!(store.set_tidy_enabled(ann, true).unwrap());
        assert!(store.get_tidy_state(ann).unwrap().enabled);
        assert!(!store.set_tidy_enabled(BotId(999), true).unwrap());
        let all = store.list_tidy_states().unwrap();
        assert_eq!(all.len(), 1);
        assert!(all[0].1.enabled);
    }

    #[test]
    fn five_failures_in_a_row_turn_the_tidy_up_off_and_mark_the_bot() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let summary = |store: &Store| store.bot_schedule_summaries().unwrap()[&ann].alert;
        assert!(!summary(&store));
        for i in 1..=5 {
            let end = TidyEnd::Failed {
                reason: format!("boom {i}"),
                consume_day: false,
            };
            let recorded = store.record_tidy_end(ann, "2026-11-28", &end).unwrap();
            assert_eq!(recorded.disabled, i == 5, "{i}");
            let state = store.get_tidy_state(ann).unwrap();
            assert_eq!(state.last_outcome.as_deref(), Some("failed"));
            assert_eq!(state.error, Some(format!("boom {i}")));
            assert_eq!(state.enabled, i < 5);
            assert_eq!(state.off_by_failures, i == 5, "{i}");
            // A failed day is not done: the next tick tries again.
            assert_eq!(state.done_date, None);
            // Only the fifth tells the owner.
            assert_eq!(summary(&store), i == 5, "{i}");
        }
        // A failure while it is off stays "off by failures"; turning it on or off by hand clears it.
        let fail = TidyEnd::Failed {
            reason: "again".into(),
            consume_day: false,
        };
        store.record_tidy_end(ann, "2026-11-28", &fail).unwrap();
        assert!(store.get_tidy_state(ann).unwrap().off_by_failures);
        // Turned on again: the count starts over.
        store.set_tidy_enabled(ann, true).unwrap();
        let state = store.get_tidy_state(ann).unwrap();
        assert_eq!(state.consecutive_failures, 0);
        assert!(!state.off_by_failures);
    }

    #[test]
    fn a_failure_after_turning_it_off_by_hand_is_not_off_by_failures() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        store.set_tidy_enabled(ann, false).unwrap();
        let fail = TidyEnd::Failed {
            reason: "x".into(),
            consume_day: false,
        };
        store.record_tidy_end(ann, "2026-11-28", &fail).unwrap();
        let state = store.get_tidy_state(ann).unwrap();
        assert!(!state.enabled && !state.off_by_failures);
        assert!(!store.bot_schedule_summaries().unwrap()[&ann].alert);
    }

    #[test]
    fn a_success_resets_the_failures_and_a_discard_is_no_failure() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        for _ in 0..4 {
            store
                .record_tidy_end(
                    ann,
                    "2026-11-28",
                    &TidyEnd::Failed {
                        reason: "x".into(),
                        consume_day: true,
                    },
                )
                .unwrap();
        }
        let done = TidyEnd::Done {
            outcome: "tidied",
            hash: "h".into(),
        };
        store.record_tidy_end(ann, "2026-11-28", &done).unwrap();
        let state = store.get_tidy_state(ann).unwrap();
        assert_eq!(state.consecutive_failures, 0);
        assert_eq!(state.error, None);
        assert_eq!(state.done_date.as_deref(), Some("2026-11-28"));
        assert_eq!(state.last_hash.as_deref(), Some("h"));
        // Discards: the day stays open for two, then is given up.
        for (i, gave_up) in [(1, false), (2, false), (3, true)] {
            let r = store
                .record_tidy_end(ann, "2026-11-29", &TidyEnd::Discarded)
                .unwrap();
            assert_eq!((i, r.gave_up, r.disabled), (i, gave_up, false));
            let state = store.get_tidy_state(ann).unwrap();
            assert_eq!(state.last_outcome.as_deref(), Some("discarded"));
            assert_eq!(state.consecutive_failures, 0);
            assert_eq!(
                state.done_date.as_deref(),
                Some(if gave_up { "2026-11-29" } else { "2026-11-28" })
            );
        }
        // Another day starts counting again.
        let r = store
            .record_tidy_end(ann, "2026-11-30", &TidyEnd::Discarded)
            .unwrap();
        assert!(!r.gave_up);
    }

    #[test]
    fn a_failure_of_the_daily_run_uses_up_the_day_and_a_manual_one_does_not() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let failed = |consume_day| TidyEnd::Failed {
            reason: "x".into(),
            consume_day,
        };
        store
            .record_tidy_end(ann, "2026-11-28", &failed(false))
            .unwrap();
        assert_eq!(store.get_tidy_state(ann).unwrap().done_date, None);
        store
            .record_tidy_end(ann, "2026-11-28", &failed(true))
            .unwrap();
        let state = store.get_tidy_state(ann).unwrap();
        assert_eq!(state.done_date.as_deref(), Some("2026-11-28"));
        assert_eq!(state.consecutive_failures, 2);
    }

    #[test]
    fn marking_a_day_done_keeps_the_last_result() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        store
            .record_tidy_end(
                ann,
                "2026-11-27",
                &TidyEnd::Done {
                    outcome: "tidied",
                    hash: "a".into(),
                },
            )
            .unwrap();
        let before = store.get_tidy_state(ann).unwrap();
        store.mark_tidy_day_done(ann, "2026-11-28", "a").unwrap();
        let after = store.get_tidy_state(ann).unwrap();
        assert_eq!(after.done_date.as_deref(), Some("2026-11-28"));
        assert_eq!(
            (&after.last_at, &after.last_outcome),
            (&before.last_at, &before.last_outcome)
        );
    }
}
