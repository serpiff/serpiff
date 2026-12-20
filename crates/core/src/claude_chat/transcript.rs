//! Claude Code's own files (docs/design.md §47 "実測"): the transcripts under
//! `~/.claude/projects/<name of the cwd>/<session>.jsonl` (the name is made by
//! [`project_dir_name`])
//! and the registry of running processes in `~/.claude/sessions/<pid>.json`.
//!
//! Their format is internal to Claude Code and can change, so every reader
//! here skips what it does not understand. `home` is the user's home
//! directory, passed in so tests can use a temporary one.

use std::collections::HashSet;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::Serialize;
use serde_json::Value;

use super::attachments::{AttachmentInfo, AttachmentKind};
use super::events::{ServerEvent, Translator, assistant_line_event, is_hidden_user_line, line_at};
use crate::suggestions::render;

/// How many sessions the list holds.
pub const MAX_SESSIONS: usize = 50;

/// How many characters of the first prompt the list shows.
pub const FIRST_PROMPT_CHARS: usize = 80;

/// How much of a transcript's start is read to find its `cwd` and first
/// prompt (bytes, lines): a long session must not be read whole for its
/// label.
const HEAD_BYTES: u64 = 4 * 1024 * 1024;
const HEAD_LINES: usize = 400;

/// How many of the latest events of a transcript are sent as the history.
pub const MAX_HISTORY_EVENTS: usize = 400;

/// One existing Claude Code session of a worktree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SessionSummary {
    pub session_id: String,
    pub first_prompt: String,
    /// RFC 3339 (UTC) of the transcript's last write.
    pub updated_at: String,
    /// Another Claude Code process has this session open right now.
    pub running: bool,
    /// The chat of the session that has this conversation (docs/design.md
    /// §59); the route fills it in, the transcript does not know.
    pub chat_id: Option<i64>,
}

/// Names Claude Code gives to a project directory are cut at this many
/// characters (UTF-16 code units; the name is all ASCII, so also bytes).
const MAX_DIR_NAME: usize = 200;

/// The name Claude Code gives a project directory (§47 "実測"): every UTF-16
/// code unit of the cwd that is not an ASCII letter or digit becomes `-` (a
/// character outside the BMP is two units, so `--`). A name over
/// [`MAX_DIR_NAME`] characters is cut to its first 200, then `-` and a hash of
/// the cwd ([`name_hash`]).
///
/// The hash is Claude Code's own and may change with its version, so a cut
/// name is only what Claude Code writes today: `transcript_dirs` also
/// looks at every directory sharing the 200-character prefix.
pub fn project_dir_name(cwd: &Path) -> String {
    let cwd = cwd.to_string_lossy();
    let mut name: String = cwd
        .encode_utf16()
        .map(|u| match u8::try_from(u) {
            Ok(b) if b.is_ascii_alphanumeric() => char::from(b),
            _ => '-',
        })
        .collect();
    if name.len() > MAX_DIR_NAME {
        name.truncate(MAX_DIR_NAME);
        name.push('-');
        name.push_str(&name_hash(&cwd));
    }
    name
}

/// JavaScript's `Math.abs(h).toString(36)` for the string hash
/// `h = h * 31 + c` over UTF-16 code units, wrapping at 32 bits.
fn name_hash(s: &str) -> String {
    let h = s
        .encode_utf16()
        .fold(0i32, |h, c| h.wrapping_mul(31).wrapping_add(i32::from(c)));
    // `i32::MIN` has no 32-bit absolute value.
    let mut n = i64::from(h).unsigned_abs();
    if n == 0 {
        return "0".to_string();
    }
    let mut digits = Vec::new();
    while n > 0 {
        digits.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(n % 36) as usize]);
        n /= 36;
    }
    digits.reverse();
    String::from_utf8(digits).unwrap_or_default()
}

fn projects_dir(home: &Path) -> PathBuf {
    home.join(".claude").join("projects")
}

/// `<home>/.claude/projects/<name of cwd>`: where Claude Code writes the
/// transcripts of `cwd`.
pub fn transcript_dir(home: &Path, cwd: &Path) -> PathBuf {
    projects_dir(home).join(project_dir_name(cwd))
}

/// The directories that may hold the transcripts of `worktree`: for the real
/// path and for the path as given (they differ when a link on the way was
/// made after the conversation began, and Claude Code names the directory
/// after the path it was started in), [`transcript_dir`] and, when the name
/// was cut, every directory of the projects directory that starts with the
/// same 200 characters and `-` (the hash may differ between Claude Code
/// versions). Those can belong to another cwd with the same prefix; the
/// callers check each transcript's `cwd`.
fn transcript_dirs(home: &Path, worktree: &Path) -> Vec<PathBuf> {
    let mut names = vec![project_dir_name(&canon(worktree))];
    let raw = project_dir_name(worktree);
    if !names.contains(&raw) {
        names.push(raw);
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    for name in &names {
        let path = projects_dir(home).join(name);
        if !dirs.contains(&path) {
            dirs.push(path);
        }
    }
    for name in &names {
        if name.len() <= MAX_DIR_NAME {
            continue;
        }
        let prefix = &name[..=MAX_DIR_NAME];
        if let Ok(entries) = std::fs::read_dir(projects_dir(home)) {
            for entry in entries.flatten() {
                let path = entry.path();
                if entry.file_name().to_string_lossy().starts_with(prefix) && !dirs.contains(&path)
                {
                    dirs.push(path);
                }
            }
        }
    }
    dirs
}

fn canon(path: &Path) -> PathBuf {
    // Without Windows' `\\?\` prefix, so it compares with a cwd Claude Code recorded.
    crate::resolve::canon(path)
}

/// Why a transcript directory was kept when its chat was deleted (docs/design.md §104).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranscriptKept {
    /// The name made from the cwd is cut (over [`MAX_DIR_NAME`] characters): its hash is Claude
    /// Code's own and the directory may be another cwd's.
    NameTooLong,
    /// The directory is a link, not a directory of the projects directory.
    Link,
    /// It holds no transcript, or one whose first `cwd` is not the chat's folder (or cannot be
    /// read), so it is not proven to be the chat's alone.
    NotOurs,
    /// Reading or removing it failed.
    Failed,
}

/// Removes the directory Claude Code keeps the conversations of `cwd` in
/// (`~/.claude/projects/<name>`, docs/design.md §104), with everything in it, only when the name
/// [`project_dir_name`] made is not a cut one, the directory is a real directory, and every
/// `*.jsonl` in it (at least one) starts with a `cwd` that is `cwd` (compared as the transcripts
/// are, by their real paths). A directory that is not there is `Ok`.
pub fn remove_project_dir(home: &Path, cwd: &Path) -> Result<(), TranscriptKept> {
    if cwd.to_string_lossy().encode_utf16().count() > MAX_DIR_NAME {
        return Err(TranscriptKept::NameTooLong);
    }
    let dir = transcript_dir(home, cwd);
    match std::fs::symlink_metadata(&dir) {
        Ok(m) if m.file_type().is_symlink() => return Err(TranscriptKept::Link),
        Ok(m) if m.file_type().is_dir() => {}
        Ok(_) => return Err(TranscriptKept::Failed),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(TranscriptKept::Failed),
    }
    let entries = std::fs::read_dir(&dir).map_err(|_| TranscriptKept::Failed)?;
    let wanted = canon(cwd);
    let mut found = false;
    for entry in entries {
        let entry = entry.map_err(|_| TranscriptKept::Failed)?;
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let is_file = entry.file_type().is_ok_and(|t| t.is_file());
        let first_cwd = is_file
            .then(|| head_lines(&path))
            .flatten()
            .and_then(|mut lines| lines.find_map(|v| cwd_of(&v).map(PathBuf::from)));
        match first_cwd {
            Some(c) if canon(&c) == wanted => found = true,
            _ => return Err(TranscriptKept::NotOurs),
        }
    }
    if !found {
        return Err(TranscriptKept::NotOurs);
    }
    std::fs::remove_dir_all(&dir).map_err(|_| TranscriptKept::Failed)
}

/// The `isMeta` / sub-agent lines and the strings Claude Code writes for its
/// own bookkeeping (`<command-name>…`, `<local-command-stdout>…`) are not
/// something the user typed.
fn starts_with_tag(text: &str) -> bool {
    let mut chars = text.trim_start().chars();
    chars.next() == Some('<') && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
}

/// Whether `v` is a `user` line that is not flagged as meta, from a
/// sub-agent, a compact summary or only visible in the transcript.
fn is_user_line(v: &Value) -> bool {
    let flag = |key: &str| v.get(key).and_then(Value::as_bool).unwrap_or(false);
    v.get("type").and_then(Value::as_str) == Some("user")
        && !flag("isMeta")
        && !flag("isSidechain")
        && !flag("isCompactSummary")
        && !flag("isVisibleInTranscriptOnly")
}

/// What a `user` line the user typed holds: its text (may be empty when
/// there are attachments) and its attachments, or `None` (tool results, meta
/// lines, sub-agents, commands, a line with neither).
fn typed_user(v: &Value) -> Option<(String, Vec<AttachmentInfo>)> {
    if !is_user_line(v) {
        return None;
    }
    let mut attachments = Vec::new();
    let text = match v.get("message")?.get("content")? {
        Value::String(s) => s.clone(),
        // What stream-json input writes: blocks, all of them text, image or
        // document (a `tool_result` makes it not a prompt). Contents are
        // not read (docs/design.md §63).
        Value::Array(blocks) if !blocks.is_empty() => {
            let mut parts = Vec::new();
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => parts.push(block.get("text")?.as_str()?),
                    Some("image") => attachments.push(AttachmentInfo {
                        name: None,
                        kind: AttachmentKind::Image,
                        size: None,
                        thumbnail: None,
                    }),
                    Some("document") => {
                        let pdf = block
                            .get("source")
                            .and_then(|s| s.get("media_type"))
                            .and_then(Value::as_str)
                            == Some("application/pdf");
                        attachments.push(AttachmentInfo {
                            name: block
                                .get("title")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            kind: if pdf {
                                AttachmentKind::Pdf
                            } else {
                                AttachmentKind::Text
                            },
                            size: None,
                            thumbnail: None,
                        });
                    }
                    _ => return None,
                }
            }
            parts.join("\n")
        }
        _ => return None,
    };
    if text.trim().is_empty() {
        return (!attachments.is_empty()).then_some((String::new(), attachments));
    }
    if starts_with_tag(&text) {
        return None;
    }
    Some((text, attachments))
}

/// The text of a `user` line the user typed, or `None` (as [`typed_user`],
/// and also when there is no text: the label of a prompt is its text).
fn typed_user_text(v: &Value) -> Option<String> {
    typed_user(v)
        .map(|(text, _)| text)
        .filter(|t| !t.trim().is_empty())
}

/// The text between `<tag>` and `</tag>`, trimmed.
fn tag_text<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let rest = &text[text.find(&format!("<{tag}>"))? + tag.len() + 2..];
    Some(rest[..rest.find(&format!("</{tag}>"))?].trim())
}

/// The name a skill's command line gives a chat (docs/design.md §59): the
/// command (`/issue-flow`) and its arguments. Only the line of a skill (it
/// starts with `<command-message>`, and is not a flagged line) counts; a
/// built-in command starts with `<command-name>`.
fn skill_line_name(v: &Value) -> Option<String> {
    if !is_user_line(v) {
        return None;
    }
    // A string (what is measured), or a single text block.
    let text = match v.get("message")?.get("content")? {
        Value::String(s) => s.as_str(),
        Value::Array(blocks) if blocks.len() == 1 => {
            let block = &blocks[0];
            if block.get("type").and_then(Value::as_str) != Some("text") {
                return None;
            }
            block.get("text")?.as_str()?
        }
        _ => return None,
    };
    if !text.trim_start().starts_with("<command-message>") {
        return None;
    }
    let command = tag_text(text, "command-name").filter(|c| !c.is_empty())?;
    let args = tag_text(text, "command-args").unwrap_or("");
    Some(label(&format!("{command} {args}"), FIRST_PROMPT_CHARS))
}

