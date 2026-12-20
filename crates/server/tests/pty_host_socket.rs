//! The pty host as a process of its own, as far as one test process can show
//! (docs/design.md §99, layer 2): a host on a socket in a temporary directory
//! served by a task of the test (its executable is the test's own, so the
//! check of the peer's path passes), the server's end made by `External`. The
//! real `--pty-host` start of the app's executable is not covered here.

#![cfg(target_os = "macos")]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serpiff_core::store::SessionId;
use serpiff_server::pty_host::daemon::{self, DaemonConfig};
use serpiff_server::pty_host::external::External;
use serpiff_server::pty_host::protocol::ShellState;
use serpiff_server::pty_host::wire::{self, Frame, Hello, HelloReply};
use serpiff_server::pty_host::{ShellSpec, in_memory};
use serpiff_server::terminal::{Connection, Out, TerminalHub};
use tempfile::TempDir;
use tokio::task::JoinHandle;

const TIMEOUT: Duration = Duration::from_secs(20);
const SESSION: SessionId = SessionId(1);

/// A short path: `sun_path` holds 103 bytes.
fn short_dir() -> TempDir {
    tempfile::Builder::new()
        .prefix("ph")
        .tempdir_in("/tmp")
        .unwrap()
}

fn config(socket: &Path, version: &str, idle: Duration) -> DaemonConfig {
    DaemonConfig {
        socket: socket.to_path_buf(),
        shell: ShellSpec::new("/bin/sh", &[]),
        idle_timeout: idle,
        app_version: version.to_string(),
    }
}

/// A host on `socket` that this test started: how often it was, and the tasks.
#[derive(Clone, Default)]
struct Hosts {
    started: Arc<AtomicUsize>,
    tasks: Arc<Mutex<Vec<JoinHandle<anyhow::Result<()>>>>>,
}

impl Hosts {
    fn spawn(&self, socket: &Path, version: &str, idle: Duration) {
        self.started.fetch_add(1, Ordering::SeqCst);
        let task = tokio::spawn(daemon::run(config(socket, version, idle)));
        self.tasks.lock().unwrap().push(task);
    }

    /// The `n`th host's end, awaited.
    async fn ended(&self, n: usize) {
        let task = self.tasks.lock().unwrap().remove(n);
        tokio::time::timeout(TIMEOUT, task)
            .await
            .expect("the host did not end")
            .unwrap()
            .unwrap();
    }
}

/// The server's way to the host on `socket`, which starts a host of `version`
/// when none listens.
fn external(socket: &Path, version: &str, hosts: &Hosts) -> External {
    let socket_buf = socket.to_path_buf();
    let version_owned = version.to_string();
    let hosts = hosts.clone();
    External::new(
        socket.to_path_buf(),
        version,
        Box::new(move || {
            hosts.spawn(&socket_buf, &version_owned, Duration::from_secs(600));
            Ok(())
        }),
    )
}

fn socket_in(dir: &TempDir) -> PathBuf {
    daemon::socket_path(dir.path())
}

async fn read_until(conn: &mut Connection, needle: &str) -> bool {
    tokio::time::timeout(TIMEOUT, async {
        let mut all = Vec::new();
        while let Some(out) = conn.recv().await {
            if let Out::Data(bytes) = out {
                all.extend_from_slice(&bytes);
                if String::from_utf8_lossy(&all).contains(needle) {
                    return true;
                }
            }
        }
        false
    })
    .await
    .expect("no output")
}

async fn ended(conn: &mut Connection) {
    tokio::time::timeout(TIMEOUT, async { while conn.recv().await.is_some() {} })
        .await
        .expect("the connection did not end");
}

