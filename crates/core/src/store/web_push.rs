//! Web Push to the paired phones (Issue #1441, docs/design.md §97): the subscription, the four
//! kinds each with the time it was turned on, and the last delivery error, all on the device's
//! row of `remote_devices` (schema v42); and the keys of the events a device has been sent (so
//! that none is sent twice), kept like `bot_github_seen` of §81.

use rusqlite::{OptionalExtension, params};

use super::bot_github::{GITHUB_SEEN_DAYS, GithubRepos, GithubSettings};
use super::{NOW_SQL, Store};
use crate::error::Result;

/// Schema v42, the columns of the device's row (docs/design.md §97 「端末と購読」). A `NULL`
/// `push_*_since` is off; `push_endpoint IS NULL` is no subscription.
pub(super) const SCHEMA_V42_COLUMNS_SQL: &str = "
ALTER TABLE remote_devices ADD COLUMN push_endpoint TEXT;
ALTER TABLE remote_devices ADD COLUMN push_p256dh TEXT;
ALTER TABLE remote_devices ADD COLUMN push_auth TEXT;
ALTER TABLE remote_devices ADD COLUMN push_review_requested_since TEXT;
ALTER TABLE remote_devices ADD COLUMN push_ci_failed_since TEXT;
ALTER TABLE remote_devices ADD COLUMN push_ci_passed_since TEXT;
ALTER TABLE remote_devices ADD COLUMN push_comment_since TEXT;
ALTER TABLE remote_devices ADD COLUMN push_error TEXT;
ALTER TABLE remote_devices ADD COLUMN push_error_at TEXT;
";

/// Schema v42, the keys sent to a device. Revoking the device deletes them with it.
pub(super) const SCHEMA_V42_SEEN_SQL: &str = "
CREATE TABLE IF NOT EXISTS remote_device_push_seen (
    device_id INTEGER NOT NULL REFERENCES remote_devices(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (device_id, key)
);
";

/// A phone's push subscription (`PushSubscription.toJSON()`): the endpoint of the delivery
/// service and the keys the payload is encrypted for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushSubscription {
    pub endpoint: String,
    /// base64url of the 65-byte uncompressed P-256 point.
    pub p256dh: String,
    /// base64url of the 16-byte authentication secret.
    pub auth: String,
}

/// Which of the four kinds of event a device is told of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PushKinds {
    pub review_requested: bool,
    pub ci_failed: bool,
    pub ci_passed: bool,
    pub comment: bool,
}

impl PushKinds {
    /// What a first subscription turns on (docs/design.md §97 「端末と購読」).
    pub const DEFAULT: PushKinds = PushKinds {
        review_requested: true,
        ci_failed: true,
        ci_passed: false,
        comment: true,
    };
}

/// What the Mac's device list shows of a device's push (docs/design.md §97 「API」).
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct PushSummary {
    pub subscribed: bool,
    /// The last delivery error, `None` when the last delivery went well.
    pub error: Option<String>,
    pub error_at: Option<String>,
}

/// A device's push state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevicePush {
    pub subscription: Option<PushSubscription>,
    /// The kinds that are on (a never-subscribed device shows [`PushKinds::DEFAULT`]).
    pub kinds: PushKinds,
    pub error: Option<String>,
    pub error_at: Option<String>,
}

/// A device to send to: it has a subscription and a kind on. `settings` carries the times the
/// kinds were turned on (all registered repositories), so that the judgement of §81 is the same
/// one a bot gets; `repos` is every registered `(owner, name)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushTarget {
    pub device_id: i64,
    pub subscription: PushSubscription,
    pub settings: GithubSettings,
    pub repos: Vec<(String, String)>,
}

/// What [`Store::set_device_push`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushSaved {
    Saved,
    /// There is no such device.
    NoDevice,
    /// Only kinds were given and the device has no subscription: nothing was saved.
    NotSubscribed,
}

