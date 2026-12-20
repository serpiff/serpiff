//! A bot's look-around (Issue #1351, docs/design.md §84): its settings and the state of its last
//! run, and the suggestions its owner dismissed. Both belong to a bot and go with it.

use jiff::Timestamp;
use rusqlite::{OptionalExtension, params};

use super::{BotId, NOW_SQL, RunOutcome, Store};
use crate::error::Result;
use crate::look_around::{DEFAULT_FOCUS, DISMISSED_KEPT, LookEvery};

/// Schema v37 (docs/design.md §84 "見回り"). `bot_look_around` has a row once the owner saved the
/// settings or a run began; no row means off, with the default frequency and focus.
/// `handled_until` is "occurrences up to here are done with" (UTC, as a schedule's), set to the
/// moment the look-around is turned on or its frequency changed. `running_run` is the number of the
/// run that has begun and not ended (`last_run` counts them), so that a run a quit cut can be
/// failed at the next start, and a late end never clears a newer run's mark.
pub(super) const SCHEMA_V37_SQL: &str = "
CREATE TABLE IF NOT EXISTS bot_look_around (
    bot_id INTEGER PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0,
    every TEXT NOT NULL DEFAULT 'weekdays_9_13'
        CHECK (every IN ('weekdays_9','weekdays_9_13','weekdays_2h')),
    focus TEXT NOT NULL,
    handled_until TEXT NOT NULL,
    last_at TEXT,
    last_outcome TEXT,
    last_suggestions INTEGER,
    error TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_run INTEGER NOT NULL DEFAULT 0,
    running_run INTEGER
);
CREATE TABLE IF NOT EXISTS bot_suggestions_dismissed (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    ask TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    UNIQUE (bot_id, title, ask)
);
";

/// How many failures in a row turn the look-around off (docs/design.md §84, as §77's schedules).
pub const LOOK_AROUND_FAILURES_LIMIT: i64 = 5;

/// A bot's look-around.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LookAroundState {
    pub enabled: bool,
    pub every: LookEvery,
    pub focus: String,
    /// UTC; occurrences at or before it are done with. Empty before the first save.
    pub handled_until: String,
    /// UTC; when the last run (or skipped occurrence) ended.
    pub last_at: Option<String>,
    /// `ok`, `no_reply`, `failed`, `denied`, `skipped_busy` or `skipped_missed`.
    pub last_outcome: Option<String>,
    /// How many suggestions the last run ended with, when it reported.
    pub last_suggestions: Option<i64>,
    /// Why the last run failed.
    pub error: Option<String>,
    pub consecutive_failures: i64,
}

impl Default for LookAroundState {
    fn default() -> Self {
        LookAroundState {
            enabled: false,
            every: LookEvery::DEFAULT,
            focus: DEFAULT_FOCUS.to_string(),
            handled_until: String::new(),
            last_at: None,
            last_outcome: None,
            last_suggestions: None,
            error: None,
            consecutive_failures: 0,
        }
    }
}

/// How a run's end is recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LookAroundEnd {
    pub outcome: RunOutcome,
    /// The failure's reason.
    pub reason: Option<String>,
    /// How many suggestions the reply ended with.
    pub suggestions: Option<usize>,
    /// Whether it counts toward [`LOOK_AROUND_FAILURES_LIMIT`] (a run the owner stopped does not).
    pub count: bool,
}

const COLUMNS: &str = "enabled, every, focus, handled_until, last_at, last_outcome, \
     last_suggestions, error, consecutive_failures";

fn row_to_state(r: &rusqlite::Row<'_>) -> rusqlite::Result<LookAroundState> {
    let every: String = r.get(1)?;
    Ok(LookAroundState {
        enabled: r.get::<_, i64>(0)? != 0,
        every: LookEvery::parse(&every).unwrap_or(LookEvery::DEFAULT),
        focus: r.get(2)?,
        handled_until: r.get(3)?,
        last_at: r.get(4)?,
        last_outcome: r.get(5)?,
        last_suggestions: r.get(6)?,
        error: r.get(7)?,
        consecutive_failures: r.get(8)?,
    })
}

