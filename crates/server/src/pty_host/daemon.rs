//! The pty host as a process of its own (docs/design.md §99 "起動", "接続を
//! 許す相手", "いつ残し、いつ止めるか"): the app starts its own executable with
//! `--pty-host`, which ends up in [`run_pty_host`]. The host listens on a Unix
//! domain socket for the server, checks who connects, and ends when told to or
//! when no server has been connected for [`IDLE_TIMEOUT`].
//!
//! Only macOS: the check of the peer uses `LOCAL_PEERPID` and `proc_pidpath`.

use std::ffi::OsStr;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::host::{PtyHost, ShellSpec};
use super::peer::check_peer;
use super::protocol::PROTOCOL_VERSION;
use super::wire::{self, Frame, Hello, HelloReply};

/// How long the host lives with no server connected (docs/design.md §99, the
/// same 10 minutes as the mark of §67).
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// How long a connection has to send its [`Hello`].
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a replaced connection has to wind down before it is cut off.
const REPLACE_TIMEOUT: Duration = Duration::from_secs(5);

/// The longest path `sun_path` can hold (104 bytes on macOS, the last one is
/// the terminating NUL).
pub const MAX_SOCKET_PATH: usize = 103;

/// Where the socket is, under the state directory (docs/design.md §99).
pub fn socket_path(state_dir: &Path) -> PathBuf {
    state_dir.join("pty-host").join("pty-host.sock")
}

/// Whether `path` fits in `sun_path`.
pub fn socket_path_fits(path: &Path) -> bool {
    path.as_os_str().as_bytes().len() <= MAX_SOCKET_PATH
}

/// What [`run`] needs.
pub struct DaemonConfig {
    pub socket: PathBuf,
    pub shell: ShellSpec,
    /// How long the host lives with no server connected.
    pub idle_timeout: Duration,
    /// The app's version, told to the server in the exchange of versions.
    pub app_version: String,
}

/// The path of the executable of process `pid`.
fn pid_path(pid: libc::pid_t) -> Option<PathBuf> {
    let mut buf = vec![0u8; 4096];
    // SAFETY: the buffer is as long as the length passed.
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    Some(PathBuf::from(OsStr::from_bytes(&buf[..n as usize])))
}

/// This process's executable path, taken once at startup: the one a server
/// must also have (an update replaces the file, but not the path).
pub fn own_exe_path() -> io::Result<PathBuf> {
    // SAFETY: plain syscall.
    pid_path(unsafe { libc::getpid() })
        .ok_or_else(|| io::Error::other("proc_pidpath of this process failed"))
}

/// Which file a path was (device and inode), so that a host removes only the
/// socket it made and not one a newer host made at the same path.
#[derive(Clone, Copy, PartialEq, Eq)]
struct FileId(u64, u64);

impl FileId {
    fn of(meta: &std::fs::Metadata) -> FileId {
        use std::os::unix::fs::MetadataExt;
        FileId(meta.dev(), meta.ino())
    }
}

/// Removes `path` if it is still the file `id`.
fn remove_if_same(path: &Path, id: FileId) {
    if std::fs::symlink_metadata(path).is_ok_and(|meta| FileId::of(&meta) == id) {
        let _ = std::fs::remove_file(path);
    }
}

/// The socket to listen on, or `None` if another host is alive on it.
/// Makes the directory 0700 and the socket 0600; a leftover file that nobody
/// listens on is removed.
fn prepare_listener(path: &Path) -> anyhow::Result<Option<(UnixListener, FileId)>> {
    anyhow::ensure!(
        socket_path_fits(path),
        "the socket path is longer than {MAX_SOCKET_PATH} bytes: {}",
        path.display()
    );
    let dir = path.parent().context("the socket path has no directory")?;
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    for _ in 0..3 {
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            let before = FileId::of(&meta);
            match std::os::unix::net::UnixStream::connect(path) {
                // Somebody listens: the probe is closed without a hello, which
                // that host takes for nothing.
                Ok(_) => return Ok(None),
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound
                    ) =>
                {
                    remove_if_same(path, before);
                }
                Err(e) => return Err(e).context("probing the existing socket"),
            }
        }
        match std::os::unix::net::UnixListener::bind(path) {
            Ok(listener) => {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
                listener.set_nonblocking(true)?;
                let id = FileId::of(&std::fs::symlink_metadata(path)?);
                return Ok(Some((UnixListener::from_std(listener)?, id)));
            }
            // Another host bound it first: look again.
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => continue,
            Err(e) => return Err(e).context("binding the socket"),
        }
    }
    anyhow::bail!("the socket could not be taken: {}", path.display())
}

