//! Remote access from a phone (Issue #1438, docs/design.md §91): the settings of the outward
//! listener (kept in `settings`, like every other server-wide setting) and the paired devices
//! (`remote_devices`, schema v41). Only the SHA-256 of a device's token is stored.

use rusqlite::{OptionalExtension, params};

use super::{NOW_SQL, Store};
use crate::error::Result;

/// Schema v41 (docs/design.md §91 「認証」): one row per paired device. `token_hash` is the
/// lowercase hex SHA-256 of the 32-byte token; the token itself is never stored.
pub(super) const SCHEMA_V41_SQL: &str = "
CREATE TABLE IF NOT EXISTS remote_devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_used_at TEXT
);
";

/// `settings` keys of the remote settings.
pub const SETTING_REMOTE_ENABLED: &str = "remote_enabled";
pub const SETTING_REMOTE_PORT: &str = "remote_port";
pub const SETTING_REMOTE_URL: &str = "remote_url";

/// The port the outward listener takes unless the settings say otherwise (docs/design.md §91).
pub const DEFAULT_REMOTE_PORT: u16 = 3940;

/// The remote settings (docs/design.md §91 「外向けの listener」).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct RemoteSettings {
    pub enabled: bool,
    pub port: u16,
    /// The `tailscale serve` URL the user pasted; `None` when not set.
    pub url: Option<String>,
}

/// A paired device, without its token.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct RemoteDevice {
    pub id: i64,
    pub name: String,
    pub created_at: String,
    pub last_used_at: Option<String>,
    /// What the phone's push subscription is like (docs/design.md §97 「API」).
    pub push: super::web_push::PushSummary,
}

pub(super) const DEVICE_SELECT: &str = "SELECT id, name, created_at, last_used_at, \
     push_endpoint IS NOT NULL, push_error, push_error_at FROM remote_devices";

pub(super) fn row_to_device(r: &rusqlite::Row<'_>) -> rusqlite::Result<RemoteDevice> {
    Ok(RemoteDevice {
        id: r.get(0)?,
        name: r.get(1)?,
        created_at: r.get(2)?,
        last_used_at: r.get(3)?,
        push: super::web_push::PushSummary {
            subscribed: r.get(4)?,
            error: r.get(5)?,
            error_at: r.get(6)?,
        },
    })
}

impl Store {
    /// The remote settings; off, port 3940 and no URL when never written (or unreadable).
    pub fn remote_settings(&self) -> Result<RemoteSettings> {
        let enabled = self.get_setting(SETTING_REMOTE_ENABLED)?.as_deref() == Some("true");
        let port = self
            .get_setting(SETTING_REMOTE_PORT)?
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(DEFAULT_REMOTE_PORT);
        let url = self
            .get_setting(SETTING_REMOTE_URL)?
            .filter(|v| !v.is_empty());
        Ok(RemoteSettings { enabled, port, url })
    }

    /// Writes the remote settings (the keys in one transaction); an empty `url` is removed.
    pub fn set_remote_settings(&self, settings: &RemoteSettings) -> Result<()> {
        let conn = self.lock();
        let tx = conn.unchecked_transaction()?;
        let put = "INSERT INTO settings (key, value) VALUES (?1, ?2)
                   ON CONFLICT (key) DO UPDATE SET value = excluded.value";
        tx.execute(
            put,
            params![
                SETTING_REMOTE_ENABLED,
                if settings.enabled { "true" } else { "false" }
            ],
        )?;
        tx.execute(put, params![SETTING_REMOTE_PORT, settings.port.to_string()])?;
        match settings.url.as_deref() {
            Some(url) if !url.is_empty() => {
                tx.execute(put, params![SETTING_REMOTE_URL, url])?;
            }
            _ => {
                tx.execute(
                    "DELETE FROM settings WHERE key = ?1",
                    params![SETTING_REMOTE_URL],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Adds a device by the hash of its token; returns its id.
    pub fn add_remote_device(&self, name: &str, token_hash: &str) -> Result<i64> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO remote_devices (name, token_hash) VALUES (?1, ?2)",
            params![name, token_hash],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// The paired devices, oldest first.
    pub fn list_remote_devices(&self) -> Result<Vec<RemoteDevice>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!("{DEVICE_SELECT} ORDER BY id"))?;
        let rows = stmt.query_map([], row_to_device)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// The device whose token hashes to `token_hash`, if any.
    pub fn find_remote_device(&self, token_hash: &str) -> Result<Option<RemoteDevice>> {
        Ok(self
            .lock()
            .query_row(
                &format!("{DEVICE_SELECT} WHERE token_hash = ?1"),
                params![token_hash],
                row_to_device,
            )
            .optional()?)
    }

    /// Stamps the device as just used.
    pub fn touch_remote_device(&self, id: i64) -> Result<()> {
        self.lock().execute(
            &format!("UPDATE remote_devices SET last_used_at = {NOW_SQL} WHERE id = ?1"),
            params![id],
        )?;
        Ok(())
    }

    /// Revokes a device; `false` when there was none.
    pub fn delete_remote_device(&self, id: i64) -> Result<bool> {
        Ok(self
            .lock()
            .execute("DELETE FROM remote_devices WHERE id = ?1", params![id])?
            > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_default_and_round_trip() {
        let store = Store::open_in_memory().expect("open");
        let s = store.remote_settings().expect("read");
        assert_eq!(
            s,
            RemoteSettings {
                enabled: false,
                port: 3940,
                url: None
            }
        );
        let set = RemoteSettings {
            enabled: true,
            port: 4001,
            url: Some("https://mac.tail.ts.net".into()),
        };
        store.set_remote_settings(&set).expect("write");
        assert_eq!(store.remote_settings().expect("read"), set);
        store
            .set_remote_settings(&RemoteSettings { url: None, ..set })
            .expect("clear");
        assert_eq!(store.remote_settings().expect("read").url, None);
    }

    #[test]
    fn devices_add_find_touch_delete() {
        let store = Store::open_in_memory().expect("open");
        let id = store.add_remote_device("iPhone", "abc").expect("add");
        let found = store
            .find_remote_device("abc")
            .expect("find")
            .expect("some");
        assert_eq!(found.name, "iPhone");
        assert_eq!(found.last_used_at, None);
        store.touch_remote_device(id).expect("touch");
        assert!(
            store.list_remote_devices().expect("list")[0]
                .last_used_at
                .is_some()
        );
        assert!(store.delete_remote_device(id).expect("delete"));
        assert!(!store.delete_remote_device(id).expect("delete again"));
        assert!(store.find_remote_device("abc").expect("find").is_none());
    }
}
