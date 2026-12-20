//! The pty host and the server's end of its protocol (docs/design.md §99, §27
//! "プロトコル"): flow control by credit, how a connection ends, and a transport
//! that goes away. Shell behavior itself is covered by `terminal.rs`.

#![cfg(unix)]

use std::time::Duration;

use serpiff_core::store::SessionId;
use serpiff_server::pty_host::protocol::{
    CHANNEL_CAPACITY, ConnEventBody, HostMessage, Request, RequestBody, Response, ResponseBody,
};
use serpiff_server::pty_host::{PtyHost, ShellSpec, in_memory};
use serpiff_server::terminal::{AttachError, Out, TerminalHub};
use tempfile::TempDir;

const TIMEOUT: Duration = Duration::from_secs(20);
const SESSION: SessionId = SessionId(1);

fn sh_hub() -> TerminalHub {
    TerminalHub::with_shell(ShellSpec::new("/bin/sh", &[]))
}

/// What a test sees of a host it talks to without a hub.
struct Raw {
    tx: tokio::sync::mpsc::UnboundedSender<Request>,
    rx: tokio::sync::mpsc::UnboundedReceiver<HostMessage>,
    next_id: u64,
}

impl Raw {
    fn start() -> Raw {
        let (client, host_end) = in_memory();
        tokio::spawn(PtyHost::new(ShellSpec::new("/bin/sh", &[])).serve(host_end));
        Raw {
            tx: client.tx,
            rx: client.rx,
            next_id: 0,
        }
    }

    fn send(&mut self, body: RequestBody) -> u64 {
        self.next_id += 1;
        self.tx
            .send(Request {
                id: self.next_id,
                body,
            })
            .unwrap();
        self.next_id
    }