/// The exchange before a connection is let in: its hello, the host's reply
/// with a nonce, and the nonce sent back. Only the frame that carries the
/// nonce is checked against the peer's user and executable, because the
/// kernel tells who wrote last, not who connected (see
/// [`peer`](super::peer)); anything else before it ends the connection.
async fn handshake(
    mut stream: UnixStream,
    host: &PtyHost,
    app_version: &str,
    own_exe: &Path,
) -> anyhow::Result<Candidate> {
    let Frame::Hello(hello) = wire::read_frame(&mut stream).await? else {
        anyhow::bail!("the first frame is not a hello");
    };
    // Who asks for the nonce: the confirmation must come from the same
    // process in the same state (see [`peer`](super::peer)).
    let asked = match check_peer(&stream, own_exe) {
        Ok(peer) => peer,
        Err(why) => {
            tracing::warn!(%why, "refused a connection to the pty host");
            anyhow::bail!("not the server");
        }
    };
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
    let nonce: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let reply = HelloReply {
        protocol: PROTOCOL_VERSION,
        app_version: app_version.to_string(),
        shells: host.shell_count() as u64,
        nonce: nonce.clone(),
    };
    wire::write_frame(&mut stream, &Frame::HelloReply(reply)).await?;
    let Frame::Confirm(confirm) = wire::read_frame(&mut stream).await? else {
        anyhow::bail!("the frame after the reply is not the confirmation");
    };
    // The writer of the confirmation is the peer now.
    match check_peer(&stream, own_exe) {
        Ok(confirmed) if confirmed.same_process(&asked) => {}
        Ok(confirmed) => {
            tracing::warn!(
                ?asked,
                ?confirmed,
                "the confirmation is from another process"
            );
            anyhow::bail!("not the server");
        }
        Err(why) => {
            tracing::warn!(%why, "refused a confirmation by the pty host");
            anyhow::bail!("not the server");
        }
    }
    anyhow::ensure!(confirm.nonce == nonce, "the nonce does not match");
    Ok(Candidate { stream, hello })
}

/// A connection that passed the check and confirmed itself.
struct Candidate {
    stream: UnixStream,
    hello: Hello,
}

enum Control {
    Candidate(Candidate),
    /// The connection of this generation sent the shutdown frame.
    Shutdown(u64),
    /// The connection of this generation is over.
    Ended(u64),
}

struct Current {
    generation: u64,
    close: CancellationToken,
    task: JoinHandle<()>,
}

/// Waits for a connection's task to end, cutting it off after
/// [`REPLACE_TIMEOUT`]. Also then it is awaited: an aborted task drops its
/// state (the host's disconnect) only when it is polled again, and that must
/// be over before the next connection starts.
async fn end_task(mut task: JoinHandle<()>) {
    if tokio::time::timeout(REPLACE_TIMEOUT, &mut task)
        .await
        .is_err()
    {
        task.abort();
        let _ = task.await;
    }
}

/// Why [`run`] stops.
#[derive(Debug, PartialEq, Eq)]
enum Stop {
    Shutdown,
    Idle,
}