#[tokio::test]
async fn the_terminal_works_through_a_host_on_a_socket() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    assert!(hub.is_external());
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);

    // Permissions of the directory and the socket.
    use std::os::unix::fs::PermissionsExt;
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(socket.parent().unwrap()), 0o700);
    assert_eq!(mode(&socket), 0o600);

    let cwd = TempDir::new().unwrap();
    let (layout, states) = hub.layout(SESSION).await.unwrap();
    assert_eq!(states.len(), layout.shells().count());
    let mut first = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    // Input, and output over the socket (bytes of every value).
    hub.input(
        SESSION,
        "s1",
        first.id,
        b"printf 'x%s\\n' $((20+22)); printf '\\303\\251\\377\\n'\n".to_vec(),
    );
    assert!(read_until(&mut first, "x42").await);
    hub.resize(SESSION, "s1", first.id, 100, 30);

    // A new connection replays what was kept, after replacing the first.
    let mut second = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    ended(&mut first).await;
    assert!(first.was_replaced());
    assert!(read_until(&mut second, "x42").await);
    let mut replayed = false;
    while !replayed {
        replayed = matches!(second.recv().await, Some(Out::Replayed));
    }
    assert!(hub.has_shell(SESSION, "s1").await);

    // The way a connection ends.
    hub.discard_session(SESSION).await;
    ended(&mut second).await;
    assert!(second.was_released());
    hub.layout(SESSION).await.unwrap();
    let mut third = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    hub.stop_session(SESSION).await;
    ended(&mut third).await;
    assert!(!third.was_replaced() && !third.was_released());

    // The server's shutdown ends the host, and its socket goes.
    hub.stop_all().await;
    hosts.ended(0).await;
    assert!(!socket.exists());
}

#[tokio::test]
async fn a_new_connection_replaces_the_old_one_and_the_shells_stay() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let cwd = TempDir::new().unwrap();

    let old = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    old.start().await;
    old.layout(SESSION).await.unwrap();
    let mut conn = old.attach(SESSION, "s1", cwd.path()).await.unwrap();
    old.input(SESSION, "s1", conn.id, b"echo kept$((1+1))\n".to_vec());
    assert!(read_until(&mut conn, "kept2").await);

    // The next server (the app after a restart) connects to the same host.
    let new = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    new.start().await;
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1, "one host only");
    // The old connection is closed: its wait ends as stopped.
    ended(&mut conn).await;
    assert!(!conn.was_replaced() && !conn.was_released());

    let (_, states) = new.layout(SESSION).await.unwrap();
    assert_eq!(states["s1"], ShellState::Running);
    let mut again = new.attach(SESSION, "s1", cwd.path()).await.unwrap();
    assert!(read_until(&mut again, "kept2").await);
    new.input(SESSION, "s1", again.id, b"echo still$((2+3))\n".to_vec());
    assert!(read_until(&mut again, "still5").await);

    // Closing the server's end does not stop the shells either.
    drop(again);
    drop(new);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let last = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    let (_, states) = last.layout(SESSION).await.unwrap();
    assert_eq!(states["s1"], ShellState::Running);
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
    last.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn a_host_of_another_version_is_replaced_when_it_has_no_shell_and_kept_when_it_has() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let cwd = TempDir::new().unwrap();

    // An old host without shells.
    let old = TerminalHub::with_external(external(&socket, "0.1.0", &hosts));
    old.start().await;
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
    drop(old);
    let new = TerminalHub::with_external(external(&socket, "0.2.0", &hosts));
    new.start().await;
    assert_eq!(
        hosts.started.load(Ordering::SeqCst),
        2,
        "a new host was started"
    );
    // The old one ended.
    hosts.ended(0).await;

    // With a shell, an older host is taken over as it is.
    new.layout(SESSION).await.unwrap();
    let conn = new.attach(SESSION, "s1", cwd.path()).await.unwrap();
    drop(conn);
    drop(new);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let newer = TerminalHub::with_external(external(&socket, "0.3.0", &hosts));
    let (_, states) = newer.layout(SESSION).await.unwrap();
    assert_eq!(states["s1"], ShellState::Running);
    assert_eq!(hosts.started.load(Ordering::SeqCst), 2);
    newer.stop_all().await;
    hosts.ended(0).await;
}