    /// The next message, which must be the answer to `id`.
    async fn response(&mut self, id: u64) -> ResponseBody {
        match tokio::time::timeout(TIMEOUT, self.rx.recv()).await {
            Ok(Some(HostMessage::Response(Response { id: got, body }))) if got == id => body,
            other => panic!("expected the response to {id}, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn a_connection_is_sent_no_more_than_its_credit_until_it_gives_some_back() {
    let cwd = TempDir::new().unwrap();
    let mut raw = Raw::start();
    let id = raw.send(RequestBody::GetLayout { session: SESSION });
    raw.response(id).await;
    let id = raw.send(RequestBody::Attach {
        session: SESSION,
        shell: "s1".into(),
        cwd: cwd.path().to_path_buf(),
    });
    // The answer comes before any event of the connection.
    let ResponseBody::Attached { conn, .. } = raw.response(id).await else {
        panic!("not attached");
    };
    // A shell that never stops writing.
    raw.send(RequestBody::Input {
        session: SESSION,
        shell: "s1".into(),
        conn,
        data: b"yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n".to_vec(),
    });

    let count = |raw: &mut Raw| {
        let mut n = 0;
        while let Ok(message) = raw.rx.try_recv() {
            assert!(matches!(message, HostMessage::Event(_)));
            n += 1;
        }
        n
    };
    // Not reading, the connection fills up its credit and the host's pump waits.
    let mut sent = 0;
    tokio::time::timeout(TIMEOUT, async {
        while sent < CHANNEL_CAPACITY {
            tokio::time::sleep(Duration::from_millis(20)).await;
            sent += count(&mut raw);
        }
    })
    .await
    .expect("the host did not send its credit's worth");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        sent + count(&mut raw),
        CHANNEL_CAPACITY,
        "stops at the credit"
    );

    // Credit given back lets exactly that much more through.
    raw.tx
        .send(Request {
            id: 0,
            body: RequestBody::Credit { conn, count: 50 },
        })
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(count(&mut raw), 50);

    let id = raw.send(RequestBody::StopAll);
    // Events still in flight come first.
    loop {
        match tokio::time::timeout(TIMEOUT, raw.rx.recv()).await {
            Ok(Some(HostMessage::Event(_))) => {}
            Ok(Some(HostMessage::Response(response))) if response.id == id => break,
            other => panic!("unexpected {other:?}"),
        }
    }
}

#[tokio::test]
async fn a_reader_that_reads_keeps_the_shell_going() {
    // The client side gives credit back as it reads: far more than one
    // credit's worth gets through.
    let cwd = TempDir::new().unwrap();
    let hub = sh_hub();
    hub.layout(SESSION).await.unwrap();
    let mut conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    // 12 MB: more than CHANNEL_CAPACITY reads of at most 8 KiB.
    hub.input(
        SESSION,
        "s1",
        conn.id,
        b"head -c 12000000 /dev/zero | tr '\\0' a; echo; echo END$((1+1))\n".to_vec(),
    );
    let mut messages = 0;
    tokio::time::timeout(TIMEOUT, async {
        let mut tail = Vec::new();
        while let Some(out) = conn.recv().await {
            if let Out::Data(bytes) = out {
                messages += 1;
                tail.extend_from_slice(&bytes);
                if tail.len() > 64 {
                    tail.drain(..tail.len() - 64);
                }
                if String::from_utf8_lossy(&tail).contains("\nEND2") {
                    break;
                }
            }
        }
    })
    .await
    .expect("the output stalled");
    assert!(messages > CHANNEL_CAPACITY, "{messages} messages");
    hub.stop_all().await;
}

#[tokio::test]
async fn a_connection_ends_with_the_reason_it_was_ended_for() {
    let cwd = TempDir::new().unwrap();
    let hub = sh_hub();
    let drain = |mut conn: serpiff_server::terminal::Connection| async move {
        tokio::time::timeout(TIMEOUT, async { while conn.recv().await.is_some() {} })
            .await
            .expect("the connection did not end");
        (conn.was_replaced(), conn.was_released())
    };

    // Replaced by a newer connection to the same shell.
    hub.layout(SESSION).await.unwrap();
    let first = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    let _second = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    assert_eq!(drain(first).await, (true, false));

    // Released: the session lost its worktree.
    let conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    hub.discard_session(SESSION).await;
    assert_eq!(drain(conn).await, (false, true));

    // Stopped.
    hub.layout(SESSION).await.unwrap();
    let conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    hub.stop_session(SESSION).await;
    assert_eq!(drain(conn).await, (false, false));
    hub.stop_all().await;
}

#[tokio::test]
async fn connection_ids_are_unique_over_the_host() {
    let cwd = TempDir::new().unwrap();
    let hub = sh_hub();
    let mut ids = std::collections::HashSet::new();
    for session in [SessionId(1), SessionId(2)] {
        hub.layout(session).await.unwrap();
        for _ in 0..2 {
            let conn = hub.attach(session, "s1", cwd.path()).await.unwrap();
            assert!(ids.insert(conn.id), "id {} was used twice", conn.id);
        }
    }
    hub.stop_all().await;
}

#[tokio::test]
async fn when_the_transport_goes_away_waiting_requests_fail_and_connections_end_as_stopped() {
    let (client, mut host) = in_memory();
    let hub = std::sync::Arc::new(TerminalHub::with_transport(client));

    // A host that answers the layout and the attach, then vanishes.
    let fake = tokio::spawn(async move {
        let mut attached = false;
        while let Some(request) = host.rx.recv().await {
            let body = match request.body {
                RequestBody::GetLayout { .. } => ResponseBody::Layout {
                    layout: serpiff_server::terminal_layout::Layout::initial(),
                    states: Default::default(),
                },
                RequestBody::Attach { .. } => {
                    attached = true;
                    ResponseBody::Attached {
                        conn: 7,
                        terminal: 1,
                    }
                }
                _ => continue,
            };
            let _ = host.tx.send(HostMessage::Response(Response {
                id: request.id,
                body,
            }));
            if attached {
                let _ = host.tx.send(HostMessage::Event(
                    serpiff_server::pty_host::protocol::ConnEvent {
                        conn: 7,
                        body: ConnEventBody::Replayed,
                    },
                ));
                // Keep the request side open until a request is waiting.
                let _ = host.rx.recv().await;
                return;
            }
        }
    });

    hub.layout(SESSION).await.unwrap();
    let mut conn = hub
        .attach(SESSION, "s1", &std::env::temp_dir())
        .await
        .unwrap();
    assert_eq!(conn.recv().await, Some(Out::Replayed));
    // This request is waiting when the host goes away.
    let waiting = {
        let hub = std::sync::Arc::clone(&hub);
        tokio::spawn(async move { hub.has_shell(SESSION, "s1").await })
    };
    fake.await.unwrap();
    assert!(!waiting.await.unwrap());

    tokio::time::timeout(TIMEOUT, async { while conn.recv().await.is_some() {} })
        .await
        .expect("the connection did not end");
    assert!(!conn.was_replaced() && !conn.was_released());
    // Later requests fail at once.
    assert!(matches!(
        hub.attach(SESSION, "s1", &std::env::temp_dir()).await,
        Err(AttachError::HostLost)
    ));
    assert!(!hub.has_shell(SESSION, "s1").await);
    assert!(hub.layout(SESSION).await.is_err());
}

/// A host behind a relay that records what the server sends it.
fn spied_hub() -> (
    TerminalHub,
    tokio::sync::mpsc::UnboundedReceiver<RequestBody>,
    tokio::task::JoinHandle<()>,
) {
    let (end, seen_rx, host) = spied_end();
    (TerminalHub::with_transport(end), seen_rx, host)
}

/// [`spied_hub`]'s transport.
fn spied_end() -> (
    serpiff_server::pty_host::ClientEnd,
    tokio::sync::mpsc::UnboundedReceiver<RequestBody>,
    tokio::task::JoinHandle<()>,
) {
    let (hub_end, mut relay_in) = in_memory();
    let (mut relay_out, host_end) = in_memory();
    let host = tokio::spawn(PtyHost::new(ShellSpec::new("/bin/sh", &[])).serve(host_end));
    let (seen_tx, seen_rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                request = relay_in.rx.recv() => {
                    let Some(request) = request else { break };
                    let _ = seen_tx.send(request.body.clone());
                    if relay_out.tx.send(request).is_err() { break }
                }
                message = relay_out.rx.recv() => {
                    let Some(message) = message else { break };
                    if relay_in.tx.send(message).is_err() { break }
                }
            }
        }
    });
    (hub_end, seen_rx, host)
}

