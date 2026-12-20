//! The files of a bot's memory (Issue #1351, docs/design.md §84): `SOUL.md`, `MEMORY.md` and the
//! `*.md` files under `memory/`. Listing them, reading and writing one with a compare of the
//! content's hash, and the versions kept before every change so that a change can be undone.
//!
//! Everything that changes the files runs under the bots' lock ([`SessionService::lock_bots`]),
//! the lock that deleting a bot takes too, so a bot is never written to after its deletion
//! began. A bot's own `claude` writes without this lock; what it writes in the instant between a
//! compare and a rename is not guarded (the version taken first keeps what was there).

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::bot::write_atomic;
use crate::bot_tidy::{FileText, MAX_FILES, MAX_INPUT_BYTES};
use crate::error::{Error, Result};
use crate::model::BotId;
use crate::session::SessionService;
use crate::store::{MemoryVersionKind, MemoryVersionRecord, NewMemoryVersion};

pub const SOUL_PATH: &str = "SOUL.md";
pub const MEMORY_PATH: &str = "MEMORY.md";
/// The folder of the topic files.
pub const MEMORY_DIR: &str = "memory";
/// The most a file may hold to be shown, edited or tidied, in bytes.
pub const MAX_FILE_BYTES: u64 = 256 * 1024;
/// The most parts a path under `memory/` has (the folders and the file), and so how deep the listing
/// looks: `memory/a/b/c/d/e.md`.
const MAX_DEPTH: usize = 6;
/// The most the files of a version may weigh as JSON, in bytes. An operation that cannot keep a
/// version is not done (docs/design.md §84).
pub const MAX_VERSION_BYTES: usize = 4 * 1024 * 1024;
/// The most files listed.
const MAX_LISTED: usize = 1000;

/// The hash of a text: SHA-256, lowercase hex. A file that is not there has the hash `""`.
pub fn hash_text(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether `path` is a path of a file under `memory/`: `memory/<…>.md`, relative, with no `..`,
/// no empty or `.` part, no backslash and no control character.
pub fn is_topic_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("memory/") else {
        return false;
    };
    if !rest.ends_with(".md") || rest.len() > 240 || path.chars().any(char::is_control) {
        return false;
    }
    if path.contains('\\') {
        return false;
    }
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() > MAX_DEPTH - 1 {
        return false;
    }
    parts
        .iter()
        .all(|p| !p.is_empty() && *p != "." && *p != "..")
        && parts.last().is_some_and(|name| *name != ".md")
}

/// A path as compared for sameness: NFC and lower case (a file system may ignore either).
pub fn path_key(path: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    path.nfc()
        .collect::<String>()
        .to_lowercase()
        .nfc()
        .collect()
}

/// Whether `path` is one of the files of memory: `SOUL.md`, `MEMORY.md` or [`is_topic_path`].
pub fn is_memory_path(path: &str) -> bool {
    path == SOUL_PATH || path == MEMORY_PATH || is_topic_path(path)
}

/// What is at a path of memory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    /// A regular file with its text.
    Text(String),
    /// A regular file that is over [`MAX_FILE_BYTES`] or is not text.
    TooLarge,
    /// A link (or a file behind a link folder).
    Link,
    /// Something else (a folder): not a file of memory.
    Other,
}

/// One file of the listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedFile {
    pub path: String,
    pub entry: Entry,
}

/// A file of a stored set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetFile {
    pub path: String,
    pub content: String,
}

fn entry_of(file: &Path) -> std::io::Result<Option<Entry>> {
    let meta = match fs::symlink_metadata(file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        // A part of the path is a file: nothing is there.
        Err(e) if e.raw_os_error() == Some(20) => return Ok(None),
        Err(e) => return Err(e),
    };
    let kind = meta.file_type();
    if kind.is_symlink() {
        return Ok(Some(Entry::Link));
    }
    if !kind.is_file() {
        return Ok(Some(Entry::Other));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Ok(Some(Entry::TooLarge));
    }
    Ok(Some(match String::from_utf8(fs::read(file)?) {
        Ok(text) => Entry::Text(text),
        Err(_) => Entry::TooLarge,
    }))
}

/// What a part of the path above a file is.
enum Parent {
    Fine,
    Missing,
    Link,
    NotDir,
}

/// Looks at every folder above `path` (`memory`, `memory/sub`, …) without following a link.
fn parents_of(dir: &Path, path: &str) -> std::io::Result<Parent> {
    let parts: Vec<&str> = path.split('/').collect();
    let mut at = dir.to_path_buf();
    for part in &parts[..parts.len() - 1] {
        at.push(part);
        match fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => return Ok(Parent::Link),
            Ok(m) if m.file_type().is_dir() => {}
            Ok(_) => return Ok(Parent::NotDir),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Parent::Missing),
            Err(e) => return Err(e),
        }
    }
    Ok(Parent::Fine)
}

/// What is at `path` (one of [`is_memory_path`]) in the bot's folder `dir`; `None`: nothing.
pub fn read_entry(dir: &Path, path: &str) -> std::io::Result<Option<Entry>> {
    match parents_of(dir, path)? {
        Parent::Fine => entry_of(&dir.join(path)),
        Parent::Link => Ok(Some(Entry::Link)),
        Parent::Missing | Parent::NotDir => Ok(None),
    }
}

fn walk(dir: &Path, rel: &str, depth: usize, out: &mut Vec<ListedFile>) -> std::io::Result<()> {
    let mut names: Vec<(String, fs::FileType)> = Vec::new();
    for item in fs::read_dir(dir.join(rel))? {
        let item = item?;
        let Some(name) = item.file_name().to_str().map(str::to_string) else {
            continue;
        };
        names.push((name, item.file_type()?));
    }
    names.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, kind) in names {
        if out.len() >= MAX_LISTED {
            return Ok(());
        }
        let path = format!("{rel}/{name}");
        if kind.is_dir() {
            if depth + 1 < MAX_DEPTH {
                walk(dir, &path, depth + 1, out)?;
            }
        } else if is_topic_path(&path)
            && let Some(entry) = entry_of(&dir.join(&path))?
            && entry != Entry::Other
        {
            out.push(ListedFile { path, entry });
        }
    }
    Ok(())
}

/// The files of memory in the bot's folder: `SOUL.md`, `MEMORY.md` (when there), then the files
/// under `memory/` by path. A folder that is a link is not looked into.
pub fn list_files(dir: &Path) -> std::io::Result<Vec<ListedFile>> {
    let mut out = Vec::new();
    for path in [SOUL_PATH, MEMORY_PATH] {
        if let Some(entry) = entry_of(&dir.join(path))?
            && entry != Entry::Other
        {
            out.push(ListedFile {
                path: path.to_string(),
                entry,
            });
        }
    }
    if fs::symlink_metadata(dir.join(MEMORY_DIR)).is_ok_and(|m| m.file_type().is_dir()) {
        walk(dir, MEMORY_DIR, 1, &mut out)?;
    }
    Ok(out)
}

/// The text files of memory as a set (`SOUL.md`, `MEMORY.md`, `memory/**.md`), as stored in a
/// version.
pub fn capture_set(dir: &Path) -> std::io::Result<Vec<SetFile>> {
    Ok(list_files(dir)?
        .into_iter()
        .filter_map(|f| match f.entry {
            Entry::Text(content) => Some(SetFile {
                path: f.path,
                content,
            }),
            _ => None,
        })
        .collect())
}

