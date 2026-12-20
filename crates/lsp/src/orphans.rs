//! A ledger of the language-server processes serpiff may leave behind, and
//! the sweep that kills them on the NEXT start (docs/design.md §8 "Rust" →
//! "止めるときの子プロセス", "止めきれなかった子孫を次の起動で片付ける",
//! Issue #622).
//!
//! [`crate::process_tree::DescendantSet`] kills a language server's
//! descendants when serpiff stops it normally, but not when serpiff itself is
//! cut short (the exit deadline, a second Ctrl+C, a crash in the middle of a
//! stop). Each serpiff process therefore keeps one small file,
//! `<dir>/<pid>-<start>.json`, naming the processes (pid plus start time, so
//! a reused pid is never mistaken for the original) of every
//! [`crate::LspConfig::kill_descendants`] language server it has started and
//! of their descendants, while they may still need killing. A normal stop
//! [`forgets`](OrphanLedger::forget) them again and the file goes away.
//! [`sweep`] runs at the next start: it kills what a dead serpiff's file still
//! lists, then deletes the file.
//!
//! macOS and Linux only (the platforms [`crate::process_tree`] can list
//! processes on): elsewhere [`OrphanLedger::new`] gives `None` and [`sweep`]
//! has nothing to find.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::process_tree::{DescendantSet, ProcessList, kill_listed, process_start};

/// A process by pid and start time. The start time is only comparable with
/// another one read on the same OS (and, on Linux, the same boot — see
/// [`LedgerFile::boot_id`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ProcId {
    pub pid: u32,
    pub start: u64,
}

impl ProcId {
    /// Whether this is still the same live process.
    fn is_alive(&self) -> bool {
        process_start(self.pid) == Some(self.start)
    }

    /// The process `pid` as it is now, `None` when it is gone or cannot be
    /// read (for tests of other crates).
    #[doc(hidden)]
    pub fn of(pid: u32) -> Option<ProcId> {
        Some(ProcId {
            pid,
            start: process_start(pid)?,
        })
    }

    /// Every process below `pid` right now (for tests of other crates).
    #[doc(hidden)]
    pub fn descendants_of(pid: u32) -> Vec<ProcId> {
        DescendantSet::capture(pid)
            .entries()
            .into_iter()
            .map(|(pid, start)| ProcId { pid, start })
            .collect()
    }
}

/// Writes a ledger file in `dir` as `owner` would have, listing `root`, for
/// other crates' tests of the startup sweep. Not for production use.
#[doc(hidden)]
pub fn write_ledger_file_for_test(dir: &Path, owner: ProcId, root: ProcId) -> std::io::Result<()> {
    let file = LedgerFile {
        owner,
        boot_id: current_boot_id(),
        roots: vec![RootRecord {
            root,
            procs: vec![root],
        }],
    };
    std::fs::create_dir_all(dir)?;
    std::fs::write(
        dir.join(OrphanLedger::file_name(owner)),
        serde_json::to_vec(&file)?,
    )
}

/// What is written to `<dir>/<owner pid>-<owner start>.json`.
#[derive(Debug, Serialize, Deserialize)]
struct LedgerFile {
    /// The serpiff process that wrote the file.
    owner: ProcId,
    /// Linux only: the boot the start times belong to
    /// (`/proc/sys/kernel/random/boot_id`).
    boot_id: Option<String>,
    roots: Vec<RootRecord>,
}

/// One language server's process and what is known to have been below it.
#[derive(Debug, Serialize, Deserialize)]
struct RootRecord {
    root: ProcId,
    /// The language server itself and its descendants noted so far.
    procs: Vec<ProcId>,
}

#[derive(Default)]
struct State {
    /// Every registered language server, with what is noted for it.
    roots: HashMap<ProcId, Vec<ProcId>>,
    /// Language servers being killed by [`OrphanLedger::forget`] right now:
    /// still written to the file until the kill is done, so a serpiff cut
    /// short in the middle of it leaves them for the next start.
    dying: HashMap<ProcId, Vec<ProcId>>,
}

/// This serpiff process's ledger file. Cheap to share (`Arc`); every method
/// but [`OrphanLedger::register`] is blocking (file writes and process-list
/// reads), so call from `spawn_blocking` inside async code.
///
/// The file name follows from the serpiff process, so there must be only one
/// ledger per process for a given directory (`serve_with` → `build_app`
/// makes the one `LspManager`, which makes the one ledger); two would
/// overwrite each other's file.
pub struct OrphanLedger {
    dir: PathBuf,
    owner: ProcId,
    boot_id: Option<String>,
    /// Held across the file write too: the file is small, and concurrent
    /// `note` / `snapshot` / `forget` must not interleave their writes.
    state: Mutex<State>,
}