/// What names a chat: the text the user typed, or a skill's command line.
fn naming_text(v: &Value) -> Option<String> {
    typed_user_text(v).or_else(|| skill_line_name(v))
}

/// Whether a message sent from the chat is listed as typed by the user in
/// the transcript, so a rewind can name it (docs/design.md §61). A slash
/// command is written as a command entry, not as typed text.
pub fn rewindable_text(text: &str) -> bool {
    !text.trim().is_empty() && !starts_with_tag(text) && !text.trim_start().starts_with('/')
}

/// Whitespace runs as one space, cut to `limit` characters.
fn label(text: &str, limit: usize) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(limit)
        .collect()
}

/// A line longer than this (its bytes without the newline) is not parsed by
/// the head readers: a prompt with a PDF stays in the transcript as base64
/// (tens of MB), and what the head looks for (the `cwd`, a prompt's text) is
/// in lines far shorter.
const HEAD_MAX_LINE: usize = 1024 * 1024;

/// How many bytes of such lines are read through and thrown away before the
/// head reader gives up (their own frame: they do not count in
/// [`HEAD_BYTES`]).
const HEAD_MAX_SKIPPED: u64 = 64 * 1024 * 1024;

/// The parsed lines of the head of a transcript (see [`HEAD_BYTES`]). A line
/// over [`HEAD_MAX_LINE`] is read through to its end without being kept, not
/// parsed, and its bytes count in the [`HEAD_MAX_SKIPPED`] frame instead of
/// the [`HEAD_BYTES`] one (it counts as a line of [`HEAD_LINES`]).
struct HeadLines<R> {
    reader: R,
    bytes: u64,
    lines: usize,
    skipped: u64,
    max_line: usize,
    max_skipped: u64,
}

impl<R: BufRead> HeadLines<R> {
    fn new(reader: R) -> Self {
        Self::with_limits(reader, HEAD_MAX_LINE, HEAD_MAX_SKIPPED)
    }

    fn with_limits(reader: R, max_line: usize, max_skipped: u64) -> Self {
        HeadLines {
            reader,
            bytes: 0,
            lines: 0,
            skipped: 0,
            max_line,
            max_skipped,
        }
    }
}

impl<R: BufRead> Iterator for HeadLines<R> {
    type Item = Value;

    fn next(&mut self) -> Option<Value> {
        let mut line = Vec::new();
        loop {
            if self.lines >= HEAD_LINES
                || self.bytes >= HEAD_BYTES
                || self.skipped >= self.max_skipped
            {
                return None;
            }
            line.clear();
            let mut too_long = false;
            let mut any = false;
            let mut len = 0usize;
            loop {
                let buf = match self.reader.fill_buf() {
                    Ok(buf) => buf,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => return None,
                };
                if buf.is_empty() {
                    break;
                }
                any = true;
                let (used, done) = match buf.iter().position(|&b| b == b'\n') {
                    Some(i) => (i + 1, true),
                    None => (buf.len(), false),
                };
                // The newline is not part of the line's length.
                len += used - usize::from(done);
                if !too_long {
                    if len > self.max_line {
                        too_long = true;
                        line.clear();
                    } else {
                        line.extend_from_slice(&buf[..used]);
                    }
                }
                if too_long {
                    self.skipped += used as u64;
                    if self.skipped >= self.max_skipped {
                        // Given up: the rest of this line is not read.
                        return None;
                    }
                }
                self.reader.consume(used);
                if done {
                    break;
                }
            }
            if !any {
                return None;
            }
            self.lines += 1;
            if too_long {
                continue;
            }
            self.bytes += line.len() as u64;
            if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                return Some(v);
            }
        }
    }
}

fn head_lines(path: &Path) -> Option<HeadLines<BufReader<std::fs::File>>> {
    Some(HeadLines::new(BufReader::new(
        std::fs::File::open(path).ok()?,
    )))
}

fn cwd_of(v: &Value) -> Option<&str> {
    v.get("cwd").and_then(Value::as_str)
}

/// The `cwd` and the first prompt, from the head of a transcript. `None`
/// when the file is not a transcript of `worktree`; the prompt is empty when
/// neither a prompt the user typed nor a skill's command line is within the
/// head that is read.
fn read_head(path: &Path, worktree: &Path) -> Option<String> {
    let mut cwd_checked = false;
    for v in head_lines(path)? {
        if !cwd_checked && let Some(cwd) = cwd_of(&v) {
            if canon(Path::new(cwd)) != worktree {
                return None;
            }
            cwd_checked = true;
        }
        if let Some(text) = naming_text(&v) {
            // A prompt line carries the `cwd` too; one that does not is not
            // trusted to belong to this worktree.
            return cwd_checked.then(|| label(&text, FIRST_PROMPT_CHARS));
        }
    }
    cwd_checked.then(String::new)
}

/// The session ids that another process runs right now: a registry file
/// `<home>/.claude/sessions/*.json` whose pid `is_alive` and is not in
/// `own_pids` (the processes serpiff started itself).
pub fn running_session_ids(
    home: &Path,
    is_alive: &dyn Fn(u32) -> bool,
    own_pids: &HashSet<u32>,
) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(entries) = std::fs::read_dir(home.join(".claude").join("sessions")) else {
        return ids;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let (Some(pid), Some(id)) = (
            v.get("pid").and_then(Value::as_u64),
            v.get("sessionId").and_then(Value::as_str),
        ) else {
            continue;
        };
        let Ok(pid) = u32::try_from(pid) else {
            continue;
        };
        if !own_pids.contains(&pid) && is_alive(pid) {
            ids.insert(id.to_string());
        }
    }
    ids
}

/// The Claude Code sessions of `worktree`, newest first, at most
/// [`MAX_SESSIONS`]: the transcripts of its project directories
/// (`transcript_dirs`: under the real path and under the path as given)
/// whose `cwd` is the worktree.
pub fn list_sessions(
    home: &Path,
    worktree: &Path,
    is_alive: &dyn Fn(u32) -> bool,
    own_pids: &HashSet<u32>,
) -> Vec<SessionSummary> {
    let dirs = transcript_dirs(home, worktree);
    let worktree = canon(worktree);
    let mut files: Vec<(SystemTime, String, PathBuf)> = dirs
        .iter()
        .filter_map(|dir| std::fs::read_dir(dir).ok())
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension()? != "jsonl" {
                return None;
            }
            let id = path.file_stem()?.to_str()?.to_string();
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, id, path))
        })
        .collect();
    files.sort_by_key(|f| std::cmp::Reverse(f.0));

    let running = running_session_ids(home, is_alive, own_pids);
    let mut sessions: Vec<SessionSummary> = Vec::new();
    for (modified, id, path) in files {
        if sessions.len() == MAX_SESSIONS {
            break;
        }
        // The same session in several candidate directories: the newest one
        // (the files are sorted) is listed.
        if sessions.iter().any(|s| s.session_id == id) {
            continue;
        }
        let Some(first_prompt) = read_head(&path, &worktree) else {
            continue;
        };
        sessions.push(SessionSummary {
            running: running.contains(&id),
            chat_id: None,
            session_id: id,
            first_prompt,
            updated_at: rfc3339(modified),
        });
    }
    sessions
}

/// A chat's name from a prompt (docs/design.md §59): the same cut as a
/// session's `first_prompt` (whitespace runs as one space, [`FIRST_PROMPT_CHARS`]).
pub fn prompt_label(text: &str) -> String {
    label(text, FIRST_PROMPT_CHARS)
}

/// The transcript file of `session_id` for `worktree` (as given, not
/// canonicalized: `transcript_dirs` looks under both names): the newest one that
/// `read_head` accepts (the same test as the list's: the first `cwd` is the
/// worktree).
fn transcript_path(home: &Path, worktree: &Path, session_id: &str) -> Option<PathBuf> {
    if !super::valid_session_id(session_id) {
        return None;
    }
    let dirs = transcript_dirs(home, worktree);
    let worktree = canon(worktree);
    dirs.iter()
        .map(|dir| dir.join(format!("{session_id}.jsonl")))
        .filter_map(|path| {
            let modified = path.metadata().ok()?.modified().ok()?;
            Some((modified, path))
        })
        .filter(|(_, path)| read_head(path, &worktree).is_some())
        .max_by_key(|(modified, _)| *modified)
        .map(|(_, path)| path)
}

/// Whether `v` is a `user` line of the user's typing or an `assistant` line
/// with text or a tool call: what the history shows.
fn is_history_line(v: &Value) -> bool {
    match v.get("type").and_then(Value::as_str) {
        Some("user") => typed_user(v).is_some(),
        Some("assistant") => v
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_array)
            .is_some_and(|blocks| {
                blocks.iter().any(|b| {
                    matches!(
                        b.get("type").and_then(Value::as_str),
                        Some("text" | "tool_use")
                    )
                })
            }),
        _ => false,
    }
}

/// What the chain walk needs to know of a line.
struct Node {
    /// The line's `uuid`, or `#<line number>` for a transcript without any.
    key: String,
    parent: Option<String>,
    /// Where a `compact_boundary` entry (which has no `parentUuid`) comes
    /// after.
    logical_parent: Option<String>,
    sidechain: bool,
    history: bool,
    /// A line of a sub-agent's conversation that its history shows
    /// ([`is_agent_history_line`]).
    agent_history: bool,
    typed_user: bool,
}

/// A transcript's lines as [`Node`]s, and the entries of the conversation
/// (docs/design.md §61): Claude Code's transcript branches (a rewind writes
/// the next message under an earlier entry), so the conversation is not the
/// file but the chain of `parentUuid`s from the last entry (or from a chosen
/// one) back to the first. A transcript with no `uuid` at all (not what
/// Claude Code writes) is read in file order.
struct Index {
    nodes: Vec<Node>,
    by_key: std::collections::HashMap<String, usize>,
    /// Some line has a `uuid`: the chain is walked.
    chained: bool,
    /// Some line parsed.
    parsed_any: bool,
    /// The last conversation entry (`user`, `assistant`, `system`,
    /// `attachment`) that is on a chain.
    last: Option<usize>,
}

const ENTRY_TYPES: &[&str] = &["user", "assistant", "system", "attachment"];

fn flag(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}

impl Index {
    fn read(path: &Path) -> Option<Index> {
        let file = std::fs::File::open(path).ok()?;
        let mut index = Index {
            nodes: Vec::new(),
            by_key: std::collections::HashMap::new(),
            chained: false,
            parsed_any: false,
            last: None,
        };
        let mut plain: Vec<Node> = Vec::new();
        for (n, line) in BufReader::new(file).split(b'\n').enumerate() {
            let Ok(line) = line else { break };
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(v) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            index.parsed_any = true;
            let uuid = v.get("uuid").and_then(Value::as_str);
            let entry = v
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|t| ENTRY_TYPES.contains(&t));
            let node = Node {
                key: uuid.map_or_else(|| format!("#{n}"), str::to_string),
                parent: v
                    .get("parentUuid")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                logical_parent: v
                    .get("logicalParentUuid")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                sidechain: flag(&v, "isSidechain"),
                history: is_history_line(&v),
                agent_history: is_agent_history_line(&v),
                typed_user: typed_user_text(&v).is_some(),
            };
            if uuid.is_some() {
                index.chained = true;
                index.by_key.insert(node.key.clone(), index.nodes.len());
                index.nodes.push(node);
                if entry {
                    index.last = Some(index.nodes.len() - 1);
                }
            } else {
                plain.push(node);
            }
        }
        if !index.chained {
            index.nodes = plain;
        }
        Some(index)
    }

    /// The indexes of the nodes of the conversation, oldest first: the chain
    /// from `at` (a uuid; default the last entry) back through the parents
    /// that exist, sidechains (sub-agents' own turns) left out. File order
    /// when the transcript has no `uuid`s.
    fn conversation(&self, at: Option<&str>) -> Vec<usize> {
        self.chain(at, false)
    }

    /// [`Index::conversation`]; `sidechains`: the lines of a sub-agent's own
    /// transcript, which are all sidechains, are kept.
    fn chain(&self, at: Option<&str>, sidechains: bool) -> Vec<usize> {
        if !self.chained {
            return (0..self.nodes.len())
                .filter(|&i| sidechains || !self.nodes[i].sidechain)
                .collect();
        }
        let mut next = match at {
            Some(at) => self.by_key.get(at).copied(),
            None => self.last,
        };
        let mut seen = HashSet::new();
        let mut chain = Vec::new();
        while let Some(i) = next {
            if !seen.insert(i) {
                break;
            }
            if sidechains || !self.nodes[i].sidechain {
                chain.push(i);
            }
            // A compact boundary has no parent but its logical one: the
            // conversation before the summary.
            let node = &self.nodes[i];
            next = node
                .parent
                .as_deref()
                .or(node.logical_parent.as_deref())
                .and_then(|p| self.by_key.get(p))
                .copied();
        }
        chain.reverse();
        chain
    }
}

