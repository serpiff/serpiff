//! The in-memory side of the diff's call marks (docs/design.md §72): per
//! session, for ONE (head sha, merge-base sha), what each file's background
//! resolution has reached. Nothing is written to the database; a restart of the app starts
//! over, and a moved head (or a deleted session) drops it all.
//!
//! What is kept per file is only what costs something to find: where each
//! call is and which declaration (`path`, `key`) it calls (for a call through
//! an interface, also which implementations' states it sums up). `status`,
//! `viewed` and `changed_since_viewed` are never kept; the route joins them
//! in from the current diff on every request, so a Viewed toggle shows at
//! once without resolving again.
//!
//! It also holds the queue of the files waiting for a language server (§72
//! "ファイル単位の順番待ち"): per session and language, [`FILES_AT_ONCE`] files
//! are resolved at a time and the others wait. Dropping the cache drops the
//! queue, which wakes the waiting jobs to stop.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serpiff_core::lsp::LspLanguage;
use serpiff_core::session::DeclStatuses;
use serpiff_core::store::SessionId;
use tokio::sync::oneshot;

/// One call whose callee is a single declaration in the repository (in the
/// diff, or `outside` it), or an interface member (a declaration inside a
/// type) whose implementations in the diff are what the mark sums up
/// (docs/design.md §72 "interface 越しの呼び出しの実装の印").
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedMark {
    /// The call's identifier: 1-based line of the head side, and a
    /// `[start, end)` range of Unicode scalar values within the line.
    pub line: u32,
    pub start: usize,
    pub end: usize,
    /// The callee's file (worktree-relative), declaration key and name.
    pub path: String,
    pub key: String,
    pub name: String,
    /// `Some` for a call through an interface: the `(path, key)` of every
    /// declaration whose state the mark sums up: only the implementations that
    /// are in the diff, never the callee. An empty set is the `unchanged` mark (not the
    /// plain mark). `None` is a plain mark, whose state is the callee's alone. Only where the declarations are is kept;
    /// their statuses and Viewed are joined in on every request.
    pub implementations: Option<Arc<Vec<(String, String)>>>,
    /// The callee is in the repository but outside the diff (docs/design.md
    /// §72 "変わっていない呼び先の二重丸"). For a plain mark no status is read
    /// for it (the `outside` mark); for a call through an interface the
    /// interface's own declaration is outside the diff, while its set still
    /// decides the kind (`target_outside` in the API, #1477).
    pub outside: bool,
}

/// Why a file's marks cannot be had (the `reason` of an `unavailable`
/// answer, docs/design.md §72 "ファイルヘッダの出せない印").
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableReason {
    /// The language server is disabled.
    Disabled,
    /// The repository needs trust and is not trusted.
    Untrusted,
    /// The language server failed (Java: it runs with a failed build import).
    Failed,
    /// No place for a server without evicting another session's.
    NoRoom,
    /// No worktree is assigned.
    NoWorktree,
    /// The worktree's file is not the head's, the head has no blob for the
    /// path, or the path is not relative.
    WorktreeDiffers,
    /// Given up three times in a row.
    GaveUp,
    /// The language server does not serve the file.
    NotServed,
    /// No rule for calls in this language.
    NoLanguage,
}

/// What one file's resolution has reached.
#[derive(Debug, Clone)]
pub enum FileMarks {
    /// A background task is working on it.
    Pending,
    /// Resolved (possibly to nothing).
    Ready(Arc<Vec<ResolvedMark>>),
    /// Never going to be, for this head (a language with no rule for calls,
    /// a worktree that differs from the head, work given up on repeatedly).
    Unavailable(UnavailableReason),
}

/// What [`CallMarkCache::begin`] found.
#[derive(Debug)]
pub enum Lookup {
    Ready(Arc<Vec<ResolvedMark>>),
    Pending,
    Unavailable(UnavailableReason),
    /// Nothing was there: a `Pending` entry has been put in, and the caller
    /// must start the work (and end it with [`CallMarkCache::finish`],
    /// [`CallMarkCache::give_up`] or [`CallMarkCache::forget`]; a
    /// [`PendingGuard`] does the last).
    Started(Epoch),
}

/// What a cache is made for: the head and the merge-base (`set_session_base`
/// moves the base alone). The declarations' statuses depend on both.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarksKey {
    pub head_sha: String,
    pub merge_base_sha: String,
}

/// Which incarnation of a session's cache a task was started for: a task
/// that finishes after the cache was dropped (a moved head, a deleted
/// session) must not write into the new one, and should stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Epoch(u64);

