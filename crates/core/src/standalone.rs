//! Standalone chats (docs/design.md §104): Claude chats that belong to no repository. This module
//! is the folder (`~/serpiff/chats/<id>/` with an empty `.serpiff-chat` as its mark), the title,
//! and the operations that make or delete a chat (the row, its chat row and the folder together).

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::claude_chat::transcript::transcript_dir;
use crate::claude_chat::{TranscriptKept, remove_project_dir};
use crate::error::{Error, Result};
use crate::model::StandaloneId;
use crate::session::SessionService;
use crate::store::{ClaudeChatRecord, StandaloneCreateOutcome, StandaloneRecord};

/// The longest title, in characters.
pub const MAX_TITLE_CHARS: usize = 64;

/// The empty file directly in a chat's folder that says serpiff made it: a folder without it is
/// not removed with its chat (docs/design.md §104).
pub const CHAT_MARK: &str = ".serpiff-chat";

/// `title` trimmed, checked: 1 to [`MAX_TITLE_CHARS`] characters (Unicode scalar values), no
/// control characters.
pub fn validate_title(title: &str) -> Result<String> {
    let title = title.trim();
    let n = title.chars().count();
    if n == 0 || n > MAX_TITLE_CHARS {
        return Err(Error::InvalidChat(format!(
            "the title must be 1 to {MAX_TITLE_CHARS} characters"
        )));
    }
    if title.chars().any(char::is_control) {
        return Err(Error::InvalidChat(
            "the title must not have control characters".into(),
        ));
    }
    Ok(title.to_string())
}

/// Something worth telling the user after a standalone chat was deleted (`notes` of the response):
/// what was kept although the row is gone, and why.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatDeleteNote {
    /// The folder was gone already.
    FolderMissing,
    /// The folder is a link, not a directory of the chats' root.
    FolderLink,
    /// The folder has no `.serpiff-chat` (a regular file), or is not a directory.
    FolderNotManaged,
    /// Removing the folder failed.
    FolderFailed,
    /// The transcripts' directory name is cut (the folder's path is over 200 characters).
    TranscriptsNameTooLong,
    /// The transcripts' directory is a link.
    TranscriptsLink,
    /// The transcripts' directory holds no transcript, or one that is not proven to be the chat's
    /// (its first `cwd` is another one, or cannot be read).
    TranscriptsNotOurs,
    /// Reading or removing the transcripts' directory failed.
    TranscriptsFailed,
}

impl From<TranscriptKept> for ChatDeleteNote {
    fn from(kept: TranscriptKept) -> Self {
        match kept {
            TranscriptKept::NameTooLong => Self::TranscriptsNameTooLong,
            TranscriptKept::Link => Self::TranscriptsLink,
            TranscriptKept::NotOurs => Self::TranscriptsNotOurs,
            TranscriptKept::Failed => Self::TranscriptsFailed,
        }
    }
}

/// A chat [`SessionService::create_standalone_chat`] returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StandaloneCreated {
    pub standalone: StandaloneRecord,
    pub chat: ClaudeChatRecord,
    /// `false`: a chat with no conversation yet was there, and nothing was made.
    pub created: bool,
}

/// Whether `path` is a regular file, not a link.
fn is_regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file())
}

/// Removes the folder of a chat under `root` when it is a directory directly in `root` (not a
/// link) with [`CHAT_MARK`] in it; otherwise says why it was kept.
pub fn remove_folder(root: &Path, folder: &str) -> std::result::Result<(), ChatDeleteNote> {
    let valid = !folder.is_empty()
        && Path::new(folder).components().count() == 1
        && !matches!(folder, "." | "..")
        && !folder.contains(['/', '\\']);
    if !valid {
        return Err(ChatDeleteNote::FolderNotManaged);
    }
    let dir = root.join(folder);
    let meta = match fs::symlink_metadata(&dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(ChatDeleteNote::FolderMissing);
        }
        Err(_) => return Err(ChatDeleteNote::FolderFailed),
    };
    if meta.file_type().is_symlink() {
        return Err(ChatDeleteNote::FolderLink);
    }
    if !meta.file_type().is_dir() || !is_regular_file(&dir.join(CHAT_MARK)) {
        return Err(ChatDeleteNote::FolderNotManaged);
    }
    fs::remove_dir_all(&dir).map_err(|_| ChatDeleteNote::FolderFailed)
}

