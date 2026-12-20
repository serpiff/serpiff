//! Killing a spawned command's WHOLE process tree, not just the immediate
//! child — `kill_on_drop`/`Child::start_kill` (`crate::process`'s own doc)
//! only ever reach the one process actually spawned. That's not enough for
//! `routes::lsp_install::install`'s own `go install`/`npm i -g`, which can
//! leave a compiler, a linker, or `git` running (either past this crate's
//! own timeout, or simply still around after the main process itself
//! already exited) otherwise — nor for a language server that builds
//! things itself: sourcekit-lsp runs `swift-build`/`swift-frontend` while
//! it indexes, which outlive it if it's killed mid-index (Issue #246 review
//! "a2"; `crate::LspConfig::kill_process_tree` opts a language into this).
//! For sourcekit-lsp the group kill is only a safety net, though: its
//! children put themselves in process groups of their own, so a group kill
//! doesn't reach them (measured, re-review "a2'") — closing its stdin is
//! what brings them down (`crate::server`'s `shutdown_session`).
//! gopls/tsc don't use it. rust-analyzer's own `cargo check` / build
//! scripts leave the same kind of orphans, but sit in the same process
//! group as shared daemons such as sccache, so it is stopped by walking
//! its descendants instead ([`DescendantSet`], `crate::LspConfig::
//! kill_descendants`, docs/design.md §8 "Rust" → "止めるときの子プロセス",
//! Issue #277).
//!
//! Two platform-specific mechanisms:
//!
//! - Windows: a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` —
//!   [`ProcessTreeGuard::new`] assigns the freshly spawned child to it;
//!   Windows itself then automatically adds every process that child (or
//!   any of ITS descendants) spawns to the same job, unless one explicitly
//!   breaks away (which nothing in this codebase's own spawns does).
//!   [`ProcessTreeGuard::kill`] calls `TerminateJobObject`; dropping the
//!   guard closes the job handle too, which (thanks to the KILL_ON_CLOSE
//!   limit) sweeps up anything still left in the job at that point —
//!   whether `kill` was ever called or not, so a NORMAL exit that still
//!   left orphaned descendants running gets cleaned up too, not just a
//!   timeout.
//! - Unix: [`isolate_process_tree`] puts the child in a fresh process
//!   GROUP (its own pid) before spawning; [`ProcessTreeGuard`]'s own
//!   `Drop` sends `SIGKILL` to that whole group (`kill(-pid, SIGKILL)`)
//!   unconditionally, the same "sweep on drop, not just on an explicit
//!   `kill()`" symmetry the Windows side gets from its Job Object closing.

/// Puts `command` in a fresh process GROUP on Unix, so a later
/// [`ProcessTreeGuard`]'s own kill only reaches ITS descendants, never
/// serpiff's own process group — a no-op on every other platform (Windows'
/// equivalent isolation, a Job Object, is set up by [`ProcessTreeGuard::new`]
/// AFTER spawning instead, since it needs the child's own handle). Call
/// this on `command` BEFORE spawning it.
#[allow(unused_variables)]
pub fn isolate_process_tree(command: &mut tokio::process::Command) {
    #[cfg(unix)]
    {
        // `0`: "the new process's own group id becomes its own pid" — the
        // exact semantics `setpgid(0, 0)` has, per POSIX, which is what
        // `Command::process_group` (an inherent method on
        // `tokio::process::Command` on Unix — no `CommandExt` import
        // needed) ultimately calls.
        command.process_group(0);
    }
}

/// [`isolate_process_tree`]'s `std::process::Command` twin, for a
/// synchronous spawn — `serpiff-core` (docs/design.md §1 "共通ルール
/// （Rust）": core is a synchronous API, unlike `serpiff-lsp`/
/// `serpiff-server`'s own tokio-based process spawns) needs the same
/// whole-process-tree isolation for the Storybook `install`/`build`
/// subprocesses it runs (docs/design.md §21), which is why this pair
/// exists alongside the tokio one rather than making every caller go
/// through tokio just for this.
#[allow(unused_variables)]
pub fn isolate_process_tree_std(command: &mut std::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
}

/// Whether a process with this pid exists and has not exited (`kill(pid, 0)`
/// on Unix, `OpenProcess` + `GetExitCodeProcess` on Windows). `pid == 0` is
/// never alive. Shared by the server (is a chat's `claude` still running)
/// and `serp` (is the app's server still running).
#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: signal 0 only checks for the process's existence.
    let r = unsafe { libc::kill(pid as i32, 0) };
    // EPERM: it exists but belongs to someone else.
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// See the Unix version. `OpenProcess` with `SYNCHRONIZE` and a zero-timeout wait: still running
/// exactly when the wait times out. A process that cannot be opened for access reasons exists
/// (the counterpart of `EPERM`).
#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, GetLastError, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };
    if pid == 0 {
        return false;
    }
    // SAFETY: plain Win32 calls; the handle is closed before returning.
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if handle.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let waited = WaitForSingleObject(handle, 0);
        CloseHandle(handle);
        waited == WAIT_TIMEOUT
    }
}