/// The hash of a set of files: of the paths and the hashes of the contents, in path order.
pub fn set_hash(files: &[SetFile]) -> String {
    let mut sorted: Vec<&SetFile> = files.iter().collect();
    sorted.sort_by(|a, b| a.path.cmp(&b.path));
    let mut text = String::new();
    for f in sorted {
        text.push_str(&f.path);
        text.push('\0');
        text.push_str(&hash_text(&f.content));
        text.push('\n');
    }
    hash_text(&text)
}

/// A set as the JSON a version stores.
pub fn set_to_json(files: &[SetFile]) -> String {
    serde_json::to_string(files).unwrap_or_else(|_| "[]".to_string())
}

/// Writes `content` to `path` (one of [`is_memory_path`]) in `dir` through a temporary file and
/// a rename, making the folders above it. Refuses a link on the way.
pub fn write_file(dir: &Path, path: &str, content: &str) -> std::io::Result<()> {
    let (parent, name) = match path.rsplit_once('/') {
        Some((parent, name)) => (dir.join(parent), name),
        None => (dir.to_path_buf(), path),
    };
    match parents_of(dir, path)? {
        Parent::Fine => {}
        Parent::Missing => fs::create_dir_all(&parent)?,
        Parent::Link | Parent::NotDir => {
            return Err(std::io::Error::other(format!(
                "{path} is behind a link or a file"
            )));
        }
    }
    write_atomic(&parent, name, content)
}

/// Removes the file at `path` (a missing file is no error).
pub fn remove_file(dir: &Path, path: &str) -> std::io::Result<()> {
    if !matches!(parents_of(dir, path)?, Parent::Fine) {
        return Ok(());
    }
    match fs::remove_file(dir.join(path)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Whether a file of memory may be written or removed at `path`: no folder above it is a link
/// or a file, and what is there is nothing or a text file (not a link, a file that is too large
/// or not text, or a folder). The text is why not.
pub(crate) fn writable_place(dir: &Path, path: &str) -> std::result::Result<(), String> {
    if let Some((first, _)) = path.split_once('/')
        && fs::symlink_metadata(dir.join(first)).is_ok_and(|m| !m.file_type().is_dir())
    {
        return Err(format!("{first} is not a real folder"));
    }
    match parents_of(dir, path) {
        Ok(Parent::Fine | Parent::Missing) => {}
        Ok(Parent::Link) => return Err(format!("{path} is behind a link")),
        Ok(Parent::NotDir) => return Err(format!("{path} is behind a file")),
        Err(e) => return Err(format!("could not look at {path}: {e}")),
    }
    match read_entry(dir, path) {
        Ok(None | Some(Entry::Text(_))) => Ok(()),
        Ok(Some(Entry::Other)) => Err(format!("{path} is a folder")),
        Ok(Some(_)) => Err(format!("{path} is a link, too large or not text")),
        Err(e) => Err(format!("could not look at {path}: {e}")),
    }
}

/// Puts a stored set back: the files in it are written (`memory/` first), and the text files
/// under `memory/` that are not in it are removed. `SOUL.md` and `MEMORY.md` that the set does
/// not have are left. A place that holds a link, a file that is too large or not text, or a folder
/// is never touched: the paths skipped are returned.
pub fn apply_set(dir: &Path, set: &[SetFile]) -> std::io::Result<Vec<String>> {
    let mut skipped = Vec::new();
    let mut ordered: Vec<&SetFile> = set.iter().collect();
    ordered.sort_by_key(|f| !f.path.starts_with("memory/"));
    for f in ordered {
        if !is_memory_path(&f.path) || writable_place(dir, &f.path).is_err() {
            skipped.push(f.path.clone());
            continue;
        }
        write_file(dir, &f.path, &f.content)?;
    }
    // Compared as the file system may (a name that differs only in case is the file just put
    // back).
    let kept: HashSet<String> = set.iter().map(|f| path_key(&f.path)).collect();
    for file in capture_set(dir)? {
        if file.path.starts_with("memory/") && !kept.contains(&path_key(&file.path)) {
            remove_file(dir, &file.path)?;
        }
    }
    Ok(skipped)
}

/// What storing a version did.
enum VersionStore {
    Stored(i64),
    NoBot,
    TooLarge,
}

/// Where a bot's memory is.
enum Folder {
    NoBot,
    Dir(std::path::PathBuf),
}

/// What a save, a delete or a restore did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemoryChange {
    NoSuchBot,
    /// The path or the content is not acceptable (the message says why).
    Invalid(String),
    /// The file is not what the caller saw: the current `content` (`None`: not there, or not
    /// shown) and `hash` (`""` when it is not there).
    Changed {
        content: Option<String>,
        hash: String,
    },
    /// Done. For a save, `hash` is the new content's.
    Done {
        hash: String,
    },
    /// The files of the set are too big to keep a version of ([`MAX_VERSION_BYTES`]): nothing was
    /// done.
    VersionTooLarge,
}

/// What a restore did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemoryRestore {
    NoSuchBot,
    NoSuchVersion,
    Done {
        /// The version the restore stored (what memory was just before it).
        version: i64,
        /// Memory differed from what that operation left, so changes made after it are gone too.
        changed_since: bool,
        /// Paths of the version that were not put back: a link, a file too large or not text, or
        /// a folder is there now.
        skipped: Vec<String>,
    },
    /// See [`MemoryChange::VersionTooLarge`].
    VersionTooLarge,
}

/// A version in the list, with whether memory is what the operation left.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryVersionView {
    pub record: MemoryVersionRecord,
    /// Memory has changed since the operation (restoring this version would also drop those
    /// changes). Always `true` when the folder cannot be read.
    pub changed_since: bool,
}

fn io_err(what: &str, e: std::io::Error) -> Error {
    Error::Internal(format!("{what}: {e}"))
}

impl SessionService {
    fn memory_folder(&self, bot: BotId) -> Result<Folder> {
        let Some(record) = self.store().get_bot(bot)? else {
            return Ok(Folder::NoBot);
        };
        let dir = self.bot_cwd(&record.folder);
        if !crate::bot::is_real_dir(&dir) {
            return Err(Error::BotFolderMissing(self.bot_dir(&record.folder)));
        }
        Ok(Folder::Dir(dir))
    }

    /// The files of a bot's memory. `None`: no such bot; the folder missing is
    /// [`Error::BotFolderMissing`].
    pub fn memory_files(&self, bot: BotId) -> Result<Option<Vec<ListedFile>>> {
        let _bots = self.lock_bots();
        match self.memory_folder(bot)? {
            Folder::NoBot => Ok(None),
            Folder::Dir(dir) => list_files(&dir)
                .map(Some)
                .map_err(|e| io_err("could not read the memory", e)),
        }
    }