impl std::fmt::Debug for OrphanLedger {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OrphanLedger")
            .field("dir", &self.dir)
            .field("owner", &self.owner)
            .finish_non_exhaustive()
    }
}

impl OrphanLedger {
    /// A ledger writing to `dir` (created when the first file is written).
    /// `None` where this process's own start time cannot be read (Windows,
    /// Unix flavours other than macOS and Linux): nothing is ledgered there.
    pub fn new(dir: PathBuf) -> Option<Self> {
        let pid = std::process::id();
        let start = process_start(pid)?;
        Some(OrphanLedger {
            dir,
            owner: ProcId { pid, start },
            boot_id: current_boot_id(),
            state: Mutex::new(State::default()),
        })
    }

    fn file_name(owner: ProcId) -> String {
        format!("{}-{}.json", owner.pid, owner.start)
    }

    /// Registers a freshly started language server (nothing is written
    /// yet). `None` when its start time cannot be read, e.g. it is already
    /// gone. Kept in memory so [`OrphanLedger::snapshot`] knows about every
    /// language server, including ones being stopped at the moment. Cheap
    /// (one process read, the lock held only for the insert), so fine to call
    /// from async code.
    pub fn register(&self, pid: u32) -> Option<ProcId> {
        let root = ProcId {
            pid,
            start: process_start(pid)?,
        };
        let mut state = self.lock();
        state.roots.entry(root).or_default();
        Some(root)
    }

    /// Adds `descendants` (and `root` itself) to what is noted for `root`
    /// and rewrites the file. Ignored for a `root` that is not in the ledger
    /// (never registered, or already [`forgotten`](OrphanLedger::forget) —
    /// also while the forget is still killing it).
    pub fn note(&self, root: ProcId, descendants: &DescendantSet) {
        let mut state = self.lock();
        let Some(procs) = state.roots.get_mut(&root) else {
            return;
        };
        add_all(procs, root, descendants.entries());
        self.write(&state);
    }

    /// `root` is stopped for good: kills `survivors` (what the caller noted
    /// for it, see [`DescendantSet::kill_survivors`]) together with
    /// everything the ledger noted for it, which can include processes the
    /// caller never saw (a child whose parent exited first, noted by
    /// [`OrphanLedger::snapshot`]) — in one go — and only then drops it from
    /// the ledger, deleting the file when nothing else is left in it.
    pub fn forget(&self, root: ProcId, survivors: DescendantSet) {
        let noted = {
            let mut state = self.lock();
            match state.roots.remove(&root) {
                Some(noted) => {
                    state.dying.insert(root, noted.clone());
                    noted
                }
                None => Vec::new(),
            }
        };
        let mut all = survivors.entries();
        all.extend(noted.iter().map(|p| (p.pid, p.start)));
        kill_listed(&all);
        let mut state = self.lock();
        state.dying.remove(&root);
        self.write(&state);
    }

    /// Notes the current descendants of every registered language server
    /// that is still running, and writes the file. For the moment shutdown
    /// begins, so that a serpiff cut short afterwards still leaves a ledger
    /// that covers language servers not yet being stopped. Reads the process
    /// list once, outside the lock.
    pub fn snapshot(&self) {
        let roots: Vec<ProcId> = self.lock().roots.keys().copied().collect();
        if roots.is_empty() {
            return;
        }
        let list = ProcessList::read();
        let found: Vec<(ProcId, Vec<(u32, u64)>)> = roots
            .into_iter()
            .filter(|root| list.contains(root.pid, root.start))
            .map(|root| (root, list.descendants(root.pid)))
            .collect();
        let mut state = self.lock();
        for (root, descendants) in found {
            // Forgotten in the meantime: leave it out.
            if let Some(procs) = state.roots.get_mut(&root) {
                add_all(procs, root, descendants);
            }
        }
        self.write(&state);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Writes (or, when nothing is noted, deletes) the file; atomically, via
    /// a temp file in the same directory. Best-effort: a failure is logged
    /// and never stops a language server from being stopped.
    fn write(&self, state: &State) {
        let path = self.dir.join(Self::file_name(self.owner));
        let roots: Vec<RootRecord> = state
            .roots
            .iter()
            .chain(state.dying.iter())
            .filter(|(_, procs)| !procs.is_empty())
            .map(|(root, procs)| RootRecord {
                root: *root,
                procs: procs.clone(),
            })
            .collect();
        if roots.is_empty() {
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => tracing::warn!("could not remove {}: {e}", path.display()),
            }
            return;
        }
        let file = LedgerFile {
            owner: self.owner,
            boot_id: self.boot_id.clone(),
            roots,
        };
        let result = (|| -> std::io::Result<()> {
            std::fs::create_dir_all(&self.dir)?;
            let tmp = self
                .dir
                .join(format!("{}.tmp", Self::file_name(self.owner)));
            std::fs::write(&tmp, serde_json::to_vec(&file)?)?;
            std::fs::rename(&tmp, &path)
        })();
        if let Err(e) = result {
            tracing::warn!("could not write {}: {e}", path.display());
        }
    }
}