/// Kills the process group `pid` leads (Unix: `killpg`, for a process spawned with
/// [`isolate_process_tree`]). Does nothing on Windows: a pid alone names no job, and the pid of
/// a process nobody holds a handle to may already be another program's. A spawner that has the
/// child uses its [`ProcessTreeGuard`]. Never `0` or `1`.
#[allow(unused_variables)]
pub fn kill_group_of(pid: u32) {
    #[cfg(unix)]
    if pid > 1 {
        // SAFETY: a plain signal to a process group the caller created.
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGKILL);
        }
    }
}

/// Tracks a freshly spawned child well enough for a later kill (explicit,
/// via [`ProcessTreeGuard::kill`], or on `Drop`) to tear down its WHOLE
/// process tree — see this module's own doc. Built from the
/// [`tokio::process::Child`] itself, before it's consumed by value into
/// `wait`/`wait_with_output` (which need ownership) — this only reads what
/// it needs (a raw handle on Windows, the pid on Unix) and doesn't hold
/// onto the `Child` itself at all.
pub struct ProcessTreeGuard {
    #[cfg(windows)]
    job: Option<win_job::Job>,
    /// Without a job (it could not be made or assigned): our own handle to the process, which is
    /// all [`ProcessTreeGuard::kill`] can then stop.
    #[cfg(windows)]
    process: Option<std::os::windows::io::OwnedHandle>,
    #[cfg(unix)]
    pid: Option<u32>,
}

impl ProcessTreeGuard {
    /// Best-effort: on Windows, a Job Object creation/assignment failure
    /// (`win_job::Job::create_and_assign`'s own doc) just means a later
    /// kill has nothing beyond the caller's own plain `kill_on_drop` to
    /// fall back on — never a reason to fail the spawn itself over. On
    /// Unix, `child.id()` is `None` only when the child has already been
    /// polled to completion, which can't happen this early — kept as
    /// `Option` anyway so this struct's two platform variants have the
    /// same shape.
    pub fn new(child: &tokio::process::Child) -> Self {
        #[cfg(windows)]
        {
            // `tokio::process::Child::raw_handle` (its own inherent
            // method, not `std::os::windows::io::AsRawHandle` — tokio
            // doesn't implement that trait for `Child`) — `None` only if
            // the child has already been polled to completion, which
            // can't happen this early.
            match child.raw_handle() {
                Some(handle) => ProcessTreeGuard::from_handle(handle),
                None => ProcessTreeGuard {
                    job: None,
                    process: None,
                },
            }
        }
        #[cfg(unix)]
        {
            ProcessTreeGuard { pid: child.id() }
        }
    }

    /// [`ProcessTreeGuard::new`]'s `std::process::Child` twin — see
    /// [`isolate_process_tree_std`]'s own doc for why a synchronous spawn
    /// needs one of these too.
    pub fn new_std(child: &std::process::Child) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            ProcessTreeGuard::from_handle(child.as_raw_handle())
        }
        #[cfg(unix)]
        {
            ProcessTreeGuard {
                pid: Some(child.id()),
            }
        }
    }

    /// A guard for a process this crate did not spawn itself, given its
    /// process handle (the terminal's shell, started by `portable-pty`).
    /// `None` when the Job Object could not be set up. The process may have
    /// started children before it was assigned; those stay outside the job.
    #[cfg(windows)]
    pub fn from_raw_handle(handle: std::os::windows::io::RawHandle) -> Option<Self> {
        win_job::Job::create_and_assign(handle).map(|job| ProcessTreeGuard {
            job: Some(job),
            process: None,
        })
    }

    /// A job for the process behind `handle`; when that fails, a duplicate of the handle to stop
    /// the process alone with.
    #[cfg(windows)]
    fn from_handle(handle: std::os::windows::io::RawHandle) -> Self {
        let job = win_job::Job::create_and_assign(handle);
        let process = if job.is_none() {
            win_job::duplicate(handle)
        } else {
            None
        };
        ProcessTreeGuard { job, process }
    }

    /// Kills every process in the tree right now. Idempotent — safe to
    /// call more than once, and safe to call even after `Drop` already
    /// did the same thing (a Windows `TerminateJobObject`/Unix
    /// `kill(-pid, ...)` on an already-dead target is a harmless no-op,
    /// not an error worth propagating).
    pub fn kill(&self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        } else if let Some(process) = &self.process {
            win_job::terminate_process(process);
        }
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            unix_kill::kill_process_group(pid);
        }
    }
}