/// Answers a hello as a host of another protocol with shells, expects the
/// frame that tells it to end, and then closes the connection and its socket.
async fn fake_host_of_another_protocol(socket: PathBuf) -> bool {
    std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    let (mut stream, _) = listener.accept().await.unwrap();
    let Ok(Frame::Hello(hello)) = wire::read_frame(&mut stream).await else {
        return false;
    };
    assert_eq!(hello.protocol, serpiff_server::pty_host::PROTOCOL_VERSION);
    let reply = HelloReply {
        protocol: 99,
        app_version: "99.0.0".into(),
        shells: 3,
        nonce: "00".into(),
    };
    wire::write_frame(&mut stream, &Frame::HelloReply(reply))
        .await
        .unwrap();
    assert!(matches!(
        wire::read_frame(&mut stream).await,
        Ok(Frame::Confirm(_))
    ));
    let told = matches!(wire::read_frame(&mut stream).await, Ok(Frame::Shutdown));
    drop(listener);
    let _ = std::fs::remove_file(&socket);
    drop(stream);
    told
}

#[tokio::test]
async fn a_host_of_another_protocol_is_told_to_end_and_replaced_with_its_shells() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let fake = tokio::spawn(fake_host_of_another_protocol(socket.clone()));
    // Let it listen.
    while !socket.exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    assert!(tokio::time::timeout(TIMEOUT, fake).await.unwrap().unwrap());
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
    assert!(hub.is_external());
    hub.layout(SESSION).await.unwrap();
    hub.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn a_host_ends_after_the_idle_time_without_a_server_and_not_before() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let cwd = TempDir::new().unwrap();
    hosts.spawn(&socket, "1.0.0", Duration::from_millis(600));
    while !socket.exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Connected, the host does not count the time.
    let hub = TerminalHub::with_external(External::new(
        socket.clone(),
        "1.0.0",
        Box::new(|| Err(std::io::Error::other("must not be started"))),
    ));
    hub.start().await;
    hub.layout(SESSION).await.unwrap();
    let mut conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert!(!hosts.tasks.lock().unwrap()[0].is_finished());
    hub.input(SESSION, "s1", conn.id, b"echo alive$((1+1))\n".to_vec());
    assert!(read_until(&mut conn, "alive2").await);

    // Not connected, it ends and takes its shells with it, and its socket.
    drop(conn);
    drop(hub);
    let started = tokio::time::Instant::now();
    hosts.ended(0).await;
    assert!(started.elapsed() >= Duration::from_millis(500));
    assert!(!socket.exists());
}

#[tokio::test]
async fn only_one_server_is_connected_to_a_host_and_a_second_host_does_not_start() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    hosts.spawn(&socket, "1.0.0", Duration::from_secs(600));
    while !socket.exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Another host on the same socket sees the first one alive and ends.
    let second = tokio::spawn(daemon::run(config(
        &socket,
        "1.0.0",
        Duration::from_secs(600),
    )));
    tokio::time::timeout(TIMEOUT, second)
        .await
        .expect("the second host did not end")
        .unwrap()
        .unwrap();
    // The first one was not disturbed by the probe.
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
    hub.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn a_leftover_socket_file_nobody_listens_on_is_replaced() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
    drop(std::os::unix::net::UnixListener::bind(&socket).unwrap());
    assert!(socket.exists());
    let hosts = Hosts::default();
    // Connecting is refused: the host is started and takes the file over.
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    assert!(hub.is_external());
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
    hub.stop_all().await;
    hosts.ended(0).await;
}