/// Adds `root` and `entries` to `procs`, skipping what is already there.
fn add_all(procs: &mut Vec<ProcId>, root: ProcId, entries: Vec<(u32, u64)>) {
    let all = std::iter::once(root).chain(
        entries
            .into_iter()
            .map(|(pid, start)| ProcId { pid, start }),
    );
    for p in all {
        if !procs.contains(&p) {
            procs.push(p);
        }
    }
}

/// Linux's boot id; `None` on every other OS.
fn current_boot_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .ok()
            .map(|s| s.trim().to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// Kills what the ledger files in `dir` list, for every file whose owner (the
/// serpiff that wrote it) is no longer running, and deletes those files.
/// Files of a live owner — this process, or another serpiff running at the
/// same time — are left alone. Otherwise, a file from before the last reboot
/// (Linux; also when either boot id cannot be read) is deleted without
/// killing anything, since its start times mean nothing now.
/// A file that cannot be read is deleted with a warning, and so is a
/// leftover temp file whose owner is gone. Does nothing when `dir` does not
/// exist. Blocking.
pub fn sweep(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let boot_id = current_boot_id();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if let Some(stem) = name.strip_suffix(".json.tmp") {
            // Half-written by a serpiff that may be writing it right now.
            if !owner_from_stem(stem).is_some_and(|owner| owner.is_alive()) {
                remove(&path);
            }
        } else if name.ends_with(".json") {
            sweep_file(&path, boot_id.as_deref());
        }
    }
}

fn sweep_file(path: &Path, boot_id: Option<&str>) {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        // Another serpiff's sweep got there first.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
        Err(e) => {
            tracing::warn!("removing unreadable orphan ledger {}: {e}", path.display());
            remove(path);
            return;
        }
    };
    let file: LedgerFile = match serde_json::from_slice(&bytes) {
        Ok(file) => file,
        Err(e) => {
            tracing::warn!("removing unreadable orphan ledger {}: {e}", path.display());
            remove(path);
            return;
        }
    };
    // Another boot: the owner cannot be alive and the start times mean
    // nothing, so a coincidental match is not looked at at all.
    if let (Some(a), Some(b)) = (file.boot_id.as_deref(), boot_id)
        && a != b
    {
        remove(path);
        return;
    }
    if file.owner.is_alive() {
        return;
    }
    // Where the boot id exists (Linux), a file that has none, or a machine
    // that cannot read it, cannot be matched: delete without killing.
    let same_boot = match (file.boot_id.as_deref(), boot_id) {
        (Some(_), Some(_)) => true,
        (None, None) => !cfg!(target_os = "linux"),
        _ => false,
    };
    if !same_boot {
        remove(path);
        return;
    }
    let procs: Vec<(u32, u64)> = file
        .roots
        .iter()
        .flat_map(|r| std::iter::once(&r.root).chain(r.procs.iter()))
        .map(|p| (p.pid, p.start))
        .collect();
    if !procs.is_empty() {
        tracing::info!(
            "killing {} leftover language server processes listed by {}",
            procs.len(),
            path.display()
        );
    }
    kill_listed(&procs);
    remove(path);
}

fn remove(path: &Path) {
    if let Err(e) = std::fs::remove_file(path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!("could not remove {}: {e}", path.display());
    }
}