/// Starts `command` in its own process group (Unix) or in a Job Object from its first
/// instruction (Windows), and returns the child with the guard that stops the whole tree. The
/// Windows child is created suspended, assigned to the job, and only then resumed, so nothing it
/// starts (`sh.exe` starting `bash.exe` at once) can slip out of the job.
pub fn spawn_tree(
    command: &mut tokio::process::Command,
) -> std::io::Result<(tokio::process::Child, ProcessTreeGuard)> {
    #[cfg(windows)]
    {
        spawn_windows_job(command)
    }
    #[cfg(unix)]
    {
        isolate_process_tree(command);
        let child = command.spawn()?;
        let guard = ProcessTreeGuard::new(&child);
        Ok((child, guard))
    }
}

/// [`spawn_tree`]'s Windows half, for a caller that wants no process group on Unix.
#[cfg(windows)]
pub fn spawn_windows_job(
    command: &mut tokio::process::Command,
) -> std::io::Result<(tokio::process::Child, ProcessTreeGuard)> {
    const CREATE_SUSPENDED: u32 = 0x0000_0004;
    command.creation_flags(crate::process::creation_flags() | CREATE_SUSPENDED);
    let mut child = command.spawn()?;
    let guard = ProcessTreeGuard::new(&child);
    let resumed = child.raw_handle().is_some_and(win_job::resume_process);
    if !resumed {
        guard.kill();
        let _ = child.start_kill();
        return Err(std::io::Error::other("could not resume the new process"));
    }
    Ok((child, guard))
}

