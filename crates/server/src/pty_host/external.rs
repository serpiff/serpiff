//! The server's way to a pty host in another process (docs/design.md §99
//! "起動", "版の交わし"): connects to its socket, starts the host if nobody
//! listens, exchanges versions and replaces a host that is too old.
//!
//! Only macOS, like [`daemon`](super::daemon).

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use tokio::net::UnixStream;

use super::daemon::{socket_path, socket_path_fits};
use super::peer::check_peer_user;
use super::protocol::PROTOCOL_VERSION;
use super::transport::ClientEnd;
use super::wire::{self, Confirm, Frame, Hello, HelloReply};

/// How long a started host has to listen.
const START_TIMEOUT: Duration = Duration::from_secs(10);
const START_POLL: Duration = Duration::from_millis(50);

/// How long the host has to answer the hello.
/// (The host may first spend its `REPLACE_TIMEOUT` on the connection it
/// replaces.)
const HELLO_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a host told to shut down has to close the connection.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(20);

/// What to do with the host that answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Use it, with its shells.
    Adopt,
    /// Stop it and start a new one.
    Replace,
}

/// docs/design.md §99 "版の交わし": a host of another protocol is replaced; so
/// is one of another app version that holds no shell (an old host's code
/// must not stay for ever).
pub fn decide(local: &Hello, host: &HelloReply) -> Decision {
    let other_protocol = host.protocol != local.protocol;
    let old_and_empty = host.shells == 0 && host.app_version != local.app_version;
    if other_protocol || old_and_empty {
        Decision::Replace
    } else {
        Decision::Adopt
    }
}

/// A connection to a host.
pub struct Connected {
    pub end: ClientEnd,
    /// How many shells the host had when it was connected to.
    pub shells: u64,
}

type Launch = Box<dyn Fn() -> io::Result<()> + Send + Sync>;

/// Where the host is and how to start one.
pub struct External {
    socket: PathBuf,
    hello: Hello,
    launch: Launch,
}

impl External {
    /// For the app: the host is this executable run with `--pty-host`, its
    /// socket under `state_dir` and its log `pty-host.log` there. `Err` if
    /// the socket path cannot be bound (too long for `sun_path`).
    pub fn for_app(state_dir: &Path) -> anyhow::Result<External> {
        let socket = socket_path(state_dir);
        anyhow::ensure!(
            socket_path_fits(&socket),
            "the pty host's socket path is too long: {}",
            socket.display()
        );
        let exe = std::env::current_exe().context("the app's executable path")?;
        let log = state_dir.join("pty-host.log");
        let launch_socket = socket.clone();
        Ok(External::new(
            socket,
            env!("CARGO_PKG_VERSION"),
            Box::new(move || spawn_host_process(&exe, &launch_socket, &log)),
        ))
    }

    /// A host reached on `socket`, started by `launch` (tests start it in
    /// the test's own process).
    #[doc(hidden)]
    pub fn new(socket: PathBuf, app_version: &str, launch: Launch) -> External {
        External {
            socket,
            hello: Hello {
                protocol: PROTOCOL_VERSION,
                app_version: app_version.to_string(),
            },
            launch,
        }
    }

    /// Connects to the host, starting it first if none listens, and
    /// replacing it when [`decide`] says so.
    pub async fn connect(&self) -> anyhow::Result<Connected> {
        let mut replaced = false;
        loop {
            let mut stream = self.dial().await?;
            let reply = self.hello(&mut stream).await?;
            match decide(&self.hello, &reply) {
                Decision::Adopt => {
                    tracing::info!(
                        protocol = reply.protocol,
                        version = %reply.app_version,
                        shells = reply.shells,
                        "connected to the pty host"
                    );
                    let (read, write) = stream.into_split();
                    return Ok(Connected {
                        end: wire::client_end(read, write),
                        shells: reply.shells,
                    });
                }
                Decision::Replace => {
                    anyhow::ensure!(
                        !replaced,
                        "the pty host just started does not match this version either"
                    );
                    replaced = true;
                    tracing::info!(
                        host_protocol = reply.protocol,
                        host_version = %reply.app_version,
                        host_shells = reply.shells,
                        "replacing the pty host"
                    );
                    self.shut_down(stream).await?;
                }
            }
        }
    }

    /// A stream to the socket; starts the host if the file is missing or
    /// nobody listens on it.
    async fn dial(&self) -> anyhow::Result<UnixStream> {
        let stream = self.dial_or_start().await?;
        self.check_host(&stream)?;
        Ok(stream)
    }

    /// Whether the other end is a process of this user. Not its executable:
    /// after an update the host that is still running was started from the
    /// old app, whose path is gone (docs/design.md §99).
    fn check_host(&self, stream: &UnixStream) -> anyhow::Result<()> {
        check_peer_user(stream)
            .map_err(|why| anyhow::anyhow!("the socket's other end is not the pty host: {why}"))
    }

