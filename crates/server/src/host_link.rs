//! The server's way to its pty host, shared by what lives in it: the terminals'
//! shells ([`TerminalHub`](crate::terminal::TerminalHub), docs/design.md §99)
//! and the chats' `claude` processes
//! ([`ClaudeChatHub`](crate::claude_chat::ClaudeChatHub), §101).
//!
//! The host runs inside this process, on a task of the runtime the link is
//! first used in, or (the app on macOS, [`HostLink::with_external`]) in a
//! process of its own that outlives the server. The link makes the client on
//! first use, makes it again when the connection to a host process was lost,
//! and runs what the hubs registered ([`HostLink::on_connect`]) against every
//! host it connects to, before any request of the hubs can use the client.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
#[cfg(target_os = "macos")]
use std::time::Duration;

use crate::pty_host::{self, ClientEnd, HostClient, PtyHost, ShellSpec};

/// After a host process could not be reached again, how long the next
/// operations fail at once instead of trying again.
#[cfg(target_os = "macos")]
const RECONNECT_BACKOFF: Duration = Duration::from_secs(2);

/// How long the server's shutdown waits, all in all, for the host process to
/// close the connection after it was told to end (inside the app's exit
/// deadline of 5 seconds).
#[cfg(target_os = "macos")]
pub(crate) const HOST_END_WAIT: Duration = Duration::from_secs(3);

/// What runs against a host the link just connected to: the client, and
/// whether it is the first connection of the link (the server's start, when a
/// host left by an earlier server may hold what this one takes over) or a
/// later one (after the connection was lost).
pub type ConnectHook =
    Arc<dyn Fn(Arc<HostClient>, bool) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// What the link talks to, until the first request starts it (a runtime is
/// needed for that, and a link may be made outside one).
enum Source {
    /// A host of this process, to be served over an in-memory transport.
    InProcess(Arc<PtyHost>),
    /// A transport made by the caller.
    Transport(ClientEnd),
    /// A host process, connected to (and started if need be) when the link
    /// starts and again whenever the connection is found gone. If that fails
    /// the link turns to a host of this process.
    #[cfg(target_os = "macos")]
    External(Arc<pty_host::external::External>),
    /// Started: a client that died stays dead (there is nothing to connect to
    /// again), except for a host of this process, which is made again.
    Started,
}

/// See the module's documentation. One per server, shared by the hubs.
pub struct HostLink {
    /// Held while a client is made, so that one connection is made at a time.
    source: tokio::sync::Mutex<Source>,
    /// The client in use; replaced when the connection to a host process was
    /// lost and made again.
    client: RwLock<Option<Arc<HostClient>>>,
    /// Whether the client is connected to a host process.
    external: AtomicBool,
    /// How many clients were made: 0 until the first.
    connects: AtomicU64,
    /// When the last attempt to reach the host process again failed.
    #[cfg(target_os = "macos")]
    last_failure: Mutex<Option<std::time::Instant>>,
    /// The shell a host of this process is made with, again if it was lost:
    /// `Some` for a link that was made with one.
    in_process_shell: Option<ShellSpec>,
    /// The host of this process in use: its processes go with the link.
    in_process: Mutex<Option<Arc<PtyHost>>>,
    /// Set when the server ends (or lets go of the host): nothing is
    /// connected to any more.
    closed: AtomicBool,
    hooks: Mutex<Vec<ConnectHook>>,
}

impl Drop for HostLink {
    fn drop(&mut self) {
        // Lets go of the host: a socket closes (the host process keeps its
        // shells and processes), and a host in this process loses its only
        // client, with the processes it started.
        if let Some(client) = self.started() {
            client.close();
        }
        if let Some(host) = self
            .in_process
            .get_mut()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            host.kill_pipes_now();
        }
    }
}

impl HostLink {
    fn new(source: Source, in_process_shell: Option<ShellSpec>) -> Arc<Self> {
        Arc::new(HostLink {
            source: tokio::sync::Mutex::new(source),
            client: RwLock::new(None),
            external: AtomicBool::new(false),
            connects: AtomicU64::new(0),
            #[cfg(target_os = "macos")]
            last_failure: Mutex::new(None),
            in_process_shell,
            in_process: Mutex::new(None),
            closed: AtomicBool::new(false),
            hooks: Mutex::new(Vec::new()),
        })
    }

