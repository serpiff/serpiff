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

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serpiff_core::session::DeclStatuses;
use serpiff_core::store::SessionId;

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
}

#[derive(Default)]
pub struct CallMarkCache {
    sessions: Mutex<HashMap<SessionId, SessionMarks>>,
    next_epoch: AtomicU64,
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
        let mut sessions = self.sessions.lock().unwrap();
        let entry = self.entry(&mut sessions, session, key);
        match entry.files.get(path) {
            Some(FileMarks::Ready(marks)) => Lookup::Ready(Arc::clone(marks)),
            Some(FileMarks::Pending) => Lookup::Pending,
            Some(FileMarks::Unavailable(reason)) => Lookup::Unavailable(*reason),
            None => {
                entry.files.insert(path.to_string(), FileMarks::Pending);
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

    /// Whether anything is held for `session`.
    #[cfg(test)]
    pub fn has_session(&self, session: SessionId) -> bool {
        self.sessions.lock().unwrap().contains_key(&session)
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