impl Store {
    /// The push state of device `id`; `None` when there is no such device.
    pub fn get_device_push(&self, id: i64) -> Result<Option<DevicePush>> {
        Ok(self
            .lock()
            .query_row(
                "SELECT push_endpoint, push_p256dh, push_auth, push_review_requested_since, \
                 push_ci_failed_since, push_ci_passed_since, push_comment_since, push_error, \
                 push_error_at FROM remote_devices WHERE id = ?1",
                params![id],
                |r| {
                    let endpoint: Option<String> = r.get(0)?;
                    let p256dh: Option<String> = r.get(1)?;
                    let auth: Option<String> = r.get(2)?;
                    let since: [Option<String>; 4] = [r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?];
                    let subscription = match (endpoint, p256dh, auth) {
                        (Some(endpoint), Some(p256dh), Some(auth)) => Some(PushSubscription {
                            endpoint,
                            p256dh,
                            auth,
                        }),
                        _ => None,
                    };
                    let kinds = if subscription.is_none() && since.iter().all(Option::is_none) {
                        PushKinds::DEFAULT
                    } else {
                        PushKinds {
                            review_requested: since[0].is_some(),
                            ci_failed: since[1].is_some(),
                            ci_passed: since[2].is_some(),
                            comment: since[3].is_some(),
                        }
                    };
                    Ok(DevicePush {
                        subscription,
                        kinds,
                        error: r.get(7)?,
                        error_at: r.get(8)?,
                    })
                },
            )
            .optional()?)
    }

