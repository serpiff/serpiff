//! Standalone chats (Issue #1546, docs/design.md §104): Claude chats that belong to no repository.
//! A `standalone_chats` row is the folder and the time of the last message; the chat itself is the
//! row of `claude_chats` that has its `standalone_id`.

use rusqlite::{OptionalExtension, params};

use super::{
    CHAT_SELECT, ClaudeChatRecord, NOW_SQL, SCHEMA_V47_CHATS_SQL, StandaloneId, Store, row_to_chat,
    row_to_chat_at,
};
use crate::error::Result;

/// One row of `standalone_chats`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StandaloneRecord {
    pub id: StandaloneId,
    /// The directory under the chats' root. Never changed after creation.
    pub folder: String,
    /// When the owner last sent a message (or the chat was made); RFC 3339 (UTC).
    pub last_active_at: String,
    pub created_at: String,
    /// The name the owner gave (`PATCH /api/chats/{id}`); `None`: the chat's own
    /// (`claude_chats.title`, from the first message) is shown. Kept apart from that one because
    /// the hub rewrites it at every start of a conversation (docs/design.md §104).
    pub title: Option<String>,
}

impl StandaloneRecord {
    /// The name shown: the owner's, else the chat's own; empty when neither is there.
    pub fn display_title(&self, chat: &ClaudeChatRecord) -> String {
        self.title
            .clone()
            .filter(|t| !t.is_empty())
            .or_else(|| chat.title.clone())
            .unwrap_or_default()
    }
}

fn row_to_standalone(row: &rusqlite::Row<'_>) -> rusqlite::Result<StandaloneRecord> {
    Ok(StandaloneRecord {
        id: StandaloneId(row.get(0)?),
        folder: row.get(1)?,
        last_active_at: row.get(2)?,
        created_at: row.get(3)?,
        title: row.get(4)?,
    })
}

const STANDALONE_SELECT: &str =
    "SELECT id, folder, last_active_at, created_at, title FROM standalone_chats";

/// `STANDALONE_SELECT`'s columns, then [`CHAT_SELECT`]'s, of a chat joined to its row.
const JOINED_SELECT: &str = "SELECT s.id, s.folder, s.last_active_at, s.created_at, s.title, \
     c.id, c.session_id, c.claude_session_id, c.title, c.created_at, c.bot_id, c.standalone_id \
     FROM standalone_chats s JOIN claude_chats c ON c.standalone_id = s.id";

fn row_to_joined(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<(StandaloneRecord, ClaudeChatRecord)> {
    Ok((row_to_standalone(row)?, row_to_chat_at(row, 5)?))
}

/// What [`Store::create_standalone_chat`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StandaloneCreateOutcome {
    /// A row and its chat were made.
    Created(StandaloneRecord, ClaudeChatRecord),
    /// A chat that has no conversation yet was there: nothing was made, and it is that one.
    Reused(StandaloneRecord, ClaudeChatRecord),
}