    async fn dial_or_start(&self) -> anyhow::Result<UnixStream> {
        match UnixStream::connect(&self.socket).await {
            Ok(stream) => return Ok(stream),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) => {}
            Err(e) => return Err(e).context("connecting to the pty host"),
        }
        tracing::info!(socket = %self.socket.display(), "starting the pty host");
        if let Err(e) = (self.launch)() {
            tracing::error!(error = %e, "the pty host process could not be started");
            return Err(e).context("starting the pty host");
        }
        let deadline = tokio::time::Instant::now() + START_TIMEOUT;
        loop {
            tokio::time::sleep(START_POLL).await;
            match UnixStream::connect(&self.socket).await {
                Ok(stream) => return Ok(stream),
                Err(e) if tokio::time::Instant::now() < deadline => {
                    tracing::debug!(error = %e, "the pty host is not listening yet");
                }
                Err(e) => return Err(e).context("the started pty host does not listen"),
            }
        }
    }

    /// Ends a host that is running, if one is (the server's shutdown): never
    /// starts one. Returns once the host closed the connection.
    pub async fn shut_down_running(&self) {
        let Ok(mut stream) = UnixStream::connect(&self.socket).await else {
            return;
        };
        let result = async {
            self.check_host(&stream)?;
            self.hello(&mut stream).await?;
            self.shut_down(stream).await
        }
        .await;
        if let Err(e) = result {
            tracing::warn!(error = %format!("{e:#}"), "the pty host was not told to end");
        }
    }

    async fn hello(&self, stream: &mut UnixStream) -> anyhow::Result<HelloReply> {
        let exchange = async {
            wire::write_frame(stream, &Frame::Hello(self.hello.clone())).await?;
            wire::read_frame(stream).await
        };
        match tokio::time::timeout(HELLO_TIMEOUT, exchange).await {
            Ok(Ok(Frame::HelloReply(reply))) => {
                // The host looks at who writes this (docs/design.md §99).
                let confirm = Frame::Confirm(Confirm {
                    nonce: reply.nonce.clone(),
                });
                wire::write_frame(stream, &confirm).await?;
                Ok(reply)
            }
            Ok(Ok(_)) => anyhow::bail!("the pty host answered with something else than a reply"),
            Ok(Err(e)) => Err(e).context("exchanging versions with the pty host"),
            Err(_) => anyhow::bail!("the pty host did not answer the hello"),
        }
    }

    /// Tells the host to stop every shell and end, and waits until it closed
    /// the connection (it removes its socket first).
    async fn shut_down(&self, mut stream: UnixStream) -> anyhow::Result<()> {
        wire::write_frame(&mut stream, &Frame::Shutdown).await?;
        let wait = async {
            // Until the end of the stream.
            while wire::read_frame(&mut stream).await.is_ok() {}
        };
        tokio::time::timeout(SHUTDOWN_TIMEOUT, wait)
            .await
            .map_err(|_| anyhow::anyhow!("the old pty host did not end"))
    }
}

/// `POSIX_SPAWN_SETSID` (not in the libc crate for macOS).
const POSIX_SPAWN_SETSID: libc::c_short = 0x0400;
const POSIX_SPAWN_SETSIGDEF: libc::c_short = 0x0004;
const POSIX_SPAWN_SETSIGMASK: libc::c_short = 0x0008;