fn bot_exists(tx: &rusqlite::Transaction<'_>, bot: BotId) -> Result<bool> {
    Ok(tx
        .query_row("SELECT 1 FROM bots WHERE id = ?1", params![bot.0], |_| {
            Ok(())
        })
        .optional()?
        .is_some())
}

/// Makes the row of a bot that has none (the bot must exist).
fn ensure_row(tx: &rusqlite::Transaction<'_>, bot: BotId, handled_until: &str) -> Result<()> {
    tx.execute(
        "INSERT OR IGNORE INTO bot_look_around (bot_id, focus, handled_until) \
         SELECT id, ?2, ?3 FROM bots WHERE id = ?1",
        params![bot.0, DEFAULT_FOCUS, handled_until],
    )?;
    Ok(())
}

/// Applies the failure rules of a run that ended with `outcome` to the bot's row: a failure
/// counts, the fifth in a row turns the look-around off, and every counted failure gives the bot
/// its mark (`schedule_alert_at`, as §77's schedules do); another result that is not a skip
/// resets the count. Whether this turned it off.
fn count_outcome(tx: &rusqlite::Transaction<'_>, bot: BotId, outcome: RunOutcome) -> Result<bool> {
    if outcome == RunOutcome::Failed {
        tx.execute(
            "UPDATE bot_look_around SET consecutive_failures = consecutive_failures + 1 \
             WHERE bot_id = ?1",
            params![bot.0],
        )?;
        let (failures, enabled): (i64, i64) = tx.query_row(
            "SELECT consecutive_failures, enabled FROM bot_look_around WHERE bot_id = ?1",
            params![bot.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        tx.execute(
            &format!("UPDATE bots SET schedule_alert_at = {NOW_SQL} WHERE id = ?1"),
            params![bot.0],
        )?;
        if failures >= LOOK_AROUND_FAILURES_LIMIT && enabled != 0 {
            tx.execute(
                "UPDATE bot_look_around SET enabled = 0 WHERE bot_id = ?1",
                params![bot.0],
            )?;
            return Ok(true);
        }
    } else if outcome != RunOutcome::SkippedBusy && outcome != RunOutcome::SkippedMissed {
        tx.execute(
            "UPDATE bot_look_around SET consecutive_failures = 0 WHERE bot_id = ?1",
            params![bot.0],
        )?;
    }
    Ok(false)
}

impl Store {
    /// A bot's look-around; the defaults (off) when it has none.
    pub fn get_look_around(&self, bot: BotId) -> Result<LookAroundState> {
        Ok(self
            .lock()
            .query_row(
                &format!("SELECT {COLUMNS} FROM bot_look_around WHERE bot_id = ?1"),
                params![bot.0],
                row_to_state,
            )
            .optional()?
            .unwrap_or_default())
    }

    /// The look-arounds that are on, by bot id.
    pub fn list_enabled_look_arounds(&self) -> Result<Vec<(BotId, LookAroundState)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!(
            "SELECT bot_id, {COLUMNS} FROM bot_look_around WHERE enabled = 1 ORDER BY bot_id"
        ))?;
        let rows = stmt.query_map([], |r| {
            Ok((
                BotId(r.get(0)?),
                LookAroundState {
                    enabled: r.get::<_, i64>(1)? != 0,
                    every: LookEvery::parse(&r.get::<_, String>(2)?).unwrap_or(LookEvery::DEFAULT),
                    focus: r.get(3)?,
                    handled_until: r.get(4)?,
                    last_at: r.get(5)?,
                    last_outcome: r.get(6)?,
                    last_suggestions: r.get(7)?,
                    error: r.get(8)?,
                    consecutive_failures: r.get(9)?,
                },
            ))
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Saves the settings the owner chose (`focus` already checked). Turning it on, or changing
    /// the frequency while it is on, makes what passed meanwhile not run (`handled_until` =
    /// `now`, so only occurrences after this moment run), and turning it on also forgets the
    /// failures that turned it off. The state after; `None` when the bot is gone.
    pub fn save_look_around(
        &self,
        bot: BotId,
        enabled: bool,
        every: LookEvery,
        focus: &str,
        now: Timestamp,
    ) -> Result<Option<LookAroundState>> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        if !bot_exists(&tx, bot)? {
            return Ok(None);
        }
        let now = now.to_string();
        ensure_row(&tx, bot, &now)?;
        let (was_enabled, was_every): (i64, String) = tx.query_row(
            "SELECT enabled, every FROM bot_look_around WHERE bot_id = ?1",
            params![bot.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let turned_on = enabled && was_enabled == 0;
        let moved = enabled && was_every != every.as_str();
        tx.execute(
            "UPDATE bot_look_around SET enabled = ?2, every = ?3, focus = ?4 WHERE bot_id = ?1",
            params![bot.0, enabled as i64, every.as_str(), focus],
        )?;
        if turned_on || moved {
            tx.execute(
                "UPDATE bot_look_around SET handled_until = ?2 WHERE bot_id = ?1",
                params![bot.0, now],
            )?;
        }
        if turned_on {
            tx.execute(
                "UPDATE bot_look_around SET consecutive_failures = 0 WHERE bot_id = ?1",
                params![bot.0],
            )?;
        }
        let state = tx.query_row(
            &format!("SELECT {COLUMNS} FROM bot_look_around WHERE bot_id = ?1"),
            params![bot.0],
            row_to_state,
        )?;
        tx.commit()?;
        Ok(Some(state))
    }

    /// A run began: it is on record as going, and (a run of the clock's, `handled`) the
    /// occurrences up to `handled` are done with, never moving `handled_until` back. The number
    /// of the run, to give [`record_look_around_end`](Self::record_look_around_end); `None` when
    /// the bot is gone.
    pub fn start_look_around_run(
        &self,
        bot: BotId,
        handled: Option<Timestamp>,
    ) -> Result<Option<i64>> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        if !bot_exists(&tx, bot)? {
            return Ok(None);
        }
        ensure_row(&tx, bot, &Timestamp::now().to_string())?;
        tx.execute(
            "UPDATE bot_look_around SET last_run = last_run + 1, running_run = last_run + 1 \
             WHERE bot_id = ?1",
            params![bot.0],
        )?;
        if let Some(handled) = handled {
            let current: String = tx.query_row(
                "SELECT handled_until FROM bot_look_around WHERE bot_id = ?1",
                params![bot.0],
                |r| r.get(0),
            )?;
            if current
                .parse::<Timestamp>()
                .map_or(true, |current| current < handled)
            {
                tx.execute(
                    "UPDATE bot_look_around SET handled_until = ?2 WHERE bot_id = ?1",
                    params![bot.0, handled.to_string()],
                )?;
            }
        }
        let run: i64 = tx.query_row(
            "SELECT last_run FROM bot_look_around WHERE bot_id = ?1",
            params![bot.0],
            |r| r.get(0),
        )?;
        tx.commit()?;
        Ok(Some(run))
    }

    /// Records the end of run number `run`. Whether this failure turned the look-around off.
    /// Nothing happens (`false`) when the bot is gone.
    pub fn record_look_around_end(
        &self,
        bot: BotId,
        run: i64,
        end: &LookAroundEnd,
    ) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let exists = tx
            .query_row(
                "SELECT 1 FROM bot_look_around WHERE bot_id = ?1",
                params![bot.0],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Ok(false);
        }
        let error = (end.outcome == RunOutcome::Failed)
            .then(|| end.reason.clone())
            .flatten();
        // Only the newest run to have begun writes the last result: an older one whose record
        // came late (a stop's) must not replace what a newer run has said, or will say.
        let (newest, running): (i64, Option<i64>) = tx.query_row(
            "SELECT last_run, running_run FROM bot_look_around WHERE bot_id = ?1",
            params![bot.0],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if newest == run {
            tx.execute(
                &format!(
                    "UPDATE bot_look_around SET last_at = {NOW_SQL}, last_outcome = ?2, \
                     last_suggestions = ?3, error = ?4 WHERE bot_id = ?1"
                ),
                params![
                    bot.0,
                    end.outcome.as_str(),
                    end.suggestions.map(|n| n as i64),
                    error
                ],
            )?;
        }
        if running == Some(run) {
            tx.execute(
                "UPDATE bot_look_around SET running_run = NULL WHERE bot_id = ?1",
                params![bot.0],
            )?;
        }
        let disabled = if end.count {
            count_outcome(&tx, bot, end.outcome)?
        } else {
            false
        };
        tx.commit()?;
        Ok(disabled)
    }

    /// Records an occurrence that was not run (`skipped_busy` or `skipped_missed`): it is done
    /// with (`handled_until` = `due`, never moved back), and the last result says so.
    pub fn record_look_around_skip(
        &self,
        bot: BotId,
        due: Timestamp,
        outcome: RunOutcome,
    ) -> Result<()> {
        debug_assert!(matches!(
            outcome,
            RunOutcome::SkippedBusy | RunOutcome::SkippedMissed
        ));
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let current: Option<String> = tx
            .query_row(
                "SELECT handled_until FROM bot_look_around WHERE bot_id = ?1",
                params![bot.0],
                |r| r.get(0),
            )
            .optional()?;
        let Some(current) = current else {
            return Ok(());
        };
        // An occurrence the owner's change of settings already passed is not news.
        if current
            .parse::<Timestamp>()
            .is_ok_and(|current| current >= due)
        {
            return Ok(());
        }
        tx.execute(
            &format!(
                "UPDATE bot_look_around SET handled_until = ?2, last_at = {NOW_SQL}, \
                 last_outcome = ?3, last_suggestions = NULL, error = NULL WHERE bot_id = ?1"
            ),
            params![bot.0, due.to_string(), outcome.as_str()],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Runs that were begun and never ended (a quit or a crash cut them) become `failed` with the
    /// reason `interrupted`, and count as failures. How many.
    pub fn fail_interrupted_look_arounds(&self) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let bots: Vec<BotId> = {
            let mut stmt = tx.prepare(
                "SELECT bot_id FROM bot_look_around WHERE running_run IS NOT NULL ORDER BY bot_id",
            )?;
            let rows = stmt.query_map([], |r| Ok(BotId(r.get(0)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        for bot in &bots {
            tx.execute(
                &format!(
                    "UPDATE bot_look_around SET last_at = {NOW_SQL}, last_outcome = 'failed', \
                     last_suggestions = NULL, error = 'interrupted', running_run = NULL \
                     WHERE bot_id = ?1"
                ),
                params![bot.0],
            )?;
            count_outcome(&tx, *bot, RunOutcome::Failed)?;
        }
        tx.commit()?;
        Ok(bots.len())
    }

    // -- dismissed suggestions ----------------------------------------------------------------

    /// Remembers that the owner dismissed a suggestion (`title` and `ask` already checked). The
    /// same pair twice is one. The newest [`DISMISSED_KEPT`] are kept. `false` when the bot is
    /// gone.
    pub fn dismiss_suggestion(&self, bot: BotId, title: &str, ask: &str) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        if !bot_exists(&tx, bot)? {
            return Ok(false);
        }
        tx.execute(
            "INSERT OR IGNORE INTO bot_suggestions_dismissed (bot_id, title, ask) \
             VALUES (?1, ?2, ?3)",
            params![bot.0, title, ask],
        )?;
        tx.execute(
            "DELETE FROM bot_suggestions_dismissed WHERE bot_id = ?1 AND id NOT IN \
             (SELECT id FROM bot_suggestions_dismissed WHERE bot_id = ?1 \
              ORDER BY id DESC LIMIT ?2)",
            params![bot.0, DISMISSED_KEPT],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// The newest `limit` dismissed suggestions of a bot as `(title, ask)`, newest first.
    pub fn list_dismissed_suggestions(
        &self,
        bot: BotId,
        limit: usize,
    ) -> Result<Vec<(String, String)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT title, ask FROM bot_suggestions_dismissed WHERE bot_id = ?1 \
             ORDER BY id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![bot.0, limit as i64], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::BotCreateOutcome;

    fn store_with_bot() -> (Store, BotId) {
        let store = Store::open_in_memory().unwrap();
        let bot = match store.create_bot("Ann", "ann").unwrap() {
            BotCreateOutcome::Created { bot, .. } => bot.id,
            other => panic!("{other:?}"),
        };
        (store, bot)
    }

    fn ts(s: &str) -> Timestamp {
        s.parse().unwrap()
    }

    /// Whether the bot has the mark of a failure (`schedule_alert_at`).
    fn alerted(store: &Store, bot: BotId) -> bool {
        store
            .lock()
            .query_row(
                "SELECT schedule_alert_at IS NOT NULL FROM bots WHERE id = ?1",
                params![bot.0],
                |r| r.get(0),
            )
            .unwrap()
    }

    #[test]
    fn a_bot_without_a_row_has_it_off_with_the_defaults() {
        let (store, bot) = store_with_bot();
        let state = store.get_look_around(bot).unwrap();
        assert_eq!(state, LookAroundState::default());
        assert!(!state.enabled);
        assert_eq!(state.every, LookEvery::Weekdays9And13);
        assert_eq!(state.focus, DEFAULT_FOCUS);
        assert!(store.list_enabled_look_arounds().unwrap().is_empty());
    }

    #[test]
    fn saving_keeps_the_settings_and_turning_on_starts_from_now() {
        let (store, bot) = store_with_bot();
        let t1 = ts("2026-11-28T10:00:00Z");
        let s = store
            .save_look_around(bot, true, LookEvery::Weekdays2h, "Look.", t1)
            .unwrap()
            .unwrap();
        assert!(s.enabled);
        assert_eq!(
            (s.every, s.focus.as_str()),
            (LookEvery::Weekdays2h, "Look.")
        );
        assert_eq!(s.handled_until, t1.to_string());
        assert_eq!(store.list_enabled_look_arounds().unwrap().len(), 1);
        // Saving again with nothing new leaves what was done with.
        let t2 = ts("2026-11-28T12:00:00Z");
        let s = store
            .save_look_around(bot, true, LookEvery::Weekdays2h, "Look more.", t2)
            .unwrap()
            .unwrap();
        assert_eq!(s.handled_until, t1.to_string());
        assert_eq!(s.focus, "Look more.");
        // A change of frequency moves it.
        let s = store
            .save_look_around(bot, true, LookEvery::Weekdays9, "Look more.", t2)
            .unwrap()
            .unwrap();
        assert_eq!(s.handled_until, t2.to_string());
        // Off and on again starts from the later moment.
        let t3 = ts("2026-11-28T14:00:00Z");
        let off = store
            .save_look_around(bot, false, LookEvery::Weekdays9, "Look more.", t3)
            .unwrap()
            .unwrap();
        assert!(!off.enabled && off.handled_until == t2.to_string());
        assert!(store.list_enabled_look_arounds().unwrap().is_empty());
        let t4 = ts("2026-11-28T16:00:00Z");
        let on = store
            .save_look_around(bot, true, LookEvery::Weekdays9, "Look more.", t4)
            .unwrap()
            .unwrap();
        assert_eq!(on.handled_until, t4.to_string());
        assert!(
            store
                .save_look_around(BotId(999), true, LookEvery::Weekdays9, "x", t4)
                .unwrap()
                .is_none()
        );
    }

    fn failed() -> LookAroundEnd {
        LookAroundEnd {
            outcome: RunOutcome::Failed,
            reason: Some("boom".into()),
            suggestions: None,
            count: true,
        }
    }

    #[test]
    fn five_failures_in_a_row_turn_it_off_and_mark_the_bot() {
        let (store, bot) = store_with_bot();
        let now = ts("2026-11-28T10:00:00Z");
        store
            .save_look_around(bot, true, LookEvery::Weekdays9, "x", now)
            .unwrap();
        for n in 1..=5 {
            let run = store.start_look_around_run(bot, None).unwrap().unwrap();
            let disabled = store.record_look_around_end(bot, run, &failed()).unwrap();
            assert_eq!(disabled, n == 5, "{n}");
            let s = store.get_look_around(bot).unwrap();
            assert_eq!(s.last_outcome.as_deref(), Some("failed"));
            assert_eq!(s.error.as_deref(), Some("boom"));
            assert_eq!(s.enabled, n < 5);
        }
        assert!(alerted(&store, bot));
        // Turning it on forgets them.
        let s = store
            .save_look_around(bot, true, LookEvery::Weekdays9, "x", now)
            .unwrap()
            .unwrap();
        assert_eq!(s.consecutive_failures, 0);
    }

    #[test]
    fn a_good_run_resets_the_count_and_a_stop_does_not_count() {
        let (store, bot) = store_with_bot();
        let now = ts("2026-11-28T10:00:00Z");
        store
            .save_look_around(bot, true, LookEvery::Weekdays9, "x", now)
            .unwrap();
        for _ in 0..3 {
            let run = store.start_look_around_run(bot, None).unwrap().unwrap();
            store.record_look_around_end(bot, run, &failed()).unwrap();
        }
        assert_eq!(store.get_look_around(bot).unwrap().consecutive_failures, 3);
        // A stopped run: recorded, not counted.
        store.clear_schedule_alert(bot).unwrap();
        let run = store.start_look_around_run(bot, None).unwrap().unwrap();
        let stopped = LookAroundEnd {
            reason: Some("stopped".into()),
            count: false,
            ..failed()
        };
        store.record_look_around_end(bot, run, &stopped).unwrap();
        let s = store.get_look_around(bot).unwrap();
        assert_eq!(
            (s.consecutive_failures, s.error.as_deref()),
            (3, Some("stopped"))
        );
        assert!(!alerted(&store, bot));
        // A skip changes nothing of the count; a good run clears it, and records the suggestions.
        store
            .record_look_around_skip(bot, ts("2026-11-28T11:00:00Z"), RunOutcome::SkippedBusy)
            .unwrap();
        assert_eq!(store.get_look_around(bot).unwrap().consecutive_failures, 3);
        let run = store.start_look_around_run(bot, None).unwrap().unwrap();
        let good = LookAroundEnd {
            outcome: RunOutcome::Ok,
            reason: None,
            suggestions: Some(2),
            count: true,
        };
        assert!(!store.record_look_around_end(bot, run, &good).unwrap());
        let s = store.get_look_around(bot).unwrap();
        assert_eq!(
            (s.consecutive_failures, s.last_suggestions, s.error),
            (0, Some(2), None)
        );
    }

    #[test]
    fn a_run_a_quit_cut_is_failed_at_the_next_start_and_a_late_end_leaves_a_newer_run() {
        let (store, bot) = store_with_bot();
        let now = ts("2026-11-28T10:00:00Z");
        store
            .save_look_around(bot, true, LookEvery::Weekdays9, "x", now)
            .unwrap();
        let first = store.start_look_around_run(bot, None).unwrap().unwrap();
        assert_eq!(store.fail_interrupted_look_arounds().unwrap(), 1);
        let s = store.get_look_around(bot).unwrap();
        assert_eq!(
            (
                s.last_outcome.as_deref(),
                s.error.as_deref(),
                s.consecutive_failures
            ),
            (Some("failed"), Some("interrupted"), 1)
        );
        assert_eq!(store.fail_interrupted_look_arounds().unwrap(), 0);
        // A run that ended late, after a newer one began, does not clear the newer one's mark.
        let second = store.start_look_around_run(bot, None).unwrap().unwrap();
        assert!(second > first);
        let stopped = LookAroundEnd {
            reason: Some("stopped".into()),
            count: false,
            ..failed()
        };
        store.record_look_around_end(bot, first, &stopped).unwrap();
        assert_eq!(store.fail_interrupted_look_arounds().unwrap(), 1);
    }

    #[test]
    fn a_started_run_moves_what_is_done_with_forward_only() {
        let (store, bot) = store_with_bot();
        let t1 = ts("2026-11-28T10:00:00Z");
        store
            .save_look_around(bot, true, LookEvery::Weekdays9, "x", t1)
            .unwrap();
        let later = ts("2026-11-29T09:00:00Z");
        store.start_look_around_run(bot, Some(later)).unwrap();
        assert_eq!(
            store.get_look_around(bot).unwrap().handled_until,
            later.to_string()
        );
        store
            .start_look_around_run(bot, Some(ts("2026-11-28T11:00:00Z")))
            .unwrap();
        assert_eq!(
            store.get_look_around(bot).unwrap().handled_until,
            later.to_string()
        );
        // A manual run does not touch it. A skip of what is done with changes nothing.
        store.start_look_around_run(bot, None).unwrap();
        store
            .record_look_around_skip(bot, ts("2026-11-28T11:00:00Z"), RunOutcome::SkippedMissed)
            .unwrap();
        let s = store.get_look_around(bot).unwrap();
        assert_eq!(s.handled_until, later.to_string());
        assert_ne!(s.last_outcome.as_deref(), Some("skipped_missed"));
        // A skip of what is not yet done with moves it and is the last result.
        let next = ts("2026-11-30T09:00:00Z");
        store
            .record_look_around_skip(bot, next, RunOutcome::SkippedBusy)
            .unwrap();
        let s = store.get_look_around(bot).unwrap();
        assert_eq!(s.handled_until, next.to_string());
        assert_eq!(s.last_outcome.as_deref(), Some("skipped_busy"));
    }

    #[test]
    fn a_run_of_a_bot_that_is_gone_records_nothing() {
        let (store, bot) = store_with_bot();
        assert_eq!(store.start_look_around_run(BotId(999), None).unwrap(), None);
        let run = store.start_look_around_run(bot, None).unwrap().unwrap();
        store.delete_bot(bot).unwrap();
        assert!(!store.record_look_around_end(bot, run, &failed()).unwrap());
        store
            .record_look_around_skip(bot, ts("2026-11-28T11:00:00Z"), RunOutcome::SkippedBusy)
            .unwrap();
        assert_eq!(
            store.get_look_around(bot).unwrap(),
            LookAroundState::default()
        );
    }

    #[test]
    fn dismissals_are_idempotent_newest_first_and_the_newest_hundred_are_kept() {
        let (store, bot) = store_with_bot();
        assert!(store.dismiss_suggestion(bot, "A", "ask a").unwrap());
        assert!(store.dismiss_suggestion(bot, "B", "ask b").unwrap());
        assert!(store.dismiss_suggestion(bot, "A", "ask a").unwrap());
        // The same title with another ask is another.
        assert!(store.dismiss_suggestion(bot, "A", "ask a2").unwrap());
        assert_eq!(
            store.list_dismissed_suggestions(bot, 20).unwrap(),
            [
                ("A".to_string(), "ask a2".to_string()),
                ("B".to_string(), "ask b".to_string()),
                ("A".to_string(), "ask a".to_string()),
            ]
        );
        assert_eq!(store.list_dismissed_suggestions(bot, 2).unwrap().len(), 2);
        for n in 0..120 {
            store
                .dismiss_suggestion(bot, &format!("t{n}"), "x")
                .unwrap();
        }
        let kept = store.list_dismissed_suggestions(bot, 1000).unwrap();
        assert_eq!(kept.len(), DISMISSED_KEPT as usize);
        assert_eq!(kept[0].0, "t119");
        assert_eq!(kept.last().unwrap().0, "t20");
        assert!(!store.dismiss_suggestion(BotId(999), "A", "x").unwrap());
    }

    #[test]
    fn dismissals_and_settings_go_with_the_bot() {
        let (store, bot) = store_with_bot();
        store
            .save_look_around(
                bot,
                true,
                LookEvery::Weekdays9,
                "x",
                ts("2026-11-28T10:00:00Z"),
            )
            .unwrap();
        store.dismiss_suggestion(bot, "A", "a").unwrap();
        store.delete_bot(bot).unwrap();
        let conn = store.lock();
        for table in ["bot_look_around", "bot_suggestions_dismissed"] {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{table}");
        }
    }

    #[test]
    fn a_late_record_of_an_older_run_does_not_replace_the_newer_runs_result() {
        let (store, bot) = store_with_bot();
        store
            .save_look_around(
                bot,
                true,
                LookEvery::Weekdays9,
                "x",
                ts("2026-11-28T10:00:00Z"),
            )
            .unwrap();
        let first = store.start_look_around_run(bot, None).unwrap().unwrap();
        let second = store.start_look_around_run(bot, None).unwrap().unwrap();
        let good = LookAroundEnd {
            outcome: RunOutcome::Ok,
            reason: None,
            suggestions: Some(3),
            count: true,
        };
        store.record_look_around_end(bot, second, &good).unwrap();
        let before = store.get_look_around(bot).unwrap();
        let stopped = LookAroundEnd {
            reason: Some("stopped".into()),
            count: false,
            ..failed()
        };
        store.record_look_around_end(bot, first, &stopped).unwrap();
        assert_eq!(store.get_look_around(bot).unwrap(), before);
        assert_eq!(before.last_suggestions, Some(3));
        // The newer one's mark is the newer one's own: nothing is running now.
        assert_eq!(store.fail_interrupted_look_arounds().unwrap(), 0);
    }
}