/// The lines of `path` whose [`Node::key`] is in `keys`, by key.
fn lines_of(path: &Path, keys: &HashSet<&str>) -> std::collections::HashMap<String, Value> {
    let mut found = std::collections::HashMap::new();
    let Ok(file) = std::fs::File::open(path) else {
        return found;
    };
    for (n, line) in BufReader::new(file).split(b'\n').enumerate() {
        let Ok(line) = line else { break };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let key = v
            .get("uuid")
            .and_then(Value::as_str)
            .map_or_else(|| format!("#{n}"), str::to_string);
        if keys.contains(key.as_str()) {
            let mut v = v;
            drop_attachment_contents(&mut v);
            found.insert(key, v);
        }
    }
    found
}

/// Empties the `data` of the image / document blocks of a `user` line: up to
/// [`MAX_HISTORY_EVENTS`] lines are held at once and one can carry a PDF as
/// base64, while the history shows only the marks (docs/design.md §63).
fn drop_attachment_contents(v: &mut Value) {
    if v.get("type").and_then(Value::as_str) != Some("user") {
        return;
    }
    let Some(blocks) = v
        .get_mut("message")
        .and_then(|m| m.get_mut("content"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for block in blocks {
        if let Some(data) = block.get_mut("source").and_then(|s| s.get_mut("data")) {
            *data = Value::String(String::new());
        }
    }
}

/// Whether `session_id` has a transcript among `worktree`'s candidate
/// directories that can be read, whose first `cwd` can be read, and none of
/// those transcripts is `worktree`'s: the conversation is another
/// worktree's (a resume would write to it). `false` when there is no such
/// file, none can be opened or has a `cwd`, or one of them is `worktree`'s.
pub fn transcript_is_elsewhere(home: &Path, worktree: &Path, session_id: &str) -> bool {
    if !super::valid_session_id(session_id) {
        return false;
    }
    let dirs = transcript_dirs(home, worktree);
    let worktree = canon(worktree);
    let mut elsewhere = false;
    for dir in dirs {
        let path = dir.join(format!("{session_id}.jsonl"));
        let Some(cwd) = head_lines(&path)
            .and_then(|mut lines| lines.find_map(|v| cwd_of(&v).map(PathBuf::from)))
        else {
            continue;
        };
        if canon(&cwd) == worktree {
            return false;
        }
        elsewhere = true;
    }
    elsewhere
}

/// The earlier conversation of session `session_id` as events: what the user
/// typed and the model's text and tool calls (not the tool results),
/// the latest [`MAX_HISTORY_EVENTS`] of them. The conversation is the chain
/// of `parentUuid`s back from the last entry — or from `at`, the entry a
/// rewind went back to (docs/design.md §61) — and stops where a parent is
/// missing. `None` when the transcript is missing, is not one of `worktree`
/// (its first `cwd`, as in the list), or none of its lines can be read.
pub fn read_history(
    home: &Path,
    worktree: &Path,
    session_id: &str,
    at: Option<&str>,
) -> Option<Vec<ServerEvent>> {
    read_history_and_prompt(home, worktree, session_id, at).0
}

/// The conversation's first prompt as the session list shows it (empty when
/// it has none yet), or `None` when there is no readable transcript of
/// `worktree`. Does not read the history.
pub fn read_first_prompt(home: &Path, worktree: &Path, session_id: &str) -> Option<String> {
    let path = transcript_path(home, worktree, session_id)?;
    read_head(&path, &canon(worktree))
}

/// [`read_history`] and the conversation's first prompt as the session list
/// shows it (empty when it has none yet), from one lookup of the transcript.
/// Both are `None` when there is no readable transcript of `worktree`.
pub fn read_history_and_prompt(
    home: &Path,
    worktree: &Path,
    session_id: &str,
    at: Option<&str>,
) -> (Option<Vec<ServerEvent>>, Option<String>) {
    let Some(path) = transcript_path(home, worktree, session_id) else {
        return (None, None);
    };
    let prompt = read_head(&path, &canon(worktree));
    (history_of(&path, at), prompt)
}

fn history_of(path: &Path, at: Option<&str>) -> Option<Vec<ServerEvent>> {
    history_with(path, |index| index.conversation(at))
}

/// [`read_history_and_prompt`] for the part of the conversation before its
/// the first of the entries `before` (`uuid`s, in the order the process said them) that the
/// transcript has (that entry and what follows it are left out): what a server that takes a
/// running process over has to show, the rest being the process's own output that it replays
/// (docs/design.md §101 "引き継ぎ"). With none of them in the transcript (not written yet) it is
/// all of it.
pub fn read_history_and_prompt_before(
    home: &Path,
    worktree: &Path,
    session_id: &str,
    before: &[String],
) -> (Option<Vec<ServerEvent>>, Option<String>) {
    let Some(path) = transcript_path(home, worktree, session_id) else {
        return (None, None);
    };
    let prompt = read_head(&path, &canon(worktree));
    let history = history_with(&path, |index| {
        match before
            .iter()
            .find_map(|uuid| index.by_key.get(uuid.as_str()))
        {
            None => index.conversation(None),
            Some(&i) => {
                let node = &index.nodes[i];
                match node
                    .parent
                    .as_deref()
                    .or(node.logical_parent.as_deref())
                    .filter(|parent| index.by_key.contains_key(*parent))
                {
                    Some(parent) => index.conversation(Some(parent)),
                    None => Vec::new(),
                }
            }
        }
    });
    (history, prompt)
}

fn history_with(path: &Path, pick: impl FnOnce(&Index) -> Vec<usize>) -> Option<Vec<ServerEvent>> {
    let path = path.to_path_buf();
    let index = Index::read(&path)?;
    if !index.parsed_any {
        return None;
    }
    let mut chain: Vec<&Node> = pick(&index)
        .into_iter()
        .map(|i| &index.nodes[i])
        .filter(|n| n.history)
        .collect();
    let cut = chain.len().saturating_sub(MAX_HISTORY_EVENTS);
    chain.drain(..cut);
    // Only the lines that are sent are read again and turned into HTML.
    let keys: HashSet<&str> = chain.iter().map(|n| n.key.as_str()).collect();
    let lines = lines_of(&path, &keys);
    Some(
        chain
            .iter()
            .filter_map(|node| {
                let v = lines.get(&node.key)?;
                match v.get("type").and_then(Value::as_str) {
                    Some("user") => typed_user(v).map(|(text, attachments)| ServerEvent::User {
                        html: render::render_chat(&text).html,
                        // A message of attachments only is not one a rewind can name
                        // (docs/design.md §63).
                        uuid: (!text.trim().is_empty())
                            .then(|| v.get("uuid").and_then(Value::as_str).map(str::to_string))
                            .flatten(),
                        text,
                        attachments,
                        at: line_at(v),
                    }),
                    _ => assistant_line_event(v),
                }
            })
            .collect(),
    )
}

/// Whether `v` is a line of a sub-agent's transcript that its history shows:
/// a `user` line of text (its instruction) or tool results, or an
/// `assistant` line as [`is_history_line`] has it.
fn is_agent_history_line(v: &Value) -> bool {
    if is_hidden_user_line(v) {
        return false;
    }
    match v.get("type").and_then(Value::as_str) {
        Some("user") => v
            .get("message")
            .and_then(|m| m.get("content"))
            .is_some_and(|c| match c {
                Value::String(s) => !s.trim().is_empty(),
                Value::Array(blocks) => blocks.iter().any(|b| {
                    matches!(
                        b.get("type").and_then(Value::as_str),
                        Some("text" | "tool_result")
                    )
                }),
                _ => false,
            }),
        Some("assistant") => is_history_line(v),
        _ => false,
    }
}

/// A sub-agent's conversation (docs/design.md §71), read by
/// [`read_agent_history`].
#[derive(Debug, Clone, PartialEq)]
pub struct AgentHistory {
    pub agent_id: String,
    /// The `Agent` call that started it (the `.meta.json`'s `toolUseId`).
    pub tool_use_id: Option<String>,
    pub events: Vec<ServerEvent>,
    /// The `.meta.json`'s `description` and `agentType`.
    pub description: Option<String>,
    pub subagent_type: Option<String>,
}

/// What `<agent-id>.meta.json` says of a sub-agent.
struct AgentMeta {
    tool_use_id: Option<String>,
    description: Option<String>,
    subagent_type: Option<String>,
}

fn read_agent_meta(path: &Path) -> Option<AgentMeta> {
    let v: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    let text = |key: &str| {
        v.get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Some(AgentMeta {
        tool_use_id: text("toolUseId"),
        description: text("description"),
        subagent_type: text("agentType"),
    })
}

/// The sub-agent of session `session_id` that `agent_id` names, or that the
/// `Agent` call `tool_use_id` started (`agent_id` wins when both are given):
/// its latest [`MAX_HISTORY_EVENTS`] lines as events (the first one, its
/// instruction, is always kept), tool results included
/// ([`super::events::TOOL_RESULT_LIMIT`]), each with the line's `uuid`.
/// They are under the session's transcript, in `<session>/subagents/`
/// (`agent-<id>.jsonl` and `.meta.json`); the transcript is looked for as
/// [`read_history`] does. `None` when there is none, or when `agent_id`
/// cannot be an id (it becomes a file name).
pub fn read_agent_history(
    home: &Path,
    worktree: &Path,
    session_id: &str,
    agent_id: Option<&str>,
    tool_use_id: Option<&str>,
) -> Option<AgentHistory> {
    if agent_id.is_some_and(|id| !super::valid_session_id(id)) {
        return None;
    }
    let transcript = transcript_path(home, worktree, session_id)?;
    let dir = transcript.parent()?.join(session_id).join("subagents");
    let agent_id = match (agent_id, tool_use_id) {
        (Some(id), _) => id.to_string(),
        (None, Some(tool_use_id)) => find_agent_by_tool_use(&dir, tool_use_id)?,
        (None, None) => return None,
    };
    let path = dir.join(format!("agent-{agent_id}.jsonl"));
    let meta = read_agent_meta(&dir.join(format!("agent-{agent_id}.meta.json")));
    // Read whole files only when asked to open a sub-agent: the index keeps a
    // few fields per line, not the lines.
    let index = Index::read(&path)?;
    if !index.parsed_any {
        return None;
    }
    let mut chain: Vec<&Node> = index
        .chain(None, true)
        .into_iter()
        .map(|i| &index.nodes[i])
        .filter(|n| n.agent_history)
        .collect();
    if chain.len() > MAX_HISTORY_EVENTS {
        // The instruction stays, however long the conversation is.
        chain.drain(1..chain.len() - (MAX_HISTORY_EVENTS - 1));
    }
    let keys: HashSet<&str> = chain.iter().map(|n| n.key.as_str()).collect();
    let lines = lines_of(&path, &keys);
    let mut translator = Translator::default();
    let events = chain
        .iter()
        .filter_map(|node| lines.get(&node.key))
        .flat_map(|v| translator.agent_line(v, &agent_id))
        .collect();
    let meta = meta.unwrap_or(AgentMeta {
        tool_use_id: None,
        description: None,
        subagent_type: None,
    });
    Some(AgentHistory {
        agent_id,
        tool_use_id: meta.tool_use_id.or_else(|| tool_use_id.map(str::to_string)),
        events,
        description: meta.description,
        subagent_type: meta.subagent_type,
    })
}

/// The id of the sub-agent in `dir` whose `.meta.json` has `toolUseId`
/// `tool_use_id` (the newest, when a call was resumed), with its transcript.
fn find_agent_by_tool_use(dir: &Path, tool_use_id: &str) -> Option<String> {
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let id = name.strip_prefix("agent-")?.strip_suffix(".meta.json")?;
            if !super::valid_session_id(id)
                || read_agent_meta(&entry.path())?.tool_use_id.as_deref() != Some(tool_use_id)
            {
                return None;
            }
            let modified = dir
                .join(format!("agent-{id}.jsonl"))
                .metadata()
                .ok()?
                .modified()
                .ok()?;
            Some((modified, id.to_string()))
        })
        .max_by_key(|(modified, _)| *modified)
        .map(|(_, id)| id)
}

/// A message the user typed, found in a transcript (docs/design.md §61).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserMessage {
    pub text: String,
    /// The entry before it (`--resume-session-at` of a rewind to before
    /// this message).
    pub parent_uuid: Option<String>,
    /// No message the user typed comes before it in the conversation: a
    /// rewind to before it empties the conversation.
    pub first: bool,
}