    /// Stores the set that memory has now as a version of `kind`.
    fn store_version(
        &self,
        bot: BotId,
        dir: &Path,
        kind: MemoryVersionKind,
        path: Option<&str>,
    ) -> Result<VersionStore> {
        let set = capture_set(dir).map_err(|e| io_err("could not read the memory", e))?;
        let files_json = set_to_json(&set);
        if files_json.len() > MAX_VERSION_BYTES {
            return Ok(VersionStore::TooLarge);
        }
        Ok(
            match self.store().insert_memory_version(
                bot,
                &NewMemoryVersion {
                    kind,
                    path: path.map(str::to_string),
                    files_json,
                    removed_json: None,
                    lines_before: None,
                    lines_after: None,
                },
            )? {
                Some(id) => VersionStore::Stored(id),
                None => VersionStore::NoBot,
            },
        )
    }

    /// Records what memory is after the operation of version `id`.
    fn seal_version(&self, dir: &Path, id: i64, lines_after: Option<i64>) -> Result<()> {
        let set = capture_set(dir).map_err(|e| io_err("could not read the memory", e))?;
        self.store()
            .set_memory_version_after(id, &set_hash(&set), lines_after)
    }

    /// Checks `base` against the file as it is now. `Ok(Some(changed))` when it differs.
    fn memory_compare(
        dir: &Path,
        path: &str,
        base: &str,
    ) -> Result<std::result::Result<Option<String>, MemoryChange>> {
        let entry = read_entry(dir, path).map_err(|e| io_err("could not read the memory", e))?;
        match entry {
            None => {
                if base.is_empty() {
                    Ok(Ok(None))
                } else {
                    Ok(Err(MemoryChange::Changed {
                        content: None,
                        hash: String::new(),
                    }))
                }
            }
            Some(Entry::Text(text)) => {
                let hash = hash_text(&text);
                if hash == base {
                    Ok(Ok(Some(text)))
                } else {
                    Ok(Err(MemoryChange::Changed {
                        content: Some(text),
                        hash,
                    }))
                }
            }
            Some(_) => Ok(Err(MemoryChange::Invalid(
                "that file is a link, too large or not text: change it in the folder".to_string(),
            ))),
        }
    }

    /// Saves `content` as `path`, when the file is still what `base` (its hash, `""` for a file
    /// that is not there) says. A version is stored first.
    pub fn memory_save(
        &self,
        bot: BotId,
        path: &str,
        content: &str,
        base: &str,
    ) -> Result<MemoryChange> {
        if !is_memory_path(path) {
            return Ok(MemoryChange::Invalid(format!(
                "not a file of memory: {path}"
            )));
        }
        if content.len() as u64 > MAX_FILE_BYTES || content.contains('\0') {
            return Ok(MemoryChange::Invalid(
                "the content is over 256KB or has a NUL".to_string(),
            ));
        }
        let _bots = self.lock_bots();
        let dir = match self.memory_folder(bot)? {
            Folder::NoBot => return Ok(MemoryChange::NoSuchBot),
            Folder::Dir(dir) => dir,
        };
        let current = match Self::memory_compare(&dir, path, base)? {
            Ok(current) => current,
            Err(change) => return Ok(change),
        };
        let hash = hash_text(content);
        if current.as_deref() == Some(content) {
            return Ok(MemoryChange::Done { hash });
        }
        if let Err(why) = writable_place(&dir, path) {
            return Ok(MemoryChange::Invalid(why));
        }
        let version = match self.store_version(bot, &dir, MemoryVersionKind::Edit, Some(path))? {
            VersionStore::Stored(id) => id,
            VersionStore::NoBot => return Ok(MemoryChange::NoSuchBot),
            VersionStore::TooLarge => return Ok(MemoryChange::VersionTooLarge),
        };
        if let Err(e) = write_file(&dir, path, content) {
            let _ = self.store().delete_memory_version(version);
            return Err(io_err("could not write the file", e));
        }
        self.seal_version(&dir, version, None)?;
        Ok(MemoryChange::Done { hash })
    }

    /// Deletes a file under `memory/`, when it is still what `base` says. A version is stored
    /// first.
    pub fn memory_delete(&self, bot: BotId, path: &str, base: &str) -> Result<MemoryChange> {
        if !is_topic_path(path) {
            return Ok(MemoryChange::Invalid(format!(
                "only a file under memory/ can be deleted: {path}"
            )));
        }
        let _bots = self.lock_bots();
        let dir = match self.memory_folder(bot)? {
            Folder::NoBot => return Ok(MemoryChange::NoSuchBot),
            Folder::Dir(dir) => dir,
        };
        let current = match Self::memory_compare(&dir, path, base)? {
            Ok(current) => current,
            Err(change) => return Ok(change),
        };
        if current.is_none() {
            return Ok(MemoryChange::Done {
                hash: String::new(),
            });
        }
        let version = match self.store_version(bot, &dir, MemoryVersionKind::Delete, Some(path))? {
            VersionStore::Stored(id) => id,
            VersionStore::NoBot => return Ok(MemoryChange::NoSuchBot),
            VersionStore::TooLarge => return Ok(MemoryChange::VersionTooLarge),
        };
        if let Err(e) = fs::remove_file(dir.join(path)) {
            let _ = self.store().delete_memory_version(version);
            return Err(io_err("could not delete the file", e));
        }
        self.seal_version(&dir, version, None)?;
        Ok(MemoryChange::Done {
            hash: String::new(),
        })
    }

    /// The versions of a bot, newest first, each with whether memory has changed since. `None`:
    /// no such bot. A folder that cannot be read is not an error here.
    pub fn memory_versions(&self, bot: BotId) -> Result<Option<Vec<MemoryVersionView>>> {
        let _bots = self.lock_bots();
        let Some(record) = self.store().get_bot(bot)? else {
            return Ok(None);
        };
        let dir = self.bot_cwd(&record.folder);
        let now = if crate::bot::is_real_dir(&dir) {
            capture_set(&dir).ok().map(|set| set_hash(&set))
        } else {
            None
        };
        let versions = self.store().list_memory_versions(bot)?;
        Ok(Some(
            versions
                .into_iter()
                .map(|record| MemoryVersionView {
                    changed_since: now.is_none() || record.after_hash != now,
                    record,
                })
                .collect(),
        ))
    }

    /// Puts back the set of version `id` (what memory was before its operation), after storing
    /// a `restore` version of what memory is now.
    pub fn memory_restore(&self, bot: BotId, id: i64) -> Result<MemoryRestore> {
        let _bots = self.lock_bots();
        let dir = match self.memory_folder(bot)? {
            Folder::NoBot => return Ok(MemoryRestore::NoSuchBot),
            Folder::Dir(dir) => dir,
        };
        let Some(version) = self.store().get_memory_version(bot, id)? else {
            return Ok(MemoryRestore::NoSuchVersion);
        };
        let set: Vec<SetFile> = serde_json::from_str(&version.files_json)
            .map_err(|e| Error::Internal(format!("a stored version is unreadable: {e}")))?;
        let now = capture_set(&dir).map_err(|e| io_err("could not read the memory", e))?;
        let changed_since = version.record.after_hash.as_deref() != Some(&set_hash(&now));
        let stored = match self.store_version(bot, &dir, MemoryVersionKind::Restore, None)? {
            VersionStore::Stored(id) => id,
            VersionStore::NoBot => return Ok(MemoryRestore::NoSuchBot),
            VersionStore::TooLarge => return Ok(MemoryRestore::VersionTooLarge),
        };
        let skipped = match apply_set(&dir, &set) {
            Ok(skipped) => skipped,
            Err(e) => {
                // Some files may be written already: the version just stored keeps what was there.
                let _ = self.seal_version(&dir, stored, None);
                return Err(io_err("could not restore the memory", e));
            }
        };
        self.seal_version(&dir, stored, None)?;
        Ok(MemoryRestore::Done {
            version: stored,
            changed_since,
            skipped,
        })
    }
}

