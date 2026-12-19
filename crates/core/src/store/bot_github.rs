//! What wakes a bot on GitHub (Issue #1350, docs/design.md §81): a bot's settings (four kinds of
//! event, each with the time it was turned on; which repositories), what was seen of the owner's
//! open pull requests (shared by every bot), the events that wait to be given to a bot, and the
//! keys of the events a bot has been given or has waiting (so that no event wakes it twice).

use std::collections::HashSet;

use rusqlite::{OptionalExtension, params};

use super::{BotId, NOW_SQL, RepoId, Store};
use crate::error::{Error, Result};

/// Schema v35 (docs/design.md §81 "データ"). Every table that belongs to a bot is deleted with it.
/// `bot_github_settings` has a row once the owner has saved the dialog; no row means everything
/// is off. `github_pr_state` is not a bot's: it is what was last seen of an open pull request of
/// the owner (the owner and the repository are lower case). `bot_github_seen` keeps the key of
/// every event queued for a bot for [`GITHUB_SEEN_DAYS`] days.
pub(super) const SCHEMA_V35_SQL: &str = "
CREATE TABLE IF NOT EXISTS bot_github_settings (
    bot_id INTEGER PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    review_requested_since TEXT,
    ci_failed_since TEXT,
    ci_passed_since TEXT,
    comment_since TEXT,
    all_repos INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS bot_github_repos (
    bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    repo_id INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    PRIMARY KEY (bot_id, repo_id)
);
CREATE TABLE IF NOT EXISTS github_pr_state (
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    rollup TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner, repo, number)
);
CREATE TABLE IF NOT EXISTS bot_github_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN
        ('review_requested','ci_failed','ci_passed','comment','review','review_comment')),
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    author TEXT,
    author_is_bot INTEGER NOT NULL DEFAULT 0,
    head TEXT,
    state TEXT,
    path TEXT,
    body TEXT NOT NULL DEFAULT '',
    body_truncated INTEGER NOT NULL DEFAULT 0,
    occurred_at TEXT NOT NULL,
    queued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_bot_github_events_bot ON bot_github_events(bot_id, id);
CREATE TABLE IF NOT EXISTS bot_github_seen (
    bot_id INTEGER NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (bot_id, key)
);
";

/// How long the key of an event is remembered, in days. An event older than this is never queued
/// (its key may be forgotten), so that a comment that is still listed cannot wake a bot again.
pub const GITHUB_SEEN_DAYS: i64 = 30;
/// How long a comment's text is kept in the queue, in characters.
pub const GITHUB_BODY_CHARS: usize = 2000;

/// What happened on GitHub (docs/design.md §81). The first three are the settings' kinds of the
/// same name; `Comment`, `Review` and `ReviewComment` are all the setting `comment`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GithubEventKind {
    ReviewRequested,
    CiFailed,
    CiPassed,
    Comment,
    Review,
    ReviewComment,
}

impl GithubEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            GithubEventKind::ReviewRequested => "review_requested",
            GithubEventKind::CiFailed => "ci_failed",
            GithubEventKind::CiPassed => "ci_passed",
            GithubEventKind::Comment => "comment",
            GithubEventKind::Review => "review",
            GithubEventKind::ReviewComment => "review_comment",
        }
    }

    pub fn parse(s: &str) -> Option<GithubEventKind> {
        Some(match s {
            "review_requested" => GithubEventKind::ReviewRequested,
            "ci_failed" => GithubEventKind::CiFailed,
            "ci_passed" => GithubEventKind::CiPassed,
            "comment" => GithubEventKind::Comment,
            "review" => GithubEventKind::Review,
            "review_comment" => GithubEventKind::ReviewComment,
            _ => return None,
        })
    }

    /// The word of the prompt's heading.
    pub fn heading(self) -> &'static str {
        match self {
            GithubEventKind::ReviewRequested => "Review requested",
            GithubEventKind::CiFailed => "CI failed",
            GithubEventKind::CiPassed => "CI passed",
            GithubEventKind::Comment => "Comment",
            GithubEventKind::Review => "Review",
            GithubEventKind::ReviewComment => "Review comment",
        }
    }
}

/// Which repositories a bot is woken for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GithubRepos {
    /// Every registered repository.
    All,
    /// Only these (registered) ones.
    Selected(Vec<RepoId>),
}

/// A bot's settings: each kind with the time it was turned on (`None`: off).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubSettings {
    pub review_requested_since: Option<String>,
    pub ci_failed_since: Option<String>,
    pub ci_passed_since: Option<String>,
    pub comment_since: Option<String>,
    pub repos: GithubRepos,
}