/// After this many gives-up in a row for one file, it is `Unavailable` for
/// the rest of the head.
pub const GIVE_UPS_BEFORE_UNAVAILABLE: u32 = 3;

/// How many files of one language server (session and language) are resolved
/// at a time.
pub const FILES_AT_ONCE: usize = 2;

/// A waiting file whose marks have not been asked for this long goes behind
/// the others: the web asks again every 1.5s for the files near the screen.
pub const ASKED_STALE_AFTER: Duration = Duration::from_secs(5);

/// How far a `pending` file is (the `progress` of the answer).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum CallProgress {
    /// The language server or the worktree is not ready.
    Preparing,
    /// In the queue; `position` is 1-based among the waiting files.
    Waiting { position: usize },
    /// Being resolved: `done` of `total` calls answered.
    Running { done: usize, total: usize },
}

/// The files of one language server's queue, in order (`lsp/status`'s
/// `call_marks`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct QueueStatus {
    pub running: Vec<RunningFile>,
    pub waiting: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct RunningFile {
    pub path: String,
    pub done: usize,
    pub total: usize,
}

/// When a `Pending` file was asked for.
#[derive(Debug, Clone, Copy)]
struct Asked {
    /// The order of the request that started it.
    order: u64,
    /// The latest request that found it pending.
    last: Instant,
}

struct Running {
    ticket: u64,
    file: RunningFile,
}

struct Waiting {
    ticket: u64,
    path: String,
    total: usize,
    turn: oneshot::Sender<()>,
}

#[derive(Default)]
struct FileQueue {
    running: Vec<Running>,
    waiting: Vec<Waiting>,
}

/// The queue's order at `now`: the files asked for lately before the others,
/// each group in the order the files were first asked for.
fn rank(asked: &HashMap<String, Asked>, path: &str, now: Instant) -> (bool, u64) {
    match asked.get(path) {
        Some(asked) => (
            now.saturating_duration_since(asked.last) >= ASKED_STALE_AFTER,
            asked.order,
        ),
        None => (true, u64::MAX),
    }
}

impl FileQueue {
    /// Gives the free places to the first waiting files at `now`. A file that
    /// runs is never stopped.
    fn fill(&mut self, asked: &HashMap<String, Asked>, now: Instant) {
        while self.running.len() < FILES_AT_ONCE {
            let Some(next) =
                (0..self.waiting.len()).min_by_key(|&i| rank(asked, &self.waiting[i].path, now))
            else {
                return;
            };
            let next = self.waiting.remove(next);
            self.running.push(Running {
                ticket: next.ticket,
                file: RunningFile {
                    path: next.path,
                    done: 0,
                    total: next.total,
                },
            });
            // A receiver that is gone belongs to a `Place` that is being
            // dropped, which takes this entry out again.
            let _ = next.turn.send(());
        }
    }

    fn ordered_waiting(&self, asked: &HashMap<String, Asked>, now: Instant) -> Vec<&str> {
        let mut paths: Vec<&str> = self.waiting.iter().map(|w| w.path.as_str()).collect();
        paths.sort_by_key(|path| rank(asked, path, now));
        paths
    }
}

struct SessionMarks {
    epoch: Epoch,
    key: MarksKey,
    /// The paths in the diff at this key (made on first need).
    paths: Option<Arc<HashSet<String>>>,
    files: HashMap<String, FileMarks>,
    /// Gives-up in a row, per file.
    give_ups: HashMap<String, u32>,
    /// The statuses of the declarations of the files the marks point at.
    statuses: HashMap<String, Arc<DeclStatuses>>,
    /// The requests for the `Pending` files.
    asked: HashMap<String, Asked>,
    queues: HashMap<LspLanguage, FileQueue>,
}

#[derive(Default)]
pub struct CallMarkCache {
    sessions: Mutex<HashMap<SessionId, SessionMarks>>,
    next_epoch: AtomicU64,
    /// Numbers the requests that start a file and the places in the queues.
    next_number: AtomicU64,
}