/// What a tidy-up is given: the files it works on, as they were read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TidySnapshot {
    /// `MEMORY.md` first (empty when it is not there), then the text files under `memory/`.
    pub files: Vec<FileText>,
    /// Paths under `memory/` that exist but are not given (a link, too large, not text).
    pub blocked: HashSet<String>,
    /// The hash of `files` (paths and contents).
    pub hash: String,
}

impl TidySnapshot {
    /// Whether there is anything to tidy: a line that is not blank and not a heading.
    pub fn has_content(&self) -> bool {
        self.files.iter().any(|(_, c)| {
            c.lines()
                .map(str::trim)
                .any(|l| !l.is_empty() && !l.starts_with('#'))
        })
    }
}

/// What reading the files for a tidy-up found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TidyRead {
    NoSuchBot,
    /// Memory cannot be tidied as it is (the reason): `MEMORY.md` is a link or too large, there
    /// are too many files, or it is over 200KB.
    Unfit(String),
    Ready(TidySnapshot),
}

fn read_snapshot(dir: &Path) -> std::io::Result<std::result::Result<TidySnapshot, String>> {
    let listed = list_files(dir)?;
    let mut files: Vec<FileText> = Vec::new();
    let mut blocked = HashSet::new();
    let mut memory_md = None;
    for f in listed {
        match (f.path.as_str(), f.entry) {
            (SOUL_PATH, _) => {}
            (MEMORY_PATH, Entry::Text(text)) => memory_md = Some(text),
            (MEMORY_PATH, _) => {
                return Ok(Err("MEMORY.md is a link, too large or not text".to_string()));
            }
            (_, Entry::Text(text)) => files.push((f.path, text)),
            (_, _) => {
                blocked.insert(f.path);
            }
        }
    }
    files.insert(0, (MEMORY_PATH.to_string(), memory_md.unwrap_or_default()));
    if files.len() > MAX_FILES {
        return Ok(Err(format!("there are more than {MAX_FILES} files")));
    }
    let bytes: usize = files.iter().map(|(_, c)| c.len()).sum();
    if bytes > MAX_INPUT_BYTES {
        return Ok(Err(format!(
            "the files are {bytes} bytes, over the {MAX_INPUT_BYTES} that can be tidied"
        )));
    }
    let hash = set_hash(
        &files
            .iter()
            .map(|(path, content)| SetFile {
                path: path.clone(),
                content: content.clone(),
            })
            .collect::<Vec<_>>(),
    );
    Ok(Ok(TidySnapshot {
        files,
        blocked,
        hash,
    }))
}

/// What applying a tidy-up draft did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TidyApply {
    NoSuchBot,
    /// It was cancelled before anything was written.
    Cancelled,
    /// Memory is not what the draft was made from: nothing was written.
    Changed,
    /// A place the draft would write is not fit to be written (a link, a folder, a file in the
    /// way; the text says which): nothing was written and no version was stored.
    Refused(String),
    /// The files of the set are too big to keep a version of: nothing was written.
    VersionTooLarge,
    /// Written (or there was nothing to write: `version` is `None`). `hash` is what memory
    /// reads as now.
    Applied {
        hash: String,
        version: Option<i64>,
    },
}

impl SessionService {
    /// Reads the files a tidy-up works on. A missing folder is [`Error::BotFolderMissing`].
    pub fn memory_tidy_read(&self, bot: BotId) -> Result<TidyRead> {
        let _bots = self.lock_bots();
        let dir = match self.memory_folder(bot)? {
            Folder::NoBot => return Ok(TidyRead::NoSuchBot),
            Folder::Dir(dir) => dir,
        };
        match read_snapshot(&dir).map_err(|e| io_err("could not read the memory", e))? {
            Ok(snapshot) => {
                // An operation that cannot keep a version is not done.
                let set = capture_set(&dir).map_err(|e| io_err("could not read the memory", e))?;
                if set_to_json(&set).len() > MAX_VERSION_BYTES {
                    return Ok(TidyRead::Unfit(
                        "the files are too big to keep a version of".to_string(),
                    ));
                }
                Ok(TidyRead::Ready(snapshot))
            }
            Err(reason) => Ok(TidyRead::Unfit(reason)),
        }
    }