    /// Saves what the phone chose (docs/design.md §97 「API」): with a `subscription` the row's
    /// subscription is replaced (and the last error forgotten); without one it stays. A kind that
    /// was off and is on now is stamped with the time (one that stays on keeps its time), unless
    /// the device had no subscription before: then every kind that is on starts from now, so that
    /// what happened while nothing was subscribed is not sent. `false` when there is no such
    /// device, and nothing is saved (checked in the same transaction) when there is neither a
    /// subscription given nor one saved.
    pub fn set_device_push(
        &self,
        id: i64,
        subscription: Option<&PushSubscription>,
        kinds: PushKinds,
    ) -> Result<PushSaved> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let had: Option<bool> = tx
            .query_row(
                "SELECT push_endpoint IS NOT NULL FROM remote_devices WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(had) = had else {
            return Ok(PushSaved::NoDevice);
        };
        if !had && subscription.is_none() {
            return Ok(PushSaved::NotSubscribed);
        }
        if let Some(sub) = subscription {
            tx.execute(
                "UPDATE remote_devices SET push_endpoint = ?2, push_p256dh = ?3, push_auth = ?4, \
                 push_error = NULL, push_error_at = NULL WHERE id = ?1",
                params![id, sub.endpoint, sub.p256dh, sub.auth],
            )?;
        }
        let fresh = !had;
        let one = |column: &str, on: bool| -> String {
            if !on {
                format!("{column} = NULL")
            } else if fresh {
                format!("{column} = {NOW_SQL}")
            } else {
                format!("{column} = COALESCE({column}, {NOW_SQL})")
            }
        };
        let sql = format!(
            "UPDATE remote_devices SET {}, {}, {}, {} WHERE id = ?1",
            one("push_review_requested_since", kinds.review_requested),
            one("push_ci_failed_since", kinds.ci_failed),
            one("push_ci_passed_since", kinds.ci_passed),
            one("push_comment_since", kinds.comment),
        );
        tx.execute(&sql, params![id])?;
        tx.commit()?;
        Ok(PushSaved::Saved)
    }

    /// Forgets the subscription, the kinds' times and the error (`DELETE /api/remote/push`).
    pub fn clear_device_push(&self, id: i64) -> Result<bool> {
        Ok(self.lock().execute(
            "UPDATE remote_devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL, \
             push_review_requested_since = NULL, push_ci_failed_since = NULL, \
             push_ci_passed_since = NULL, push_comment_since = NULL, push_error = NULL, \
             push_error_at = NULL WHERE id = ?1",
            params![id],
        )? > 0)
    }

    /// Records how the last delivery to `endpoint` of device `id` went: `None` clears the error.
    /// Nothing happens when the device has subscribed to another endpoint since (the answer is
    /// about a subscription that is gone).
    pub fn set_device_push_error(
        &self,
        id: i64,
        endpoint: &str,
        error: Option<&str>,
    ) -> Result<()> {
        let sql = match error {
            Some(_) => format!(
                "UPDATE remote_devices SET push_error = ?3, push_error_at = {NOW_SQL} \
                 WHERE id = ?1 AND push_endpoint = ?2"
            ),
            None => "UPDATE remote_devices SET push_error = NULL, push_error_at = NULL \
                     WHERE id = ?1 AND push_endpoint = ?2 AND ?3 IS NULL"
                .to_string(),
        };
        self.lock().execute(&sql, params![id, endpoint, error])?;
        Ok(())
    }

    /// Drops the subscription the delivery service says is gone (404 / 410), keeping the row and
    /// the kinds' times, and records `error`. Only when the device still has `endpoint`.
    pub fn drop_device_push_subscription(
        &self,
        id: i64,
        endpoint: &str,
        error: &str,
    ) -> Result<()> {
        self.lock().execute(
            &format!(
                "UPDATE remote_devices SET push_endpoint = NULL, push_p256dh = NULL, \
                 push_auth = NULL, push_error = ?3, push_error_at = {NOW_SQL} \
                 WHERE id = ?1 AND push_endpoint = ?2"
            ),
            params![id, endpoint, error],
        )?;
        Ok(())
    }

    /// The devices to send to: a subscription and at least one kind on. Every registered
    /// repository is theirs (docs/design.md §97 「通知する出来事」).
    pub fn push_targets(&self) -> Result<Vec<PushTarget>> {
        let conn = self.lock();
        let repos: Vec<(String, String)> = {
            let mut stmt = conn.prepare("SELECT owner, name FROM repos ORDER BY id")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            let all: Vec<(String, String)> = rows.collect::<std::result::Result<_, _>>()?;
            let mut seen = std::collections::HashSet::new();
            all.into_iter()
                .filter(|(o, n)| seen.insert((o.to_ascii_lowercase(), n.to_ascii_lowercase())))
                .collect()
        };
        let mut stmt = conn.prepare(
            "SELECT id, push_endpoint, push_p256dh, push_auth, push_review_requested_since, \
             push_ci_failed_since, push_ci_passed_since, push_comment_since FROM remote_devices \
             WHERE push_endpoint IS NOT NULL AND push_p256dh IS NOT NULL AND push_auth IS NOT NULL \
             AND (push_review_requested_since IS NOT NULL OR push_ci_failed_since IS NOT NULL \
                  OR push_ci_passed_since IS NOT NULL OR push_comment_since IS NOT NULL) \
             ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PushTarget {
                device_id: r.get(0)?,
                subscription: PushSubscription {
                    endpoint: r.get(1)?,
                    p256dh: r.get(2)?,
                    auth: r.get(3)?,
                },
                settings: GithubSettings {
                    review_requested_since: r.get(4)?,
                    ci_failed_since: r.get(5)?,
                    ci_passed_since: r.get(6)?,
                    comment_since: r.get(7)?,
                    repos: GithubRepos::All,
                },
                repos: repos.clone(),
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// Remembers that the event `key` is being sent to device `id`; `false` when it already was
    /// (or the device is gone): then it is not sent again.
    pub fn remember_push_key(&self, id: i64, key: &str) -> Result<bool> {
        Ok(self.lock().execute(
            "INSERT OR IGNORE INTO remote_device_push_seen (device_id, key) \
             SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM remote_devices WHERE id = ?1)",
            params![id, key],
        )? > 0)
    }

    /// Forgets the keys older than [`GITHUB_SEEN_DAYS`] days. Returns how many.
    pub fn prune_push_seen(&self) -> Result<usize> {
        Ok(self.lock().execute(
            &format!(
                "DELETE FROM remote_device_push_seen WHERE seen_at < \
                 strftime('%Y-%m-%dT%H:%M:%fZ','now','-{GITHUB_SEEN_DAYS} days')"
            ),
            [],
        )?)
    }

    /// The smallest id of the pull request sessions of `owner/name#number` (case-insensitive),
    /// the session a notification opens (docs/design.md §97 「押したとき」).
    pub fn first_pull_request_session(
        &self,
        owner: &str,
        name: &str,
        number: u64,
    ) -> Result<Option<i64>> {
        Ok(self.lock().query_row(
            "SELECT MIN(s.id) FROM sessions s JOIN repos r ON r.id = s.repo_id \
                 WHERE s.kind = 'pull_request' AND s.pr_number = ?3 \
                 AND lower(r.owner) = lower(?1) AND lower(r.name) = lower(?2)",
            params![owner, name, number as i64],
            |r| r.get::<_, Option<i64>>(0),
        )?)
    }

    /// Returns the value of the setting `key`, writing `value` first when there is none. Two
    /// callers at once get the same value.
    pub fn ensure_setting(&self, key: &str, value: &str) -> Result<String> {
        let conn = self.lock();
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            params![key, value],
        )?;
        Ok(conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )?)
    }

    /// Makes every remembered push key older than any is kept (tests of the 30 days).
    #[cfg(any(test, feature = "test-util"))]
    pub fn age_push_keys_for_test(&self) {
        self.lock()
            .execute(
                "UPDATE remote_device_push_seen SET seen_at = '2000-01-01T00:00:00Z'",
                [],
            )
            .unwrap();
    }

    /// Sets the time a device's kind was turned on (tests that need a time other than now).
    #[cfg(any(test, feature = "test-util"))]
    pub fn set_push_since_for_test(&self, id: i64, kind: super::GithubEventKind, since: &str) {
        let column = match kind {
            super::GithubEventKind::ReviewRequested => "push_review_requested_since",
            super::GithubEventKind::CiFailed => "push_ci_failed_since",
            super::GithubEventKind::CiPassed => "push_ci_passed_since",
            _ => "push_comment_since",
        };
        self.lock()
            .execute(
                &format!("UPDATE remote_devices SET {column} = ?2 WHERE id = ?1"),
                params![id, since],
            )
            .unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sub(n: &str) -> PushSubscription {
        PushSubscription {
            endpoint: format!("https://web.push.apple.com/{n}"),
            p256dh: "p".into(),
            auth: "a".into(),
        }
    }

    #[test]
    fn a_new_device_shows_the_defaults_and_a_subscription_stamps_the_kinds_that_are_on() {
        let store = Store::open_in_memory().unwrap();
        let id = store.add_remote_device("iPhone", "h").unwrap();
        let push = store.get_device_push(id).unwrap().unwrap();
        assert_eq!(push.subscription, None);
        assert_eq!(push.kinds, PushKinds::DEFAULT);
        assert!(store.push_targets().unwrap().is_empty());

        assert_eq!(
            store.set_device_push(id, None, PushKinds::DEFAULT).unwrap(),
            PushSaved::NotSubscribed
        );
        assert_eq!(
            store
                .set_device_push(id, Some(&sub("1")), PushKinds::DEFAULT)
                .unwrap(),
            PushSaved::Saved
        );
        let targets = store.push_targets().unwrap();
        assert_eq!(targets.len(), 1);
        let s = &targets[0].settings;
        assert!(s.review_requested_since.is_some() && s.comment_since.is_some());
        assert!(s.ci_passed_since.is_none());
        let first = s.comment_since.clone();

        // A kind that stays on keeps its time; one turned off is NULL; the subscription stays.
        let kinds = PushKinds {
            review_requested: false,
            ..PushKinds::DEFAULT
        };
        store.set_device_push(id, None, kinds).unwrap();
        let t = &store.push_targets().unwrap()[0];
        assert_eq!(t.settings.comment_since, first);
        assert!(t.settings.review_requested_since.is_none());
        assert_eq!(t.subscription, sub("1"));
        assert!(
            !store
                .get_device_push(id)
                .unwrap()
                .unwrap()
                .kinds
                .review_requested
        );
    }

    #[test]
    fn a_gone_subscription_is_dropped_with_the_error_kept_and_a_new_one_clears_it() {
        let store = Store::open_in_memory().unwrap();
        let id = store.add_remote_device("iPhone", "h").unwrap();
        store
            .set_device_push(id, Some(&sub("1")), PushKinds::DEFAULT)
            .unwrap();
        // An answer about another endpoint changes nothing.
        store
            .drop_device_push_subscription(id, "https://web.push.apple.com/other", "410")
            .unwrap();
        assert!(
            store
                .get_device_push(id)
                .unwrap()
                .unwrap()
                .subscription
                .is_some()
        );
        store
            .drop_device_push_subscription(id, &sub("1").endpoint, "410 Gone")
            .unwrap();
        let push = store.get_device_push(id).unwrap().unwrap();
        assert_eq!(push.subscription, None);
        assert_eq!(push.error.as_deref(), Some("410 Gone"));
        assert!(store.push_targets().unwrap().is_empty());
        let listed = &store.list_remote_devices().unwrap()[0];
        assert!(!listed.push.subscribed);
        assert_eq!(listed.push.error.as_deref(), Some("410 Gone"));
        store
            .set_device_push(id, Some(&sub("2")), PushKinds::DEFAULT)
            .unwrap();
        assert_eq!(store.get_device_push(id).unwrap().unwrap().error, None);
    }

    #[test]
    fn revoking_a_device_removes_its_subscription_and_keys() {
        let store = Store::open_in_memory().unwrap();
        let id = store.add_remote_device("iPhone", "h").unwrap();
        store
            .set_device_push(id, Some(&sub("1")), PushKinds::DEFAULT)
            .unwrap();
        assert!(store.remember_push_key(id, "k").unwrap());
        assert!(!store.remember_push_key(id, "k").unwrap());
        assert!(store.delete_remote_device(id).unwrap());
        assert!(store.push_targets().unwrap().is_empty());
        let keys: i64 = store
            .lock()
            .query_row("SELECT COUNT(*) FROM remote_device_push_seen", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(keys, 0);
        assert!(!store.remember_push_key(id, "k").unwrap());
    }

    #[test]
    fn old_keys_are_forgotten() {
        let store = Store::open_in_memory().unwrap();
        let id = store.add_remote_device("iPhone", "h").unwrap();
        store.remember_push_key(id, "old").unwrap();
        store.remember_push_key(id, "new").unwrap();
        store
            .lock()
            .execute(
                "UPDATE remote_device_push_seen SET seen_at = '2000-01-01T00:00:00Z' WHERE key = 'old'",
                [],
            )
            .unwrap();
        assert_eq!(store.prune_push_seen().unwrap(), 1);
        assert!(store.remember_push_key(id, "old").unwrap());
        assert!(!store.remember_push_key(id, "new").unwrap());
    }

    #[test]
    fn ensure_setting_keeps_the_first_value() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.ensure_setting("k", "a").unwrap(), "a");
        assert_eq!(store.ensure_setting("k", "b").unwrap(), "a");
    }

    #[test]
    fn a_v41_database_migrates_to_v42_and_keeps_its_devices() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("serpiff.db");
        {
            let store = Store::open(&path).unwrap();
            store.add_remote_device("iPhone", "h").unwrap();
            let conn = store.lock();
            for column in [
                "push_endpoint",
                "push_p256dh",
                "push_auth",
                "push_review_requested_since",
                "push_ci_failed_since",
                "push_ci_passed_since",
                "push_comment_since",
                "push_error",
                "push_error_at",
            ] {
                conn.execute(
                    &format!("ALTER TABLE remote_devices DROP COLUMN {column}"),
                    [],
                )
                .unwrap();
            }
            conn.execute_batch(
                "DROP TABLE remote_device_push_seen; UPDATE schema_version SET version = 41;",
            )
            .unwrap();
        }
        let store = Store::open(&path).unwrap();
        let devices = store.list_remote_devices().unwrap();
        assert_eq!(devices.len(), 1);
        assert!(!devices[0].push.subscribed);
        let id = devices[0].id;
        store
            .set_device_push(id, Some(&sub("1")), PushKinds::DEFAULT)
            .unwrap();
        assert!(store.remember_push_key(id, "k").unwrap());
        let version: i64 = store
            .lock()
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, crate::store::SCHEMA_VERSION);
    }
}