/// Unix's own half of the "sweep the tree on drop, not just on an explicit
/// kill" symmetry the Windows side gets for free from its Job Object's
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` — see this module's own doc.
/// Windows needs no equivalent `impl Drop for ProcessTreeGuard` of its own:
/// dropping the `job: Option<win_job::Job>` field already runs `Job`'s own
/// `Drop` (below), which closes the job handle and so triggers the exact
/// same sweep.
///
/// Known gap (Issue #246 re-review "c5", recorded only): the group id is
/// the child's pid, so if the child has exited and been reaped long enough
/// ago for the OS to hand that pid out again to a new process group
/// leader, this `kill(-pid)` would hit that unrelated group. The window is
/// small (the guard is dropped with its session, shortly after the child
/// is waited on) and pid reuse is slow on the platforms serpiff runs on.
#[cfg(unix)]
impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.pid {
            unix_kill::kill_process_group(pid);
        }
    }
}

/// The descendants of one process, noted down while it is still alive so
/// they can be killed after it is gone (docs/design.md §8 "Rust" → "止める
/// ときの子プロセス", Issue #277). Once the parent exits its children are
/// re-parented to launchd / init and can no longer be found by walking
/// from it, so [`DescendantSet::capture`] is called BEFORE stopping it and
/// [`DescendantSet::kill_survivors`] after. Unlike [`ProcessTreeGuard`]
/// this reaches only the processes below the root, never its process
/// group, so a daemon a build started in the same group (sccache) is not
/// taken down with them. Does nothing on Windows and on Unix flavours
/// other than macOS and Linux (no process list to walk).
#[derive(Debug, Default)]
pub struct DescendantSet {
    #[cfg(unix)]
    noted: Vec<unix_descendants::Proc>,
}

impl DescendantSet {
    /// Notes every current descendant of `root_pid` (pid plus start time,
    /// so a reused pid is never mistaken for the original).
    #[allow(unused_variables)]
    pub fn capture(root_pid: u32) -> Self {
        #[cfg(unix)]
        {
            let list = unix_descendants::list_processes();
            let noted = unix_descendants::descendants_in(&list, &[root_pid as i32])
                .into_iter()
                .collect();
            DescendantSet { noted }
        }
        #[cfg(not(unix))]
        {
            DescendantSet::default()
        }
    }

    /// Adds what `other` noted that this has not (same pid and start time),
    /// for a second look at the tree just before the process goes down.
    pub fn merge(&mut self, other: DescendantSet) {
        #[cfg(unix)]
        for p in other.noted {
            if !self.noted.contains(&p) {
                self.noted.push(p);
            }
        }
        #[cfg(not(unix))]
        let _ = other;
    }

    /// Kills what is left of the noted processes and of everything below
    /// them. Each round `SIGSTOP`s every still-alive noted process (same
    /// pid AND start time) and its current descendants, and goes again
    /// until a round finds nothing new (at most [`MAX_STOP_ROUNDS`]) — a
    /// stopped process cannot start another child, so a `cargo` is not
    /// able to spawn a new `rustc` while this walks. Then `SIGKILL`s all
    /// of them. Blocking (a few `/proc` reads or `proc_pidinfo` calls per
    /// round); returns at once when nothing was noted.
    ///
    /// Known gap: if serpiff itself exits between the `SIGSTOP`s and the
    /// `SIGKILL`s, the stopped processes stay stopped (no guard `Drop`
    /// continues or kills them). The window is a few milliseconds.
    pub fn kill_survivors(&self) {
        #[cfg(unix)]
        unix_descendants::stop_and_kill(&self.noted);
    }

    /// The noted processes as `(pid, start time)` pairs, for the orphan
    /// ledger ([`crate::orphans`], Issue #622). Empty where nothing is
    /// noted (Windows, other Unix flavours).
    pub(crate) fn entries(&self) -> Vec<(u32, u64)> {
        #[cfg(unix)]
        {
            self.noted.iter().map(|p| (p.pid as u32, p.start)).collect()
        }
        #[cfg(not(unix))]
        {
            Vec::new()
        }
    }

    /// The noted pids, for tests.
    #[cfg(all(unix, test))]
    fn pids(&self) -> Vec<i32> {
        self.noted.iter().map(|p| p.pid).collect()
    }
}

/// One reading of the process list, to answer several questions from the
/// same moment (Issue #622's snapshot). Empty where there is no process list
/// (Windows, other Unix flavours).
#[derive(Default)]
pub(crate) struct ProcessList {
    #[cfg(unix)]
    list: Vec<unix_descendants::Proc>,
}

impl ProcessList {
    /// Reads the list now. Blocking.
    pub(crate) fn read() -> Self {
        #[cfg(unix)]
        {
            ProcessList {
                list: unix_descendants::list_processes(),
            }
        }
        #[cfg(not(unix))]
        {
            ProcessList::default()
        }
    }

    /// Whether `(pid, start)` is in the list as the same process.
    #[allow(unused_variables)]
    pub(crate) fn contains(&self, pid: u32, start: u64) -> bool {
        #[cfg(unix)]
        {
            self.list
                .iter()
                .any(|p| p.pid as u32 == pid && p.start == start)
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    /// Every process below `pid` as `(pid, start time)` pairs.
    #[allow(unused_variables)]
    pub(crate) fn descendants(&self, pid: u32) -> Vec<(u32, u64)> {
        #[cfg(unix)]
        {
            unix_descendants::descendants_in(&self.list, &[pid as i32])
                .into_iter()
                .map(|p| (p.pid as u32, p.start))
                .collect()
        }
        #[cfg(not(unix))]
        {
            Vec::new()
        }
    }
}

/// The start time of process `pid` as the process list reports it (only
/// comparable with another start time read on the same OS), `None` when it
/// is gone, cannot be read, or this platform has no process list (Windows,
/// Unix flavours other than macOS and Linux). Blocking.
#[allow(unused_variables)]
pub(crate) fn process_start(pid: u32) -> Option<u64> {
    #[cfg(unix)]
    {
        unix_descendants::read_process(pid as i32).map(|p| p.start)
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// Kills what is left of the listed `(pid, start time)` pairs and of
/// everything below them, the same way [`DescendantSet::kill_survivors`]
/// does (stop, walk again, then `SIGKILL`; a pair whose start time no longer
/// matches is a reused pid and is left alone). Blocking.
#[allow(unused_variables)]
pub(crate) fn kill_listed(procs: &[(u32, u64)]) {
    #[cfg(unix)]
    {
        let noted: Vec<_> = procs
            .iter()
            .map(|&(pid, start)| unix_descendants::Proc {
                pid: pid as i32,
                ppid: 1,
                start,
            })
            .collect();
        unix_descendants::stop_and_kill(&noted);
    }
}

/// How many times [`DescendantSet::kill_survivors`] walks the tree again
/// after stopping something, so a fork bomb cannot keep it going forever.
#[cfg(unix)]
const MAX_STOP_ROUNDS: usize = 20;

#[cfg(unix)]
mod unix_descendants {
    use std::collections::{HashMap, HashSet};

    /// One process as the process list reports it. `start` is only
    /// comparable with another `start` of the same OS: microseconds since
    /// the epoch on macOS, clock ticks since boot on Linux.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    pub(super) struct Proc {
        pub(super) pid: i32,
        pub(super) ppid: i32,
        pub(super) start: u64,
    }

    /// Every process that can be read right now. Empty on a Unix without
    /// an implementation below.
    pub(super) fn list_processes() -> Vec<Proc> {
        #[cfg(target_os = "macos")]
        {
            list_macos()
        }
        #[cfg(target_os = "linux")]
        {
            list_linux()
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            Vec::new()
        }
    }

    /// Every process in `list` below any of `roots` (the roots themselves
    /// are not included), found by following ppid.
    pub(super) fn descendants_in(list: &[Proc], roots: &[i32]) -> Vec<Proc> {
        let mut children: HashMap<i32, Vec<Proc>> = HashMap::new();
        for p in list {
            children.entry(p.ppid).or_default().push(*p);
        }
        let mut out = Vec::new();
        let mut seen: HashSet<i32> = roots.iter().copied().collect();
        let mut queue: Vec<i32> = roots.to_vec();
        while let Some(pid) = queue.pop() {
            for child in children.get(&pid).into_iter().flatten() {
                if seen.insert(child.pid) {
                    out.push(*child);
                    queue.push(child.pid);
                }
            }
        }
        out
    }

    pub(super) fn stop_and_kill(noted: &[Proc]) {
        if noted.is_empty() {
            return;
        }
        for p in stop_all(noted, list_processes, read_process) {
            send(p.pid, libc::SIGKILL);
        }
    }

    /// SIGSTOPs the noted processes still alive and everything below them,
    /// until a round finds nothing new to try, and returns what was
    /// stopped. `list` and `reread` are the process list and the
    /// single-process read ([`list_processes`] / [`read_process`] outside
    /// tests).
    pub(super) fn stop_all(
        noted: &[Proc],
        list: impl Fn() -> Vec<Proc>,
        reread: impl Fn(i32) -> Option<Proc>,
    ) -> HashSet<Proc> {
        let mut stopped: HashSet<Proc> = HashSet::new();
        // Everything signalled (or refused) so far, so a pid that cannot be
        // stopped (EPERM) does not keep the rounds going.
        let mut tried: HashSet<Proc> = HashSet::new();
        for _ in 0..super::MAX_STOP_ROUNDS {
            let list = list();
            // The noted ones that are still the same process, plus
            // everything below them now.
            let alive: Vec<Proc> = noted
                .iter()
                .filter(|n| list.iter().any(|p| p.pid == n.pid && p.start == n.start))
                .copied()
                .collect();
            let roots: Vec<i32> = alive.iter().map(|p| p.pid).collect();
            let mut found = alive;
            found.extend(descendants_in(&list, &roots));
            let mut fresh = false;
            for p in found {
                if !tried.insert(p) {
                    continue;
                }
                fresh = true;
                if !send(p.pid, libc::SIGSTOP) {
                    continue;
                }
                // The pid may have been reused between the list and the
                // stop: read it again, and if it is a different process
                // let it go on and leave it out of the kill. (If the
                // process that took the pid over was stopped already, this
                // SIGCONT would wake it; that needs a reuse inside a few
                // microseconds, so it does not happen in practice. A
                // failed read means a zombie or an exited process, which
                // a SIGCONT does no harm to.)
                if reread(p.pid).is_some_and(|now| now.start == p.start) {
                    stopped.insert(p);
                } else {
                    send(p.pid, libc::SIGCONT);
                }
            }
            if !fresh {
                break;
            }
        }
        stopped
    }

    /// `false` when nothing was signalled — a refused pid, or one that is
    /// gone. Never signals pid 0 or 1 (a group / everyone / init) or this
    /// process itself.
    fn send(pid: i32, signal: libc::c_int) -> bool {
        if pid <= 1 || pid == std::process::id() as i32 {
            return false;
        }
        // SAFETY: `kill(2)` is safe with any pid/signal; a process that is
        // already gone just yields an error return (best-effort).
        unsafe { libc::kill(pid, signal) == 0 }
    }

    #[cfg(target_os = "macos")]
    fn list_macos() -> Vec<Proc> {
        // SAFETY: a null buffer with size 0 only asks how many pids there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return Vec::new();
        }
        // Room for processes started since the count was taken.
        let capacity = count as usize * 2 + 32;
        let mut pids = vec![0 as libc::pid_t; capacity];
        // SAFETY: the buffer holds `capacity` pids and its size in bytes is
        // passed alongside.
        let filled = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                (capacity * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
            )
        };
        if filled <= 0 {
            return Vec::new();
        }
        pids.truncate((filled as usize).min(capacity));
        pids.into_iter()
            .filter(|&pid| pid > 0)
            .filter_map(read_macos)
            .collect()
    }

    #[cfg(target_os = "macos")]
    fn read_macos(pid: i32) -> Option<Proc> {
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: `proc_bsdinfo` is plain integers and byte arrays, so
        // all-zero is a valid value.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        // SAFETY: `info` is `size` bytes, which is what `PROC_PIDTBSDINFO`
        // fills.
        let got = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                size,
            )
        };
        // A process that exited in between, or one that cannot be read.
        (got >= size).then(|| Proc {
            pid,
            ppid: info.pbi_ppid as i32,
            start: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
        })
    }

    /// One process by pid, `None` when it is gone or cannot be read.
    pub(super) fn read_process(pid: i32) -> Option<Proc> {
        #[cfg(target_os = "macos")]
        {
            read_macos(pid)
        }
        #[cfg(target_os = "linux")]
        {
            read_linux(pid)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = pid;
            None
        }
    }

    #[cfg(target_os = "linux")]
    fn list_linux() -> Vec<Proc> {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        entries
            .flatten()
            .filter_map(|entry| read_linux(entry.file_name().to_str()?.parse().ok()?))
            .collect()
    }

    #[cfg(target_os = "linux")]
    fn read_linux(pid: i32) -> Option<Proc> {
        // Bytes, not a `String`: the command name may not be UTF-8.
        let stat = std::fs::read(format!("/proc/{pid}/stat")).ok()?;
        let (ppid, start) = parse_linux_stat(&stat)?;
        Some(Proc { pid, ppid, start })
    }

    /// `(ppid, starttime)` from a `/proc/<pid>/stat` line. The command name
    /// (field 2) is in parentheses and may itself hold spaces, parentheses
    /// and bytes that are not UTF-8, so count from after the LAST `)`: the
    /// fields there start at the 3rd (state), which makes ppid the 2nd and
    /// starttime the 20th of the rest.
    #[cfg(any(target_os = "linux", test))]
    pub(super) fn parse_linux_stat(stat: &[u8]) -> Option<(i32, u64)> {
        let close = stat.iter().rposition(|&b| b == b')')?;
        let rest = String::from_utf8_lossy(&stat[close + 1..]);
        let mut fields = rest.split_whitespace();
        let ppid = fields.nth(1)?.parse().ok()?;
        let start = fields.nth(17)?.parse().ok()?;
        Some((ppid, start))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn parses_stat_with_odd_command_names() {
            // fields: 1 pid, 2 comm, 3 state, 4 ppid, ..., 22 starttime
            let tail = "S 42 1 1 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 987654 1000 10";
            let stat = format!("123 (a b) c) {tail}");
            assert_eq!(parse_linux_stat(stat.as_bytes()), Some((42, 987654)));
            assert_eq!(parse_linux_stat(b"garbage"), None);
            // A command name that is not UTF-8.
            let mut raw = b"123 (\xff\xfe) x) ".to_vec();
            raw.extend_from_slice(tail.as_bytes());
            assert_eq!(parse_linux_stat(&raw), Some((42, 987654)));
        }
    }
}

#[cfg(unix)]
mod unix_kill {
    /// Sends `SIGKILL` to the whole process GROUP `pid` belongs to (a
    /// negative pid is `kill(2)`'s own way of addressing a group, per
    /// POSIX) — `pid` must be one `isolate_process_tree` put in its OWN
    /// group (group id == pid) for this to affect only that tree and not
    /// serpiff's own group.
    pub(super) fn kill_process_group(pid: u32) {
        // SAFETY: `kill(2)` is safe to call with any pid/signal — worst
        // case (a nonexistent group, insufficient permission) is a `-1`
        // return this function doesn't check (best-effort, per
        // `ProcessTreeGuard::kill`'s own doc). `pid` fits in `libc::pid_t`
        // for any real process id.
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
}

#[cfg(windows)]
mod win_job {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};

    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };

    /// One Job Object, with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` set and a
    /// single process already assigned to it — see this module's parent
    /// doc for what that buys. The handle is an [`OwnedHandle`]: it is
    /// `Send + Sync`, and dropping it closes the job's last handle (which
    /// kills anything still running in it, whether or not `terminate` was
    /// ever called explicitly).
    pub(super) struct Job(OwnedHandle);

    /// Our own handle to the same process (same access), for stopping it when no job could be
    /// made.
    pub(super) fn duplicate(handle: RawHandle) -> Option<OwnedHandle> {
        use windows_sys::Win32::Foundation::{DUPLICATE_SAME_ACCESS, DuplicateHandle};
        use windows_sys::Win32::System::Threading::GetCurrentProcess;
        let mut out = std::ptr::null_mut();
        // SAFETY: `handle` is open; the pseudo handle of the current process is always valid.
        let ok = unsafe {
            let me = GetCurrentProcess();
            DuplicateHandle(me, handle, me, &mut out, 0, 0, DUPLICATE_SAME_ACCESS)
        };
        // SAFETY: on success `out` is a new handle only this function holds.
        (ok != 0 && !out.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(out) })
    }

    /// Stops the one process behind a handle from [`duplicate`].
    pub(super) fn terminate_process(handle: &OwnedHandle) {
        // SAFETY: the handle is open for as long as the reference lives.
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(handle.as_raw_handle(), 1);
        }
    }

    /// Resumes the (suspended, newly created) process behind `handle`: `NtResumeProcess`, which
    /// resumes all its threads. `false` when it fails.
    pub(super) fn resume_process(handle: RawHandle) -> bool {
        #[link(name = "ntdll", kind = "raw-dylib")]
        unsafe extern "system" {
            fn NtResumeProcess(process: *mut core::ffi::c_void) -> i32;
        }
        // SAFETY: `handle` is an open process handle with full access (the child's own); a
        // non-negative NTSTATUS is success.
        unsafe { NtResumeProcess(handle) >= 0 }
    }

    impl Job {
        /// `None` on any failure along the way (job creation, setting the
        /// limit, or assigning `process_handle`) — best-effort, per
        /// `ProcessTreeGuard::new`'s own doc; the job handle is closed
        /// (by the `OwnedHandle`'s drop) before returning `None`.
        pub(super) fn create_and_assign(process_handle: RawHandle) -> Option<Job> {
            // SAFETY: no attributes/name needed; a null name is
            // documented as valid (creates an unnamed job).
            let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if raw.is_null() {
                return None;
            }
            // SAFETY: `raw` is a valid, open handle this function alone owns.
            let job = unsafe { OwnedHandle::from_raw_handle(raw) };
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: `info` is a validly initialized (zeroed, then one
            // field set), correctly sized struct matching what this info
            // class expects; `job` is open.
            let set_ok = unsafe {
                SetInformationJobObject(
                    job.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if set_ok == 0 {
                return None;
            }
            // SAFETY: both handles are valid and open.
            let assign_ok =
                unsafe { AssignProcessToJobObject(job.as_raw_handle(), process_handle) };
            if assign_ok == 0 {
                return None;
            }
            Some(Job(job))
        }

        /// Kills every process currently in this job.
        pub(super) fn terminate(&self) {
            // SAFETY: the handle is valid and open for this struct's whole
            // lifetime (only closed when the `OwnedHandle` drops).
            unsafe {
                TerminateJobObject(self.0.as_raw_handle(), 1);
            }
        }
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    fn is_alive(pid: i32) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Waits for `sh -c 'sleep & sleep & wait'`'s two sleeps to show up.
    fn wait_for_sleepers(root: u32) -> DescendantSet {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let set = DescendantSet::capture(root);
            if set.pids().len() >= 2 {
                return set;
            }
            assert!(Instant::now() < deadline, "sleepers never appeared");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn captures_grandchildren_and_kills_them_after_the_parent_is_gone() {
        let mut parent = Command::new("sh")
            .args(["-c", "sleep 60 & sleep 60 & wait"])
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn sh");
        let set = wait_for_sleepers(parent.id());
        let pids = set.pids();
        assert!(!pids.contains(&(parent.id() as i32)));
        assert!(pids.iter().all(|&p| is_alive(p)));

        // The parent goes first; its sleepers are re-parented and can only
        // be found through the captured set.
        parent.kill().unwrap();
        parent.wait().unwrap();
        assert!(pids.iter().any(|&p| is_alive(p)));

        set.kill_survivors();
        let deadline = Instant::now() + Duration::from_secs(5);
        while pids.iter().any(|&p| is_alive(p)) {
            assert!(Instant::now() < deadline, "still alive: {pids:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn true_start(pid: i32) -> u64 {
        unix_descendants::read_process(pid)
            .expect("read process")
            .start
    }

    fn noted(pid: i32, start: u64) -> DescendantSet {
        DescendantSet {
            noted: vec![unix_descendants::Proc {
                pid,
                ppid: 1,
                start,
            }],
        }
    }

    #[test]
    fn a_reused_pid_with_another_start_time_is_left_alone() {
        let mut other = Command::new("sleep")
            .arg("60")
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = other.id() as i32;
        noted(pid, true_start(pid) + 1).kill_survivors();
        // Not killed (a killed child is a zombie `kill(pid, 0)` still
        // finds, so ask the child itself) and not left stopped.
        assert!(other.try_wait().unwrap().is_none());
        let mut status = 0;
        // SAFETY: `pid` is our own child; WNOHANG never blocks.
        let reported = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG | libc::WUNTRACED) };
        assert_eq!(reported, 0, "stopped or exited: status {status}");
        other.kill().unwrap();
        other.wait().unwrap();
    }

    #[test]
    fn a_noted_process_with_its_real_start_time_is_killed() {
        let mut other = Command::new("sleep")
            .arg("60")
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = other.id() as i32;
        noted(pid, true_start(pid)).kill_survivors();
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = other.try_wait().unwrap() {
                break status;
            }
            assert!(Instant::now() < deadline, "not killed");
            std::thread::sleep(Duration::from_millis(20));
        };
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }

    fn process_state(pid: i32) -> String {
        let out = Command::new("ps")
            .args(["-o", "state=", "-p", &pid.to_string()])
            .output()
            .expect("ps");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn a_pid_that_reads_back_with_another_start_time_is_not_killed() {
        let mut other = Command::new("sleep")
            .arg("60")
            .stdin(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = other.id() as i32;
        let real = unix_descendants::read_process(pid).expect("read process");
        let list = || vec![real];
        let other_process = |pid| {
            Some(unix_descendants::Proc {
                pid,
                ppid: 1,
                start: real.start + 1,
            })
        };
        // The list says it is the noted process; the read after the stop
        // says it is not: it is continued and left out.
        let stopped = unix_descendants::stop_all(&[real], list, other_process);
        assert!(stopped.is_empty());
        // Continued (not left in the stopped state `T`) and still running.
        let deadline = Instant::now() + Duration::from_secs(5);
        while process_state(pid).starts_with('T') {
            assert!(Instant::now() < deadline, "left stopped");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(other.try_wait().unwrap().is_none());
        // Same list, but the read agrees: it stays stopped for the kill.
        let stopped = unix_descendants::stop_all(&[real], list, unix_descendants::read_process);
        assert!(stopped.contains(&real));
        other.kill().unwrap();
        other.wait().unwrap();
    }

    #[test]
    fn merging_leaves_out_what_is_already_noted() {
        let one = unix_descendants::Proc {
            pid: 5,
            ppid: 1,
            start: 9,
        };
        let two = unix_descendants::Proc {
            pid: 6,
            ppid: 5,
            start: 9,
        };
        let reused = unix_descendants::Proc {
            pid: 5,
            ppid: 1,
            start: 10,
        };
        let mut set = DescendantSet { noted: vec![one] };
        set.merge(DescendantSet {
            noted: vec![one, two, reused],
        });
        assert_eq!(set.noted, vec![one, two, reused]);
    }

    #[test]
    fn nothing_noted_does_nothing() {
        DescendantSet::default().kill_survivors();
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::AsyncReadExt;

    /// `spawn_tree` starts the child suspended, puts it in the job and resumes it: it runs, and
    /// killing the tree also takes the grandchild (a `ping` holding the inherited stdout open),
    /// which shows as the pipe reaching EOF.
    ///
    /// `ping` by its full `%SystemRoot%\System32` path, not by name — see
    /// `serpiff_server::proc_tree::tests::killing_the_tree_takes_the_grandchild`'s own doc
    /// (the Windows twin of this test, in the crate that actually hit this): `cmd.exe`'s own
    /// external-command search breaks once `%PATH%` is unusually long, which has nothing to do
    /// with the Job Object/`NtResumeProcess` logic this test exists to check.
    #[tokio::test]
    async fn spawn_tree_runs_the_child_and_kill_takes_the_grandchild() {
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        let ping = format!("{system_root}\\System32\\ping.exe");
        let mut command = crate::process::tokio_command("cmd");
        command
            .args(["/c", &ping, "-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true);
        let (mut child, tree) = spawn_tree(&mut command).expect("cmd starts");
        let pid = child.id().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let mut seen = String::new();
        let mut buf = [0u8; 256];
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        // `ping`'s first line ("Pinging 127.0.0.1 …", in any language the address is in it) shows
        // the grandchild is running and holds the pipe.
        while !seen.contains("127.0.0.1") {
            let n = tokio::time::timeout_at(deadline, stdout.read(&mut buf))
                .await
                .expect("the resumed child prints")
                .unwrap();
            assert!(n > 0, "the pipe closed before the child printed");
            seen.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        assert!(pid_alive(pid));
        tree.kill();
        let mut rest = Vec::new();
        let eof =
            tokio::time::timeout(Duration::from_secs(10), stdout.read_to_end(&mut rest)).await;
        assert!(
            eof.is_ok(),
            "the pipe closes only when the grandchild is dead too"
        );
        let _ = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
        assert!(!pid_alive(pid));
    }

    #[test]
    fn pid_zero_is_not_alive_and_this_process_is() {
        assert!(!pid_alive(0));
        assert!(pid_alive(std::process::id()));
    }
}