    /// Writes a checked draft's `plan` (docs/design.md §84 "書き方"): under the bots' lock, memory
    /// is read again and must still hash to `seen_hash`; then a version of the whole set is
    /// stored, the files under `memory/` are written, `MEMORY.md` last, and the files that are
    /// gone from the draft removed. `cancelled` is asked once the lock is held (a deletion that
    /// began wins). `SOUL.md` is never touched.
    pub fn memory_apply_tidy(
        &self,
        bot: BotId,
        seen_hash: &str,
        plan: &crate::bot_tidy::Plan,
        removed: &[crate::bot_tidy::Removed],
        lines: (usize, usize),
        cancelled: &dyn Fn() -> bool,
    ) -> Result<TidyApply> {
        let _bots = self.lock_bots();
        let dir = match self.memory_folder(bot)? {
            Folder::NoBot => return Ok(TidyApply::NoSuchBot),
            Folder::Dir(dir) => dir,
        };
        if cancelled() {
            return Ok(TidyApply::Cancelled);
        }
        let now = match read_snapshot(&dir).map_err(|e| io_err("could not read the memory", e))? {
            Ok(snapshot) if snapshot.hash == seen_hash => snapshot,
            _ => return Ok(TidyApply::Changed),
        };
        if plan.is_empty() {
            return Ok(TidyApply::Applied {
                hash: now.hash,
                version: None,
            });
        }
        // Every place that will be written is looked at before the first write.
        let places = plan
            .writes
            .iter()
            .map(|(path, _)| path.as_str())
            .chain(plan.memory_md.iter().map(|_| MEMORY_PATH))
            .chain(plan.deletes.iter().map(String::as_str));
        for path in places {
            if let Err(why) = writable_place(&dir, path) {
                return Ok(TidyApply::Refused(why));
            }
        }
        let set = capture_set(&dir).map_err(|e| io_err("could not read the memory", e))?;
        let files_json = set_to_json(&set);
        if files_json.len() > MAX_VERSION_BYTES {
            return Ok(TidyApply::VersionTooLarge);
        }
        let removed_json = serde_json::to_string(removed).unwrap_or_else(|_| "[]".to_string());
        let Some(version) = self.store().insert_memory_version(
            bot,
            &NewMemoryVersion {
                kind: MemoryVersionKind::Tidy,
                path: None,
                files_json,
                removed_json: Some(removed_json),
                lines_before: Some(lines.0 as i64),
                lines_after: Some(lines.1 as i64),
            },
        )?
        else {
            return Ok(TidyApply::NoSuchBot);
        };
        let written = (|| -> std::io::Result<()> {
            for (path, content) in &plan.writes {
                write_file(&dir, path, content)?;
            }
            if let Some(text) = &plan.memory_md {
                write_file(&dir, MEMORY_PATH, text)?;
            }
            for path in &plan.deletes {
                remove_file(&dir, path)?;
            }
            Ok(())
        })();
        // Also after a failure halfway: the version keeps what was there before.
        let sealed = self.seal_version(&dir, version, Some(lines.1 as i64));
        written.map_err(|e| io_err("could not write the tidied memory", e))?;
        sealed?;
        let hash = match read_snapshot(&dir).map_err(|e| io_err("could not read the memory", e))? {
            Ok(snapshot) => snapshot.hash,
            Err(_) => String::new(),
        };
        Ok(TidyApply::Applied {
            hash,
            version: Some(version),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Config;
    use crate::store::Store;
    use crate::test_util::{links_work, remove_link, symlink};

    fn a_config(tmp: &Path) -> Config {
        Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: tmp.join("worktrees"),
            github_token: crate::config::TokenSource::Gh,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: tmp.join("lfs-cache"),
            cargo_target_root: tmp.join("cargo-target"),
            kotlin_lsp_root: tmp.join("kotlin-lsp"),
            swiftpm_scratch_root: tmp.join("swiftpm-scratch"),
            jdtls_data_root: tmp.join("jdtls"),
            roslyn_artifacts_root: tmp.join("csharp"),
            clangd_data_root: tmp.join("cpp"),
            xcode_data_root: tmp.join("xcode"),
            lsp_orphans_root: tmp.join("lsp-orphans"),
            setup_logs_root: tmp.join("setup-logs"),
            storybook_root: tmp.join("storybook"),
            bot_avatars_root: tmp.join("bot-avatars"),
            lsp: crate::config::LspConfigToml::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: tmp.join("develop"),
            suggestions: Default::default(),
        }
    }

    fn service() -> (SessionService, tempfile::TempDir) {
        let root = tempfile::tempdir().unwrap();
        let service = SessionService::new(Store::open_in_memory().unwrap(), a_config(root.path()));
        service.set_bots_root(root.path().canonicalize().unwrap().join("bots"));
        (service, root)
    }

    fn a_bot(service: &SessionService) -> (BotId, std::path::PathBuf) {
        let made = service.create_bot("Ann", "Keeps notes.").unwrap();
        let dir = service.bot_cwd(&made.bot.folder);
        (made.bot.id, dir)
    }

    #[test]
    fn only_the_files_of_memory_are_paths() {
        for ok in [
            "SOUL.md",
            "MEMORY.md",
            "memory/ci.md",
            "memory/a/b.md",
            "memory/日本語.md",
        ] {
            assert!(is_memory_path(ok), "{ok}");
        }
        for bad in [
            "",
            "CLAUDE.md",
            "memory",
            "memory/",
            "memory/.md",
            "memory/ci.txt",
            "memory/../SOUL.md",
            "memory/a/../b.md",
            "memory//a.md",
            "memory/./a.md",
            "/memory/a.md",
            "/etc/passwd.md",
            "memory\\a.md",
            "memory/a\n.md",
            "MEMORY.md/",
            "./MEMORY.md",
            "memory/a.md/",
        ] {
            assert!(!is_memory_path(bad), "{bad:?}");
        }
    }

    #[test]
    fn hashes_are_sha256_hex() {
        assert_eq!(
            hash_text("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let a = vec![
            SetFile {
                path: "b".into(),
                content: "1".into(),
            },
            SetFile {
                path: "a".into(),
                content: "2".into(),
            },
        ];
        let mut b = a.clone();
        b.reverse();
        assert_eq!(set_hash(&a), set_hash(&b));
        b[0].content = "3".into();
        assert_ne!(set_hash(&a), set_hash(&b));
    }

    #[test]
    fn listing_marks_links_and_large_files_and_skips_the_rest() {
        let (service, _root) = service();
        let (_, dir) = a_bot(&service);
        fs::create_dir_all(dir.join("memory/sub")).unwrap();
        fs::write(dir.join("memory/b.md"), "b").unwrap();
        fs::write(dir.join("memory/a.md"), "a").unwrap();
        fs::write(dir.join("memory/sub/c.md"), "c").unwrap();
        fs::write(dir.join("memory/notes.txt"), "no").unwrap();
        fs::write(
            dir.join("memory/big.md"),
            vec![b'x'; MAX_FILE_BYTES as usize + 1],
        )
        .unwrap();
        fs::write(dir.join("memory/bin.md"), [0xff, 0xfe]).unwrap();
        // A link needs a privilege on Windows: without it those parts are skipped.
        let links = links_work();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("o.md"), "o").unwrap();
        if links {
            symlink(&dir.join("memory/a.md"), &dir.join("memory/ln.md"));
            symlink(outside.path(), &dir.join("memory/dirlink"));
        }
        let listed = list_files(&dir).unwrap();
        let summary: Vec<(String, &str)> = listed
            .iter()
            .map(|f| {
                (
                    f.path.clone(),
                    match &f.entry {
                        Entry::Text(_) => "text",
                        Entry::TooLarge => "large",
                        Entry::Link => "link",
                        Entry::Other => "other",
                    },
                )
            })
            .collect();
        let mut expected = vec![
            ("SOUL.md".to_string(), "text"),
            ("MEMORY.md".to_string(), "text"),
            ("memory/a.md".to_string(), "text"),
            ("memory/b.md".to_string(), "text"),
            ("memory/big.md".to_string(), "large"),
            ("memory/bin.md".to_string(), "large"),
            ("memory/sub/c.md".to_string(), "text"),
        ];
        if links {
            expected.insert(6, ("memory/ln.md".to_string(), "link"));
        }
        assert_eq!(summary, expected);
        // A file behind a link folder reads as a link, and is not written.
        if links {
            assert_eq!(
                read_entry(&dir, "memory/dirlink/o.md").unwrap(),
                Some(Entry::Link)
            );
            assert!(write_file(&dir, "memory/dirlink/o.md", "x").is_err());
            assert_eq!(
                fs::read_to_string(outside.path().join("o.md")).unwrap(),
                "o"
            );
        }
        // Only the text files make a set.
        assert_eq!(capture_set(&dir).unwrap().len(), 5);
    }

    #[test]
    fn a_save_checks_the_base_stores_a_version_and_undoes() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        let before = fs::read_to_string(dir.join("MEMORY.md")).unwrap();
        // The base is the hash of what was seen.
        let stale = service
            .memory_save(bot, "MEMORY.md", "new\n", "nope")
            .unwrap();
        assert_eq!(
            stale,
            MemoryChange::Changed {
                content: Some(before.clone()),
                hash: hash_text(&before)
            }
        );
        assert_eq!(fs::read_to_string(dir.join("MEMORY.md")).unwrap(), before);
        assert!(
            service
                .store()
                .list_memory_versions(bot)
                .unwrap()
                .is_empty()
        );

        let done = service
            .memory_save(bot, "MEMORY.md", "new\n", &hash_text(&before))
            .unwrap();
        assert_eq!(
            done,
            MemoryChange::Done {
                hash: hash_text("new\n")
            }
        );
        assert_eq!(fs::read_to_string(dir.join("MEMORY.md")).unwrap(), "new\n");
        let versions = service.memory_versions(bot).unwrap().unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].record.kind, MemoryVersionKind::Edit);
        assert_eq!(versions[0].record.path.as_deref(), Some("MEMORY.md"));
        assert!(!versions[0].changed_since);