/// Makes the folder of chat `id` under `root` and its mark, and returns its name: `<id>`, or
/// `<id>-2`, `<id>-3` … when that is there already (an old folder of a database that was made
/// again, docs/design.md §104) or `avoid` says the name is taken (Claude Code's directory of
/// transcripts for it is there already). A folder that cannot be completed is removed again.
fn make_folder(root: &Path, id: StandaloneId, avoid: &dyn Fn(&str) -> bool) -> Result<String> {
    let io = |what: &str, path: &Path, e: std::io::Error| {
        Error::Internal(format!("could not {what} {}: {e}", path.display()))
    };
    for n in 1u32.. {
        let name = if n == 1 {
            id.0.to_string()
        } else {
            format!("{}-{n}", id.0)
        };
        if avoid(&name) {
            continue;
        }
        let dir = root.join(&name);
        match fs::create_dir(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(io("make", &dir, e)),
        }
        let mark = dir.join(CHAT_MARK);
        if let Err(e) = fs::File::create_new(&mark) {
            let _ = fs::remove_dir_all(&dir);
            return Err(io("make", &mark, e));
        }
        return Ok(name);
    }
    unreachable!("the loop ends by returning")
}

impl SessionService {
    /// Makes a standalone chat (docs/design.md §104): the folder with its mark, the row and its
    /// chat row. When a chat with no conversation yet, whose folder is still a real directory, is
    /// there, nothing is made and it is returned, made the latest (`created: false`). A name for
    /// the folder is not used when `home` (where `.claude/` is) already has a directory of
    /// transcripts for it. A failure leaves no row and no folder of ours.
    pub fn create_standalone_chat(&self, home: Option<&Path>) -> Result<StandaloneCreated> {
        // One at a time: a folder this call made must not be removed by another.
        let _chats = self.lock_chats();
        let root = self.chats_root();
        fs::create_dir_all(&root)
            .map_err(|e| Error::Internal(format!("could not make {}: {e}", root.display())))?;
        let mut made: Option<String> = None;
        // With no `home` the directories of transcripts are not looked at: a name they use is not
        // avoided.
        let avoid = |name: &str| {
            home.is_some_and(|home| {
                fs::symlink_metadata(transcript_dir(home, &self.chat_cwd(name))).is_ok()
            })
        };
        let outcome = self.store().create_standalone_chat(
            |record| crate::bot::is_real_dir(&self.chat_cwd(&record.folder)),
            |id| {
                let name = make_folder(&root, id, &avoid)?;
                made = Some(name.clone());
                Ok(name)
            },
        );
        match outcome {
            Ok(StandaloneCreateOutcome::Created(standalone, chat)) => Ok(StandaloneCreated {
                standalone,
                chat,
                created: true,
            }),
            Ok(StandaloneCreateOutcome::Reused(standalone, chat)) => Ok(StandaloneCreated {
                standalone,
                chat,
                created: false,
            }),
            Err(e) => {
                if let Some(name) = made {
                    let _ = fs::remove_dir_all(root.join(name));
                }
                Err(e)
            }
        }
    }

    /// Where standalone chat `id` runs: its folder, when the chat is there and the folder is a
    /// real directory (not a link, docs/design.md §104). `None` otherwise (the start is refused
    /// then, so a missing folder is not made again silently).
    pub fn standalone_folder_location(&self, id: StandaloneId) -> Result<Option<PathBuf>> {
        let Some(record) = self.store().get_standalone(id)? else {
            return Ok(None);
        };
        let dir = self.chat_cwd(&record.folder);
        Ok(crate::bot::is_real_dir(&dir).then_some(dir))
    }

    /// What a conversation of standalone chat `id` needs before it starts (docs/design.md §104):
    /// its folder is a real directory (it is never made here, as a bot's is not). `Ok(None)` when
    /// the chat is gone.
    pub fn prepare_standalone_for_start(&self, id: StandaloneId) -> Result<Option<PathBuf>> {
        let _chats = self.lock_chats();
        let Some(record) = self.store().get_standalone(id)? else {
            return Ok(None);
        };
        let dir = self.chat_cwd(&record.folder);
        if !crate::bot::is_real_dir(&dir) {
            return Err(Error::ChatFolderMissing(dir));
        }
        Ok(Some(dir))
    }

