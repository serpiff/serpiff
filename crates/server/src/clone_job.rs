//! Cloning a repository from a URL, in the background (docs/design.md §78,
//! Issue #1372).
//!
//! [`CloneHub`] owns the jobs, like [`crate::setup_script::SetupHub`] owns the
//! setup runs. A job is a task that runs `git clone` ([`serpiff_core::clone`]),
//! keeps the last progress line, and on success registers the clone with
//! [`serpiff_core::session::SessionService::register_repo`].
//!
//! [`CloneHub::start`] makes the destination folder itself, with
//! `create_dir`, which fails if anything is there: that is how a destination
//! is taken atomically, so two jobs (or a job and a user who made the folder a
//! moment earlier) never share one. git clones into the empty folder. The
//! folder is the job's own for as long as it runs: a cancel, a failed clone and
//! a server shutdown remove it, contents and all, and nothing else is ever
//! removed. A job that ends `succeeded` leaves it.
//!
//! A finished job stays in the hub for [`KEEP_FINISHED_FOR`] (at most
//! [`MAX_FINISHED`] of them) so the web can read how it ended.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serpiff_core::clone::{CloneEnd, clone_repo};
use serpiff_core::session::SessionService;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::blocking_core;

/// How long a finished job is kept.
pub const KEEP_FINISHED_FOR: Duration = Duration::from_secs(10 * 60);

/// The most finished jobs kept; the oldest go first.
pub const MAX_FINISHED: usize = 50;

/// How long [`CloneHub::cancel`] waits for the job to end after stopping it.
const CANCEL_WAIT: Duration = Duration::from_secs(15);

/// Where a job is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CloneState {
    /// git is running (or the clone is being registered).
    Running,
    /// Cloned and registered; `repo_id` is set.
    Succeeded,
    /// git or the registration failed; `error` is set.
    Failed,
    /// Cancelled; the folder is gone.
    Cancelled,
}

/// What `GET /api/repos/clone/{job}` returns.
#[derive(Debug, Clone, Serialize)]
pub struct CloneStatus {
    /// Where the job is.
    pub state: CloneState,
    /// The last line git wrote to stderr (`""` before the first).
    pub progress: String,
    /// What went wrong, when `state` is `failed`.
    pub error: Option<String>,
    /// The registered repository, when `state` is `succeeded`.
    pub repo_id: Option<i64>,
}

struct Job {
    cancel: CancellationToken,
    status: Mutex<CloneStatus>,
    finished_at: Mutex<Option<Instant>>,
    /// `true` once the job has stored its end.
    done: watch::Receiver<bool>,
}

impl Job {
    fn status(&self) -> CloneStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn finish(&self, state: CloneState, error: Option<String>, repo_id: Option<i64>) {
        {
            let mut status = self.status.lock().unwrap_or_else(|e| e.into_inner());
            status.state = state;
            status.error = error;
            status.repo_id = repo_id;
        }
        *self.finished_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    }
}

/// Why [`CloneHub::start`] did not start a job.
#[derive(Debug)]
pub enum StartError {
    /// The destination exists (made by someone else, or by a running job).
    PathExists,
    /// The server is stopping.
    Closed,
    /// The destination could not be made.
    Io(std::io::Error),
}

/// The clone jobs.
#[derive(Default)]
pub struct CloneHub {
    jobs: Mutex<HashMap<u64, Arc<Job>>>,
    next: AtomicU64,
    /// The destinations of the jobs that are running.
    active: Mutex<HashSet<PathBuf>>,
    /// Cancelled by [`CloneHub::stop_all`]: no job starts after that. Every
    /// job's token is a child of this one.
    cancel: CancellationToken,
    /// Tests: environment variables for the child (git configuration through
    /// `GIT_CONFIG_*`), so `url.<local repository>.insteadOf` sends the GitHub
    /// URL to a local one. Nothing in the server sets it.
    git_env: Mutex<Vec<(String, String)>>,
}

impl CloneHub {
    /// Gives every git child started from now on `config` as git
    /// configuration (`(key, value)`, set through `GIT_CONFIG_*`), e.g.
    /// `("url.file:///x/.insteadOf", "https://github.com/")`, and a git that
    /// reads neither the user's nor the system's configuration. For tests; the
    /// URL given to `POST /api/repos/clone` is validated all the same.
    ///
    /// A test may pass as far as `protocol.ext.allow` (to run an `ext::`
    /// transport as a command). Never call this from a production path.
    #[doc(hidden)]
    pub fn set_git_config(&self, config: &[(&str, &str)]) {
        let mut env = vec![
            ("GIT_CONFIG_GLOBAL".to_string(), "/dev/null".to_string()),
            ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
            ("GIT_CONFIG_COUNT".to_string(), config.len().to_string()),
        ];
        for (i, (key, value)) in config.iter().enumerate() {
            env.push((format!("GIT_CONFIG_KEY_{i}"), key.to_string()));
            env.push((format!("GIT_CONFIG_VALUE_{i}"), value.to_string()));
        }
        *self.git_env.lock().unwrap_or_else(|e| e.into_inner()) = env;
    }

    fn prune(&self) {
        let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let mut finished: Vec<(u64, Instant)> = Vec::new();
        for (id, job) in jobs.iter() {
            if let Some(at) = *job.finished_at.lock().unwrap_or_else(|e| e.into_inner()) {
                finished.push((*id, at));
            }
        }
        finished.sort_by_key(|(_, at)| *at);
        let excess = finished.len().saturating_sub(MAX_FINISHED);
        for (i, (id, at)) in finished.iter().enumerate() {
            if i < excess || now.saturating_duration_since(*at) > KEEP_FINISHED_FOR {
                jobs.remove(id);
            }
        }
    }