        // Memory changed by someone else after it: the restore says so.
        fs::write(dir.join("memory/extra.md"), "extra").unwrap();
        let versions = service.memory_versions(bot).unwrap().unwrap();
        assert!(versions[0].changed_since);
        let restored = service.memory_restore(bot, versions[0].record.id).unwrap();
        let MemoryRestore::Done {
            version,
            changed_since,
            ..
        } = restored
        else {
            panic!("{restored:?}")
        };
        assert!(changed_since);
        assert_eq!(fs::read_to_string(dir.join("MEMORY.md")).unwrap(), before);
        assert!(!dir.join("memory/extra.md").exists());
        // The restore is a version too, and undoing it brings everything back.
        let after = service.memory_versions(bot).unwrap().unwrap();
        assert_eq!(after[0].record.id, version);
        assert_eq!(after[0].record.kind, MemoryVersionKind::Restore);
        assert!(!after[0].changed_since);
        let MemoryRestore::Done { changed_since, .. } =
            service.memory_restore(bot, version).unwrap()
        else {
            panic!()
        };
        assert!(!changed_since);
        assert_eq!(fs::read_to_string(dir.join("MEMORY.md")).unwrap(), "new\n");
        assert_eq!(
            fs::read_to_string(dir.join("memory/extra.md")).unwrap(),
            "extra"
        );
    }

    #[test]
    fn saving_the_same_content_stores_nothing_and_a_missing_file_is_made_with_an_empty_base() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        let current = fs::read_to_string(dir.join("SOUL.md")).unwrap();
        service
            .memory_save(bot, "SOUL.md", &current, &hash_text(&current))
            .unwrap();
        assert!(
            service
                .store()
                .list_memory_versions(bot)
                .unwrap()
                .is_empty()
        );
        let made = service
            .memory_save(bot, "memory/new/x.md", "x", "")
            .unwrap();
        assert_eq!(
            made,
            MemoryChange::Done {
                hash: hash_text("x")
            }
        );
        assert_eq!(
            fs::read_to_string(dir.join("memory/new/x.md")).unwrap(),
            "x"
        );
        // A file that is not there with a base that says it was: changed.
        assert_eq!(
            service
                .memory_save(bot, "memory/gone.md", "x", "abc")
                .unwrap(),
            MemoryChange::Changed {
                content: None,
                hash: String::new()
            }
        );
    }

    #[test]
    fn saves_and_deletes_refuse_bad_paths_links_and_big_content() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        for path in ["CLAUDE.md", "../x.md", "memory/../SOUL.md", "/abs.md"] {
            assert!(
                matches!(
                    service.memory_save(bot, path, "x", "").unwrap(),
                    MemoryChange::Invalid(_)
                ),
                "{path}"
            );
        }
        // SOUL.md and MEMORY.md are saved, never deleted.
        for path in ["SOUL.md", "MEMORY.md", "memory"] {
            assert!(
                matches!(
                    service.memory_delete(bot, path, "").unwrap(),
                    MemoryChange::Invalid(_)
                ),
                "{path}"
            );
        }
        assert!(matches!(
            service
                .memory_save(bot, "memory/a.md", &"x".repeat(256 * 1024 + 1), "")
                .unwrap(),
            MemoryChange::Invalid(_)
        ));
        assert!(matches!(
            service.memory_save(bot, "memory/a.md", "a\0b", "").unwrap(),
            MemoryChange::Invalid(_)
        ));
        if links_work() {
            // A link is not written through or replaced.
            let outside = tempfile::tempdir().unwrap();
            fs::write(outside.path().join("t.md"), "t").unwrap();
            symlink(&outside.path().join("t.md"), &dir.join("memory/ln.md"));
            assert!(matches!(
                service.memory_save(bot, "memory/ln.md", "x", "").unwrap(),
                MemoryChange::Invalid(_)
            ));
            assert!(matches!(
                service.memory_delete(bot, "memory/ln.md", "").unwrap(),
                MemoryChange::Invalid(_)
            ));
            assert_eq!(
                fs::read_to_string(outside.path().join("t.md")).unwrap(),
                "t"
            );
            assert!(fs::symlink_metadata(dir.join("memory/ln.md")).is_ok());
        }
        assert!(
            service
                .store()
                .list_memory_versions(bot)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            service.memory_save(BotId(999), "SOUL.md", "x", "").unwrap(),
            MemoryChange::NoSuchBot
        );
    }

    #[test]
    fn a_delete_stores_a_version_and_can_be_undone() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        fs::write(dir.join("memory/ci.md"), "ci\n").unwrap();
        assert_eq!(
            service.memory_delete(bot, "memory/ci.md", "wrong").unwrap(),
            MemoryChange::Changed {
                content: Some("ci\n".into()),
                hash: hash_text("ci\n")
            }
        );
        assert!(dir.join("memory/ci.md").exists());
        let done = service
            .memory_delete(bot, "memory/ci.md", &hash_text("ci\n"))
            .unwrap();
        assert_eq!(
            done,
            MemoryChange::Done {
                hash: String::new()
            }
        );
        assert!(!dir.join("memory/ci.md").exists());
        // Deleting what is not there, knowing it is not, is nothing.
        assert!(matches!(
            service.memory_delete(bot, "memory/ci.md", "").unwrap(),
            MemoryChange::Done { .. }
        ));
        let versions = service.memory_versions(bot).unwrap().unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].record.kind, MemoryVersionKind::Delete);
        service.memory_restore(bot, versions[0].record.id).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("memory/ci.md")).unwrap(),
            "ci\n"
        );
        assert_eq!(
            service.memory_restore(bot, 12345).unwrap(),
            MemoryRestore::NoSuchVersion
        );
        assert_eq!(
            service.memory_restore(BotId(999), 1).unwrap(),
            MemoryRestore::NoSuchBot
        );
    }

    #[test]
    fn a_missing_folder_is_told_not_made() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        fs::remove_dir_all(&dir).unwrap();
        assert!(matches!(
            service.memory_files(bot),
            Err(Error::BotFolderMissing(_))
        ));
        assert!(matches!(
            service.memory_save(bot, "SOUL.md", "x", ""),
            Err(Error::BotFolderMissing(_))
        ));
        assert!(!dir.exists());
        // The versions can still be listed.
        assert_eq!(service.memory_versions(bot).unwrap().unwrap().len(), 0);
    }

    fn ready(service: &SessionService, bot: BotId) -> TidySnapshot {
        match service.memory_tidy_read(bot).unwrap() {
            TidyRead::Ready(s) => s,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_tidy_read_gives_memory_md_first_and_blocks_what_it_cannot_give() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        fs::write(dir.join("memory/b.md"), "b\n").unwrap();
        fs::write(dir.join("memory/a.md"), "a\n").unwrap();
        fs::write(
            dir.join("memory/big.md"),
            vec![b'x'; MAX_FILE_BYTES as usize + 1],
        )
        .unwrap();
        let snapshot = ready(&service, bot);
        let paths: Vec<&str> = snapshot.files.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(paths, ["MEMORY.md", "memory/a.md", "memory/b.md"]);
        assert!(snapshot.blocked.contains("memory/big.md"));
        // A fresh bot's memory is only a heading: nothing to tidy.
        let fresh = {
            let (service, _root2) = self::service();
            let (bot, _) = a_bot(&service);
            ready(&service, bot).has_content()
        };
        assert!(!fresh);
        assert!(snapshot.has_content());
        // The hash follows the content.
        fs::write(dir.join("memory/a.md"), "a2\n").unwrap();
        assert_ne!(ready(&service, bot).hash, snapshot.hash);
        // SOUL.md is not part of it.
        let h = ready(&service, bot).hash;
        fs::write(dir.join("SOUL.md"), "changed\n").unwrap();
        assert_eq!(ready(&service, bot).hash, h);
        // MEMORY.md that is a link, and too many files, are unfit.
        if links_work() {
            fs::remove_file(dir.join("MEMORY.md")).unwrap();
            symlink(&dir.join("memory/a.md"), &dir.join("MEMORY.md"));
            assert!(matches!(
                service.memory_tidy_read(bot).unwrap(),
                TidyRead::Unfit(_)
            ));
        }
        fs::remove_file(dir.join("MEMORY.md")).unwrap();
        for n in 0..101 {
            fs::write(dir.join(format!("memory/n{n}.md")), "n\n").unwrap();
        }
        assert!(
            matches!(service.memory_tidy_read(bot).unwrap(), TidyRead::Unfit(r) if r.contains("more than 100"))
        );
        assert_eq!(
            service.memory_tidy_read(BotId(999)).unwrap(),
            TidyRead::NoSuchBot
        );
    }

    #[test]
    fn a_tidy_is_applied_with_a_version_and_not_when_memory_changed_or_cancelled() {
        use crate::bot_tidy::{Plan, Removed};
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        fs::write(
            dir.join("MEMORY.md"),
            "# M\n- 2026-11-20 a\n- 2026-11-20 dup\n",
        )
        .unwrap();
        fs::write(dir.join("memory/old.md"), "old\n").unwrap();
        fs::write(dir.join("memory/keep.md"), "keep\n").unwrap();
        let soul = fs::read_to_string(dir.join("SOUL.md")).unwrap();
        let seen = ready(&service, bot);
        let plan = Plan {
            writes: vec![("memory/new/n.md".to_string(), "n\n".to_string())],
            memory_md: Some("# M\n- 2026-11-20 a\n".to_string()),
            deletes: vec!["memory/old.md".to_string()],
        };
        let removed = vec![Removed {
            text: "- 2026-11-20 dup".into(),
            reason: "duplicate".into(),
        }];
        let never = || false;
        // Cancelled: nothing is written.
        assert_eq!(
            service
                .memory_apply_tidy(bot, &seen.hash, &plan, &removed, (3, 2), &|| true)
                .unwrap(),
            TidyApply::Cancelled
        );
        // Memory changed since it was read: nothing is written.
        fs::write(dir.join("memory/keep.md"), "keep, but longer\n").unwrap();
        assert_eq!(
            service
                .memory_apply_tidy(bot, &seen.hash, &plan, &removed, (3, 2), &never)
                .unwrap(),
            TidyApply::Changed
        );
        assert!(dir.join("memory/old.md").exists());
        assert!(
            service
                .store()
                .list_memory_versions(bot)
                .unwrap()
                .is_empty()
        );
        let seen = ready(&service, bot);
        let applied = service
            .memory_apply_tidy(bot, &seen.hash, &plan, &removed, (3, 2), &never)
            .unwrap();
        let TidyApply::Applied {
            hash,
            version: Some(version),
        } = applied
        else {
            panic!("{applied:?}")
        };
        assert_eq!(hash, ready(&service, bot).hash);
        assert_eq!(
            fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
            "# M\n- 2026-11-20 a\n"
        );
        assert_eq!(
            fs::read_to_string(dir.join("memory/new/n.md")).unwrap(),
            "n\n"
        );
        assert!(!dir.join("memory/old.md").exists());
        assert_eq!(fs::read_to_string(dir.join("SOUL.md")).unwrap(), soul);
        let versions = service.memory_versions(bot).unwrap().unwrap();
        assert_eq!(versions[0].record.id, version);
        assert_eq!(versions[0].record.kind, MemoryVersionKind::Tidy);
        assert_eq!(
            (
                versions[0].record.lines_before,
                versions[0].record.lines_after
            ),
            (Some(3), Some(2))
        );
        assert!(
            versions[0]
                .record
                .removed_json
                .as_deref()
                .unwrap()
                .contains("duplicate")
        );
        assert!(!versions[0].changed_since);
        // Undone: the dup line and old.md come back, the new file goes.
        service.memory_restore(bot, version).unwrap();
        assert!(
            fs::read_to_string(dir.join("MEMORY.md"))
                .unwrap()
                .contains("dup")
        );
        assert!(dir.join("memory/old.md").exists());
        assert!(!dir.join("memory/new/n.md").exists());
        // An empty plan stores nothing.
        let seen = ready(&service, bot);
        let before = service.store().list_memory_versions(bot).unwrap().len();
        assert!(matches!(
            service
                .memory_apply_tidy(bot, &seen.hash, &Plan::default(), &[], (1, 1), &never)
                .unwrap(),
            TidyApply::Applied { version: None, .. }
        ));
        assert_eq!(
            service.store().list_memory_versions(bot).unwrap().len(),
            before
        );
        assert_eq!(
            service
                .memory_apply_tidy(BotId(999), "x", &Plan::default(), &[], (0, 0), &never)
                .unwrap(),
            TidyApply::NoSuchBot
        );
    }

    #[test]
    fn the_depth_of_a_path_and_of_the_listing_are_the_same() {
        assert!(is_topic_path("memory/a/b/c/d/e.md"));
        assert!(!is_topic_path("memory/a/b/c/d/e/f.md"));
        let (service, _root) = service();
        let (_, dir) = a_bot(&service);
        fs::create_dir_all(dir.join("memory/a/b/c/d/e")).unwrap();
        fs::write(dir.join("memory/a/b/c/d/ok.md"), "ok").unwrap();
        fs::write(dir.join("memory/a/b/c/d/e/deep.md"), "deep").unwrap();
        let paths: Vec<String> = list_files(&dir)
            .unwrap()
            .into_iter()
            .map(|f| f.path)
            .collect();
        assert!(
            paths.contains(&"memory/a/b/c/d/ok.md".to_string()),
            "{paths:?}"
        );
        assert!(!paths.iter().any(|p| p.contains("deep")), "{paths:?}");
    }

    #[test]
    fn a_restore_leaves_a_link_a_large_file_and_a_folder_alone_and_says_so() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        for name in ["link", "big", "dir", "ok"] {
            fs::write(dir.join(format!("memory/{name}.md")), format!("{name}\n")).unwrap();
        }
        let soul = fs::read_to_string(dir.join("SOUL.md")).unwrap();
        // A change that stores a version holding all four.
        service
            .memory_save(bot, "SOUL.md", "New.\n", &hash_text(&soul))
            .unwrap();
        let vid = service.memory_versions(bot).unwrap().unwrap()[0].record.id;
        // Now those places hold other things.
        let links = links_work();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("t.md"), "target").unwrap();
        if links {
            fs::remove_file(dir.join("memory/link.md")).unwrap();
            symlink(&outside.path().join("t.md"), &dir.join("memory/link.md"));
        }
        fs::write(
            dir.join("memory/big.md"),
            vec![b'x'; MAX_FILE_BYTES as usize + 1],
        )
        .unwrap();
        fs::remove_file(dir.join("memory/dir.md")).unwrap();
        fs::create_dir(dir.join("memory/dir.md")).unwrap();
        fs::write(dir.join("memory/ok.md"), "changed\n").unwrap();
        let restored = service.memory_restore(bot, vid).unwrap();
        let MemoryRestore::Done { skipped, .. } = restored else {
            panic!("{restored:?}")
        };
        let mut skipped = skipped;
        skipped.sort();
        // A link is left alone and said so, where one could be made.
        let mut expected = vec!["memory/big.md", "memory/dir.md"];
        if links {
            expected.push("memory/link.md");
        }
        assert_eq!(skipped, expected);
        if links {
            assert_eq!(
                fs::read_to_string(outside.path().join("t.md")).unwrap(),
                "target"
            );
            assert!(
                fs::symlink_metadata(dir.join("memory/link.md"))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
        }
        assert!(fs::metadata(dir.join("memory/dir.md")).unwrap().is_dir());
        assert_eq!(
            fs::metadata(dir.join("memory/big.md")).unwrap().len(),
            MAX_FILE_BYTES + 1
        );
        assert_eq!(
            fs::read_to_string(dir.join("memory/ok.md")).unwrap(),
            "ok\n"
        );
        assert_eq!(fs::read_to_string(dir.join("SOUL.md")).unwrap(), soul);
    }

    #[test]
    fn a_tidy_whose_places_are_not_fit_is_refused_before_anything_is_written() {
        use crate::bot_tidy::Plan;
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        fs::write(dir.join("MEMORY.md"), "# M\n- 2026-11-20 a\n").unwrap();
        fs::write(dir.join("memory/file.md"), "f\n").unwrap();
        fs::create_dir(dir.join("memory/folder.md")).unwrap();
        let never = || false;
        let try_plan = |writes: Vec<(&str, &str)>, memory_md: Option<&str>| {
            let seen = ready(&service, bot);
            let plan = Plan {
                writes: writes
                    .into_iter()
                    .map(|(p, c)| (p.to_string(), c.to_string()))
                    .collect(),
                memory_md: memory_md.map(str::to_string),
                deletes: Vec::new(),
            };
            service
                .memory_apply_tidy(bot, &seen.hash, &plan, &[], (1, 1), &never)
                .unwrap()
        };
        // A folder where a file goes, and a file where a folder goes: the good write before
        // them is not made either, and MEMORY.md is not touched.
        for bad in ["memory/folder.md", "memory/file.md/x.md"] {
            let r = try_plan(
                vec![("memory/good.md", "g\n"), (bad, "x\n")],
                Some("# new\n"),
            );
            assert!(matches!(r, TidyApply::Refused(_)), "{bad}: {r:?}");
            assert!(!dir.join("memory/good.md").exists());
            assert_eq!(
                fs::read_to_string(dir.join("MEMORY.md")).unwrap(),
                "# M\n- 2026-11-20 a\n"
            );
            assert!(
                service
                    .store()
                    .list_memory_versions(bot)
                    .unwrap()
                    .is_empty()
            );
        }
        if links_work() {
            // `memory` itself a link: nothing is written through it.
            let outside = tempfile::tempdir().unwrap();
            fs::remove_dir_all(dir.join("memory")).unwrap();
            symlink(outside.path(), &dir.join("memory"));
            let r = try_plan(vec![("memory/new.md", "n\n")], None);
            assert!(matches!(r, TidyApply::Refused(_)), "{r:?}");
            assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
            // The screen's save is refused the same way, as a bad request not a crash.
            assert!(matches!(
                service.memory_save(bot, "memory/new.md", "x", "").unwrap(),
                MemoryChange::Invalid(_)
            ));
            remove_link(&dir.join("memory"));
            fs::create_dir(dir.join("memory")).unwrap();
        }
        fs::write(dir.join("memory/f.md"), "f").unwrap();
        assert!(matches!(
            service
                .memory_save(bot, "memory/f.md/x.md", "x", "")
                .unwrap(),
            MemoryChange::Invalid(_)
        ));
    }

    #[test]
    fn an_operation_that_cannot_keep_a_version_is_not_done() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        // 17 files of 250KB: over 4MB all together, each within its own limit.
        for n in 0..17 {
            fs::write(dir.join(format!("memory/f{n}.md")), vec![b'x'; 250 * 1024]).unwrap();
        }
        let soul = fs::read_to_string(dir.join("SOUL.md")).unwrap();
        assert_eq!(
            service
                .memory_save(bot, "SOUL.md", "New.\n", &hash_text(&soul))
                .unwrap(),
            MemoryChange::VersionTooLarge
        );
        assert_eq!(fs::read_to_string(dir.join("SOUL.md")).unwrap(), soul);
        let c = hash_text(&"x".repeat(250 * 1024));
        assert_eq!(
            service.memory_delete(bot, "memory/f0.md", &c).unwrap(),
            MemoryChange::VersionTooLarge
        );
        assert!(dir.join("memory/f0.md").exists());
        assert_eq!(
            service.memory_restore(bot, 1).unwrap(),
            MemoryRestore::NoSuchVersion
        );
        assert!(
            service
                .store()
                .list_memory_versions(bot)
                .unwrap()
                .is_empty()
        );
        // The tidy-up does not start for it either.
        assert!(matches!(
            service.memory_tidy_read(bot).unwrap(),
            TidyRead::Unfit(_)
        ));
    }

    #[test]
    fn a_restore_does_not_remove_a_file_that_differs_from_the_set_only_in_case() {
        let (service, _root) = service();
        let (bot, dir) = a_bot(&service);
        fs::write(dir.join("memory/Notes.md"), "n\n").unwrap();
        let soul = fs::read_to_string(dir.join("SOUL.md")).unwrap();
        service
            .memory_save(bot, "SOUL.md", "New.\n", &hash_text(&soul))
            .unwrap();
        let vid = service.memory_versions(bot).unwrap().unwrap()[0].record.id;
        // On a file system that ignores case, the file is now listed under another case.
        let now = capture_set(&dir).unwrap();
        let mut set: Vec<SetFile> = now.clone();
        for f in &mut set {
            if f.path == "memory/Notes.md" {
                f.path = "memory/notes.md".to_string();
            }
        }
        let skipped = apply_set(&dir, &set).unwrap();
        // Whatever the case the file system keeps, the file the set names is still there.
        let found = capture_set(&dir).unwrap();
        assert!(
            found.iter().any(|f| path_key(&f.path) == "memory/notes.md"),
            "{found:?}"
        );
        assert!(skipped.is_empty());
        let _ = vid;
    }
}