/// A perl program that does what `mode` says and tells whether the host kept
/// the connection after its confirmation ("open") or closed it ("closed").
/// `plain`: connects and writes everything itself. `forkexec`: connects, forks,
/// and the parent execs `$TEST_EXE` (so what connected is the test's own
/// executable, which the host accepts) while the child writes everything.
async fn perl_client(socket: &Path, mode: &str) -> Option<String> {
    let perl = Path::new("/usr/bin/perl");
    if !perl.exists() {
        eprintln!("no perl; skipped");
        return None;
    }
    let hello = Frame::Hello(Hello {
        protocol: 1,
        app_version: "1.0.0".into(),
    })
    .encode()
    .unwrap();
    let hex: String = hello.iter().map(|b| format!("{b:02x}")).collect();
    let script = r#"
        use IO::Socket::UNIX;
        my ($path, $hello, $mode) = @ARGV;
        my $s = IO::Socket::UNIX->new(Peer => $path) or do { print "noconnect"; exit };
        my $child = 0;
        if ($mode eq "forkexec") {
            my $pid = fork();
            if ($pid) {
                open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null";
                exec $ENV{TEST_EXE}, "--list";
                exit 1;
            }
            select(undef, undef, undef, 0.7);
        }
        if ($mode eq "writeexec") {
            # The child keeps the socket and only watches; the parent speaks
            # and then becomes the test's own executable.
            my $pid = fork();
            if (!$pid) {
                select(undef, undef, undef, 1.5);
                local $SIG{ALRM} = sub { print "open"; exit };
                alarm 2;
                my $m = sysread($s, my $more, 1);
                print defined $m && $m == 0 ? "closed" : "open";
                exit;
            }
            $child = 1;
        }
        syswrite($s, pack("H*", $hello));
        my $n = sysread($s, my $head, 5);
        if (!$n) { print "closed" unless $child; exit if !$child; open STDOUT, ">", "/dev/null"; exec $ENV{TEST_EXE}, "--list" }
        my $len = unpack("N", substr($head, 0, 4)) - 1;
        my $body = "";
        while (length($body) < $len) { my $r = sysread($s, my $chunk, $len - length($body)); last unless $r; $body .= $chunk }
        my ($nonce) = $body =~ /"nonce":"([0-9a-f]+)"/;
        my $json = '{"nonce":"' . $nonce . '"}';
        syswrite($s, pack("N", 1 + length($json)) . chr(0x13) . $json);
        if ($child) { open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null"; exec $ENV{TEST_EXE}, "--list"; exit 1 }
        local $SIG{ALRM} = sub { print "open"; exit };
        alarm 2;
        my $m = sysread($s, my $more, 1);
        print defined $m && $m == 0 ? "closed" : "open";
    "#;
    let output = tokio::process::Command::new(perl)
        .arg("-e")
        .arg(script)
        .arg(socket)
        .arg(hex)
        .arg(mode)
        .env("TEST_EXE", std::env::current_exe().unwrap())
        .output()
        .await
        .unwrap();
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[tokio::test]
async fn a_program_that_is_not_the_host_s_own_is_refused_also_after_a_fork_and_exec() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    for mode in ["plain", "forkexec", "writeexec"] {
        let Some(said) = perl_client(&socket, mode).await else {
            return;
        };
        assert_eq!(said, "closed", "{mode}");
        // The server's connection was not replaced by it.
        hub.layout(SESSION).await.unwrap();
        assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
    }
    hub.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn a_check_that_meets_an_attach_makes_the_attach_wait_for_it() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let cwd = TempDir::new().unwrap();
    // A shell the check will want to stop, left by an earlier server.
    let first = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    first.layout(SESSION).await.unwrap();
    first.attach(SESSION, "s1", cwd.path()).await.unwrap();
    drop(first);
    tokio::time::sleep(Duration::from_millis(300)).await;

    let armed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hub = Arc::new(TerminalHub::with_external(external(
        &socket, "1.0.0", &hosts,
    )));
    let flag = Arc::clone(&armed);
    hub.set_reconciler(move |_, _| {
        let flag = Arc::clone(&flag);
        async move {
            if flag.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(500)).await;
                false
            } else {
                true
            }
        }
    });
    hub.start().await;
    // The connection is taken and the hub finds out.
    let other = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    // (A round trip: the host takes the connection over before it ends.)
    other.layout(SessionId(77)).await.unwrap();
    drop(other);
    tokio::time::sleep(Duration::from_millis(300)).await;

    armed.store(true, Ordering::SeqCst);
    let reconnecting = {
        let hub = Arc::clone(&hub);
        tokio::spawn(async move { hub.has_shell(SESSION, "s1").await })
    };
    tokio::time::sleep(Duration::from_millis(150)).await;
    // The check is under way (it takes 500 ms): the attach comes after it, to
    // a session it dropped, and does not get a shell that is then stopped.
    let attached = hub.attach(SESSION, "s1", cwd.path()).await;
    assert!(
        matches!(
            attached,
            Err(serpiff_server::terminal::AttachError::NotInLayout)
        ),
        "{:?}",
        attached.map(|c| c.id)
    );
    reconnecting.await.unwrap();
    hub.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn sessions_the_server_does_not_know_lose_their_shells_after_a_takeover() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let work = TempDir::new().unwrap();
    let elsewhere = TempDir::new().unwrap();

    let before = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    let keep = SessionId(1);
    let gone = SessionId(2);
    let moved = SessionId(3);
    for (session, cwd) in [
        (keep, work.path()),
        (gone, work.path()),
        (moved, elsewhere.path()),
    ] {
        before.layout(session).await.unwrap();
        let conn = before.attach(session, "s1", cwd).await.unwrap();
        before.input(session, "s1", conn.id, b"sleep 100\n".to_vec());
        drop(conn);
    }
    drop(before);
    tokio::time::sleep(Duration::from_millis(300)).await;

    let after = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    let work_path = work.path().to_path_buf();
    // Session 2 is not in the database; session 3's worktree is now `work`.
    after.set_reconciler(move |session, cwds| {
        let work_path = work_path.clone();
        async move { session.0 != 2 && cwds.iter().all(|c| *c == work_path) }
    });
    // The check runs as the connection is made.
    after.start().await;
    let state = |session| {
        let after = &after;
        async move { after.layout(session).await.unwrap().1["s1"] }
    };
    assert_eq!(state(keep).await, ShellState::Busy);
    assert_eq!(state(gone).await, ShellState::NotStarted);
    assert_eq!(state(moved).await, ShellState::NotStarted);
    after.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test(start_paused = true)]