/// The message `uuid` among what the user typed in the conversation of
/// session `session_id` (the chain from `at`, as [`read_history`]'s).
/// `None` when there is no such message (or no readable transcript).
pub fn find_user_message(
    home: &Path,
    worktree: &Path,
    session_id: &str,
    uuid: &str,
    at: Option<&str>,
) -> Option<UserMessage> {
    let path = transcript_path(home, worktree, session_id)?;
    let index = Index::read(&path)?;
    if !index.chained {
        return None;
    }
    let chain = index.conversation(at);
    let position = chain
        .iter()
        .position(|&i| index.nodes[i].key == uuid && index.nodes[i].typed_user)?;
    let node = &index.nodes[chain[position]];
    let first = !chain[..position].iter().any(|&i| index.nodes[i].typed_user);
    let keys: HashSet<&str> = [uuid].into_iter().collect();
    let text = typed_user_text(lines_of(&path, &keys).get(uuid)?)?;
    Some(UserMessage {
        text,
        parent_uuid: node.parent.clone(),
        first,
    })
}

/// `t` as `YYYY-MM-DDTHH:MM:SSZ`.
fn rfc3339(t: SystemTime) -> String {
    let secs = t
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (H. Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;
    use tempfile::TempDir;

    fn lines(values: &[Value]) -> String {
        values
            .iter()
            .map(|v| v.to_string() + "\n")
            .collect::<String>()
    }

    /// Writes a transcript of `cwd` under `home`.
    fn write_transcript(home: &Path, cwd: &Path, id: &str, body: &str) -> PathBuf {
        let dir = transcript_dir(home, &canon(cwd));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{id}.jsonl"));
        std::fs::write(&path, body).unwrap();
        path
    }

    fn user_line(cwd: &Path, content: Value) -> Value {
        json!({"type":"user","cwd":cwd,"message":{"role":"user","content":content}})
    }

    fn set_age(path: &Path, secs_ago: u64) {
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(secs_ago))
            .unwrap();
    }

    #[test]
    fn a_project_directory_is_removed_only_when_every_transcript_is_the_cwds() {
        let home = TempDir::new().unwrap();
        let cwd = TempDir::new().unwrap();
        let cwd = canon(cwd.path());
        // Not there: nothing to do.
        assert_eq!(remove_project_dir(home.path(), &cwd), Ok(()));
        let a = write_transcript(
            home.path(),
            &cwd,
            "a",
            &lines(&[user_line(&cwd, json!("x"))]),
        );
        let dir = a.parent().unwrap().to_path_buf();
        // Other things Claude Code keeps there go with it.
        std::fs::create_dir_all(dir.join("a/subagents")).unwrap();
        std::fs::write(dir.join("a/subagents/s.jsonl"), "{}").unwrap();
        let other = canon(TempDir::new().unwrap().path());
        std::fs::write(dir.join("b.jsonl"), lines(&[user_line(&other, json!("x"))])).unwrap();
        // One transcript of another cwd: nothing is removed.
        assert_eq!(
            remove_project_dir(home.path(), &cwd),
            Err(TranscriptKept::NotOurs)
        );
        assert!(dir.join("a.jsonl").is_file());
        // One with no readable cwd is not proven either.
        std::fs::write(dir.join("b.jsonl"), "not json\n").unwrap();
        assert_eq!(
            remove_project_dir(home.path(), &cwd),
            Err(TranscriptKept::NotOurs)
        );
        std::fs::remove_file(dir.join("b.jsonl")).unwrap();
        assert_eq!(remove_project_dir(home.path(), &cwd), Ok(()));
        assert!(!dir.exists());
        // No transcript at all is not proof of whose it is.
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("memory.md"), "x").unwrap();
        assert_eq!(
            remove_project_dir(home.path(), &cwd),
            Err(TranscriptKept::NotOurs)
        );
        assert!(dir.is_dir());
    }

    #[test]
    fn a_project_directory_that_is_a_link_or_has_a_cut_name_is_kept() {
        let home = TempDir::new().unwrap();
        // A link needs a privilege on Windows: without it that part is skipped.
        if crate::test_util::links_work() {
            let cwd = TempDir::new().unwrap();
            let cwd = canon(cwd.path());
            let elsewhere = TempDir::new().unwrap();
            let dir = transcript_dir(home.path(), &cwd);
            std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
            crate::test_util::symlink(elsewhere.path(), &dir);
            assert_eq!(
                remove_project_dir(home.path(), &cwd),
                Err(TranscriptKept::Link)
            );
            assert!(dir.is_symlink());
        }
        // A path of 201 units is a cut name, and 200 is not.
        let long = PathBuf::from(format!("/{}", "a".repeat(200)));
        assert_eq!(
            remove_project_dir(home.path(), &long),
            Err(TranscriptKept::NameTooLong)
        );
        let edge = PathBuf::from(format!("/{}", "a".repeat(199)));
        assert_eq!(remove_project_dir(home.path(), &edge), Ok(()));
    }

    #[test]
    fn project_dir_names() {
        assert_eq!(
            project_dir_name(Path::new("/Users/noi/dev/my.repo_x")),
            "-Users-noi-dev-my-repo-x"
        );
        assert_eq!(project_dir_name(Path::new("/a/日本")), "-a---");
        // A character outside the BMP is two UTF-16 code units.
        assert_eq!(
            project_dir_name(Path::new(
                "/private/tmp/claude-501/-Volumes-UGREEN-DOCK-Users-noi-dev-repo-serpiff/67fa0df2-0d77-461a-8976-3417ea4239a1/scratchpad/emoji-😀-日本/x"
            )),
            "-private-tmp-claude-501--Volumes-UGREEN-DOCK-Users-noi-dev-repo-serpiff-67fa0df2-0d77-461a-8976-3417ea4239a1-scratchpad-emoji-------x"
        );
        assert_eq!(
            transcript_dir(Path::new("/h"), Path::new("/w/x")),
            Path::new("/h/.claude/projects/-w-x")
        );
    }

    #[test]
    fn a_long_name_is_cut_and_hashed_as_claude_code_does() {
        // Measured with Claude Code 2.1.311 (277 characters).
        let cwd = format!(
            "/private/tmp/claude-501/-Volumes-UGREEN-DOCK-Users-noi-dev-repo-serpiff/67fa0df2-0d77-461a-8976-3417ea4239a1/scratchpad/long/{}/{}/{}",
            "a".repeat(50),
            "b".repeat(50),
            "c".repeat(50)
        );
        assert_eq!(cwd.len(), 277);
        let name = project_dir_name(Path::new(&cwd));
        assert_eq!(name.len(), 207);
        assert_eq!(
            name,
            format!(
                "-private-tmp-claude-501--Volumes-UGREEN-DOCK-Users-noi-dev-repo-serpiff-67fa0df2-0d77-461a-8976-3417ea4239a1-scratchpad-long-{}-{}-bhzo8d",
                "a".repeat(50),
                "b".repeat(24)
            )
        );
    }

    #[test]
    fn exactly_200_characters_are_not_cut_and_201_are() {
        let exact = format!("/{}", "a".repeat(199));
        assert_eq!(
            project_dir_name(Path::new(&exact)),
            format!("-{}", "a".repeat(199))
        );
        let over = format!("/{}", "a".repeat(200));
        let name = project_dir_name(Path::new(&over));
        assert_eq!(name[..201], format!("-{}-", "a".repeat(199)));
        assert_eq!(name[201..], name_hash(&over));
        // Counted in UTF-16 code units: 99 emoji after "/a" are 200 units,
        // one more emoji is over.
        let emoji = format!("/a{}", "😀".repeat(99));
        assert_eq!(
            project_dir_name(Path::new(&emoji)),
            format!("-a{}", "-".repeat(198))
        );
        let emoji = format!("{emoji}😀");
        let name = project_dir_name(Path::new(&emoji));
        assert_eq!(name.len(), 200 + 1 + name_hash(&emoji).len());
        assert_eq!(name[..201], format!("-a{}", "-".repeat(199)));
    }

    #[test]
    fn the_hash_is_javascripts_math_abs_to_string_36() {
        assert_eq!(name_hash(""), "0");
        assert_eq!(name_hash("a"), "2p"); // 97
        // 31 * 97 + 98 = 3105.
        assert_eq!(name_hash("ab"), "2e9");
        // Wraps at 32 bits and takes the absolute value: this one is
        // exactly i32::MIN, whose absolute value is 2^31.
        assert_eq!(name_hash("alxexlnb"), "zik0zk");
        // A negative hash (-1580979136), as node computes it.
        assert_eq!(name_hash("zzzzzzzzzz"), "q59vb4");
        // UTF-16 code units, not chars: 😀 is D83D DE00.
        assert_eq!(name_hash("😀"), "11zz7");
    }

    #[test]
    fn rfc3339_known_instants() {
        let at = |s| SystemTime::UNIX_EPOCH + Duration::from_secs(s);
        assert_eq!(rfc3339(at(0)), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(at(1_793_057_866)), "2026-10-26T23:37:46Z");
        assert_eq!(rfc3339(at(951_782_400)), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn first_prompt_skips_meta_tags_and_tool_results() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let mut meta = user_line(cwd, json!("caveat"));
        meta["isMeta"] = json!(true);
        let body = lines(&[
            json!({"type":"queue-operation"}),
            meta,
            user_line(cwd, json!("<command-name>/clear</command-name>")),
            user_line(cwd, json!("\n\n<pasted_content>x</pasted_content>")),
            user_line(
                cwd,
                json!([{"type":"tool_result","tool_use_id":"t","content":"x"}]),
            ),
            user_line(cwd, json!("  fix   the\nbug in <b>foo</b> ")),
        ]);
        write_transcript(home.path(), cwd, "s1", &body);
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].session_id, "s1");
        assert_eq!(list[0].first_prompt, "fix the bug in <b>foo</b>");
        assert!(!list[0].running);
        assert!(list[0].updated_at.ends_with('Z'));
    }

    #[test]
    fn a_skill_line_names_the_conversation() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let skill = "<command-message>issue-flow</command-message>\n<command-name>/issue-flow</command-name>\n<command-args>1171</command-args>";
        let mut body_line = user_line(
            cwd,
            json!([{"type":"text","text":"Base directory for this skill: /x\n\n# issue-flow"}]),
        );
        body_line["isMeta"] = json!(true);
        let body = lines(&[
            user_line(cwd, json!(skill)),
            body_line,
            json!({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"ok"}]}}),
        ]);
        write_transcript(home.path(), cwd, "s1", &body);
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt, "/issue-flow 1171");
        // The history does not show the skill's line.
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        assert!(
            events
                .iter()
                .all(|e| !matches!(e, ServerEvent::User { .. })),
            "{events:?}"
        );
        let (_, prompt) = read_history_and_prompt(home.path(), cwd, "s1", None);
        assert_eq!(prompt.as_deref(), Some("/issue-flow 1171"));
        assert_eq!(
            read_first_prompt(home.path(), cwd, "s1").as_deref(),
            Some("/issue-flow 1171")
        );
    }

    #[test]
    fn a_skill_line_as_one_text_block_names_the_conversation() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let skill = "<command-message>issue-flow</command-message>\n<command-name>/issue-flow</command-name>\n<command-args>1171</command-args>";
        write_transcript(
            home.path(),
            cwd,
            "s1",
            &lines(&[user_line(cwd, json!([{"type":"text","text":skill}]))]),
        );
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt, "/issue-flow 1171");
    }

    #[test]
    fn a_skill_line_of_other_blocks_does_not_name_the_conversation() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let skill = "<command-message>x</command-message>\n<command-name>/x</command-name>";
        let two = json!([{"type":"text","text":skill},{"type":"text","text":"more"}]);
        let image = json!([{"type":"image","text":skill}]);
        write_transcript(
            home.path(),
            cwd,
            "s1",
            &lines(&[user_line(cwd, two), user_line(cwd, image)]),
        );
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt, "");
    }

    #[test]
    fn a_skill_line_without_arguments_is_the_command_alone() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let skill = "<command-message>serpiff-release</command-message>\n<command-name>/serpiff-release</command-name>";
        write_transcript(
            home.path(),
            cwd,
            "s1",
            &lines(&[user_line(cwd, json!(skill))]),
        );
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt, "/serpiff-release");
    }

    #[test]
    fn built_in_commands_do_not_name_the_conversation() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let clear = "<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>";
        let model = "<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>sonnet</command-args>";
        let body = lines(&[
            user_line(cwd, json!(clear)),
            user_line(cwd, json!("<local-command-stdout></local-command-stdout>")),
            user_line(cwd, json!(model)),
            user_line(cwd, json!("hello there")),
        ]);
        write_transcript(home.path(), cwd, "s1", &body);
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt, "hello there");
    }

    #[test]
    fn a_skill_name_is_cut_to_80_chars() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let skill = format!(
            "<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args>{}</command-args>",
            "あ".repeat(200)
        );
        write_transcript(
            home.path(),
            cwd,
            "s1",
            &lines(&[user_line(cwd, json!(skill))]),
        );
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt.chars().count(), 80);
        assert!(list[0].first_prompt.starts_with("/x あ"));
    }

    #[test]
    fn first_prompt_is_cut_to_80_chars() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let long = "あ".repeat(200);
        write_transcript(
            home.path(),
            wt.path(),
            "s1",
            &lines(&[user_line(wt.path(), json!(long))]),
        );
        let list = list_sessions(home.path(), wt.path(), &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt.chars().count(), 80);
    }

    #[test]
    fn only_transcripts_of_the_worktree_are_listed_newest_first() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let other = TempDir::new().unwrap();
        let old = write_transcript(
            home.path(),
            wt.path(),
            "old",
            &lines(&[user_line(wt.path(), json!("old one"))]),
        );
        let new = write_transcript(
            home.path(),
            wt.path(),
            "new",
            &lines(&[user_line(wt.path(), json!("new one"))]),
        );
        set_age(&old, 1000);
        set_age(&new, 10);
        // In the same project directory but another cwd (a name collision),
        // an empty file, a file without a prompt, and a non-transcript.
        write_transcript(
            home.path(),
            wt.path(),
            "foreign",
            &lines(&[user_line(other.path(), json!("elsewhere"))]),
        );
        write_transcript(home.path(), wt.path(), "empty", "");
        // A conversation of this worktree without a typed prompt is listed
        // with an empty one; a compact summary is not a prompt.
        let mut summary = user_line(wt.path(), json!("This session is being continued"));
        summary["isCompactSummary"] = json!(true);
        write_transcript(home.path(), wt.path(), "noprompt", &lines(&[summary]));
        let dir = transcript_dir(home.path(), &canon(wt.path()));
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        let list = list_sessions(home.path(), wt.path(), &|_| false, &HashSet::new());
        let ids: Vec<_> = list.iter().map(|s| s.session_id.as_str()).collect();
        assert_eq!(ids.len(), 3, "{ids:?}");
        assert_eq!(ids[1..], ["new", "old"]);
        assert_eq!(ids[0], "noprompt");
        assert_eq!(list[0].first_prompt, "");
    }

    /// A worktree under a link made after the conversation began: the
    /// transcript is in the directory of the old real path.
    #[cfg(unix)]
    #[test]
    fn transcripts_are_found_under_the_path_before_a_link_was_made() {
        let base = TempDir::new().unwrap();
        let base_path = canon(base.path());
        let old = base_path.join("old");
        std::fs::create_dir_all(old.join("wt")).unwrap();
        let home = base_path.join("home");
        let old_real = canon(&old.join("wt"));
        let dir = transcript_dir(&home, &old_real);
        std::fs::create_dir_all(&dir).unwrap();
        let entry = |uuid: &str, parent: Value, text: &str| {
            json!({"type":"user","uuid":uuid,"parentUuid":parent,"cwd":old_real,
                "message":{"role":"user","content":text}})
        };
        std::fs::write(
            dir.join("s1.jsonl"),
            lines(&[entry("u1", Value::Null, "hello there")]),
        )
        .unwrap();
        // The directory moves and a link takes its place.
        std::fs::rename(&old, base_path.join("new")).unwrap();
        std::os::unix::fs::symlink(base_path.join("new"), &old).unwrap();
        let through_link = old.join("wt");
        assert_ne!(canon(&through_link), through_link);

        let list = list_sessions(&home, &through_link, &|_| false, &HashSet::new());
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(list[0].session_id, "s1");
        assert_eq!(list[0].first_prompt, "hello there");
        assert_eq!(
            read_first_prompt(&home, &through_link, "s1").as_deref(),
            Some("hello there")
        );
        let history = read_history(&home, &through_link, "s1", None).unwrap();
        assert_eq!(user_texts(&history).len(), 1);
        let found = find_user_message(&home, &through_link, "s1", "u1", None).unwrap();
        assert_eq!(found.text, "hello there");
        assert!(found.first);
        // A transcript of another cwd in the old directory is not this
        // worktree's.
        std::fs::write(
            dir.join("foreign.jsonl"),
            lines(&[user_line(&base_path.join("elsewhere"), json!("not mine"))]),
        )
        .unwrap();
        let list = list_sessions(&home, &through_link, &|_| false, &HashSet::new());
        let ids: Vec<_> = list.iter().map(|s| s.session_id.as_str()).collect();
        assert_eq!(ids, ["s1"]);
        assert_eq!(read_first_prompt(&home, &through_link, "foreign"), None);
        assert!(transcript_is_elsewhere(&home, &through_link, "foreign"));
        assert!(!transcript_is_elsewhere(&home, &through_link, "s1"));
    }

    /// A long worktree path whose real path differs from the path given: the
    /// project directory of the given path is found by its first 200
    /// characters, with a hash of its own.
    #[cfg(unix)]
    #[test]
    fn a_cut_name_of_the_given_path_is_searched_by_its_prefix() {
        let base = TempDir::new().unwrap();
        let base_path = canon(base.path());
        let home = base_path.join("home");
        let real_parent = base_path.join("real").join("x".repeat(200));
        let wt = real_parent.join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        let wt = canon(&wt);
        let link = base_path.join("l".repeat(200));
        std::os::unix::fs::symlink(&real_parent, &link).unwrap();
        let given = link.join("wt");
        assert_ne!(canon(&given), given);
        let name = project_dir_name(&given);
        assert!(name.len() > MAX_DIR_NAME);
        // The directory of the given path, with another hash.
        let other_hash = format!("{}-zzzzzz", &name[..MAX_DIR_NAME]);
        write_transcript_in(&home, &other_hash, &wt, "s1", "hello");
        assert_eq!(
            prompts(&home, &given),
            [("s1".to_string(), "hello".to_string())]
        );
        assert_eq!(
            read_first_prompt(&home, &given, "s1").as_deref(),
            Some("hello")
        );
    }

    /// The same session in the directory of the real path and in that of the
    /// given path: the newer file is used.
    #[cfg(unix)]
    #[test]
    fn the_newer_of_the_real_and_the_given_paths_directories_is_used() {
        let base = TempDir::new().unwrap();
        let base_path = canon(base.path());
        let home = base_path.join("home");
        let real = base_path.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = base_path.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let (real_name, link_name) = (project_dir_name(&real), project_dir_name(&link));
        assert_ne!(real_name, link_name);
        for (newer_in_real, first) in [(true, "from real"), (false, "from link")] {
            let _ = std::fs::remove_dir_all(&home);
            let in_real = write_transcript_in(&home, &real_name, &real, "s1", "from real");
            let in_link = write_transcript_in(&home, &link_name, &real, "s1", "from link");
            let (newer, older) = if newer_in_real {
                (&in_real, &in_link)
            } else {
                (&in_link, &in_real)
            };
            set_age(older, 1000);
            set_age(newer, 10);
            assert_eq!(
                prompts(&home, &link),
                [("s1".to_string(), first.to_string())]
            );
            assert_eq!(
                read_first_prompt(&home, &link, "s1").as_deref(),
                Some(first)
            );
        }
    }

    #[test]
    fn a_transcript_is_elsewhere_only_when_one_is_read_and_none_is_this_worktrees() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let other = TempDir::new().unwrap();
        // No file.
        assert!(!transcript_is_elsewhere(home.path(), wt.path(), "s1"));
        // A file without a `cwd`.
        write_transcript(home.path(), wt.path(), "s1", "not json\n");
        assert!(!transcript_is_elsewhere(home.path(), wt.path(), "s1"));
        // Another cwd.
        write_transcript(
            home.path(),
            wt.path(),
            "s2",
            &lines(&[user_line(other.path(), json!("x"))]),
        );
        assert!(transcript_is_elsewhere(home.path(), wt.path(), "s2"));
    }

    /// Another cwd in the real path's directory and this worktree in the
    /// given path's: not elsewhere.
    #[cfg(unix)]
    #[test]
    fn a_transcript_of_this_worktree_in_any_candidate_is_not_elsewhere() {
        let base = TempDir::new().unwrap();
        let base_path = canon(base.path());
        let home = base_path.join("home");
        let real = base_path.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = base_path.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let other = base_path.join("other");
        write_transcript_in(&home, &project_dir_name(&real), &other, "s3", "x");
        assert!(transcript_is_elsewhere(&home, &link, "s3"));
        write_transcript_in(&home, &project_dir_name(&link), &real, "s3", "x");
        assert!(!transcript_is_elsewhere(&home, &link, "s3"));
    }

    #[test]
    fn history_renders_a_user_message_as_a_chat_message() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let body = lines(&[user_line(
            cwd,
            json!(
                "**bold** <script>x</script>\nhttps://example.com mailto:a@b.com https://a.com\\evil.com"
            ),
        )]);
        write_transcript(home.path(), cwd, "s1", &body);
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        let ServerEvent::User { html, .. } = &events[0] else {
            panic!("not a user event");
        };
        assert!(html.contains("<strong>bold</strong>"), "{html}");
        assert!(
            html.contains("&lt;script&gt;") && !html.contains("<script>"),
            "{html}"
        );
        assert!(html.contains("<br>"), "{html}");
        assert!(html.contains("<a href=\"https://example.com\""), "{html}");
        assert!(!html.contains("href=\"mailto:"), "{html}");
        assert!(!html.contains("href=\"https://a.com\\"), "{html}");
    }

    #[test]
    fn history_events_take_the_time_of_their_lines() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let mut u1 = user_line(cwd, json!("one"));
        u1["timestamp"] = json!("2026-12-03T01:11:02.123Z");
        let mut a1 = json!({"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"ok"}]}});
        a1["timestamp"] = json!("2026-12-03T01:11:09.456Z");
        let mut u2 = user_line(cwd, json!("two"));
        u2["timestamp"] = json!("not a time");
        let a2 = json!({"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"ok"}]}});
        write_transcript(home.path(), cwd, "s1", &lines(&[u1, a1, u2, a2]));
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        let ats: Vec<Option<&str>> = events
            .iter()
            .map(|e| match e {
                ServerEvent::User { at, .. } | ServerEvent::Assistant { at, .. } => at.as_deref(),
                _ => panic!("{e:?}"),
            })
            .collect();
        assert_eq!(
            ats,
            [
                Some("2026-12-03T01:11:02.123Z"),
                Some("2026-12-03T01:11:09.456Z"),
                None,
                None
            ]
        );
    }

    #[test]
    fn prompts_written_as_text_blocks_count_but_tool_results_do_not() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let body = lines(&[
            user_line(
                cwd,
                json!([{"type":"tool_result","tool_use_id":"t","content":"x"}]),
            ),
            user_line(
                cwd,
                json!([{"type":"text","text":"from"},{"type":"text","text":"serpiff"}]),
            ),
            json!({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"ok"}]}}),
        ]);
        write_transcript(home.path(), cwd, "s1", &body);
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt, "from serpiff");
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        assert_eq!(
            events[0],
            ServerEvent::User {
                at: None,
                text: "from\nserpiff".into(),
                html: "<p>from<br>\nserpiff</p>\n".into(),
                uuid: None,
                attachments: vec![]
            }
        );
        assert_eq!(events.len(), 2);
    }

    #[test]
    fn attachments_in_a_prompt_are_read_without_contents() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let mut meta = user_line(
            cwd,
            json!([{"type":"text","text":"[Image: source: /tmp/images/1.png]"}]),
        );
        meta["isMeta"] = json!(true);
        let body = lines(&[
            user_line(
                cwd,
                json!([
                    {"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"AA"}},
                    {"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"AA"},"title":"s.pdf"},
                    {"type":"document","source":{"type":"text","media_type":"text/plain","data":"x"},"title":"n.txt"},
                    {"type":"text","text":"look"}
                ]),
            ),
            meta,
            // Attachments only.
            user_line(
                cwd,
                json!([{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"AA"},"title":"only.pdf"}]),
            ),
            // Tool results are not a prompt, nor is an unknown block.
            user_line(
                cwd,
                json!([{"type":"tool_result","tool_use_id":"t","content":"x"}]),
            ),
            user_line(
                cwd,
                json!([{"type":"image","source":{}},{"type":"tool_result","tool_use_id":"t","content":"x"}]),
            ),
        ]);
        write_transcript(home.path(), cwd, "s1", &body);
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        let info = |name: Option<&str>, kind| AttachmentInfo {
            name: name.map(str::to_string),
            kind,
            size: None,
            thumbnail: None,
        };
        assert_eq!(
            events,
            [
                ServerEvent::User {
                    at: None,
                    text: "look".into(),
                    html: "<p>look</p>\n".into(),
                    uuid: None,
                    attachments: vec![
                        info(None, AttachmentKind::Image),
                        info(Some("s.pdf"), AttachmentKind::Pdf),
                        info(Some("n.txt"), AttachmentKind::Text),
                    ],
                },
                ServerEvent::User {
                    at: None,
                    text: String::new(),
                    html: String::new(),
                    uuid: None,
                    attachments: vec![info(Some("only.pdf"), AttachmentKind::Pdf)],
                },
            ]
        );
        // The label of the session is still the first text.
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list[0].first_prompt, "look");
    }

    #[test]
    fn a_prompt_of_attachments_only_has_no_rewind_id() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let mut first = user_line(
            cwd,
            json!([
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":"AA"}},
                {"type":"text","text":"look"}
            ]),
        );
        first["uuid"] = json!("u1");
        let mut second = user_line(
            cwd,
            json!([{"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"AA"},"title":"only.pdf"}]),
        );
        second["uuid"] = json!("u2");
        second["parentUuid"] = json!("u1");
        write_transcript(home.path(), cwd, "s1", &lines(&[first, second]));
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        let uuids: Vec<_> = events
            .iter()
            .map(|e| match e {
                ServerEvent::User { uuid, .. } => uuid.clone(),
                _ => None,
            })
            .collect();
        assert_eq!(uuids, [Some("u1".to_string()), None]);
    }

    #[test]
    fn a_huge_line_is_skipped_in_the_head_and_a_blank_text_is_empty() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        // A prompt with a 30 MB PDF (as base64) first, then ordinary lines.
        let pdf = "A".repeat(30 * 1024 * 1024);
        let body = lines(&[
            user_line(
                cwd,
                json!([
                    {"type":"document","source":{"type":"base64","media_type":"application/pdf","data":pdf},"title":"big.pdf"},
                    {"type":"text","text":"  \n "}
                ]),
            ),
            user_line(cwd, json!("after the pdf")),
        ]);
        write_transcript(home.path(), cwd, "s1", &body);
        let list = list_sessions(home.path(), cwd, &|_| false, &HashSet::new());
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].first_prompt, "after the pdf");
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        assert_eq!(events.len(), 2);
        // The text of blanks only is empty (the line has an attachment).
        assert!(
            matches!(&events[0], ServerEvent::User { text, attachments, .. }
            if text.trim().is_empty() && attachments.len() == 1)
        );
    }

    #[test]
    fn head_lines_boundaries() {
        use std::io::Cursor;
        let read = |data: &str, max_line: usize, max_skipped: u64| -> Vec<Value> {
            HeadLines::with_limits(Cursor::new(data.as_bytes().to_vec()), max_line, max_skipped)
                .collect()
        };
        // `{"a":1}` is 7 bytes: exactly the limit is read, one less is not.
        assert_eq!(read("{\"a\":1}\n{\"a\":2}\n", 7, 1 << 20).len(), 2);
        assert_eq!(read("{\"a\":1}\n{\"a\":2}\n", 6, 1 << 20).len(), 0);
        // A last line without a newline, short or long.
        assert_eq!(read("{\"a\":1}\n{\"a\":2}", 7, 1 << 20).len(), 2);
        assert_eq!(
            read("{\"a\":1}\n{\"a\":\"xxxxxxxxxx\"}", 7, 1 << 20).len(),
            1
        );
        // A skipped line is read through and the next one is read.
        let v = read("{\"a\":\"xxxxxxxxxxxx\"}\n{\"b\":1}\n", 10, 1 << 20);
        assert_eq!(v, [json!({"b":1})]);
        // The skipped bytes have their own frame: over it, the reader stops.
        let long = format!("{{\"a\":\"{}\"}}\n", "x".repeat(100));
        let data = format!("{long}{long}{{\"b\":1}}\n");
        assert_eq!(read(&data, 10, 1000).len(), 1);
        assert_eq!(read(&data, 10, 150).len(), 0);
        // A skipped line counts as a line of HEAD_LINES.
        let mut data = String::new();
        for _ in 0..HEAD_LINES {
            data.push_str("{\"a\":\"xxxxxxxxxxxx\"}\n");
        }
        data.push_str("{\"b\":1}\n");
        assert!(read(&data, 10, u64::MAX).is_empty());
    }

    #[test]
    fn the_list_is_capped_at_50() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        for i in 0..60 {
            write_transcript(
                home.path(),
                wt.path(),
                &format!("s{i}"),
                &lines(&[user_line(wt.path(), json!(format!("p{i}")))]),
            );
        }
        assert_eq!(
            list_sessions(home.path(), wt.path(), &|_| false, &HashSet::new()).len(),
            50
        );
    }

    #[test]
    fn a_missing_directory_is_an_empty_list() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        assert!(list_sessions(home.path(), wt.path(), &|_| false, &HashSet::new()).is_empty());
    }

    /// An existing worktree whose project directory name is cut: `leaf`
    /// under a directory with a 200-character name (the names of different
    /// leaves share their first 200 characters).
    fn long_worktree(base: &Path, leaf: &str) -> PathBuf {
        let dir = base.join("x".repeat(200)).join(leaf);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = canon(&dir);
        assert!(project_dir_name(&dir).len() > MAX_DIR_NAME);
        dir
    }

    /// A transcript of `cwd` in the project directory called `dir_name`.
    fn write_transcript_in(
        home: &Path,
        dir_name: &str,
        cwd: &Path,
        id: &str,
        prompt: &str,
    ) -> PathBuf {
        let dir = projects_dir(home).join(dir_name);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{id}.jsonl"));
        std::fs::write(&path, lines(&[user_line(cwd, json!(prompt))])).unwrap();
        path
    }

    fn prompts(home: &Path, wt: &Path) -> Vec<(String, String)> {
        list_sessions(home, wt, &|_| false, &HashSet::new())
            .into_iter()
            .map(|s| (s.session_id, s.first_prompt))
            .collect()
    }

    #[test]
    fn a_session_in_a_cut_directory_is_listed_with_any_hash() {
        let home = TempDir::new().unwrap();
        let base = TempDir::new().unwrap();
        let wt = long_worktree(base.path(), "wt");
        let name = project_dir_name(&wt);
        write_transcript(
            home.path(),
            &wt,
            "own",
            &lines(&[user_line(&wt, json!("a"))]),
        );
        // Another hash after the same 200 characters and `-`.
        let other = format!("{}-other", &name[..200]);
        let path = write_transcript_in(home.path(), &other, &wt, "rehashed", "b");
        set_age(&path, 100);
        // Not a candidate: the prefix is not followed by `-`.
        write_transcript_in(home.path(), &format!("{}9", &name[..200]), &wt, "nope", "c");
        let ids: Vec<_> = prompts(home.path(), &wt);
        assert_eq!(
            ids,
            [("own".into(), "a".into()), ("rehashed".into(), "b".into())]
        );
    }

    #[test]
    fn another_cwd_with_the_same_200_characters_is_not_mixed_in() {
        let home = TempDir::new().unwrap();
        let base = TempDir::new().unwrap();
        let wt = long_worktree(base.path(), "wt-a");
        let neighbour = long_worktree(base.path(), "wt-b");
        assert_eq!(
            project_dir_name(&wt)[..201],
            project_dir_name(&neighbour)[..201]
        );
        write_transcript(
            home.path(),
            &wt,
            "mine",
            &lines(&[user_line(&wt, json!("a"))]),
        );
        write_transcript(
            home.path(),
            &neighbour,
            "theirs",
            &lines(&[user_line(&neighbour, json!("b"))]),
        );
        assert_eq!(prompts(home.path(), &wt), [("mine".into(), "a".into())]);
        assert_eq!(
            prompts(home.path(), &neighbour),
            [("theirs".into(), "b".into())]
        );
        assert!(read_history(home.path(), &wt, "theirs", None).is_none());
        assert!(read_history(home.path(), &wt, "mine", None).is_some());
    }

    #[test]
    fn the_newer_of_a_session_in_two_directories_is_used() {
        let home = TempDir::new().unwrap();
        let base = TempDir::new().unwrap();
        let wt = long_worktree(base.path(), "wt");
        let name = project_dir_name(&wt);
        let other = format!("{}-other", &name[..200]);
        let a = write_transcript_in(home.path(), &name, &wt, "s", "old text");
        let b = write_transcript_in(home.path(), &other, &wt, "s", "new text");
        set_age(&a, 500);
        set_age(&b, 5);
        assert_eq!(prompts(home.path(), &wt), [("s".into(), "new text".into())]);
        let events = read_history(home.path(), &wt, "s", None).unwrap();
        assert_eq!(
            events,
            [ServerEvent::User {
                at: None,
                text: "new text".into(),
                html: "<p>new text</p>\n".into(),
                uuid: None,
                attachments: vec![]
            }]
        );
        // And the other way round.
        set_age(&a, 5);
        set_age(&b, 500);
        assert_eq!(prompts(home.path(), &wt), [("s".into(), "old text".into())]);
        let events = read_history(home.path(), &wt, "s", None).unwrap();
        assert_eq!(
            events,
            [ServerEvent::User {
                at: None,
                text: "old text".into(),
                html: "<p>old text</p>\n".into(),
                uuid: None,
                attachments: vec![]
            }]
        );
    }

    #[test]
    fn a_neighbours_transcript_without_a_cwd_is_not_history() {
        let home = TempDir::new().unwrap();
        let base = TempDir::new().unwrap();
        let wt = long_worktree(base.path(), "wt");
        let other = format!("{}-other", &project_dir_name(&wt)[..200]);
        let dir = projects_dir(home.path()).join(other);
        std::fs::create_dir_all(&dir).unwrap();
        let body = lines(&[json!({"type":"user","message":{"role":"user","content":"x"}})]);
        std::fs::write(dir.join("s.jsonl"), body).unwrap();
        assert!(read_history(home.path(), &wt, "s", None).is_none());
        assert!(prompts(home.path(), &wt).is_empty());
    }

    #[test]
    fn a_newer_duplicate_of_another_cwd_does_not_hide_the_older_own_session() {
        let home = TempDir::new().unwrap();
        let base = TempDir::new().unwrap();
        let wt = long_worktree(base.path(), "wt-a");
        let neighbour = long_worktree(base.path(), "wt-b");
        let own = write_transcript_in(home.path(), &project_dir_name(&wt), &wt, "s", "mine");
        let theirs = write_transcript_in(
            home.path(),
            &format!("{}-other", &project_dir_name(&wt)[..200]),
            &neighbour,
            "s",
            "theirs",
        );
        set_age(&own, 500);
        set_age(&theirs, 5);
        assert_eq!(prompts(home.path(), &wt), [("s".into(), "mine".into())]);
        assert_eq!(
            read_history(home.path(), &wt, "s", None).unwrap(),
            [ServerEvent::User {
                at: None,
                text: "mine".into(),
                html: "<p>mine</p>\n".into(),
                uuid: None,
                attachments: vec![]
            }]
        );
    }

    #[test]
    fn history_is_read_from_a_directory_with_another_hash() {
        let home = TempDir::new().unwrap();
        let base = TempDir::new().unwrap();
        let wt = long_worktree(base.path(), "wt");
        let other = format!("{}-other", &project_dir_name(&wt)[..200]);
        write_transcript_in(home.path(), &other, &wt, "s", "hello");
        assert_eq!(
            read_history(home.path(), &wt, "s", None).unwrap(),
            [ServerEvent::User {
                at: None,
                text: "hello".into(),
                html: "<p>hello</p>\n".into(),
                uuid: None,
                attachments: vec![]
            }]
        );
        // The newer one in the same directory name but another cwd is skipped.
        let foreign = long_worktree(base.path(), "foreign");
        let newer = write_transcript_in(home.path(), &project_dir_name(&wt), &foreign, "s", "no");
        set_age(&newer, 1);
        assert_eq!(
            read_history(home.path(), &wt, "s", None).unwrap(),
            [ServerEvent::User {
                at: None,
                text: "hello".into(),
                html: "<p>hello</p>\n".into(),
                uuid: None,
                attachments: vec![]
            }]
        );
    }

    #[test]
    fn a_short_name_looks_only_at_its_own_directory() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let name = project_dir_name(&canon(wt.path()));
        write_transcript_in(home.path(), &format!("{name}-other"), wt.path(), "s", "x");
        assert!(prompts(home.path(), wt.path()).is_empty());
        assert!(read_history(home.path(), wt.path(), "s", None).is_none());
        // A transcript of another cwd in its directory is not read either.
        let other = TempDir::new().unwrap();
        write_transcript_in(home.path(), &name, other.path(), "t", "x");
        assert!(read_history(home.path(), wt.path(), "t", None).is_none());
    }

    fn write_registry(home: &Path, pid: u32, session_id: &str) {
        let dir = home.join(".claude").join("sessions");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{pid}.json")),
            json!({"pid":pid,"sessionId":session_id,"cwd":"/x","status":"idle"}).to_string(),
        )
        .unwrap();
    }

    #[test]
    fn running_needs_a_live_pid_that_is_not_ours() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        for id in ["live", "dead", "ours"] {
            write_transcript(
                home.path(),
                wt.path(),
                id,
                &lines(&[user_line(wt.path(), json!(id))]),
            );
        }
        write_registry(home.path(), 101, "live");
        write_registry(home.path(), 102, "dead");
        write_registry(home.path(), 103, "ours");
        std::fs::write(home.path().join(".claude/sessions/junk.json"), "{").unwrap();
        let alive = |pid: u32| pid != 102;
        let own: HashSet<u32> = [103].into();
        let list = list_sessions(home.path(), wt.path(), &alive, &own);
        let running: Vec<_> = list
            .iter()
            .filter(|s| s.running)
            .map(|s| s.session_id.as_str())
            .collect();
        assert_eq!(running, ["live"]);
        assert_eq!(
            running_session_ids(home.path(), &alive, &own),
            HashSet::from(["live".to_string()])
        );
    }

    #[test]
    fn history_keeps_typed_prompts_and_assistant_text_and_tools() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let mut meta = user_line(cwd, json!("meta"));
        meta["isMeta"] = json!(true);
        let mut side = user_line(cwd, json!("sub-agent prompt"));
        side["isSidechain"] = json!(true);
        let mut body = lines(&[
            json!({"type":"mode"}),
            meta,
            user_line(cwd, json!("<command-name>/x</command-name>")),
            user_line(cwd, json!("hello")),
            json!({"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"hi **there**"}]}}),
            json!({"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/a"}}]}}),
            json!({"type":"assistant","message":{"id":"m1","content":[{"type":"thinking","thinking":"x"}]}}),
            user_line(
                cwd,
                json!([{"type":"tool_result","tool_use_id":"t1","content":"x"}]),
            ),
            side,
        ]);
        body.push_str("this line is not json\n");
        write_transcript(home.path(), cwd, "s1", &body);
        let events = read_history(home.path(), cwd, "s1", None).unwrap();
        assert_eq!(events.len(), 3, "{events:?}");
        assert_eq!(
            events[0],
            ServerEvent::User {
                at: None,
                text: "hello".into(),
                html: "<p>hello</p>\n".into(),
                uuid: None,
                attachments: vec![]
            }
        );
        assert!(
            matches!(&events[1], ServerEvent::Assistant { message_id, .. } if message_id == "m1")
        );
        assert!(matches!(&events[2], ServerEvent::Assistant { content, .. }
            if matches!(content[0], super::super::AssistantBlock::ToolUse { .. })));
    }

    #[test]
    fn history_shows_api_errors_and_keeps_the_chain() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let mut err = entry(cwd, "assistant", "e1", Some("u1"), "Not logged in");
        err["isApiErrorMessage"] = json!(true);
        err["error"] = json!("authentication_failed");
        let body = lines(&[
            entry(cwd, "user", "u1", None, "hello"),
            err,
            entry(cwd, "user", "u2", Some("e1"), "again"),
            entry(cwd, "assistant", "a2", Some("u2"), "ok"),
        ]);
        write_transcript(home.path(), cwd, "s", &body);
        let events = read_history(home.path(), cwd, "s", None).unwrap();
        assert_eq!(events.len(), 4, "{events:?}");
        assert_eq!(
            events[1],
            ServerEvent::ApiError {
                error: "authentication_failed".into(),
                message: "Not logged in".into()
            }
        );
        assert_eq!(
            user_texts(&events),
            [
                ("hello".to_string(), Some("u1".to_string())),
                ("again".to_string(), Some("u2".to_string()))
            ]
        );
        let m = find_user_message(home.path(), cwd, "s", "u2", None).unwrap();
        assert_eq!(m.parent_uuid.as_deref(), Some("e1"));
    }

    #[test]
    fn an_unreadable_transcript_is_unavailable() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        assert!(read_history(home.path(), wt.path(), "missing", None).is_none());
        write_transcript(home.path(), wt.path(), "bad", "garbage\nmore garbage\n");
        assert!(read_history(home.path(), wt.path(), "bad", None).is_none());
        // Readable lines that hold nothing to show are an empty history.
        let quiet = lines(&[json!({"type":"mode","cwd":wt.path()})]);
        write_transcript(home.path(), wt.path(), "quiet", &quiet);
        // No `cwd` to check: not this worktree's, as in the list.
        write_transcript(home.path(), wt.path(), "nocwd", "{\"type\":\"mode\"}\n");
        assert!(read_history(home.path(), wt.path(), "nocwd", None).is_none());
        assert_eq!(
            read_history(home.path(), wt.path(), "quiet", None),
            Some(vec![])
        );
        // Not an id: never turned into a path.
        assert!(read_history(home.path(), wt.path(), "../bad", None).is_none());
    }

    #[test]
    fn history_keeps_the_latest_events() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let values: Vec<Value> = (0..MAX_HISTORY_EVENTS + 10)
            .map(|i| user_line(wt.path(), json!(format!("m{i}"))))
            .collect();
        write_transcript(home.path(), wt.path(), "s1", &lines(&values));
        let events = read_history(home.path(), wt.path(), "s1", None).unwrap();
        assert_eq!(events.len(), MAX_HISTORY_EVENTS);
        assert_eq!(
            events[0],
            ServerEvent::User {
                at: None,
                text: "m10".into(),
                html: "<p>m10</p>\n".into(),
                uuid: None,
                attachments: vec![],
            }
        );
    }

    /// A transcript entry of a chain.
    fn entry(cwd: &Path, kind: &str, uuid: &str, parent: Option<&str>, text: &str) -> Value {
        let message = if kind == "user" {
            json!({"role":"user","content":text})
        } else {
            json!({"id":format!("m-{uuid}"),"content":[{"type":"text","text":text}]})
        };
        json!({"type":kind,"uuid":uuid,"parentUuid":parent,"cwd":cwd,"message":message})
    }

    fn user_texts(events: &[ServerEvent]) -> Vec<(String, Option<String>)> {
        events
            .iter()
            .filter_map(|e| match e {
                ServerEvent::User { text, uuid, .. } => Some((text.clone(), uuid.clone())),
                _ => None,
            })
            .collect()
    }

    /// u1 - a1 - u2 - a2 (the branch that was rewound away), and u1 - a1 -
    /// u3 - a3 written after it: the file's last entry is on the new branch.
    fn branched(home: &Path, cwd: &Path) {
        let body = lines(&[
            json!({"type":"attachment","uuid":"att","parentUuid":null,"cwd":cwd}),
            entry(cwd, "user", "u1", Some("att"), "first"),
            entry(cwd, "assistant", "a1", Some("u1"), "answer 1"),
            entry(cwd, "user", "u2", Some("a1"), "dropped"),
            entry(cwd, "assistant", "a2", Some("u2"), "answer dropped"),
            json!({"type":"file-history-snapshot","messageId":"x"}),
            entry(cwd, "user", "u3", Some("a1"), "second"),
            entry(cwd, "assistant", "a3", Some("u3"), "answer 3"),
        ]);
        write_transcript(home, cwd, "s", &body);
    }

    /// A parent transcript `s` of `cwd` and, beside it, sub-agent `ag1`
    /// (started by `Agent` call `tu1`) with its `.meta.json`.
    fn with_sub_agent(home: &Path, cwd: &Path) {
        let parent = write_transcript(
            home,
            cwd,
            "s",
            &lines(&[
                json!({"type":"user","uuid":"p1","cwd":cwd,"message":{"role":"user","content":"go"}}),
            ]),
        );
        let dir = parent.parent().unwrap().join("s").join("subagents");
        std::fs::create_dir_all(&dir).unwrap();
        let line = |t: &str, uuid: &str, parent: Value, message: Value| json!({"type":t,"uuid":uuid,"parentUuid":parent,"isSidechain":true,"agentId":"ag1","message":message});
        let body = lines(&[
            line(
                "user",
                "c1",
                Value::Null,
                json!({"role":"user","content":"read a"}),
            ),
            // A reminder Claude Code wrote for itself is not an instruction.
            json!({"type":"user","uuid":"c1m","parentUuid":"c1","isSidechain":true,"isMeta":true,
                "message":{"role":"user","content":"<system-reminder>x</system-reminder>"}}),
            json!({"type":"attachment","uuid":"c1h","parentUuid":"c1m","isSidechain":true,"attachment":{"type":"hook_success"}}),
            line(
                "assistant",
                "c2",
                json!("c1h"),
                json!({"id":"m1","content":[
                {"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a"}}]}),
            ),
            line(
                "user",
                "c3",
                json!("c2"),
                json!({"role":"user","content":[
                {"type":"tool_result","tool_use_id":"t1","content":"x".repeat(3000)}]}),
            ),
            line(
                "assistant",
                "c4",
                json!("c3"),
                json!({"id":"m2","content":[
                {"type":"tool_use","id":"h1","name":"SubagentHandback","input":{"message":"report"}}]}),
            ),
            line(
                "user",
                "c5",
                json!("c4"),
                json!({"role":"user","content":[
                {"type":"tool_result","tool_use_id":"h1","content":"{\"success\":true}"}]}),
            ),
            // A branch that is not on the chain from the last entry.
            line(
                "assistant",
                "x1",
                json!("c1h"),
                json!({"id":"mx","content":[{"type":"text","text":"dropped"}]}),
            ),
            line(
                "user",
                "c6",
                json!("c5"),
                json!({"role":"user","content":[{"type":"text","text":"later"}]}),
            ),
        ]);
        std::fs::write(dir.join("agent-ag1.jsonl"), body).unwrap();
        std::fs::write(
            dir.join("agent-ag1.meta.json"),
            json!({"agentType":"general-purpose","description":"read a","toolUseId":"tu1","finished":true}).to_string(),
        )
        .unwrap();
    }

    #[test]
    fn agent_history_reads_the_chain_with_results_and_uuids() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        with_sub_agent(home.path(), wt.path());
        for (agent, tool) in [(Some("ag1"), None), (None, Some("tu1"))] {
            let h = read_agent_history(home.path(), wt.path(), "s", agent, tool).unwrap();
            assert_eq!(h.agent_id, "ag1");
            assert_eq!(h.tool_use_id.as_deref(), Some("tu1"));
            assert_eq!(h.description.as_deref(), Some("read a"));
            assert_eq!(h.subagent_type.as_deref(), Some("general-purpose"));
            let json = serde_json::to_value(&h.events).unwrap();
            let kinds: Vec<_> = json
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["type"].as_str().unwrap())
                .collect();
            // The instruction, the call, its result, the report as text (its
            // result is not shown), the later instruction.
            assert_eq!(
                kinds,
                [
                    "agent_prompt",
                    "assistant",
                    "tool_result",
                    "assistant",
                    "agent_prompt"
                ]
            );
            let uuids: Vec<_> = json
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["uuid"].as_str().unwrap())
                .collect();
            assert_eq!(uuids, ["c1", "c2", "c3", "c4", "c6"]);
            assert_eq!(json[2]["content"].as_str().unwrap().len(), 2048);
            assert_eq!(json[2]["truncated"], true);
            assert_eq!(json[3]["content"][0]["type"], "text");
            assert!(
                json.as_array()
                    .unwrap()
                    .iter()
                    .all(|e| e["agent_id"] == "ag1")
            );
        }
    }

    #[test]
    fn agent_history_is_unavailable_without_a_transcript_and_refuses_paths() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        with_sub_agent(home.path(), wt.path());
        let read = |s: &str, a: Option<&str>, t: Option<&str>| {
            read_agent_history(home.path(), wt.path(), s, a, t)
        };
        assert!(read("s", Some("nope"), None).is_none());
        assert!(read("s", None, Some("other")).is_none());
        assert!(read("s", None, None).is_none());
        assert!(read("other-session", Some("ag1"), None).is_none());
        // The id is a file name: nothing that leaves the directory.
        for id in ["../ag1", "..", "a/b", "ag1/../ag1", "a\\b", "-x", ""] {
            assert!(read("s", Some(id), None).is_none(), "{id}");
        }
        // Another worktree's session is not read.
        let other = TempDir::new().unwrap();
        assert!(read_agent_history(home.path(), other.path(), "s", Some("ag1"), None).is_none());
    }

    #[test]
    fn a_long_agent_history_keeps_the_instruction() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        with_sub_agent(home.path(), wt.path());
        let dir = transcript_dir(home.path(), &canon(wt.path()))
            .join("s")
            .join("subagents");
        let mut body = vec![
            json!({"type":"user","uuid":"k0","parentUuid":null,"isSidechain":true,"message":{"role":"user","content":"the task"}}),
        ];
        for n in 1..=MAX_HISTORY_EVENTS + 20 {
            body.push(json!({"type":"assistant","uuid":format!("k{n}"),"parentUuid":format!("k{}", n - 1),"isSidechain":true,
                "message":{"id":"m","content":[{"type":"text","text":format!("t{n}")}]}}));
        }
        std::fs::write(dir.join("agent-long.jsonl"), lines(&body)).unwrap();
        let h = read_agent_history(home.path(), wt.path(), "s", Some("long"), None).unwrap();
        assert_eq!(h.events.len(), MAX_HISTORY_EVENTS);
        assert!(
            matches!(&h.events[0], ServerEvent::AgentPrompt { text, .. } if text == "the task")
        );
        assert!(
            matches!(h.events.last(), Some(ServerEvent::Assistant { uuid: Some(u), .. }) if u == &format!("k{}", MAX_HISTORY_EVENTS + 20))
        );
        assert!(h.tool_use_id.is_none() && h.description.is_none());
    }

    #[test]
    fn history_follows_the_chain_from_the_last_entry() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        branched(home.path(), wt.path());
        let events = read_history(home.path(), wt.path(), "s", None).unwrap();
        assert_eq!(
            user_texts(&events),
            [
                ("first".to_string(), Some("u1".to_string())),
                ("second".to_string(), Some("u3".to_string()))
            ]
        );
        assert_eq!(events.len(), 4);
    }

    #[test]
    fn history_from_a_rewind_target_follows_the_chain_from_there() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        branched(home.path(), wt.path());
        // Back on the dropped branch, up to its first answer only.
        let events = read_history(home.path(), wt.path(), "s", Some("a1")).unwrap();
        assert_eq!(
            user_texts(&events),
            [("first".to_string(), Some("u1".to_string()))]
        );
        assert_eq!(events.len(), 2);
        let events = read_history(home.path(), wt.path(), "s", Some("a2")).unwrap();
        assert_eq!(user_texts(&events)[1].0, "dropped");
        // An entry that is not there: nothing.
        assert_eq!(
            read_history(home.path(), wt.path(), "s", Some("nope")),
            Some(vec![])
        );
    }

    #[test]
    fn sidechains_are_left_out_of_the_chain_and_a_missing_parent_ends_it() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let mut side = entry(cwd, "assistant", "s1", Some("u2"), "sub-agent");
        side["isSidechain"] = json!(true);
        let body = lines(&[
            entry(cwd, "user", "u0", Some("gone"), "lost"),
            entry(cwd, "user", "u1", Some("a0"), "cut here"),
            entry(cwd, "assistant", "a1", Some("u1"), "answer"),
            entry(cwd, "user", "u2", Some("a1"), "asked"),
            side,
            entry(cwd, "assistant", "a2", Some("s1"), "after the sidechain"),
        ]);
        write_transcript(home.path(), cwd, "s", &body);
        let events = read_history(home.path(), cwd, "s", None).unwrap();
        // `a0` is not in the file: the chain starts at `u1`; `u0` is another
        // branch with a lost parent. The sidechain entry is not shown.
        assert_eq!(
            user_texts(&events)
                .iter()
                .map(|(t, _)| t.as_str())
                .collect::<Vec<_>>(),
            ["cut here", "asked"]
        );
        assert_eq!(events.len(), 4);
    }

    #[test]
    fn a_loop_of_parents_ends_the_walk() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let body = lines(&[
            entry(wt.path(), "user", "u1", Some("a1"), "x"),
            entry(wt.path(), "assistant", "a1", Some("u1"), "y"),
        ]);
        write_transcript(home.path(), wt.path(), "s", &body);
        assert_eq!(
            read_history(home.path(), wt.path(), "s", None)
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn a_user_message_is_found_with_its_parent_and_whether_it_is_the_first() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        branched(home.path(), wt.path());
        let found =
            |uuid: &str, at: Option<&str>| find_user_message(home.path(), wt.path(), "s", uuid, at);
        assert_eq!(
            found("u3", None),
            Some(UserMessage {
                text: "second".into(),
                parent_uuid: Some("a1".into()),
                first: false
            })
        );
        // The first message's parent is the attachment, and nothing typed
        // comes before it.
        assert_eq!(
            found("u1", None),
            Some(UserMessage {
                text: "first".into(),
                parent_uuid: Some("att".into()),
                first: true
            })
        );
        // Not on the current branch, a non-user entry, an unknown id.
        assert_eq!(found("u2", None), None);
        assert_eq!(found("a1", None), None);
        assert_eq!(found("zzz", None), None);
        // From the rewind target of the dropped branch.
        assert_eq!(found("u2", Some("a2")).unwrap().text, "dropped");
        assert_eq!(found("u3", Some("a2")), None);
        // A transcript without uuids has nothing to rewind to.
        write_transcript(
            home.path(),
            wt.path(),
            "old",
            &lines(&[user_line(wt.path(), json!("hi"))]),
        );
        assert_eq!(
            find_user_message(home.path(), wt.path(), "old", "u", None),
            None
        );
        assert_eq!(
            user_texts(&read_history(home.path(), wt.path(), "old", None).unwrap()),
            [("hi".to_string(), None)]
        );
    }

    #[test]
    fn a_compacted_conversation_is_followed_through_the_boundary() {
        let home = TempDir::new().unwrap();
        let wt = TempDir::new().unwrap();
        let cwd = wt.path();
        let boundary = json!({"type":"system","subtype":"compact_boundary","uuid":"cb","parentUuid":null,"logicalParentUuid":"a1","cwd":cwd});
        let tool_result = json!({"type":"user","uuid":"tr","parentUuid":"a2","cwd":cwd,
            "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"x"}]}});
        let body = lines(&[
            entry(cwd, "user", "u1", None, "before"),
            entry(cwd, "assistant", "a1", Some("u1"), "answer"),
            boundary,
            entry(cwd, "user", "u2", Some("cb"), "after the compact"),
            entry(cwd, "assistant", "a2", Some("u2"), "answer 2"),
            tool_result,
            entry(cwd, "user", "u3", Some("tr"), "later"),
        ]);
        write_transcript(home.path(), cwd, "s", &body);
        let events = read_history(home.path(), cwd, "s", None).unwrap();
        assert_eq!(
            user_texts(&events)
                .iter()
                .map(|(t, _)| t.as_str())
                .collect::<Vec<_>>(),
            ["before", "after the compact", "later"]
        );
        // The first message after the compact is not the first message, and a
        // tool result before a message is not something typed.
        let found = |uuid: &str| find_user_message(home.path(), cwd, "s", uuid, None).unwrap();
        assert!(!found("u2").first);
        assert_eq!(found("u2").parent_uuid.as_deref(), Some("cb"));
        assert!(!found("u3").first);
        assert!(found("u1").first);
    }

    #[test]
    fn only_typed_text_can_be_rewound_to() {
        assert!(rewindable_text("fix it"));
        assert!(!rewindable_text("  "));
        assert!(!rewindable_text("/compact"));
        assert!(!rewindable_text("<command-name>x</command-name>"));
    }
}