/// Runs the host until it is told to end or is idle too long. Returns at once
/// (and `Ok`) if another host is alive on the socket.
pub async fn run(config: DaemonConfig) -> anyhow::Result<()> {
    let own_exe = own_exe_path()?;
    let DaemonConfig {
        socket,
        shell,
        idle_timeout,
        app_version,
    } = config;
    let Some((listener, socket_id)) = prepare_listener(&socket)? else {
        tracing::info!(socket = %socket.display(), "another pty host is alive; ending");
        return Ok(());
    };
    tracing::info!(
        socket = %socket.display(),
        exe = %own_exe.display(),
        version = %app_version,
        "the pty host is listening"
    );
    let host = PtyHost::new(shell);
    let (control_tx, mut control_rx) = mpsc::unbounded_channel::<Control>();
    let mut current: Option<Current> = None;
    let mut generation = 0u64;
    // `Some` while no server is connected.
    let mut idle_since = Some(Instant::now());

    let stop = loop {
        let deadline = idle_since.map(|since| since + idle_timeout);
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    // Not checked here: who connected is not who writes (see
                    // `handshake`).
                    let control = control_tx.clone();
                    let host = Arc::clone(&host);
                    let app_version = app_version.clone();
                    let own_exe = own_exe.clone();
                    tokio::spawn(async move {
                        let hello = tokio::time::timeout(
                            HELLO_TIMEOUT,
                            handshake(stream, &host, &app_version, &own_exe),
                        )
                        .await;
                        match hello {
                            Ok(Ok(candidate)) => {
                                let _ = control.send(Control::Candidate(candidate));
                            }
                            // A probe (another host checking the socket) or a
                            // client that has nothing to say, or one that is
                            // not who it passes for.
                            Err(_) => tracing::debug!("a connection took too long to confirm"),
                            Ok(Err(e)) => tracing::debug!(error = %e, "a connection ended before it was confirmed"),
                        }
                    });
                }
                Err(e) => {
                    tracing::warn!(error = %e, "accepting a connection failed");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            Some(control) = control_rx.recv() => match control {
                Control::Candidate(Candidate { stream, hello }) => {
                    // The old connection goes first: its end drops what it
                    // attached, which must not touch the new one's.
                    if let Some(old) = current.take() {
                        tracing::info!("a new server connection replaces the old one");
                        old.close.cancel();
                        end_task(old.task).await;
                    }
                    tracing::info!(
                        protocol = hello.protocol,
                        version = %hello.app_version,
                        "a server is connected"
                    );
                    generation += 1;
                    let this = generation;
                    let close = CancellationToken::new();
                    let (read, write) = stream.into_split();
                    let on_shutdown = {
                        let control = control_tx.clone();
                        move || {
                            let _ = control.send(Control::Shutdown(this));
                        }
                    };
                    let end = wire::host_end(read, write, close.clone(), on_shutdown);
                    let served = Arc::clone(&host);
                    let ended = control_tx.clone();
                    let task = tokio::spawn(async move {
                        served.serve(end).await;
                        let _ = ended.send(Control::Ended(this));
                    });
                    current = Some(Current { generation: this, close, task });
                    idle_since = None;
                }
                Control::Shutdown(from) => {
                    if current.as_ref().is_some_and(|c| c.generation == from) {
                        tracing::info!("told to shut down");
                        break Stop::Shutdown;
                    }
                }
                Control::Ended(which) => {
                    if current.as_ref().is_some_and(|c| c.generation == which) {
                        tracing::info!("the server's connection ended; the shells stay");
                        current = None;
                        idle_since = Some(Instant::now());
                    }
                }
            },
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                tracing::info!("no server connected for too long");
                break Stop::Idle;
            }
        }
    };

    // The socket goes first: whoever sees this host closed the connection must
    // not find the file and take the host for a live one.
    remove_if_same(&socket, socket_id);
    drop(listener);
    host.stop_all().await;
    if let Some(current) = current.take() {
        current.close.cancel();
        end_task(current.task).await;
    }
    tracing::info!(?stop, "the pty host ends");
    Ok(())
}

/// The entry of `--pty-host` (docs/design.md §99 "起動"): runs the host on a
/// runtime of its own until it ends. The caller has set up logging. Returns the
/// exit code of the process.
pub fn run_pty_host(socket: PathBuf) -> i32 {
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            tracing::error!(error = %e, "no runtime for the pty host");
            return 1;
        }
    };
    let result = runtime.block_on(run(DaemonConfig {
        socket,
        shell: ShellSpec::system_default(),
        idle_timeout: IDLE_TIMEOUT,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
    }));
    // Not waiting for threads that are blocked on a PTY.
    runtime.shutdown_timeout(Duration::from_secs(1));
    match result {
        Ok(()) => 0,
        Err(e) => {
            tracing::error!(error = %format!("{e:#}"), "the pty host failed");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::peer::peer_allowed;
    use super::*;

    #[test]
    fn a_peer_must_share_the_uid_and_the_executable() {
        let own = Path::new("/Applications/serpiff.app/Contents/MacOS/serpiff");
        assert!(peer_allowed(501, 501, Some(own), own));
        assert!(!peer_allowed(502, 501, Some(own), own));
        assert!(!peer_allowed(501, 501, Some(Path::new("/usr/bin/nc")), own));
        assert!(!peer_allowed(501, 501, None, own));
    }

    #[test]
    fn a_socket_path_must_fit_sun_path() {
        assert!(socket_path_fits(Path::new(&"a".repeat(MAX_SOCKET_PATH))));
        assert!(!socket_path_fits(Path::new(
            &"a".repeat(MAX_SOCKET_PATH + 1)
        )));
    }
}