    fn job(&self, id: u64) -> Option<Arc<Job>> {
        self.jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&id)
            .cloned()
    }

    /// The job's state, or `None` for a job that never was or was dropped.
    pub fn get(&self, id: u64) -> Option<CloneStatus> {
        self.prune();
        self.job(id).map(|job| job.status())
    }

    /// Makes `<parent>/<name>` and starts cloning `url` into it; returns the
    /// job's id. The caller has checked that `parent` is an absolute folder.
    pub fn start(
        self: &Arc<Self>,
        service: Arc<SessionService>,
        url: String,
        parent: PathBuf,
        name: String,
    ) -> Result<u64, StartError> {
        self.prune();
        let dest = parent.join(&name);
        let (id, job, done_tx) = {
            let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if self.cancel.is_cancelled() {
                return Err(StartError::Closed);
            }
            if active.contains(&dest) {
                return Err(StartError::PathExists);
            }
            // The one atomic step: whoever makes the folder owns it.
            match std::fs::create_dir(&dest) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    return Err(StartError::PathExists);
                }
                Err(e) => return Err(StartError::Io(e)),
            }
            active.insert(dest.clone());
            // Registered under the same lock `stop_all` closes the hub with,
            // so a job is either refused above or seen by `stop_all`.
            let (done_tx, done) = watch::channel(false);
            let job = Arc::new(Job {
                cancel: self.cancel.child_token(),
                status: Mutex::new(CloneStatus {
                    state: CloneState::Running,
                    progress: String::new(),
                    error: None,
                    repo_id: None,
                }),
                finished_at: Mutex::new(None),
                done,
            });
            let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
            self.jobs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id, Arc::clone(&job));
            (id, job, done_tx)
        };
        let env = self
            .git_env
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let hub = Arc::clone(self);
        tokio::spawn(async move {
            run(&job, &service, &url, &parent, &name, &env).await;
            hub.active
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&dest);
            let _ = done_tx.send(true);
        });
        Ok(id)
    }

    /// Stops every job (their folders go), waits for them, and refuses new
    /// ones: the server is shutting down.
    pub async fn stop_all(&self) {
        let jobs: Vec<Arc<Job>> = {
            let _guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
            self.cancel.cancel();
            self.jobs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .values()
                .cloned()
                .collect()
        };
        for job in jobs {
            let mut done = job.done.clone();
            let _ = tokio::time::timeout(CANCEL_WAIT, done.wait_for(|d| *d)).await;
        }
    }

    /// Stops job `id`, waits (a while) for it to end, and returns its state;
    /// `None` for an unknown job. A job that already ended is left as it is.
    pub async fn cancel(&self, id: u64) -> Option<CloneStatus> {
        let job = self.job(id)?;
        job.cancel.cancel();
        let mut done = job.done.clone();
        let _ = tokio::time::timeout(CANCEL_WAIT, done.wait_for(|d| *d)).await;
        Some(job.status())
    }
}

async fn run(
    job: &Arc<Job>,
    service: &Arc<SessionService>,
    url: &str,
    parent: &std::path::Path,
    name: &str,
    env: &[(String, String)],
) {
    let dest = parent.join(name);
    let envs: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let progress_job = Arc::clone(job);
    let result = clone_repo(
        url,
        parent,
        name,
        &envs,
        move |line| {
            progress_job
                .status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .progress = line.to_string();
        },
        job.cancel.cancelled(),
    )
    .await;
    match result {
        Ok(CloneEnd::Done) if !job.cancel.is_cancelled() => {
            let path = dest.clone();
            match blocking_core(service, move |s| s.register_repo(&path, None)).await {
                Ok(record) => job.finish(CloneState::Succeeded, None, Some(record.id.0)),
                Err(serpiff_core::Error::RepoAlreadyRegistered { existing, .. }) => {
                    job.finish(CloneState::Succeeded, None, Some(existing.0))
                }
                Err(e) => {
                    // The clone is of no use without its row, and a folder
                    // left behind would make the next try a 409.
                    remove_dest(&dest).await;
                    job.finish(CloneState::Failed, Some(e.to_string()), None);
                }
            }
        }
        Ok(CloneEnd::Done) | Ok(CloneEnd::Cancelled) => {
            remove_dest(&dest).await;
            job.finish(CloneState::Cancelled, None, None);
        }
        Err(e) => {
            // git removes what a failed clone made; if something is left,
            // it is ours (the destination did not exist before).
            remove_dest(&dest).await;
            // Only what git said: `Error::Git`'s own text starts with the arguments.
            let message = match e {
                serpiff_core::Error::Git { stderr, .. } => stderr,
                other => other.to_string(),
            };
            job.finish(CloneState::Failed, Some(message), None);
        }
    }
}

/// Removes the folder a clone made (once more if the first try failed: a
/// killed git's helper may have written into it meanwhile).
async fn remove_dest(dest: &std::path::Path) {
    for _ in 0..2 {
        match tokio::fs::remove_dir_all(dest).await {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) => {
                tracing::warn!(path = %dest.display(), error = %e, "could not remove the folder of a clone that did not finish");
            }
        }
    }
}