/// The rebuild of `claude_chats` of schema v47, inside `migrate`'s transaction (docs/design.md
/// §104), the same way as v32's (docs/design.md §76): `claude_chat_resumes` is copied out first
/// (dropping the old table deletes its rows through their `ON DELETE CASCADE`) and put back after;
/// the new table is made under another name, then the old one dropped and the new one renamed (the
/// other way round, `RENAME` would make `claude_chat_resumes` point at the renamed table); the
/// AUTOINCREMENT counter is carried over, so the id of a deleted last chat is not reused.
pub(super) fn rebuild_claude_chats_v47(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let old_seq: Option<i64> = tx
        .query_row(
            "SELECT seq FROM sqlite_sequence WHERE name = 'claude_chats'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    tx.execute_batch(SCHEMA_V47_CHATS_SQL)?;
    tx.execute_batch("DROP TABLE claude_chats")?;
    tx.execute_batch("ALTER TABLE claude_chats_v47 RENAME TO claude_chats")?;
    tx.execute_batch("CREATE INDEX claude_chats_session ON claude_chats(session_id, id)")?;
    if let Some(old_seq) = old_seq {
        tx.execute(
            "UPDATE sqlite_sequence SET seq = MAX(seq, ?1) WHERE name = 'claude_chats'",
            params![old_seq],
        )?;
        tx.execute(
            "INSERT INTO sqlite_sequence (name, seq) SELECT 'claude_chats', ?1 \
             WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'claude_chats')",
            params![old_seq],
        )?;
    }
    tx.execute_batch(
        "INSERT INTO claude_chat_resumes \
             (chat_id, claude_session_id, model, mode, prompt, created_at, kind, state, effort) \
         SELECT chat_id, claude_session_id, model, mode, prompt, created_at, kind, state, effort \
         FROM claude_chat_resumes_v47_save; \
         DROP TABLE claude_chat_resumes_v47_save;",
    )?;
    Ok(())
}

impl Store {
    /// Every standalone chat with its chat row, the latest `last_active_at` first.
    pub fn list_standalone_chats(&self) -> Result<Vec<(StandaloneRecord, ClaudeChatRecord)>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!(
            "{JOINED_SELECT} ORDER BY s.last_active_at DESC, s.id DESC"
        ))?;
        let rows = stmt.query_map([], row_to_joined)?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// One standalone chat.
    pub fn get_standalone(&self, id: StandaloneId) -> Result<Option<StandaloneRecord>> {
        Ok(self
            .lock()
            .query_row(
                &format!("{STANDALONE_SELECT} WHERE id = ?1"),
                params![id.0],
                row_to_standalone,
            )
            .optional()?)
    }

    /// One standalone chat with its chat row; `None` when it is gone (or has lost its chat row).
    pub fn get_standalone_with_chat(
        &self,
        id: StandaloneId,
    ) -> Result<Option<(StandaloneRecord, ClaudeChatRecord)>> {
        Ok(self
            .lock()
            .query_row(
                &format!("{JOINED_SELECT} WHERE s.id = ?1"),
                params![id.0],
                row_to_joined,
            )
            .optional()?)
    }

    /// The chat row of a standalone chat; `None` when it has none (the chat is gone).
    pub fn get_standalone_claude_chat(&self, id: StandaloneId) -> Result<Option<ClaudeChatRecord>> {
        Ok(self
            .lock()
            .query_row(
                &format!("{CHAT_SELECT} WHERE standalone_id = ?1"),
                params![id.0],
                row_to_chat,
            )
            .optional()?)
    }

    /// The chat row of a standalone chat, made when there is none ([`create_standalone_chat`]
    /// makes it, so this is for a row lost some other way). `None` when the chat is gone.
    ///
    /// [`create_standalone_chat`]: Self::create_standalone_chat
    pub fn default_standalone_claude_chat(
        &self,
        id: StandaloneId,
    ) -> Result<Option<ClaudeChatRecord>> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM standalone_chats WHERE id = ?1)",
            params![id.0],
            |r| r.get(0),
        )?;
        if !exists {
            return Ok(None);
        }
        let found = tx
            .query_row(
                &format!("{CHAT_SELECT} WHERE standalone_id = ?1"),
                params![id.0],
                row_to_chat,
            )
            .optional()?;
        let record = match found {
            Some(record) => record,
            None => {
                tx.execute(
                    "INSERT INTO claude_chats (standalone_id) VALUES (?1)",
                    params![id.0],
                )?;
                let chat = tx.last_insert_rowid();
                tx.query_row(
                    &format!("{CHAT_SELECT} WHERE id = ?1"),
                    params![chat],
                    row_to_chat,
                )?
            }
        };
        tx.commit()?;
        Ok(Some(record))
    }

    /// Makes a standalone chat and its chat row in one transaction, unless a chat that has no
    /// conversation yet, that the owner has not named, and that `usable` accepts (its folder is still there) is: the latest of
    /// them is returned instead, with `last_active_at` made now (docs/design.md §104).
    /// `make_folder` is called with the new id, inside the transaction, to make the folder and
    /// return its name; when it fails, nothing is made. A folder it made stays when a later step
    /// fails: the caller removes it.
    pub fn create_standalone_chat(
        &self,
        usable: impl Fn(&StandaloneRecord) -> bool,
        make_folder: impl FnOnce(StandaloneId) -> Result<String>,
    ) -> Result<StandaloneCreateOutcome> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let empties: Vec<(StandaloneRecord, ClaudeChatRecord)> = {
            let mut stmt = tx.prepare(&format!(
                "{JOINED_SELECT} \
                 WHERE (c.claude_session_id IS NULL OR c.claude_session_id = '') \
                   AND s.title IS NULL \
                 ORDER BY s.last_active_at DESC, s.id DESC"
            ))?;
            let rows = stmt.query_map([], row_to_joined)?;
            rows.collect::<std::result::Result<_, _>>()?
        };
        if let Some((record, _)) = empties.iter().find(|(record, _)| usable(record)) {
            let id = record.id;
            tx.execute(
                &format!("UPDATE standalone_chats SET last_active_at = {NOW_SQL} WHERE id = ?1"),
                params![id.0],
            )?;
            let (record, chat) = tx.query_row(
                &format!("{JOINED_SELECT} WHERE s.id = ?1"),
                params![id.0],
                row_to_joined,
            )?;
            tx.commit()?;
            return Ok(StandaloneCreateOutcome::Reused(record, chat));
        }
        // The folder is named after the row's id, so the row is made first with a name nobody
        // else has (`folder` is unique), and the real one written once it is known.
        tx.execute("INSERT INTO standalone_chats (folder) VALUES ('')", [])?;
        let id = StandaloneId(tx.last_insert_rowid());
        let folder = make_folder(id)?;
        tx.execute(
            "UPDATE standalone_chats SET folder = ?1 WHERE id = ?2",
            params![folder, id.0],
        )?;
        tx.execute(
            "INSERT INTO claude_chats (standalone_id) VALUES (?1)",
            params![id.0],
        )?;
        let chat = tx.last_insert_rowid();
        let (record, chat) = tx.query_row(
            &format!("{JOINED_SELECT} WHERE c.id = ?1"),
            params![chat],
            row_to_joined,
        )?;
        tx.commit()?;
        Ok(StandaloneCreateOutcome::Created(record, chat))
    }

    /// Writes `last_active_at` as now (the owner sent a message); whether there was such a chat.
    pub fn touch_standalone(&self, id: StandaloneId) -> Result<bool> {
        let changed = self.lock().execute(
            &format!("UPDATE standalone_chats SET last_active_at = {NOW_SQL} WHERE id = ?1"),
            params![id.0],
        )?;
        Ok(changed > 0)
    }

    /// Writes `last_active_at` as `at` (RFC 3339), for tests that need an order of chats.
    #[doc(hidden)]
    pub fn set_standalone_last_active_at(&self, id: StandaloneId, at: &str) -> Result<bool> {
        let changed = self.lock().execute(
            "UPDATE standalone_chats SET last_active_at = ?1 WHERE id = ?2",
            params![at, id.0],
        )?;
        Ok(changed > 0)
    }

    /// Sets the name the owner gives a standalone chat (not checked here); whether there was one.
    /// It is written apart from the chat's own `title`, which the hub rewrites at every start of
    /// a conversation.
    pub fn set_standalone_title(&self, id: StandaloneId, title: &str) -> Result<bool> {
        let changed = self.lock().execute(
            "UPDATE standalone_chats SET title = ?1 WHERE id = ?2",
            params![title, id.0],
        )?;
        Ok(changed > 0)
    }

    /// Removes a standalone chat and, with it, its chat row and that row's resume mark; whether
    /// there was one.
    pub fn delete_standalone(&self, id: StandaloneId) -> Result<bool> {
        let changed = self
            .lock()
            .execute("DELETE FROM standalone_chats WHERE id = ?1", params![id.0])?;
        Ok(changed > 0)
    }
}