impl Default for GithubSettings {
    fn default() -> Self {
        GithubSettings {
            review_requested_since: None,
            ci_failed_since: None,
            ci_passed_since: None,
            comment_since: None,
            repos: GithubRepos::All,
        }
    }
}

impl GithubSettings {
    /// Whether any kind is on.
    pub fn any_on(&self) -> bool {
        self.review_requested_since.is_some() || self.needs_own_pull_requests()
    }

    /// Whether a kind that needs a look at the owner's own pull requests is on.
    pub fn needs_own_pull_requests(&self) -> bool {
        self.ci_failed_since.is_some()
            || self.ci_passed_since.is_some()
            || self.comment_since.is_some()
    }

    /// The time the setting of `kind` was turned on; `None` when it is off.
    pub fn since(&self, kind: GithubEventKind) -> Option<&str> {
        match kind {
            GithubEventKind::ReviewRequested => self.review_requested_since.as_deref(),
            GithubEventKind::CiFailed => self.ci_failed_since.as_deref(),
            GithubEventKind::CiPassed => self.ci_passed_since.as_deref(),
            GithubEventKind::Comment | GithubEventKind::Review | GithubEventKind::ReviewComment => {
                self.comment_since.as_deref()
            }
        }
    }
}

/// What the owner saved: which kinds are on, and for which repositories.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubSettingsInput {
    pub review_requested: bool,
    pub ci_failed: bool,
    pub ci_passed: bool,
    pub comment: bool,
    pub repos: GithubRepos,
}

/// A bot with something on, and the `(owner, name)` of every registered repository it is woken
/// for (docs/design.md §81 "調べ方").
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubTarget {
    pub bot: BotId,
    pub settings: GithubSettings,
    pub repos: Vec<(String, String)>,
}

/// What was last seen of one open pull request of the owner. `owner` and `repo` are lower case.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrObservation {
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub head_sha: String,
    /// The state of the head commit's checks (`PENDING`, `SUCCESS`, ...); `None`: no checks.
    pub rollup: Option<String>,
    /// The pull request's `updatedAt` when its comments were last read (empty: never).
    pub updated_at: String,
}

/// An event to queue for a bot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewGithubEvent {
    /// What makes it the same event again (docs/design.md §81 "二度起こさない").
    pub key: String,
    pub kind: GithubEventKind,
    /// `owner/name`.
    pub repo: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author: Option<String>,
    pub author_is_bot: bool,
    pub head: Option<String>,
    /// A review's state, or the checks' state.
    pub state: Option<String>,
    /// The file of a line comment.
    pub path: Option<String>,
    /// At most [`GITHUB_BODY_CHARS`] characters.
    pub body: String,
    pub body_truncated: bool,
    /// When it happened, RFC 3339.
    pub occurred_at: String,
}

/// A queued event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubEventRecord {
    pub id: i64,
    pub bot_id: BotId,
    pub event: NewGithubEvent,
    pub queued_at: String,
}

const EVENT_SELECT: &str = "SELECT id, bot_id, key, kind, repo, number, title, url, author, \
     author_is_bot, head, state, path, body, body_truncated, occurred_at, queued_at \
     FROM bot_github_events";

fn row_to_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<GithubEventRecord> {
    let kind: String = row.get(3)?;
    Ok(GithubEventRecord {
        id: row.get(0)?,
        bot_id: BotId(row.get(1)?),
        event: NewGithubEvent {
            key: row.get(2)?,
            kind: GithubEventKind::parse(&kind).ok_or_else(|| {
                rusqlite::Error::FromSqlConversionFailure(
                    3,
                    rusqlite::types::Type::Text,
                    format!("unknown event kind {kind}").into(),
                )
            })?,
            repo: row.get(4)?,
            number: row.get::<_, i64>(5)? as u64,
            title: row.get(6)?,
            url: row.get(7)?,
            author: row.get(8)?,
            author_is_bot: row.get::<_, i64>(9)? != 0,
            head: row.get(10)?,
            state: row.get(11)?,
            path: row.get(12)?,
            body: row.get(13)?,
            body_truncated: row.get::<_, i64>(14)? != 0,
            occurred_at: row.get(15)?,
        },
        queued_at: row.get(16)?,
    })
}