async fn a_host_that_does_not_answer_is_given_up_on_and_waiting_requests_fail_together() {
    let (client, mut host) = in_memory();
    // Reads and never answers.
    tokio::spawn(async move { while host.rx.recv().await.is_some() {} });
    let hub = Arc::new(TerminalHub::with_transport(client));
    let other = {
        let hub = Arc::clone(&hub);
        tokio::spawn(async move { hub.layout(SESSION).await.is_err() })
    };
    let started = tokio::time::Instant::now();
    assert!(!hub.has_shell(SESSION, "s1").await);
    assert!(started.elapsed() >= Duration::from_secs(10));
    assert!(started.elapsed() < Duration::from_secs(15));
    assert!(other.await.unwrap());
    // Later requests fail at once.
    let again = tokio::time::Instant::now();
    assert!(hub.layout(SESSION).await.is_err());
    assert!(again.elapsed() < Duration::from_secs(1));
}

#[tokio::test]
async fn a_lost_connection_is_made_again_by_the_next_request() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let cwd = TempDir::new().unwrap();
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    hub.layout(SESSION).await.unwrap();
    let mut conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    hub.input(SESSION, "s1", conn.id, b"echo again$((1+1))\n".to_vec());
    assert!(read_until(&mut conn, "again2").await);

    // Another server takes the host's connection.
    let other = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    other.start().await;
    ended(&mut conn).await;
    drop(other);
    tokio::time::sleep(Duration::from_millis(300)).await;

    // The next request connects again; the shell is still there.
    let (_, states) = hub.layout(SESSION).await.unwrap();
    assert_eq!(states["s1"], ShellState::Running);
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
    hub.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn a_host_that_is_gone_is_started_again_by_the_next_request() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    hub.layout(SESSION).await.unwrap();
    // Another server takes the host over and ends it.
    let other = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    other.stop_all().await;
    hosts.ended(0).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // The next request of the first one starts a second host.
    hub.layout(SESSION).await.unwrap();
    assert_eq!(hosts.started.load(Ordering::SeqCst), 2);
    hub.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn a_socket_path_that_is_too_long_is_not_used() {
    let long = PathBuf::from(format!("/tmp/{}", "d".repeat(100)));
    assert!(External::for_app(&long).is_err());
    assert!(External::for_app(Path::new("/tmp/short")).is_ok());
}