impl CallMarkCache {
    /// The session's entry for `key` (a cache made for another key is thrown
    /// away whole and made again).
    fn entry<'a>(
        &self,
        sessions: &'a mut HashMap<SessionId, SessionMarks>,
        session: SessionId,
        key: &MarksKey,
    ) -> &'a mut SessionMarks {
        if sessions.get(&session).is_none_or(|entry| entry.key != *key) {
            let epoch = Epoch(self.next_epoch.fetch_add(1, Ordering::Relaxed));
            sessions.insert(
                session,
                SessionMarks {
                    epoch,
                    key: key.clone(),
                    paths: None,
                    files: HashMap::new(),
                    give_ups: HashMap::new(),
                    statuses: HashMap::new(),
                    asked: HashMap::new(),
                    queues: HashMap::new(),
                },
            );
        }
        sessions.get_mut(&session).unwrap()
    }

    /// The paths in the diff at `key`, once [`CallMarkCache::set_paths`] has
    /// stored them. `None` for a cache of another key too (nothing is made
    /// or dropped here: only [`CallMarkCache::begin`] and
    /// [`CallMarkCache::open`] make a cache).
    pub fn paths(&self, session: SessionId, key: &MarksKey) -> Option<Arc<HashSet<String>>> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(&session).filter(|entry| entry.key == *key)?;
        entry.paths.clone()
    }

    /// Makes (or keeps) the session's cache for `key`; one made for another
    /// key is thrown away, older or newer alike (a request that still holds
    /// an old key can throw away a newer cache; the web's next request makes
    /// it again, so nothing wrong is shown). The way in of a request.
    pub fn open(&self, session: SessionId, key: &MarksKey) {
        let mut sessions = self.sessions.lock().unwrap();
        self.entry(&mut sessions, session, key);
    }

    /// Stores the paths, only into the cache of this very `key` (a request
    /// that read an older key must not throw away a newer cache).
    pub fn set_paths(&self, session: SessionId, key: &MarksKey, paths: Arc<HashSet<String>>) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(entry) = sessions.get_mut(&session).filter(|entry| entry.key == *key) {
            entry.paths = Some(paths);
        }
    }

    /// What the cache holds for `path` at `key` without starting anything:
    /// `Ready` and `Unavailable` only (`None` for everything else).
    pub fn peek(&self, session: SessionId, key: &MarksKey, path: &str) -> Option<Lookup> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(&session).filter(|entry| entry.key == *key)?;
        match entry.files.get(path)? {
            FileMarks::Ready(marks) => Some(Lookup::Ready(Arc::clone(marks))),
            FileMarks::Unavailable(reason) => Some(Lookup::Unavailable(*reason)),
            FileMarks::Pending => None,
        }
    }

    /// Looks `path` up for `session` at `key`. A miss puts in `Pending`. Like
    /// [`CallMarkCache::open`], a cache made for another key is thrown away
    /// whichever way the keys differ.
    pub fn begin(&self, session: SessionId, key: &MarksKey, path: &str) -> Lookup {
        self.begin_at(session, key, path, Instant::now())
    }

    /// [`CallMarkCache::begin`] for a request made at `now`, which the queue's
    /// order goes by.
    fn begin_at(&self, session: SessionId, key: &MarksKey, path: &str, now: Instant) -> Lookup {
        let mut sessions = self.sessions.lock().unwrap();
        let entry = self.entry(&mut sessions, session, key);
        match entry.files.get(path) {
            Some(FileMarks::Ready(marks)) => Lookup::Ready(Arc::clone(marks)),
            Some(FileMarks::Pending) => {
                if let Some(asked) = entry.asked.get_mut(path) {
                    asked.last = now;
                }
                Lookup::Pending
            }
            Some(FileMarks::Unavailable(reason)) => Lookup::Unavailable(*reason),
            None => {
                entry.files.insert(path.to_string(), FileMarks::Pending);
                let order = self.next_number.fetch_add(1, Ordering::Relaxed);
                entry
                    .asked
                    .insert(path.to_string(), Asked { order, last: now });
                Lookup::Started(entry.epoch)
            }
        }
    }

    /// Whether `epoch` is still the session's cache: false once it was
    /// dropped (a moved head or base, a worktree that moved, a deleted
    /// session), which is when a task of it should stop.
    pub fn is_current(&self, session: SessionId, epoch: Epoch) -> bool {
        self.sessions
            .lock()
            .unwrap()
            .get(&session)
            .is_some_and(|entry| entry.epoch == epoch)
    }

    /// Records the end of the work `begin` handed out, unless the cache has
    /// been dropped meanwhile.
    pub fn finish(&self, session: SessionId, epoch: Epoch, path: &str, marks: FileMarks) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(entry) = sessions.get_mut(&session)
            && entry.epoch == epoch
            && let Some(slot) = entry.files.get_mut(path)
        {
            *slot = marks;
            entry.give_ups.remove(path);
            entry.asked.remove(path);
        }
    }

    /// Removes a `Pending` entry (the work was stopped for a reason that is
    /// nobody's failure, so the next request starts it again). A finished
    /// entry stays.
    pub fn forget(&self, session: SessionId, epoch: Epoch, path: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(entry) = sessions.get_mut(&session)
            && entry.epoch == epoch
            && matches!(entry.files.get(path), Some(FileMarks::Pending))
        {
            entry.files.remove(path);
            entry.asked.remove(path);
        }
    }

    /// [`CallMarkCache::forget`] that counts: the third give-up in a row for
    /// a file makes it `Unavailable` instead, so a file that never gets
    /// through is not tried again and again.
    pub fn give_up(&self, session: SessionId, epoch: Epoch, path: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(entry) = sessions.get_mut(&session)
            && entry.epoch == epoch
            && matches!(entry.files.get(path), Some(FileMarks::Pending))
        {
            entry.asked.remove(path);
            let count = entry.give_ups.entry(path.to_string()).or_insert(0);
            *count += 1;
            if *count >= GIVE_UPS_BEFORE_UNAVAILABLE {
                entry.files.insert(
                    path.to_string(),
                    FileMarks::Unavailable(UnavailableReason::GaveUp),
                );
            } else {
                entry.files.remove(path);
            }
        }
    }

    /// Puts `path` (with `total` calls) in the queue of the session's
    /// `language` server; it may get its turn at once. `None` once `epoch` is
    /// no longer the session's cache. The returned [`Place`] leaves the queue
    /// when dropped.
    pub fn join_queue(
        self: &Arc<Self>,
        session: SessionId,
        epoch: Epoch,
        language: LspLanguage,
        path: &str,
        total: usize,
        now: Instant,
    ) -> Option<Place> {
        let mut sessions = self.sessions.lock().unwrap();
        let entry = sessions
            .get_mut(&session)
            .filter(|entry| entry.epoch == epoch)?;
        let ticket = self.next_number.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        let queue = entry.queues.entry(language).or_default();
        queue.waiting.push(Waiting {
            ticket,
            path: path.to_string(),
            total,
            turn: tx,
        });
        queue.fill(&entry.asked, now);
        Some(Place {
            cache: Arc::clone(self),
            session,
            epoch,
            language,
            ticket,
            turn: rx,
            left: false,
        })
    }

    /// Where `path` is in the queue at `now`; `None` when it is not in it.
    pub fn queue_progress(
        &self,
        session: SessionId,
        language: LspLanguage,
        path: &str,
        now: Instant,
    ) -> Option<CallProgress> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(&session)?;
        let queue = entry.queues.get(&language)?;
        if let Some(running) = queue.running.iter().find(|r| r.file.path == path) {
            return Some(CallProgress::Running {
                done: running.file.done,
                total: running.file.total,
            });
        }
        let index = queue
            .ordered_waiting(&entry.asked, now)
            .iter()
            .position(|waiting| *waiting == path)?;
        Some(CallProgress::Waiting {
            position: index + 1,
        })
    }

    /// The queue of the session's `language` server at `now`; `None` when it
    /// is empty. Reading it does not count as asking for a file.
    pub fn queue_status(
        &self,
        session: SessionId,
        language: LspLanguage,
        now: Instant,
    ) -> Option<QueueStatus> {
        let sessions = self.sessions.lock().unwrap();
        let entry = sessions.get(&session)?;
        let queue = entry.queues.get(&language)?;
        if queue.running.is_empty() && queue.waiting.is_empty() {
            return None;
        }
        Some(QueueStatus {
            running: queue.running.iter().map(|r| r.file.clone()).collect(),
            waiting: queue
                .ordered_waiting(&entry.asked, now)
                .into_iter()
                .map(str::to_string)
                .collect(),
        })
    }

    /// The kept statuses of `paths` at `key` (none for another key).
    pub fn statuses(
        &self,
        session: SessionId,
        key: &MarksKey,
        paths: &[String],
    ) -> HashMap<String, Arc<DeclStatuses>> {
        let sessions = self.sessions.lock().unwrap();
        let Some(entry) = sessions.get(&session).filter(|entry| entry.key == *key) else {
            return HashMap::new();
        };
        paths
            .iter()
            .filter_map(|path| Some((path.clone(), Arc::clone(entry.statuses.get(path)?))))
            .collect()
    }

    /// Stores statuses, only into the cache of this very `key`.
    pub fn set_statuses(
        &self,
        session: SessionId,
        key: &MarksKey,
        statuses: HashMap<String, Arc<DeclStatuses>>,
    ) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(entry) = sessions.get_mut(&session).filter(|entry| entry.key == *key) {
            entry.statuses.extend(statuses);
        }
    }

    /// Drops everything of `session` (its head moved, its worktree moved, or
    /// it was deleted).
    pub fn clear(&self, session: SessionId) {
        self.sessions.lock().unwrap().remove(&session);
    }

    /// Drops everything of every session (a language server was updated).
    pub fn clear_all(&self) {
        self.sessions.lock().unwrap().clear();
    }

    /// Whether anything is held for `session`.
    #[cfg(test)]
    pub fn has_session(&self, session: SessionId) -> bool {
        self.sessions.lock().unwrap().contains_key(&session)
    }
}