/// The `(owner, name)` (lower case) of the repositories a bot chose; `None` when it is woken for
/// every repository.
fn chosen_repos(
    conn: &rusqlite::Connection,
    bot: BotId,
    settings: &GithubSettings,
) -> Result<Option<HashSet<(String, String)>>> {
    if settings.repos == GithubRepos::All {
        return Ok(None);
    }
    let mut stmt = conn.prepare(
        "SELECT r.owner, r.name FROM bot_github_repos b JOIN repos r ON r.id = b.repo_id \
         WHERE b.bot_id = ?1",
    )?;
    let rows = stmt.query_map(params![bot.0], |r| {
        Ok((
            r.get::<_, String>(0)?.to_ascii_lowercase(),
            r.get::<_, String>(1)?.to_ascii_lowercase(),
        ))
    })?;
    Ok(Some(rows.collect::<std::result::Result<_, _>>()?))
}

/// Whether `repo` (`owner/name`) is one of `chosen` (`None`: every repository).
fn repo_chosen(chosen: &Option<HashSet<(String, String)>>, repo: &str) -> bool {
    let Some(chosen) = chosen else {
        return true;
    };
    let (owner, name) = repo.split_once('/').unwrap_or((repo, ""));
    chosen.contains(&(owner.to_ascii_lowercase(), name.to_ascii_lowercase()))
}

fn read_settings(conn: &rusqlite::Connection, bot: BotId) -> Result<GithubSettings> {
    let row = conn
        .query_row(
            "SELECT review_requested_since, ci_failed_since, ci_passed_since, comment_since, \
             all_repos FROM bot_github_settings WHERE bot_id = ?1",
            params![bot.0],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)? != 0,
                ))
            },
        )
        .optional()?;
    let Some((review_requested_since, ci_failed_since, ci_passed_since, comment_since, all)) = row
    else {
        return Ok(GithubSettings::default());
    };
    let repos = if all {
        GithubRepos::All
    } else {
        let mut stmt = conn
            .prepare("SELECT repo_id FROM bot_github_repos WHERE bot_id = ?1 ORDER BY repo_id")?;
        let ids = stmt.query_map(params![bot.0], |r| Ok(RepoId(r.get(0)?)))?;
        GithubRepos::Selected(ids.collect::<std::result::Result<_, _>>()?)
    };
    Ok(GithubSettings {
        review_requested_since,
        ci_failed_since,
        ci_passed_since,
        comment_since,
        repos,
    })
}

impl Store {
    /// A bot's settings; everything off when it has none saved.
    pub fn get_github_settings(&self, bot: BotId) -> Result<GithubSettings> {
        read_settings(&self.lock(), bot)
    }