#[tokio::test]
async fn a_stop_that_meets_a_lost_connection_still_reaches_the_host() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let cwd = TempDir::new().unwrap();
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    hub.layout(SESSION).await.unwrap();
    let conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    hub.input(SESSION, "s1", conn.id, b"sleep 100\n".to_vec());
    // Another server takes the connection; no waiting, so the stop may meet
    // the old client before or after it noticed.
    let other = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    other.start().await;
    hub.stop_session(SESSION).await;
    // Whoever looks next finds no shell of the session.
    drop(hub);
    drop(other);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let last = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    let (_, states) = last.layout(SESSION).await.unwrap();
    assert_eq!(states["s1"], ShellState::NotStarted);
    last.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn letting_go_of_the_host_keeps_the_shells_and_the_host() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let cwd = TempDir::new().unwrap();
    let old = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    old.start().await;
    old.layout(SESSION).await.unwrap();
    let mut conn = old.attach(SESSION, "s1", cwd.path()).await.unwrap();
    old.input(SESSION, "s1", conn.id, b"echo left$((1+1))\n".to_vec());
    assert!(read_until(&mut conn, "left2").await);

    assert!(old.detach_host());
    ended(&mut conn).await;
    // The server that is going does not connect again, even when the new one
    // is not there yet: it would take the new one's connection.
    assert!(old.layout(SESSION).await.is_err());
    assert!(old.attach(SESSION, "s1", cwd.path()).await.is_err());

    // The host is still running with its shell, for the next server.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let new = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    new.start().await;
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1, "the host stayed");
    let (_, states) = new.layout(SESSION).await.unwrap();
    assert_eq!(states["s1"], ShellState::Running);
    // Without the flag the server ends the host (and the shells).
    new.stop_all().await;
    hosts.ended(0).await;
}

#[tokio::test]
async fn letting_go_does_nothing_for_a_host_of_this_process() {
    let hub = TerminalHub::with_shell(ShellSpec::system_default());
    assert!(!hub.detach_host());
    // Not closed: the shells are still stopped the usual way.
    hub.layout(SESSION).await.unwrap();
    hub.stop_all().await;
}

#[tokio::test]
async fn the_shutdown_does_not_start_a_host_and_ends_one_that_is_running() {
    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    // No host: nothing is started.
    let none = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    none.stop_all().await;
    assert_eq!(hosts.started.load(Ordering::SeqCst), 0);

    // A host whose server connection was lost is still told to end.
    let hub = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    hub.start().await;
    let other = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    other.start().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    hub.stop_all().await;
    hosts.ended(0).await;
    assert_eq!(hosts.started.load(Ordering::SeqCst), 1);
}

fn service_config(worktrees: &Path) -> serpiff_core::config::Config {
    use serpiff_core::config::{Config, TokenSource};
    Config {
        port: 3939,
        poll_interval_secs: 60,
        worktree_root: worktrees.to_path_buf(),
        github_token: TokenSource::Env,
        max_diff_lines: 20_000,
        max_diff_bytes: 5 * 1024 * 1024,
        max_image_bytes: 10 * 1024 * 1024,
        lfs_cache_dir: worktrees.join("lfs-cache"),
        cargo_target_root: worktrees.join("cargo-target"),
        kotlin_lsp_root: worktrees.join("kotlin-lsp"),
        swiftpm_scratch_root: worktrees.join("swiftpm-scratch"),
        jdtls_data_root: worktrees.join("jdtls"),
        roslyn_artifacts_root: worktrees.join("csharp"),
        clangd_data_root: worktrees.join("cpp"),
        xcode_data_root: worktrees.join("xcode"),
        lsp_orphans_root: worktrees.join("lsp-orphans"),
        setup_logs_root: worktrees.join("setup-logs"),
        storybook_root: worktrees.join("storybook"),
        bot_avatars_root: worktrees.join("bot-avatars"),
        lsp: Default::default(),
        github_viewed_sync: true,
        max_commit_worktrees: 1,
        max_managed_worktrees: 3,
        develop_worktree_root: PathBuf::from("/nonexistent/serpiff-develop"),
        suggestions: Default::default(),
    }
}