    /// A host of this process, running `shell` for the terminals.
    pub fn in_process(shell: ShellSpec) -> Arc<Self> {
        Self::new(Source::InProcess(PtyHost::new(shell.clone())), Some(shell))
    }

    /// A host of this process that is given, and not made again (tests).
    #[doc(hidden)]
    pub fn with_host(host: Arc<PtyHost>) -> Arc<Self> {
        Self::new(Source::InProcess(host), None)
    }

    /// A host at the other end of `end` (tests).
    #[doc(hidden)]
    pub fn with_transport(end: ClientEnd) -> Arc<Self> {
        Self::new(Source::Transport(end), None)
    }

    /// A host process of its own (docs/design.md §99): found at `external`'s
    /// socket and started there if it is not running.
    /// [`start`](Self::start) it before the first request.
    #[cfg(target_os = "macos")]
    pub fn with_external(external: pty_host::external::External) -> Arc<Self> {
        Self::new(Source::External(Arc::new(external)), None)
    }

    /// Registers what runs against every host process connected to (at the
    /// start and after the connection was lost; not for a host of this
    /// process, which starts empty), in the order of the registrations, before
    /// the client is given to anyone. Set before [`start`](Self::start).
    pub fn on_connect<F, Fut>(&self, hook: F)
    where
        F: Fn(Arc<HostClient>, bool) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.hooks
            .lock()
            .unwrap()
            .push(Arc::new(move |client, first| {
                Box::pin(hook(client, first)) as Pin<Box<dyn Future<Output = ()> + Send>>
            }));
    }

    /// The client in use, if any.
    pub fn started(&self) -> Option<Arc<HostClient>> {
        self.client
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Waits (at most `wait`) for the host to answer a request sent now: it handles what came
    /// before it, so the notifications sent earlier are in when this returns.
    pub async fn sync(&self, wait: Duration) {
        if let Some(client) = self.started().filter(|c| !c.is_dead()) {
            let _ = tokio::time::timeout(wait, client.list_pipes()).await;
        }
    }

    /// Kills the processes with pipes of a host of this process, at once (nothing for a host
    /// process of its own: that one is told to end).
    pub(crate) fn kill_in_process_pipes(&self) {
        let host = self
            .in_process
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(host) = host {
            host.kill_pipes_now();
        }
    }

    /// Whether the processes are in a host process of their own.
    pub fn is_external(&self) -> bool {
        self.external.load(Ordering::SeqCst)
    }

    /// Whether a client was made yet.
    pub fn was_started(&self) -> bool {
        self.connects.load(Ordering::SeqCst) > 0
    }

    /// The client; made on first use (needs a tokio runtime then) and, for a
    /// host process, made again when the connection to it is gone. If a host
    /// process cannot be reached again the client returned is dead (its
    /// requests fail) and the next call tries again; only the very first
    /// connection falls back to a host in this process.
    pub async fn client(&self) -> Arc<HostClient> {
        self.client_with(false).await
    }

    /// Connects to the host now (the first request would otherwise), so that
    /// what [`on_connect`](Self::on_connect) registered has run before any
    /// request.
    pub async fn start(&self) {
        self.client().await;
    }

    /// [`client`](Self::client); `force` also tries to connect again right
    /// after a connection failed (what a stop does: it must reach the host).
    pub async fn client_with(&self, force: bool) -> Arc<HostClient> {
        let alive = |client: Option<Arc<HostClient>>| client.filter(|c| !c.is_dead());
        if let Some(client) = alive(self.started()) {
            return client;
        }
        let mut source = self.source.lock().await;
        if let Some(client) = alive(self.started()) {
            return client;
        }
        // Nothing is connected to once the server is shutting down: it would
        // leave an empty host behind, or (an old server finishing) take the
        // connection of the new one.
        #[cfg(target_os = "macos")]
        if matches!(&*source, Source::External(_)) && self.closed.load(Ordering::SeqCst) {
            return HostClient::new(tokio::sync::mpsc::unbounded_channel().0);
        }
        #[cfg(target_os = "macos")]
        if !force
            && self.was_started()
            && matches!(&*source, Source::External(_))
            && self
                .last_failure
                .lock()
                .unwrap()
                .is_some_and(|at| at.elapsed() < RECONNECT_BACKOFF)
        {
            return HostClient::new(tokio::sync::mpsc::unbounded_channel().0);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = force;
        let first = !self.was_started();
        let mut timeouts = true;
        let end = match std::mem::replace(&mut *source, Source::Started) {
            Source::Started => {
                // A host of this process that was lost is made again (its
                // processes went with it); anything else stays dead.
                match &self.in_process_shell {
                    Some(shell) => {
                        timeouts = false;
                        self.make_in_process(PtyHost::new(shell.clone()))
                    }
                    None => {
                        return self.started().expect("a started link has a client");
                    }
                }
            }
            Source::InProcess(host) => {
                timeouts = false;
                self.make_in_process(host)
            }
            Source::Transport(end) => end,
            #[cfg(target_os = "macos")]
            Source::External(external) => match external.connect().await {
                Ok(connected) => {
                    self.external.store(true, Ordering::SeqCst);
                    *source = Source::External(external);
                    *self.last_failure.lock().unwrap() = None;
                    connected.end
                }
                Err(e) if self.was_started() => {
                    tracing::warn!(
                        error = %format!("{e:#}"),
                        "the pty host process cannot be reached again"
                    );
                    *source = Source::External(external);
                    *self.last_failure.lock().unwrap() = Some(std::time::Instant::now());
                    // Not kept: a later operation tries again.
                    return HostClient::new(tokio::sync::mpsc::unbounded_channel().0);
                }
                Err(e) => {
                    // A terminal in this process is better than none.
                    tracing::warn!(
                        error = %format!("{e:#}"),
                        "the pty host process is not usable; the terminal runs inside the server"
                    );
                    self.external.store(false, Ordering::SeqCst);
                    timeouts = false;
                    self.make_in_process(PtyHost::new(ShellSpec::system_default()))
                }
            },
        };
        let client = HostClient::with_close(end.tx, end.close, timeouts);
        tokio::spawn(Arc::clone(&client).run(end.rx));
        // What the hubs check of the host comes before anything else can use
        // the client: a request that got in between could attach to a shell
        // or a process the check is about to stop. (Others wait for
        // `source`.)
        if self.is_external() {
            let hooks: Vec<ConnectHook> = self.hooks.lock().unwrap().clone();
            for hook in hooks {
                hook(Arc::clone(&client), first).await;
            }
        }
        *self.client.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&client));
        self.connects.fetch_add(1, Ordering::SeqCst);
        client
    }

    /// Serves `host` over an in-memory transport and remembers it, so that
    /// its processes go with the link (and with the host it replaces).
    fn make_in_process(&self, host: Arc<PtyHost>) -> ClientEnd {
        let (client_end, host_end) = pty_host::in_memory();
        tokio::spawn(Arc::clone(&host).serve(host_end));
        let old = self.in_process.lock().unwrap().replace(host);
        if let Some(old) = old {
            // Its processes have no one to tell: they would run on unseen.
            old.kill_pipes_now();
        }
        client_end
    }

    /// Lets go of a host process without stopping anything (the server ends
    /// for an update, docs/design.md §99): nothing connects again, and the
    /// connection closes; the host keeps its shells and processes and waits
    /// for the next server. Returns `false`, and does nothing, unless they are
    /// in a host process (a host of this process ends with it).
    pub fn detach(&self) -> bool {
        if !self.is_external() {
            return false;
        }
        // Closed first, so that nothing connects again and takes the
        // connection of the server that is starting.
        self.closed.store(true, Ordering::SeqCst);
        if let Some(client) = self.started() {
            client.close();
        }
        true
    }

    /// Marks the server as ending: no host process is connected to from now
    /// on.
    pub(crate) fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// Tells a host process that is running, but not connected to, to end
    /// (the server's shutdown after the connection was lost). Never starts
    /// one.
    #[cfg(target_os = "macos")]
    pub(crate) async fn shut_down_running(&self) {
        let source = self.source.lock().await;
        if let Source::External(external) = &*source {
            let external = Arc::clone(external);
            drop(source);
            external.shut_down_running().await;
        }
    }
}