/// A job's place in a queue, waiting or running. Dropping it (however the job
/// ends) leaves the queue and gives the next file its turn.
pub struct Place {
    cache: Arc<CallMarkCache>,
    session: SessionId,
    epoch: Epoch,
    language: LspLanguage,
    ticket: u64,
    turn: oneshot::Receiver<()>,
    left: bool,
}

impl Place {
    /// Whether the turn has come already (without waiting).
    pub fn has_turn(&mut self) -> bool {
        self.with_queue(|queue, _, ticket| queue.running.iter().any(|r| r.ticket == ticket))
            .unwrap_or(false)
    }

    /// Waits for the turn (call once). `false` when the cache was dropped
    /// first.
    pub async fn turn(&mut self) -> bool {
        (&mut self.turn).await.is_ok()
    }

    /// Records how many of the calls have been answered.
    pub fn advance(&self, done: usize) {
        self.with_queue(|queue, _, ticket| {
            if let Some(running) = queue.running.iter_mut().find(|r| r.ticket == ticket) {
                running.file.done = done;
            }
        });
    }

    fn with_queue<T>(
        &self,
        f: impl FnOnce(&mut FileQueue, &HashMap<String, Asked>, u64) -> T,
    ) -> Option<T> {
        // A poisoned lock is read anyway: this runs in `drop`.
        let mut sessions = self
            .cache
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = sessions
            .get_mut(&self.session)
            .filter(|entry| entry.epoch == self.epoch)?;
        let queue = entry.queues.get_mut(&self.language)?;
        Some(f(queue, &entry.asked, self.ticket))
    }