/// `<pid>-<start>` from a ledger file name's stem.
fn owner_from_stem(stem: &str) -> Option<ProcId> {
    let (pid, start) = stem.split_once('-')?;
    Some(ProcId {
        pid: pid.parse().ok()?,
        start: start.parse().ok()?,
    })
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    fn is_alive(pid: u32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    fn spawn_sleep() -> Child {
        Command::new("sleep")
            .arg("60")
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn sleep")
    }

    fn proc_id(child: &Child) -> ProcId {
        ProcId {
            pid: child.id(),
            start: process_start(child.id()).expect("start time"),
        }
    }

    /// A pid and start time that belonged to a process that has exited.
    fn dead_owner() -> ProcId {
        let mut child = spawn_sleep();
        let id = proc_id(&child);
        child.kill().unwrap();
        child.wait().unwrap();
        id
    }

    /// `sh -c 'sleep & sleep & wait'` with both sleepers up: the root and its
    /// descendants.
    fn spawn_tree() -> (Child, Vec<ProcId>) {
        let child = Command::new("sh")
            .args(["-c", "sleep 60 & sleep 60 & wait"])
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn sh");
        let deadline = Instant::now() + Duration::from_secs(30);
        let kids = loop {
            let kids = DescendantSet::capture(child.id()).entries();
            if kids.len() >= 2 {
                break kids;
            }
            assert!(Instant::now() < deadline, "sleepers never appeared");
            std::thread::sleep(Duration::from_millis(20));
        };
        let mut all = vec![proc_id(&child)];
        all.extend(kids.into_iter().map(|(pid, start)| ProcId { pid, start }));
        (child, all)
    }

    fn write_file(
        dir: &Path,
        owner: ProcId,
        boot_id: Option<String>,
        root: ProcId,
        procs: &[ProcId],
    ) -> PathBuf {
        let file = LedgerFile {
            owner,
            boot_id,
            roots: vec![RootRecord {
                root,
                procs: procs.to_vec(),
            }],
        };
        let path = dir.join(OrphanLedger::file_name(owner));
        std::fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
        path
    }

    fn read_file(path: &Path) -> LedgerFile {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    fn wait_gone(pids: &[u32]) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while pids.iter().any(|&p| is_alive(p)) {
            assert!(Instant::now() < deadline, "still alive: {pids:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Kills `child` and everything listed (the sleepers below it
    /// included) so a test never leaves a 60 second sleeper behind.
    fn kill_tree(child: Child, all: &[ProcId]) {
        // Matched by start time, so a pid that was reaped and reused by an
        // unrelated process is left alone.
        let listed: Vec<(u32, u64)> = all.iter().map(|p| (p.pid, p.start)).collect();
        kill_listed(&listed);
        reap(child);
    }

    fn reap(mut child: Child) {
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_dead_owners_processes_are_killed_and_its_file_removed() {
        let dir = tempfile::tempdir().unwrap();
        let (mut root, all) = spawn_tree();
        let path = write_file(dir.path(), dead_owner(), current_boot_id(), all[0], &all);
        sweep(dir.path());
        // The root is our child, so wait for it; the sleepers were
        // re-parented to init once it died.
        root.wait().unwrap();
        let sleepers: Vec<u32> = all[1..].iter().map(|p| p.pid).collect();
        wait_gone(&sleepers);
        assert!(!path.exists());
    }

    #[test]
    fn a_process_with_another_start_time_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let child = spawn_sleep();
        let real = proc_id(&child);
        let reused = ProcId {
            start: real.start + 1,
            ..real
        };
        let path = write_file(
            dir.path(),
            dead_owner(),
            current_boot_id(),
            reused,
            &[reused],
        );
        sweep(dir.path());
        assert!(!path.exists());
        let mut child = child;
        assert!(child.try_wait().unwrap().is_none(), "killed");
        reap(child);
    }

    #[test]
    fn a_live_owners_file_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let target = spawn_sleep();
        let target_id = proc_id(&target);
        // Another live process as the owner, and this process itself.
        let other_owner = spawn_sleep();
        let a = write_file(
            dir.path(),
            proc_id(&other_owner),
            current_boot_id(),
            target_id,
            &[target_id],
        );
        let mine = OrphanLedger::new(dir.path().to_path_buf()).unwrap();
        let b = write_file(
            dir.path(),
            mine.owner,
            current_boot_id(),
            target_id,
            &[target_id],
        );
        sweep(dir.path());
        assert!(a.exists() && b.exists());
        let mut target = target;
        assert!(target.try_wait().unwrap().is_none(), "killed");
        reap(target);
        reap(other_owner);
    }

    #[test]
    fn an_unreadable_file_and_a_dead_owners_temp_file_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let bad = dir.path().join("1-2.json");
        std::fs::write(&bad, b"not json").unwrap();
        let dead = dead_owner();
        let stale_tmp = dir
            .path()
            .join(format!("{}-{}.json.tmp", dead.pid, dead.start));
        std::fs::write(&stale_tmp, b"{").unwrap();
        let live = OrphanLedger::new(dir.path().to_path_buf()).unwrap();
        let live_tmp = dir
            .path()
            .join(format!("{}.tmp", OrphanLedger::file_name(live.owner)));
        std::fs::write(&live_tmp, b"{").unwrap();
        sweep(dir.path());
        assert!(!bad.exists());
        assert!(!stale_tmp.exists());
        assert!(live_tmp.exists());
    }

    #[test]
    fn a_missing_directory_is_fine() {
        let dir = tempfile::tempdir().unwrap();
        sweep(&dir.path().join("nope"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_file_from_another_boot_is_removed_without_killing() {
        let dir = tempfile::tempdir().unwrap();
        let child = spawn_sleep();
        let id = proc_id(&child);
        let path = write_file(
            dir.path(),
            dead_owner(),
            Some("another-boot".into()),
            id,
            &[id],
        );
        sweep(dir.path());
        assert!(!path.exists());
        let mut child = child;
        assert!(child.try_wait().unwrap().is_none(), "killed");
        reap(child);
    }

    #[test]
    fn register_note_and_forget_write_and_remove_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = OrphanLedger::new(dir.path().join("sub")).unwrap();
        let path = ledger.dir.join(OrphanLedger::file_name(ledger.owner));
        let (root, all) = spawn_tree();
        let id = ledger.register(root.id()).expect("register");
        assert_eq!(id, all[0]);
        // Registered only in memory.
        assert!(!path.exists());

        ledger.note(id, &DescendantSet::capture(root.id()));
        let file = read_file(&path);
        assert_eq!(file.owner, ledger.owner);
        assert_eq!(file.boot_id, current_boot_id());
        assert_eq!(file.roots.len(), 1);
        assert_eq!(file.roots[0].root, id);
        for p in &all {
            assert!(file.roots[0].procs.contains(p), "{p:?} missing");
        }

        ledger.forget(id, DescendantSet::default());
        assert!(!path.exists());
        // A late note for a stopped server writes nothing.
        ledger.note(id, &DescendantSet::capture(root.id()));
        assert!(!path.exists());
        // Neither does a snapshot.
        ledger.snapshot();
        assert!(!path.exists());
        kill_tree(root, &all);
    }

    #[test]
    fn a_snapshot_writes_every_registered_live_server_and_its_descendants() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = OrphanLedger::new(dir.path().to_path_buf()).unwrap();
        let path = dir.path().join(OrphanLedger::file_name(ledger.owner));
        let (tree, all) = spawn_tree();
        let tree_id = ledger.register(tree.id()).unwrap();
        // A registered server that is already gone adds nothing.
        let gone = spawn_sleep();
        let gone_pid = gone.id();
        let gone_id = ledger.register(gone_pid).unwrap();
        reap(gone);
        ledger.snapshot();
        let file = read_file(&path);
        assert_eq!(file.roots.len(), 1);
        assert_eq!(file.roots[0].root, tree_id);
        for p in &all {
            assert!(file.roots[0].procs.contains(p), "{p:?} missing");
        }
        ledger.forget(gone_id, DescendantSet::default());
        ledger.forget(tree_id, DescendantSet::default());
        assert!(!path.exists());
        kill_tree(tree, &all);
    }

    #[test]
    fn forgetting_a_server_kills_what_only_the_ledger_knows() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = OrphanLedger::new(dir.path().to_path_buf()).unwrap();
        let path = dir.path().join(OrphanLedger::file_name(ledger.owner));
        let (mut tree, all) = spawn_tree();
        let id = ledger.register(tree.id()).unwrap();
        ledger.snapshot();
        assert!(path.exists());
        // The stopping side noted nothing (an empty set): the sleepers are
        // known to the ledger only.
        ledger.forget(id, DescendantSet::default());
        assert!(!path.exists());
        tree.wait().unwrap();
        let sleepers: Vec<u32> = all[1..].iter().map(|p| p.pid).collect();
        wait_gone(&sleepers);
    }
}