#[tokio::test]
async fn the_servers_own_check_keeps_only_what_the_database_and_the_worktrees_agree_with() {
    use serpiff_core::session::{CreateSession, SessionKind, SessionService};
    use serpiff_core::store::{NewRepo, Store};
    use serpiff_core::test_util::{commit_all, init_repo, run, write_file};

    let (repo_dir, _repo) = init_repo();
    write_file(repo_dir.path(), "a.txt", "hello\n");
    commit_all(repo_dir.path(), "init");
    for branch in ["f1", "f2", "f3", "f4"] {
        run(repo_dir.path(), &["checkout", "-q", "-b", branch]);
        write_file(repo_dir.path(), "a.txt", branch);
        commit_all(repo_dir.path(), branch);
        run(repo_dir.path(), &["checkout", "-q", "main"]);
    }
    let worktrees = TempDir::new().unwrap();
    let service = Arc::new(SessionService::new(
        Store::open_in_memory().unwrap(),
        service_config(worktrees.path()),
    ));
    let repo_id = service
        .store()
        .insert_repo(&NewRepo {
            path: repo_dir.path().to_path_buf(),
            owner: "o".into(),
            name: "r".into(),
            worktree_root: None,
        })
        .unwrap();
    let mut ids = Vec::new();
    for branch in ["f1", "f2", "f3", "f4"] {
        let id = service
            .create_session(CreateSession {
                repo_id,
                kind: SessionKind::LocalBranch {
                    name: branch.into(),
                },
                title: None,
                base_ref: Some("main".into()),
                external_worktree: None,
            })
            .unwrap()
            .id;
        ids.push(id);
    }
    // f1 and f2 get a worktree; f3 has none.
    for id in [&ids[0], &ids[1], &ids[3]] {
        let service = Arc::clone(&service);
        let id = *id;
        tokio::task::spawn_blocking(move || service.assign_managed_worktree(id))
            .await
            .unwrap()
            .unwrap();
    }
    let path_of = |id: SessionId| {
        service
            .store()
            .get_session(id)
            .unwrap()
            .unwrap()
            .worktree_path
    };
    let (kept, moved, unassigned, unknown) = (ids[0], ids[1], ids[2], SessionId(999));
    // Its directory goes after the shell started: the status is Missing, the location the same.
    let missing = ids[3];
    let elsewhere = TempDir::new().unwrap();

    let dir = short_dir();
    let socket = socket_in(&dir);
    let hosts = Hosts::default();
    let before = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    for (session, cwd) in [
        (kept, path_of(kept)),
        (moved, elsewhere.path().to_path_buf()),
        (unassigned, elsewhere.path().to_path_buf()),
        (unknown, elsewhere.path().to_path_buf()),
        (missing, path_of(missing)),
    ] {
        before.layout(session).await.unwrap();
        let conn = before.attach(session, "s1", &cwd).await.unwrap();
        before.input(session, "s1", conn.id, b"sleep 100\n".to_vec());
    }
    // Wait until `sleep` runs: `input` is only queued, and closing `before`
    // drops what is not yet written, which would leave the shell idle.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    for session in [kept, missing] {
        loop {
            let (_, states) = before.layout(session).await.unwrap();
            if states["s1"] == ShellState::Busy {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "sleep never started in session {}",
                session.0
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    std::fs::remove_dir_all(path_of(missing)).unwrap();
    drop(before);
    tokio::time::sleep(Duration::from_millis(300)).await;

    let after = TerminalHub::with_external(external(&socket, "1.0.0", &hosts));
    serpiff_server::set_terminal_reconciler(&after, &service);
    after.start().await;
    for (session, expected) in [
        (kept, ShellState::Busy),
        (moved, ShellState::NotStarted),
        (unassigned, ShellState::NotStarted),
        (unknown, ShellState::NotStarted),
        // A directory that is gone is not a changed assignment.
        (missing, ShellState::Busy),
    ] {
        let (_, states) = after.layout(session).await.unwrap();
        assert_eq!(states["s1"], expected, "session {}", session.0);
    }
    after.stop_all().await;
    hosts.ended(0).await;
}