/// Starts `exe --pty-host <socket> <log>` as a process of its own (its own
/// session, stdio on `/dev/null`) that outlives this one; the environment is
/// inherited.
///
/// `posix_spawn` with `POSIX_SPAWN_CLOEXEC_DEFAULT`: the host gets only the
/// three descriptors named here, not whatever another thread of the server
/// just opened (macOS has no `SOCK_CLOEXEC`, so a socket exists for a moment
/// without close-on-exec).
fn spawn_host_process(exe: &Path, socket: &Path, log: &Path) -> io::Result<()> {
    use std::ffi::{CString, OsString};
    use std::os::unix::ffi::{OsStrExt, OsStringExt};

    fn c(bytes: Vec<u8>) -> io::Result<CString> {
        CString::new(bytes).map_err(|_| io::Error::other("a NUL in a spawn argument"))
    }
    let program = c(exe.as_os_str().as_bytes().to_vec())?;
    let argv = [
        program.clone(),
        c(b"--pty-host".to_vec())?,
        c(socket.as_os_str().as_bytes().to_vec())?,
        c(log.as_os_str().as_bytes().to_vec())?,
    ];
    let envp = std::env::vars_os()
        .filter_map(|(key, value)| {
            let mut entry: OsString = key;
            entry.push("=");
            entry.push(value);
            CString::new(entry.into_vec()).ok()
        })
        .collect::<Vec<_>>();
    let argv_ptrs: Vec<*mut libc::c_char> = argv
        .iter()
        .map(|a| a.as_ptr().cast_mut())
        .chain([std::ptr::null_mut()])
        .collect();
    let envp_ptrs: Vec<*mut libc::c_char> = envp
        .iter()
        .map(|a| a.as_ptr().cast_mut())
        .chain([std::ptr::null_mut()])
        .collect();

    // SAFETY: the attribute and the file actions are initialized before use
    // and destroyed after; the argument arrays are NUL-terminated and outlive
    // the call.
    let pid = unsafe {
        let mut attr: libc::posix_spawnattr_t = std::mem::zeroed();
        let mut actions: libc::posix_spawn_file_actions_t = std::mem::zeroed();
        let mut rc = libc::posix_spawnattr_init(&mut attr);
        if rc == 0 {
            rc = libc::posix_spawn_file_actions_init(&mut actions);
            if rc != 0 {
                libc::posix_spawnattr_destroy(&mut attr);
                return Err(io::Error::from_raw_os_error(rc));
            }
        } else {
            return Err(io::Error::from_raw_os_error(rc));
        }
        // No blocked signals and every signal at its default: the host does
        // not inherit the server's.
        let mut empty: libc::sigset_t = std::mem::zeroed();
        let mut all: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut empty);
        libc::sigemptyset(&mut all);
        // What a process may have set to be ignored or caught (not every
        // signal: `SIGKILL` and `SIGSTOP` cannot be set, and ask for EINVAL).
        for signal in [
            libc::SIGPIPE,
            libc::SIGHUP,
            libc::SIGINT,
            libc::SIGQUIT,
            libc::SIGTERM,
            libc::SIGCHLD,
            libc::SIGALRM,
            libc::SIGUSR1,
            libc::SIGUSR2,
        ] {
            libc::sigaddset(&mut all, signal);
        }
        rc = libc::posix_spawnattr_setsigmask(&mut attr, &empty);
        if rc == 0 {
            rc = libc::posix_spawnattr_setsigdefault(&mut attr, &all);
        }
        if rc == 0 {
            rc = libc::posix_spawnattr_setflags(
                &mut attr,
                libc::POSIX_SPAWN_CLOEXEC_DEFAULT as libc::c_short
                    | POSIX_SPAWN_SETSID
                    | POSIX_SPAWN_SETSIGDEF
                    | POSIX_SPAWN_SETSIGMASK,
            );
        }
        for fd in 0..3 {
            if rc == 0 {
                rc = libc::posix_spawn_file_actions_addopen(
                    &mut actions,
                    fd,
                    c"/dev/null".as_ptr(),
                    libc::O_RDWR,
                    0,
                );
            }
        }
        let mut pid: libc::pid_t = 0;
        if rc == 0 {
            rc = libc::posix_spawn(
                &mut pid,
                program.as_ptr(),
                &actions,
                &attr,
                argv_ptrs.as_ptr(),
                envp_ptrs.as_ptr(),
            );
        }
        libc::posix_spawn_file_actions_destroy(&mut actions);
        libc::posix_spawnattr_destroy(&mut attr);
        if rc != 0 {
            return Err(io::Error::from_raw_os_error(rc));
        }
        pid
    };
    // Reaped when it ends, so it does not stay a zombie of this process. If
    // no thread can be made the host runs all the same.
    let waiter = std::thread::Builder::new()
        .name("serpiff-pty-host-wait".into())
        .spawn(move || {
            let mut status = 0;
            loop {
                // SAFETY: plain syscall.
                let rc = unsafe { libc::waitpid(pid, &mut status, 0) };
                if rc >= 0 || io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                    break;
                }
            }
        });
    if let Err(e) = waiter {
        tracing::warn!(error = %e, "no thread to wait for the pty host process");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(version: &str) -> Hello {
        Hello {
            protocol: 1,
            app_version: version.into(),
        }
    }

    fn reply(protocol: u32, version: &str, shells: u64) -> HelloReply {
        HelloReply {
            protocol,
            app_version: version.into(),
            shells,
            nonce: String::new(),
        }
    }

    #[test]
    fn a_host_is_replaced_when_the_protocol_differs_or_when_it_is_old_and_empty() {
        let me = local("0.5.0");
        assert_eq!(decide(&me, &reply(1, "0.5.0", 3)), Decision::Adopt);
        assert_eq!(decide(&me, &reply(1, "0.5.0", 0)), Decision::Adopt);
        // Another version keeps its shells.
        assert_eq!(decide(&me, &reply(1, "0.4.17", 3)), Decision::Adopt);
        assert_eq!(decide(&me, &reply(1, "0.4.17", 0)), Decision::Replace);
        // Another protocol is replaced shells and all.
        assert_eq!(decide(&me, &reply(2, "0.5.0", 3)), Decision::Replace);
        assert_eq!(decide(&me, &reply(0, "0.5.0", 0)), Decision::Replace);
    }
}