#[tokio::test]
async fn an_old_connection_keeps_its_credit_after_many_later_attaches() {
    let cwd = TempDir::new().unwrap();
    let hub = sh_hub();
    hub.layout(SESSION).await.unwrap();
    let mut first = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    // Far more connections than any bounded memory of them would hold.
    let other = SessionId(2);
    hub.layout(other).await.unwrap();
    for _ in 0..1100 {
        hub.attach(other, "s1", cwd.path()).await.unwrap();
    }
    hub.input(
        SESSION,
        "s1",
        first.id,
        b"head -c 12000000 /dev/zero | tr '\\0' a; echo; echo END$((1+1))\n".to_vec(),
    );
    let mut messages = 0;
    tokio::time::timeout(TIMEOUT, async {
        let mut tail = Vec::new();
        while let Some(out) = first.recv().await {
            if let Out::Data(bytes) = out {
                messages += 1;
                tail.extend_from_slice(&bytes);
                if tail.len() > 64 {
                    tail.drain(..tail.len() - 64);
                }
                if String::from_utf8_lossy(&tail).contains("\nEND2") {
                    break;
                }
            }
        }
    })
    .await
    .expect("the output stalled");
    assert!(messages > CHANNEL_CAPACITY, "{messages} messages");
    hub.stop_all().await;
}

#[tokio::test]
async fn a_dropped_connection_is_detached_but_an_ended_one_is_not() {
    let cwd = TempDir::new().unwrap();
    let (hub, mut seen, _host) = spied_hub();
    hub.layout(SESSION).await.unwrap();
    let first = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    let second = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    let (first_id, second_id) = (first.id, second.id);
    // `first` was replaced: dropping it tells the host nothing.
    // Let the end event reach the client first.
    hub.has_shell(SESSION, "s1").await;
    drop(first);
    drop(second);
    hub.has_shell(SESSION, "s1").await;
    let mut detached = Vec::new();
    while let Ok(body) = seen.try_recv() {
        if let RequestBody::Detach { conn } = body {
            detached.push(conn);
        }
    }
    assert_eq!(detached, vec![second_id]);
    assert_ne!(first_id, second_id);
    hub.stop_all().await;
}

#[tokio::test]
async fn when_the_host_task_ends_waiting_requests_fail_and_connections_end_as_stopped() {
    let cwd = TempDir::new().unwrap();
    let (hub, _seen, host) = spied_hub();
    hub.layout(SESSION).await.unwrap();
    let mut conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    // The host task goes away (here: cancelled), the relay and the shell's
    // threads stay.
    host.abort();
    tokio::time::timeout(TIMEOUT, async { while conn.recv().await.is_some() {} })
        .await
        .expect("the connection did not end");
    assert!(!conn.was_replaced() && !conn.was_released());
    assert!(
        tokio::time::timeout(TIMEOUT, hub.layout(SESSION))
            .await
            .expect("a request waited for ever")
            .is_err()
    );
}

#[tokio::test]
async fn a_connection_whose_attach_was_dropped_is_detached_when_its_first_event_comes() {
    use serpiff_server::pty_host::HostClient;
    let cwd = TempDir::new().unwrap();
    let (end, mut seen, _host) = spied_end();
    let client = HostClient::new(end.tx);
    tokio::spawn(std::sync::Arc::clone(&client).run(end.rx));
    let reply = client
        .send(RequestBody::GetLayout { session: SESSION })
        .unwrap();
    reply.wait().await.unwrap();
    let (reply, pending) = client
        .send_attach(RequestBody::Attach {
            session: SESSION,
            shell: "s1".into(),
            cwd: cwd.path().to_path_buf(),
        })
        .unwrap();
    let Ok(ResponseBody::Attached { conn, .. }) = reply.wait().await else {
        panic!("not attached");
    };
    // The attach future was cancelled before it made the connection.
    drop(pending);
    tokio::time::timeout(TIMEOUT, async {
        loop {
            match seen.recv().await {
                Some(RequestBody::Detach { conn: got }) if got == conn => break,
                Some(_) => {}
                None => panic!("the relay ended"),
            }
        }
    })
    .await
    .expect("the host was never told to drop the connection");
}

#[tokio::test]
async fn detaching_a_connection_tells_the_host_once() {
    let cwd = TempDir::new().unwrap();
    let (hub, mut seen, _host) = spied_hub();
    hub.layout(SESSION).await.unwrap();
    let conn = hub.attach(SESSION, "s1", cwd.path()).await.unwrap();
    let id = conn.id;
    hub.detach(&conn);
    drop(conn);
    hub.has_shell(SESSION, "s1").await;
    let mut detached = 0;
    while let Ok(body) = seen.try_recv() {
        if matches!(body, RequestBody::Detach { conn } if conn == id) {
            detached += 1;
        }
    }
    assert_eq!(detached, 1);
    hub.stop_all().await;
}