    /// Saves the settings of a bot (docs/design.md §81 "設定"): a kind turned on gets the time of
    /// now, one that was on keeps its time, one turned off loses it, and what it had queued is
    /// dropped. `None` when the bot is gone. A repository that is not registered is
    /// [`Error::InvalidBot`].
    pub fn set_github_settings(
        &self,
        bot: BotId,
        input: &GithubSettingsInput,
    ) -> Result<Option<GithubSettings>> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let exists: bool = tx
            .query_row("SELECT 1 FROM bots WHERE id = ?1", params![bot.0], |_| {
                Ok(())
            })
            .optional()?
            .is_some();
        if !exists {
            return Ok(None);
        }
        let selected: Vec<RepoId> = match &input.repos {
            GithubRepos::All => Vec::new(),
            GithubRepos::Selected(ids) => {
                // Every repository the bot chose may have been deregistered: the owner can still
                // turn everything off, and must choose one (or all) to turn anything on.
                let any_on =
                    input.review_requested || input.ci_failed || input.ci_passed || input.comment;
                if ids.is_empty() && any_on {
                    return Err(Error::InvalidBot(
                        "choose at least one repository, or all of them".to_string(),
                    ));
                }
                let mut seen = HashSet::new();
                let ids: Vec<RepoId> = ids.iter().copied().filter(|id| seen.insert(id.0)).collect();
                for id in &ids {
                    let registered = tx
                        .query_row("SELECT 1 FROM repos WHERE id = ?1", params![id.0], |_| {
                            Ok(())
                        })
                        .optional()?
                        .is_some();
                    if !registered {
                        return Err(Error::InvalidBot(format!(
                            "repository {} is not registered",
                            id.0
                        )));
                    }
                }
                ids
            }
        };
        tx.execute(
            "INSERT OR IGNORE INTO bot_github_settings (bot_id) VALUES (?1)",
            params![bot.0],
        )?;
        let when = |on: bool, column: &str| {
            if on {
                format!("{column} = COALESCE({column}, {NOW_SQL})")
            } else {
                format!("{column} = NULL")
            }
        };
        tx.execute(
            &format!(
                "UPDATE bot_github_settings SET {}, {}, {}, {}, all_repos = ?2 WHERE bot_id = ?1",
                when(input.review_requested, "review_requested_since"),
                when(input.ci_failed, "ci_failed_since"),
                when(input.ci_passed, "ci_passed_since"),
                when(input.comment, "comment_since"),
            ),
            params![bot.0, i64::from(input.repos == GithubRepos::All)],
        )?;
        tx.execute(
            "DELETE FROM bot_github_repos WHERE bot_id = ?1",
            params![bot.0],
        )?;
        for id in &selected {
            tx.execute(
                "INSERT INTO bot_github_repos (bot_id, repo_id) VALUES (?1, ?2)",
                params![bot.0, id.0],
            )?;
        }
        // What the owner turned off is not wanted any more.
        let mut off: Vec<&str> = Vec::new();
        if !input.review_requested {
            off.push("review_requested");
        }
        if !input.ci_failed {
            off.push("ci_failed");
        }
        if !input.ci_passed {
            off.push("ci_passed");
        }
        if !input.comment {
            off.extend(["comment", "review", "review_comment"]);
        }
        for kind in off {
            tx.execute(
                "DELETE FROM bot_github_events WHERE bot_id = ?1 AND kind = ?2",
                params![bot.0, kind],
            )?;
        }
        let saved = read_settings(&tx, bot)?;
        // What waits for a repository that is not chosen any more is not wanted either.
        let chosen = chosen_repos(&tx, bot, &saved)?;
        if chosen.is_some() {
            let waiting: Vec<(i64, String)> = {
                let mut stmt =
                    tx.prepare("SELECT id, repo FROM bot_github_events WHERE bot_id = ?1")?;
                let rows = stmt.query_map(params![bot.0], |r| Ok((r.get(0)?, r.get(1)?)))?;
                rows.collect::<std::result::Result<_, _>>()?
            };
            for (id, repo) in waiting {
                if !repo_chosen(&chosen, &repo) {
                    tx.execute("DELETE FROM bot_github_events WHERE id = ?1", params![id])?;
                }
            }
        }
        tx.commit()?;
        Ok(Some(saved))
    }

    /// Every bot that has a kind on, with the repositories it is woken for.
    pub fn github_targets(&self) -> Result<Vec<GithubTarget>> {
        let conn = self.lock();
        let bots: Vec<BotId> = {
            let mut stmt = conn.prepare(
                "SELECT bot_id FROM bot_github_settings WHERE review_requested_since IS NOT NULL \
                 OR ci_failed_since IS NOT NULL OR ci_passed_since IS NOT NULL \
                 OR comment_since IS NOT NULL ORDER BY bot_id",
            )?;
            let rows = stmt.query_map([], |r| Ok(BotId(r.get(0)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let all: Vec<(i64, String, String)> = {
            let mut stmt = conn.prepare("SELECT id, owner, name FROM repos ORDER BY id")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let mut targets = Vec::new();
        for bot in bots {
            let settings = read_settings(&conn, bot)?;
            let mut seen = HashSet::new();
            let repos = all
                .iter()
                .filter(|(id, _, _)| match &settings.repos {
                    GithubRepos::All => true,
                    GithubRepos::Selected(ids) => ids.iter().any(|s| s.0 == *id),
                })
                .filter(|(_, o, n)| seen.insert((o.to_ascii_lowercase(), n.to_ascii_lowercase())))
                .map(|(_, o, n)| (o.clone(), n.clone()))
                .collect();
            targets.push(GithubTarget {
                bot,
                settings,
                repos,
            });
        }
        Ok(targets)
    }

    /// Every observed pull request.
    pub fn list_pr_observations(&self) -> Result<Vec<PrObservation>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT owner, repo, number, head_sha, rollup, updated_at FROM github_pr_state \
             ORDER BY owner, repo, number",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PrObservation {
                owner: r.get(0)?,
                repo: r.get(1)?,
                number: r.get::<_, i64>(2)? as u64,
                head_sha: r.get(3)?,
                rollup: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Writes what was seen of a pull request (replaces the row).
    pub fn put_pr_observation(&self, obs: &PrObservation) -> Result<()> {
        self.lock().execute(
            "INSERT OR REPLACE INTO github_pr_state \
             (owner, repo, number, head_sha, rollup, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                obs.owner,
                obs.repo,
                obs.number as i64,
                obs.head_sha,
                obs.rollup,
                obs.updated_at
            ],
        )?;
        Ok(())
    }

    /// Forgets the pull requests that are no longer looked at: those of a repository that is not
    /// in `targets`, and those of a repository in `complete` (its search was whole) that are not
    /// in `live`. All lower case. Returns how many were forgotten.
    pub fn prune_pr_observations(
        &self,
        targets: &HashSet<(String, String)>,
        complete: &HashSet<(String, String)>,
        live: &HashSet<(String, String, u64)>,
    ) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let rows: Vec<(String, String, i64)> = {
            let mut stmt = tx.prepare("SELECT owner, repo, number FROM github_pr_state")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        let mut n = 0;
        for (owner, repo, number) in rows {
            let repo_key = (owner.clone(), repo.clone());
            let stale = if !targets.contains(&repo_key) {
                true
            } else {
                complete.contains(&repo_key)
                    && !live.contains(&(owner.clone(), repo.clone(), number as u64))
            };
            if stale {
                n += tx.execute(
                    "DELETE FROM github_pr_state WHERE owner = ?1 AND repo = ?2 AND number = ?3",
                    params![owner, repo, number],
                )?;
            }
        }
        tx.commit()?;
        Ok(n)
    }

    /// Queues `events` for `bot`, except those whose key it has had queued before, those of a
    /// kind that is off now, those of a repository it does not choose now, and those that
    /// happened at or before the time their kind was turned on (a finished check has no time of
    /// its own: it is only on or off). The settings are read in the same transaction, so a bot
    /// whose owner changed them while the events were being found gets none that they now
    /// exclude. Returns how many were queued (0 for a bot that is gone).
    pub fn queue_github_events(&self, bot: BotId, events: &[NewGithubEvent]) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let settings = read_settings(&tx, bot)?;
        let chosen = chosen_repos(&tx, bot, &settings)?;
        let mut queued = 0;
        for e in events {
            let Some(since) = settings.since(e.kind) else {
                continue;
            };
            if !repo_chosen(&chosen, &e.repo) {
                continue;
            }
            let timed = !matches!(
                e.kind,
                GithubEventKind::CiFailed | GithubEventKind::CiPassed
            );
            if timed
                && !crate::timestamp::parse_rfc3339_nanos(&e.occurred_at)
                    .zip(crate::timestamp::parse_rfc3339_nanos(since))
                    .is_some_and(|(at, since)| at > since)
            {
                continue;
            }
            // The key and the event are written together or not at all.
            let fresh = tx.execute(
                "INSERT OR IGNORE INTO bot_github_seen (bot_id, key) \
                 SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM bots WHERE id = ?1)",
                params![bot.0, e.key],
            )?;
            if fresh == 0 {
                continue;
            }
            tx.execute(
                "INSERT INTO bot_github_events (bot_id, key, kind, repo, number, title, url, \
                 author, author_is_bot, head, state, path, body, body_truncated, occurred_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    bot.0,
                    e.key,
                    e.kind.as_str(),
                    e.repo,
                    e.number as i64,
                    e.title,
                    e.url,
                    e.author,
                    i64::from(e.author_is_bot),
                    e.head,
                    e.state,
                    e.path,
                    e.body,
                    i64::from(e.body_truncated),
                    e.occurred_at
                ],
            )?;
            queued += 1;
        }
        tx.commit()?;
        Ok(queued)
    }

    /// The bots that have an event waiting, by id.
    pub fn bots_with_github_events(&self) -> Result<Vec<BotId>> {
        let conn = self.lock();
        let mut stmt =
            conn.prepare("SELECT DISTINCT bot_id FROM bot_github_events ORDER BY bot_id")?;
        let rows = stmt.query_map([], |r| Ok(BotId(r.get(0)?)))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// The events waiting for `bot`, oldest first.
    pub fn list_github_events(&self, bot: BotId) -> Result<Vec<GithubEventRecord>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!("{EVENT_SELECT} WHERE bot_id = ?1 ORDER BY id"))?;
        let rows = stmt.query_map(params![bot.0], row_to_event)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Deletes the events that were given to the bot (only those: one queued after the list was
    /// read stays). Returns how many were deleted.
    pub fn delete_github_events(&self, ids: &[i64]) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let mut n = 0;
        for id in ids {
            n += tx.execute("DELETE FROM bot_github_events WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(n)
    }

    /// Sets the time a kind was turned on, which only a save can do (tests that need a time other
    /// than now).
    #[cfg(any(test, feature = "test-util"))]
    pub fn set_github_since_for_test(&self, bot: BotId, kind: GithubEventKind, since: &str) {
        let column = match kind {
            GithubEventKind::ReviewRequested => "review_requested_since",
            GithubEventKind::CiFailed => "ci_failed_since",
            GithubEventKind::CiPassed => "ci_passed_since",
            _ => "comment_since",
        };
        self.lock()
            .execute(
                &format!("UPDATE bot_github_settings SET {column} = ?2 WHERE bot_id = ?1"),
                params![bot.0, since],
            )
            .unwrap();
    }

    /// Forgets the keys older than [`GITHUB_SEEN_DAYS`] days. Returns how many.
    pub fn prune_github_seen(&self) -> Result<usize> {
        Ok(self.lock().execute(
            &format!(
                "DELETE FROM bot_github_seen WHERE seen_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-{GITHUB_SEEN_DAYS} days')"
            ),
            [],
        )?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::NewRepo;

    fn a_bot(store: &Store, name: &str) -> BotId {
        match store.create_bot(name, &name.to_ascii_lowercase()).unwrap() {
            crate::store::BotCreateOutcome::Created { bot, .. } => bot.id,
            other => panic!("{other:?}"),
        }
    }

    fn a_repo(store: &Store, path: &str, owner: &str, name: &str) -> RepoId {
        store
            .insert_repo(&NewRepo {
                path: path.into(),
                owner: owner.into(),
                name: name.into(),
                worktree_root: None,
            })
            .unwrap()
    }

    fn input(r: bool, f: bool, p: bool, c: bool, repos: GithubRepos) -> GithubSettingsInput {
        GithubSettingsInput {
            review_requested: r,
            ci_failed: f,
            ci_passed: p,
            comment: c,
            repos,
        }
    }

    fn an_event(key: &str, kind: GithubEventKind) -> NewGithubEvent {
        NewGithubEvent {
            key: key.into(),
            kind,
            repo: "o/r".into(),
            number: 7,
            title: "T".into(),
            url: "https://github.com/o/r/pull/7".into(),
            author: Some("alice".into()),
            author_is_bot: false,
            head: None,
            state: None,
            path: None,
            body: "hi".into(),
            body_truncated: false,
            occurred_at: "2999-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn settings_keep_the_time_of_a_kind_that_stays_on_and_clear_one_turned_off() {
        let store = Store::open_in_memory().unwrap();
        let bot = a_bot(&store, "Ann");
        assert_eq!(
            store.get_github_settings(bot).unwrap(),
            GithubSettings::default()
        );
        let first = store
            .set_github_settings(bot, &input(true, true, false, false, GithubRepos::All))
            .unwrap()
            .unwrap();
        assert!(first.review_requested_since.is_some() && first.ci_failed_since.is_some());
        assert!(first.ci_passed_since.is_none() && first.comment_since.is_none());
        // Lower the stored time so that "kept" and "set again" differ.
        store
            .lock()
            .execute(
                "UPDATE bot_github_settings SET review_requested_since = '2000-01-01T00:00:00Z'",
                [],
            )
            .unwrap();
        let second = store
            .set_github_settings(bot, &input(true, false, true, false, GithubRepos::All))
            .unwrap()
            .unwrap();
        assert_eq!(
            second.review_requested_since.as_deref(),
            Some("2000-01-01T00:00:00Z")
        );
        assert!(second.ci_failed_since.is_none());
        assert!(second.ci_passed_since.is_some());
        assert!(second.any_on() && second.needs_own_pull_requests());
        // A bot that is gone has nothing to save.
        assert_eq!(
            store
                .set_github_settings(
                    BotId(99),
                    &input(true, false, false, false, GithubRepos::All)
                )
                .unwrap(),
            None
        );
    }

    #[test]
    fn selected_repos_must_be_registered_and_resolve_to_targets() {
        let store = Store::open_in_memory().unwrap();
        let bot = a_bot(&store, "Ann");
        let a = a_repo(&store, "/a", "o", "a");
        let b = a_repo(&store, "/b", "o", "b");
        let _b2 = a_repo(&store, "/b2", "O", "B");
        let err = store
            .set_github_settings(
                bot,
                &input(
                    false,
                    true,
                    false,
                    false,
                    GithubRepos::Selected(vec![RepoId(99)]),
                ),
            )
            .unwrap_err();
        assert!(matches!(err, Error::InvalidBot(_)), "{err:?}");
        // The failed save changed nothing.
        assert!(store.github_targets().unwrap().is_empty());
        store
            .set_github_settings(
                bot,
                &input(
                    false,
                    true,
                    false,
                    false,
                    GithubRepos::Selected(vec![b, b, a]),
                ),
            )
            .unwrap();
        let targets = store.github_targets().unwrap();
        assert_eq!(targets.len(), 1);
        // `b` and its twin of another case are one repository.
        assert_eq!(
            targets[0].repos,
            vec![
                ("o".to_string(), "a".to_string()),
                ("o".to_string(), "b".to_string())
            ]
        );
        assert_eq!(targets[0].settings.repos, GithubRepos::Selected(vec![a, b]));
        store
            .set_github_settings(bot, &input(false, true, false, false, GithubRepos::All))
            .unwrap();
        assert_eq!(store.github_targets().unwrap()[0].repos.len(), 2);
        // A bot with everything off is not a target.
        store
            .set_github_settings(bot, &input(false, false, false, false, GithubRepos::All))
            .unwrap();
        assert!(store.github_targets().unwrap().is_empty());
    }

    #[test]
    fn a_key_queues_an_event_once_and_deleting_it_does_not_bring_it_back() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let bob = a_bot(&store, "Bob");
        let all_on = input(true, true, true, true, GithubRepos::All);
        store.set_github_settings(ann, &all_on).unwrap();
        store.set_github_settings(bob, &all_on).unwrap();
        let e = an_event("k1", GithubEventKind::Comment);
        assert_eq!(
            store
                .queue_github_events(ann, std::slice::from_ref(&e))
                .unwrap(),
            1
        );
        assert_eq!(
            store
                .queue_github_events(ann, std::slice::from_ref(&e))
                .unwrap(),
            0
        );
        // Another bot has its own keys.
        assert_eq!(
            store
                .queue_github_events(bob, std::slice::from_ref(&e))
                .unwrap(),
            1
        );
        let rows = store.list_github_events(ann).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].event, e);
        store.delete_github_events(&[rows[0].id]).unwrap();
        assert_eq!(
            store
                .queue_github_events(ann, std::slice::from_ref(&e))
                .unwrap(),
            0
        );
        assert!(store.list_github_events(ann).unwrap().is_empty());
        assert_eq!(store.bots_with_github_events().unwrap(), vec![bob]);
        // A bot that is gone is not queued for.
        assert_eq!(
            store
                .queue_github_events(BotId(99), std::slice::from_ref(&e))
                .unwrap(),
            0
        );
        // Nor is a kind that is off, and its key is not used up.
        store
            .set_github_settings(ann, &input(true, true, true, false, GithubRepos::All))
            .unwrap();
        let other = an_event("k2", GithubEventKind::Review);
        assert_eq!(
            store
                .queue_github_events(ann, std::slice::from_ref(&other))
                .unwrap(),
            0
        );
        store.set_github_settings(ann, &all_on).unwrap();
        assert_eq!(store.queue_github_events(ann, &[other]).unwrap(), 1);
    }

    #[test]
    fn the_queue_rereads_the_repos_and_the_time_and_a_deselected_repo_loses_its_events() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let a = a_repo(&store, "/a", "o", "a");
        let b = a_repo(&store, "/b", "o", "b");
        // An empty selection is not one.
        let err = store
            .set_github_settings(
                ann,
                &input(true, true, true, true, GithubRepos::Selected(vec![])),
            )
            .unwrap_err();
        assert!(matches!(err, Error::InvalidBot(_)), "{err:?}");
        // Everything off is saved with no repositories (all of the bot's were deregistered).
        let saved = store
            .set_github_settings(
                ann,
                &input(false, false, false, false, GithubRepos::Selected(vec![])),
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved.repos, GithubRepos::Selected(vec![]));
        store
            .set_github_settings(
                ann,
                &input(true, true, true, true, GithubRepos::Selected(vec![a, b])),
            )
            .unwrap();
        let mut in_a = an_event("a1", GithubEventKind::Comment);
        in_a.repo = "O/A".into();
        let mut in_b = an_event("b1", GithubEventKind::CiFailed);
        in_b.repo = "o/b".into();
        let mut elsewhere = an_event("c1", GithubEventKind::Comment);
        elsewhere.repo = "o/c".into();
        let mut old = an_event("a2", GithubEventKind::Comment);
        old.repo = "o/a".into();
        old.occurred_at = "2000-01-01T00:00:00Z".into();
        // A check has no time of its own: it is only on or off.
        let mut old_ci = an_event("a3", GithubEventKind::CiPassed);
        old_ci.repo = "o/a".into();
        old_ci.occurred_at = "2000-01-01T00:00:00Z".into();
        assert_eq!(
            store
                .queue_github_events(ann, &[in_a, in_b, elsewhere, old, old_ci])
                .unwrap(),
            3
        );
        // `b` is deselected: what waited for it goes, and what waits for `a` stays.
        store
            .set_github_settings(
                ann,
                &input(true, true, true, true, GithubRepos::Selected(vec![a])),
            )
            .unwrap();
        let keys: Vec<String> = store
            .list_github_events(ann)
            .unwrap()
            .into_iter()
            .map(|r| r.event.key)
            .collect();
        assert_eq!(keys, vec!["a1", "a3"]);
    }

    #[test]
    fn deleting_a_bot_deletes_its_settings_events_and_keys() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        let a = a_repo(&store, "/a", "o", "a");
        store
            .set_github_settings(
                ann,
                &input(true, true, false, false, GithubRepos::Selected(vec![a])),
            )
            .unwrap();
        store
            .queue_github_events(ann, &[an_event("k", GithubEventKind::CiFailed)])
            .unwrap();
        assert!(store.delete_bot(ann).unwrap());
        let conn = store.lock();
        for table in [
            "bot_github_settings",
            "bot_github_repos",
            "bot_github_events",
            "bot_github_seen",
        ] {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{table}");
        }
    }

    #[test]
    fn turning_a_kind_off_drops_what_it_had_queued_and_old_keys_are_pruned() {
        let store = Store::open_in_memory().unwrap();
        let ann = a_bot(&store, "Ann");
        store
            .set_github_settings(ann, &input(true, true, false, true, GithubRepos::All))
            .unwrap();
        store
            .queue_github_events(
                ann,
                &[
                    an_event("a", GithubEventKind::CiFailed),
                    an_event("b", GithubEventKind::Review),
                    an_event("c", GithubEventKind::ReviewRequested),
                ],
            )
            .unwrap();
        store
            .set_github_settings(ann, &input(true, false, false, false, GithubRepos::All))
            .unwrap();
        let kinds: Vec<GithubEventKind> = store
            .list_github_events(ann)
            .unwrap()
            .into_iter()
            .map(|r| r.event.kind)
            .collect();
        assert_eq!(kinds, vec![GithubEventKind::ReviewRequested]);
        store
            .lock()
            .execute(
                "UPDATE bot_github_seen SET seen_at = '2000-01-01T00:00:00Z' WHERE key = 'a'",
                [],
            )
            .unwrap();
        assert_eq!(store.prune_github_seen().unwrap(), 1);
    }

    #[test]
    fn pr_observations_are_pruned_by_target_and_by_a_whole_search() {
        let store = Store::open_in_memory().unwrap();
        let obs = |repo: &str, number: u64| PrObservation {
            owner: "o".into(),
            repo: repo.into(),
            number,
            head_sha: "a".repeat(40),
            rollup: Some("PENDING".into()),
            updated_at: "2026-11-28T00:00:00Z".into(),
        };
        for (r, n) in [("a", 1), ("a", 2), ("b", 1), ("c", 1)] {
            store.put_pr_observation(&obs(r, n)).unwrap();
        }
        let key = |r: &str| ("o".to_string(), r.to_string());
        let targets: HashSet<_> = [key("a"), key("b")].into();
        // `a` was searched whole and has only #1; `b` was not searched whole.
        let complete: HashSet<_> = [key("a")].into();
        let live: HashSet<_> = [("o".to_string(), "a".to_string(), 1)].into();
        // `c` leaves with the targets, `a#2` with the search.
        assert_eq!(
            store
                .prune_pr_observations(&targets, &complete, &live)
                .unwrap(),
            2
        );
        let left: Vec<(String, u64)> = store
            .list_pr_observations()
            .unwrap()
            .into_iter()
            .map(|o| (o.repo, o.number))
            .collect();
        assert_eq!(left, vec![("a".into(), 1), ("b".into(), 1)]);
        // Written again, the row is replaced.
        let mut changed = obs("a", 1);
        changed.rollup = Some("SUCCESS".into());
        store.put_pr_observation(&changed).unwrap();
        assert_eq!(store.list_pr_observations().unwrap().len(), 2);
    }

    #[test]
    fn schema_v35_from_v34_keeps_the_bots_and_adds_the_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v34.db");
        let bot;
        {
            let store = Store::open(&path).unwrap();
            bot = a_bot(&store, "Ann");
            store
                .lock()
                .execute_batch(
                    "DROP TABLE bot_github_settings; DROP TABLE bot_github_repos; \
                     DROP TABLE github_pr_state; DROP TABLE bot_github_events; \
                     DROP TABLE bot_github_seen; UPDATE schema_version SET version = 34;",
                )
                .unwrap();
        }
        let store = Store::open(&path).expect("migrate");
        let version: i64 = store
            .lock()
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, super::super::SCHEMA_VERSION);
        assert_eq!(store.get_bot(bot).unwrap().unwrap().name, "Ann");
        store
            .set_github_settings(bot, &input(true, false, false, false, GithubRepos::All))
            .unwrap();
        // Once more: the migration is idempotent and keeps the rows.
        store
            .lock()
            .execute_batch("UPDATE schema_version SET version = 34;")
            .unwrap();
        drop(store);
        let store = Store::open(&path).expect("migrate again");
        assert!(store.get_github_settings(bot).unwrap().any_on());
    }
}
