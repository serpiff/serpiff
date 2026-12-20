//! Ctrl+C counting of `serpiffd serve` (docs/design.md §21 「CLI の終了」,
//! Issue #611): the second SIGINT ends the process with 130 from inside the
//! signal handler, and a single one ends it gracefully.
//!
//! What this does NOT do: make the "quick" double press, i.e. a second signal
//! arriving before tokio's receiver is back at `recv()`. That cannot be built
//! reliably from outside: macOS has no way to signal a chosen thread from
//! another process, and a standard signal pending for the process is merged
//! by the kernel, so back-to-back `kill`s often arrive as one. Instead the
//! test waits for the first press to be acknowledged, then sends the second;
//! tokio's task is no longer listening by then (it only handles the first
//! press), so exiting with 130 shows the handler counted the second press.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(10);

struct Server {
    child: Child,
    port: u16,
    /// Lines of the child's stdout and stderr (tracing writes to stdout).
    lines: Receiver<String>,
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn forward_lines(reader: impl Read + Send + 'static, tx: std::sync::mpsc::Sender<String>) {
    std::thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
}

impl Drop for Server {
    /// Whatever made the test panic, no `serpiffd serve` is left behind. Safe
    /// for a child `wait_exit` already reaped.
    fn drop(&mut self) {
        if let Ok(None) = self.child.try_wait() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

impl Server {
    /// Starts `serpiffd serve` on a free port with all its data in `home`, and
    /// waits until the port accepts connections.
    fn start(home: &std::path::Path) -> Server {
        let port = free_port();
        let mut child = Command::new(env!("CARGO_BIN_EXE_serpiffd"))
            .args(["serve", "--port", &port.to_string()])
            .env("SERPIFF_HOME", home)
            .env("RUST_LOG", "info,tower_http=debug")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let (tx, lines) = channel();
        forward_lines(child.stdout.take().unwrap(), tx.clone());
        forward_lines(child.stderr.take().unwrap(), tx);
        let mut server = Server { child, port, lines };
        let deadline = Instant::now() + TIMEOUT;
        while TcpStream::connect(("127.0.0.1", port)).is_err() {
            if let Some(status) = server.child.try_wait().unwrap() {
                panic!("serpiff exited before listening: {status}");
            }
            if Instant::now() > deadline {
                server.fail("serpiff did not start listening in time");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        server
    }

    /// Panics; `Drop` reaps the child.
    fn fail(&mut self, message: &str) -> ! {
        panic!("{message}");
    }

    /// Waits for an output line containing `needle`.
    fn wait_line(&mut self, needle: &str) {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.lines.recv_timeout(left) {
                Ok(line) if line.contains(needle) => return,
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => {
                    self.fail(&format!("no output line containing {needle:?} in time"))
                }
                Err(RecvTimeoutError::Disconnected) => {
                    self.fail(&format!("output ended before {needle:?}"))
                }
            }
        }
    }

    fn sigint(&self) {
        assert_eq!(
            unsafe { libc::kill(self.child.id() as i32, libc::SIGINT) },
            0
        );
    }

    fn wait_exit(&mut self) -> Option<i32> {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status.code();
            }
            if Instant::now() > deadline {
                self.fail("serpiff did not exit in time");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Keeps the graceful shutdown waiting: sends the headers of a
    /// `POST /api/consent` that promises more body than it delivers, and waits
    /// until the server logs that it started processing it. hyper's graceful
    /// shutdown waits for a request in flight, and the handler is still
    /// waiting for its JSON body, so it has done nothing yet (the body is
    /// extracted before the handler touches anything). The logged line comes
    /// from the outermost `TraceLayer`, before the gates, so by itself it does
    /// not show the request reached the handler; but `/api/consent` passes
    /// every gate (loopback Host, no Origin, a path that needs no consent), so
    /// it waits in the `AppJson` extraction.
    fn hold_open(&mut self) -> TcpStream {
        let mut conn = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        conn.write_all(
            b"POST /api/consent HTTP/1.1\r\nHost: localhost\r\n\
              Content-Type: application/json\r\nContent-Length: 1000\r\n\r\n{",
        )
        .unwrap();
        conn.flush().unwrap();
        self.wait_line("started processing request");
        conn
    }
}

#[test]
fn second_sigint_exits_130_from_the_handler() {
    let home = tempfile::tempdir().unwrap();
    let mut server = Server::start(home.path());
    let _conn = server.hold_open();
    server.sigint();
    server.wait_line("shutting down; press Ctrl+C again");
    server.sigint();
    assert_eq!(server.wait_exit(), Some(130));
}

#[test]
fn one_sigint_shuts_down_gracefully() {
    let home = tempfile::tempdir().unwrap();
    let mut server = Server::start(home.path());
    server.sigint();
    assert_eq!(server.wait_exit(), Some(0));
}