    /// Names standalone chat `id` (docs/design.md §104); the rows after. `title` is checked
    /// ([`validate_title`]).
    pub fn rename_standalone_chat(
        &self,
        id: StandaloneId,
        title: &str,
    ) -> Result<(StandaloneRecord, ClaudeChatRecord)> {
        let title = validate_title(title)?;
        let _chats = self.lock_chats();
        if !self.store().set_standalone_title(id, &title)? {
            return Err(Error::NotFound("chat", id.0));
        }
        self.store()
            .get_standalone_with_chat(id)?
            .ok_or(Error::NotFound("chat", id.0))
    }

    /// Deletes standalone chat `id`: the rows, then the folder (only a directory directly in the
    /// chats' root, not a link, with [`CHAT_MARK`]) and, when `home` is known, the directory Claude
    /// Code keeps its conversations in ([`remove_project_dir`]; see the rules there). Called when
    /// the chat's process is stopped. `None`: no such chat. What was kept is told in the notes;
    /// the deletion is not undone for it (docs/design.md §104).
    pub fn delete_standalone_chat(
        &self,
        id: StandaloneId,
        home: Option<&Path>,
    ) -> Result<Option<Vec<ChatDeleteNote>>> {
        let _chats = self.lock_chats();
        let Some(record) = self.store().get_standalone(id)? else {
            return Ok(None);
        };
        if !self.store().delete_standalone(id)? {
            return Ok(None);
        }
        let mut notes = Vec::new();
        if let Err(note) = remove_folder(&self.chats_root(), &record.folder) {
            notes.push(note);
        }
        if let Some(home) = home
            && let Err(kept) = remove_project_dir(home, &self.chat_cwd(&record.folder))
        {
            notes.push(kept.into());
        }
        Ok(Some(notes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_count_characters_and_trim() {
        assert_eq!(validate_title("  Ann  ").unwrap(), "Ann");
        assert!(validate_title("   ").is_err());
        assert!(validate_title(&"あ".repeat(64)).is_ok());
        assert!(validate_title(&"あ".repeat(65)).is_err());
        assert!(validate_title("a\u{7}b").is_err());
        assert!(validate_title("a\nb").is_err());
        assert!(validate_title("a\tb").is_err());
    }

    #[test]
    fn a_folder_is_removed_only_with_its_mark_and_not_through_a_link() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let make = |name: &str, mark: bool| {
            let dir = root.join(name);
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("work.txt"), "x").unwrap();
            if mark {
                fs::write(dir.join(CHAT_MARK), "").unwrap();
            }
            dir
        };
        let ours = make("1", true);
        assert_eq!(remove_folder(root, "1"), Ok(()));
        assert!(!ours.exists());
        let plain = make("2", false);
        assert_eq!(
            remove_folder(root, "2"),
            Err(ChatDeleteNote::FolderNotManaged)
        );
        assert!(plain.is_dir());
        #[cfg(unix)]
        {
            // The mark must be a file, not a link to one.
            let faked = make("3", false);
            fs::write(root.join("mark"), "").unwrap();
            std::os::unix::fs::symlink(root.join("mark"), faked.join(CHAT_MARK)).unwrap();
            assert_eq!(
                remove_folder(root, "3"),
                Err(ChatDeleteNote::FolderNotManaged)
            );
            let target = make("target", true);
            std::os::unix::fs::symlink(&target, root.join("4")).unwrap();
            assert_eq!(remove_folder(root, "4"), Err(ChatDeleteNote::FolderLink));
            assert!(target.join("work.txt").is_file());
        }
        assert_eq!(remove_folder(root, "5"), Err(ChatDeleteNote::FolderMissing));
        // A name that is not directly in the root is not looked at.
        for name in ["", ".", "..", "a/b", "../1"] {
            assert_eq!(
                remove_folder(root, name),
                Err(ChatDeleteNote::FolderNotManaged),
                "{name:?}"
            );
        }
    }
}