    fn leave_at(&mut self, now: Instant) {
        if std::mem::replace(&mut self.left, true) {
            return;
        }
        self.with_queue(|queue, asked, ticket| {
            queue.running.retain(|r| r.ticket != ticket);
            queue.waiting.retain(|w| w.ticket != ticket);
            queue.fill(asked, now);
        });
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.leave_at(Instant::now());
    }
}

/// Takes a still-`Pending` entry back out when dropped, so a task that ends
/// without finishing (an error, a panic, being cancelled) never leaves its
/// file pending for good.
pub struct PendingGuard {
    pub cache: Arc<CallMarkCache>,
    pub session: SessionId,
    pub epoch: Epoch,
    pub path: String,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.cache.forget(self.session, self.epoch, &self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: SessionId = SessionId(1);

    fn key(head: &str) -> MarksKey {
        MarksKey {
            head_sha: head.into(),
            merge_base_sha: "base".into(),
        }
    }

    fn mark(line: u32) -> ResolvedMark {
        ResolvedMark {
            line,
            start: 0,
            end: 1,
            path: "a.go".into(),
            key: "func:F".into(),
            name: "F".into(),
            implementations: None,
            outside: false,
        }
    }

    #[test]
    fn the_first_look_starts_the_work_and_later_ones_see_it_pending() {
        let cache = CallMarkCache::default();
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Started(_)
        ));
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Pending
        ));
        assert!(matches!(
            cache.begin(ID, &key("h1"), "b.go"),
            Lookup::Started(_)
        ));
    }

    #[test]
    fn a_finished_file_is_served_until_the_head_moves() {
        let cache = CallMarkCache::default();
        let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started");
        };
        cache.finish(ID, epoch, "a.go", FileMarks::Ready(Arc::new(vec![mark(3)])));
        let Lookup::Ready(marks) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("ready");
        };
        assert_eq!(marks.len(), 1);
        // A new head throws the whole cache away.
        assert!(matches!(
            cache.begin(ID, &key("h2"), "a.go"),
            Lookup::Started(_)
        ));
    }

    #[test]
    fn a_task_of_a_dropped_cache_cannot_write_into_the_new_one() {
        let cache = CallMarkCache::default();
        let Lookup::Started(old) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started");
        };
        cache.clear(ID);
        assert!(!cache.has_session(ID));
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Started(_)
        ));
        cache.finish(
            ID,
            old,
            "a.go",
            FileMarks::Unavailable(UnavailableReason::NoLanguage),
        );
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Pending
        ));
        cache.forget(ID, old, "a.go");
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Pending
        ));
    }

    #[test]
    fn the_guard_takes_a_pending_entry_back_but_not_a_finished_one() {
        let cache = Arc::new(CallMarkCache::default());
        let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started");
        };
        drop(PendingGuard {
            cache: Arc::clone(&cache),
            session: ID,
            epoch,
            path: "a.go".into(),
        });
        let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started again");
        };
        cache.finish(
            ID,
            epoch,
            "a.go",
            FileMarks::Unavailable(UnavailableReason::NoLanguage),
        );
        drop(PendingGuard {
            cache: Arc::clone(&cache),
            session: ID,
            epoch,
            path: "a.go".into(),
        });
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Unavailable(_)
        ));
    }

    #[test]
    fn a_moved_base_alone_drops_the_cache() {
        let cache = CallMarkCache::default();
        let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started");
        };
        cache.finish(
            ID,
            epoch,
            "a.go",
            FileMarks::Unavailable(UnavailableReason::NoLanguage),
        );
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Unavailable(_)
        ));
        let moved = MarksKey {
            head_sha: "h1".into(),
            merge_base_sha: "other".into(),
        };
        assert!(matches!(
            cache.begin(ID, &moved, "a.go"),
            Lookup::Started(_)
        ));
        assert!(!cache.is_current(ID, epoch));
    }

    #[test]
    fn the_reason_of_an_unavailable_file_is_kept() {
        let cache = CallMarkCache::default();
        let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started");
        };
        cache.finish(
            ID,
            epoch,
            "a.go",
            FileMarks::Unavailable(UnavailableReason::WorktreeDiffers),
        );
        assert!(matches!(
            cache.peek(ID, &key("h1"), "a.go"),
            Some(Lookup::Unavailable(UnavailableReason::WorktreeDiffers))
        ));
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Unavailable(UnavailableReason::WorktreeDiffers)
        ));
    }

    #[test]
    fn the_third_give_up_in_a_row_makes_the_file_unavailable() {
        let cache = CallMarkCache::default();
        for _ in 0..GIVE_UPS_BEFORE_UNAVAILABLE - 1 {
            let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
                panic!("started");
            };
            cache.give_up(ID, epoch, "a.go");
        }
        let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started");
        };
        cache.give_up(ID, epoch, "a.go");
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Unavailable(UnavailableReason::GaveUp)
        ));
        // A clear starts the count over.
        cache.clear(ID);
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Started(_)
        ));
    }

    #[test]
    fn a_finish_resets_the_give_up_count_and_a_forget_does_not_count() {
        let cache = CallMarkCache::default();
        let begin = || match cache.begin(ID, &key("h1"), "a.go") {
            Lookup::Started(epoch) => epoch,
            other => panic!("started: {other:?}"),
        };
        let epoch = begin();
        cache.give_up(ID, epoch, "a.go");
        let epoch = begin();
        cache.give_up(ID, epoch, "a.go");
        let epoch = begin();
        cache.finish(ID, epoch, "a.go", FileMarks::Ready(Default::default()));
        // (a finished entry stays; a later clear and new gives-up start from zero)
        cache.clear(ID);
        for _ in 0..GIVE_UPS_BEFORE_UNAVAILABLE - 1 {
            let epoch = begin();
            cache.forget(ID, epoch, "a.go");
        }
        let epoch = begin();
        cache.forget(ID, epoch, "a.go");
        assert!(matches!(
            cache.begin(ID, &key("h1"), "a.go"),
            Lookup::Started(_)
        ));
    }

    #[test]
    fn the_diff_paths_are_kept_per_key() {
        let cache = CallMarkCache::default();
        cache.open(ID, &key("h1"));
        assert!(cache.paths(ID, &key("h1")).is_none());
        cache.set_paths(
            ID,
            &key("h1"),
            Arc::new(["a.go".to_string()].into_iter().collect()),
        );
        assert!(cache.paths(ID, &key("h1")).unwrap().contains("a.go"));
        assert!(cache.paths(ID, &key("h2")).is_none());
    }

    #[test]
    fn writes_and_reads_with_an_old_key_neither_drop_nor_make_the_cache() {
        let cache = CallMarkCache::default();
        cache.open(ID, &key("h2"));
        let Lookup::Started(epoch) = cache.begin(ID, &key("h2"), "a.go") else {
            panic!("started");
        };
        // A request that read the head before it moved.
        cache.set_paths(ID, &key("h1"), Arc::new(HashSet::new()));
        cache.set_statuses(ID, &key("h1"), HashMap::new());
        assert!(cache.paths(ID, &key("h1")).is_none());
        assert!(cache.peek(ID, &key("h1"), "a.go").is_none());
        assert!(
            cache.is_current(ID, epoch),
            "the newer cache is still there"
        );
    }

    const GO: LspLanguage = LspLanguage::Go;

    /// Asks for `path` at `at` and joins the queue, as a request and its job
    /// do.
    fn join(cache: &Arc<CallMarkCache>, id: SessionId, path: &str, at: Instant) -> Place {
        let Lookup::Started(epoch) = cache.begin_at(id, &key("h1"), path, at) else {
            panic!("started: {path}");
        };
        cache
            .join_queue(id, epoch, GO, path, 3, at)
            .expect("current cache")
    }

    fn progress(cache: &CallMarkCache, path: &str, now: Instant) -> Option<CallProgress> {
        cache.queue_progress(ID, GO, path, now)
    }

    fn waiting(cache: &CallMarkCache, now: Instant) -> Vec<String> {
        cache
            .queue_status(ID, GO, now)
            .map(|status| status.waiting)
            .unwrap_or_default()
    }

    fn running(cache: &CallMarkCache, now: Instant) -> Vec<String> {
        cache
            .queue_status(ID, GO, now)
            .map(|status| status.running.into_iter().map(|r| r.path).collect())
            .unwrap_or_default()
    }

    /// Whether the place got its turn: `Ok(true)`, still waiting `Ok(false)`,
    /// `Err` once the queue was dropped.
    fn received(place: &mut Place) -> Result<bool, ()> {
        match place.turn.try_recv() {
            Ok(()) => Ok(true),
            Err(oneshot::error::TryRecvError::Empty) => Ok(false),
            Err(oneshot::error::TryRecvError::Closed) => Err(()),
        }
    }

    #[test]
    fn two_files_run_and_the_others_wait_in_the_order_they_were_asked_for() {
        let cache = Arc::new(CallMarkCache::default());
        let now = Instant::now();
        // `d` was asked for before `c`, but its job joins the queue after it.
        let mut a = join(&cache, ID, "a", now);
        let mut b = join(&cache, ID, "b", now);
        let Lookup::Started(epoch) = cache.begin_at(ID, &key("h1"), "d", now) else {
            panic!("started");
        };
        let mut c = join(&cache, ID, "c", now);
        let mut d = cache.join_queue(ID, epoch, GO, "d", 1, now).unwrap();
        assert_eq!(received(&mut a), Ok(true));
        assert_eq!(received(&mut b), Ok(true));
        assert_eq!(received(&mut c), Ok(false));
        assert!(a.has_turn() && !c.has_turn());
        assert_eq!(running(&cache, now), ["a", "b"]);
        assert_eq!(waiting(&cache, now), ["d", "c"]);
        assert_eq!(
            progress(&cache, "c", now),
            Some(CallProgress::Waiting { position: 2 })
        );
        a.advance(2);
        assert_eq!(
            progress(&cache, "a", now),
            Some(CallProgress::Running { done: 2, total: 3 })
        );
        assert_eq!(progress(&cache, "e", now), None);
        drop(a);
        assert_eq!(received(&mut d), Ok(true));
        assert_eq!(received(&mut c), Ok(false));
        assert_eq!(running(&cache, now), ["b", "d"]);
        drop((b, c, d));
        assert_eq!(cache.queue_status(ID, GO, now), None);
    }

    #[test]
    fn a_file_not_asked_for_lately_goes_behind_until_it_is_asked_for_again() {
        let cache = Arc::new(CallMarkCache::default());
        let start = Instant::now();
        let mut a = join(&cache, ID, "a", start);
        let _b = join(&cache, ID, "b", start);
        let mut c = join(&cache, ID, "c", start);
        let mut d = join(&cache, ID, "d", start);
        let mut e = join(&cache, ID, "e", start);
        let later = start + ASKED_STALE_AFTER;
        let just_before = later - Duration::from_millis(1);
        assert_eq!(waiting(&cache, just_before), ["c", "d", "e"]);
        // `d` and `e` are asked for again; `c` is not. Right up to the limit
        // `c` still goes first.
        for path in ["e", "d"] {
            assert!(matches!(
                cache.begin_at(ID, &key("h1"), path, start + Duration::from_secs(2)),
                Lookup::Pending
            ));
        }
        assert_eq!(waiting(&cache, just_before), ["c", "d", "e"]);
        assert_eq!(waiting(&cache, later), ["d", "e", "c"]);
        // Reading the queue is not asking: `c` stays behind.
        assert_eq!(
            progress(&cache, "c", later),
            Some(CallProgress::Waiting { position: 3 })
        );
        // The running files go on however long ago they were asked for.
        assert_eq!(running(&cache, later), ["a", "b"]);
        a.leave_at(later);
        assert_eq!(received(&mut d), Ok(true));
        assert_eq!(received(&mut c), Ok(false));
        assert_eq!(waiting(&cache, later), ["e", "c"]);
        // Asked for again, `c` is back in its place.
        cache.begin_at(ID, &key("h1"), "c", later);
        assert_eq!(waiting(&cache, later), ["c", "e"]);
        d.leave_at(later);
        assert_eq!(received(&mut c), Ok(true));
        assert_eq!(received(&mut e), Ok(false));
        // With only stale files left, one of them still runs.
        c.leave_at(later + ASKED_STALE_AFTER);
        assert_eq!(received(&mut e), Ok(true));
    }

    #[test]
    fn a_waiting_job_that_goes_leaves_no_place_taken() {
        let cache = Arc::new(CallMarkCache::default());
        let now = Instant::now();
        let a = join(&cache, ID, "a", now);
        let b = join(&cache, ID, "b", now);
        let c = join(&cache, ID, "c", now);
        let mut d = join(&cache, ID, "d", now);
        // A waiting one leaves: nobody's turn yet.
        drop(c);
        assert_eq!(waiting(&cache, now), ["d"]);
        assert_eq!(received(&mut d), Ok(false));
        // `d` got its turn and goes without ever looking at it.
        drop(a);
        drop(d);
        assert_eq!(running(&cache, now), ["b"]);
        let mut e = join(&cache, ID, "e", now);
        assert_eq!(received(&mut e), Ok(true));
        drop(b);
        drop(e);
        assert_eq!(cache.queue_status(ID, GO, now), None);
    }

    #[test]
    fn a_dropped_cache_wakes_the_waiting_jobs() {
        let now = Instant::now();
        type Forget = fn(&CallMarkCache);
        let ways: [Forget; 3] = [
            |cache| cache.clear(ID),
            |cache| cache.clear_all(),
            |cache| cache.open(ID, &key("h2")),
        ];
        for way in ways {
            let cache = Arc::new(CallMarkCache::default());
            let a = join(&cache, ID, "a", now);
            let _b = join(&cache, ID, "b", now);
            let mut c = join(&cache, ID, "c", now);
            way(&cache);
            assert_eq!(received(&mut c), Err(()));
            assert_eq!(cache.queue_status(ID, GO, now), None);
            assert!(
                cache.join_queue(ID, a.epoch, GO, "a", 1, now).is_none(),
                "an old epoch gets no place"
            );
        }
    }

    #[test]
    fn a_job_of_a_dropped_cache_does_not_touch_the_new_queue() {
        let cache = Arc::new(CallMarkCache::default());
        let now = Instant::now();
        let old = join(&cache, ID, "a", now);
        cache.clear(ID);
        let _a = join(&cache, ID, "a", now);
        let _b = join(&cache, ID, "b", now);
        let mut c = join(&cache, ID, "c", now);
        old.advance(3);
        assert_eq!(
            progress(&cache, "a", now),
            Some(CallProgress::Running { done: 0, total: 3 })
        );
        drop(old);
        assert_eq!(running(&cache, now), ["a", "b"]);
        assert_eq!(received(&mut c), Ok(false));
    }

    #[test]
    fn each_language_and_each_session_has_its_own_queue() {
        let cache = Arc::new(CallMarkCache::default());
        let now = Instant::now();
        let _a = join(&cache, ID, "a", now);
        let _b = join(&cache, ID, "b", now);
        let mut other_session = join(&cache, SessionId(2), "a", now);
        assert_eq!(received(&mut other_session), Ok(true));
        let Lookup::Started(epoch) = cache.begin_at(ID, &key("h1"), "x.rs", now) else {
            panic!("started");
        };
        let mut rust = cache
            .join_queue(ID, epoch, LspLanguage::Rust, "x.rs", 1, now)
            .unwrap();
        assert_eq!(received(&mut rust), Ok(true));
        assert_eq!(running(&cache, now), ["a", "b"]);
    }

    #[test]
    fn peek_shows_only_finished_entries() {
        let cache = CallMarkCache::default();
        let Lookup::Started(epoch) = cache.begin(ID, &key("h1"), "a.go") else {
            panic!("started");
        };
        assert!(cache.peek(ID, &key("h1"), "a.go").is_none());
        cache.finish(ID, epoch, "a.go", FileMarks::Ready(Default::default()));
        assert!(matches!(
            cache.peek(ID, &key("h1"), "a.go"),
            Some(Lookup::Ready(_))
        ));
        assert!(cache.peek(ID, &key("h1"), "b.go").is_none());
    }
}
