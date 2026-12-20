//! The pty host's processes with pipes (docs/design.md §101): start, lines in
//! and out, the end, the log, and what the host does with them when it stops.

#![cfg(unix)]

use std::sync::Arc;
use std::time::Duration;

use serpiff_core::store::ChatId;
use serpiff_server::pty_host::protocol::{PipeKind, PipeLogForm, PipeSpec};
use serpiff_server::pty_host::{
    HostClient, LogSource, PipeConn, PipeOut, PipeSpawnError, PipeStarted, PtyHost, ShellSpec,
    in_memory,
};
use tempfile::TempDir;

const TIMEOUT: Duration = Duration::from_secs(20);

fn start_with(host: Arc<PtyHost>) -> (Arc<PtyHost>, Arc<HostClient>) {
    let (client_end, host_end) = in_memory();
    tokio::spawn(Arc::clone(&host).serve(host_end));
    let client = HostClient::with_close(client_end.tx, client_end.close, false);
    tokio::spawn(Arc::clone(&client).run(client_end.rx));
    (host, client)
}

fn start() -> (Arc<PtyHost>, Arc<HostClient>) {
    start_with(PtyHost::new(ShellSpec::new("/bin/sh", &[])))
}

fn path() -> (String, String) {
    ("PATH".into(), "/usr/bin:/bin".into())
}

fn sh(script: &str) -> PipeSpec {
    PipeSpec {
        chat: ChatId(7),
        kind: PipeKind::Chat,
        program: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        cwd: std::env::temp_dir(),
        env: vec![path()],
    }
}

fn cat() -> PipeSpec {
    PipeSpec {
        program: "/bin/cat".into(),
        args: vec![],
        ..sh("")
    }
}

async fn spawn(client: &Arc<HostClient>, spec: PipeSpec) -> (PipeStarted, PipeConn) {
    client.spawn_pipe(spec).await.expect("the process starts")
}

async fn next(conn: &mut PipeConn) -> Option<PipeOut> {
    tokio::time::timeout(TIMEOUT, conn.recv())
        .await
        .expect("an event in time")
}

/// The stdout lines up to the end, and the end.
async fn until_exit(conn: &mut PipeConn) -> (Vec<String>, Vec<String>, PipeOut) {
    let (mut out, mut err) = (Vec::new(), Vec::new());
    loop {
        match next(conn)
            .await
            .expect("the end comes before the connection's")
        {
            PipeOut::Stdout { line, .. } => out.push(line),
            PipeOut::Stderr { line } => err.push(line),
            exited @ PipeOut::Exited { .. } => return (out, err, exited),
            other => panic!("an event only an attach has: {other:?}"),
        }
    }
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn lines_go_in_and_come_out_in_order_and_closing_stdin_ends_it() {
    let (_host, client) = start();
    let (started, mut conn) = spawn(&client, cat()).await;
    for text in ["one", "two", "three"] {
        client.pipe_write(started.proc, text.into(), PipeLogForm::Same);
    }
    client.pipe_close_stdin(started.proc);
    let (out, err, exited) = until_exit(&mut conn).await;
    assert_eq!(out, ["one", "two", "three"]);
    assert!(err.is_empty());
    assert_eq!(
        exited,
        PipeOut::Exited {
            code: Some(0),
            signal: None,
            error: None
        }
    );
}

#[tokio::test]
async fn the_environment_is_the_spec_s_alone_and_the_directory_is_its() {
    let (_host, client) = start();
    let dir = TempDir::new().unwrap();
    // The host's own environment has this (cargo sets it for tests).
    assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
    let spec = PipeSpec {
        cwd: dir.path().to_path_buf(),
        env: vec![path(), ("MINE".into(), "yes".into())],
        ..sh("echo \"[${CARGO_MANIFEST_DIR-unset}][${MINE-unset}]\"; pwd")
    };
    let (_started, mut conn) = spawn(&client, spec).await;
    let (out, _, exited) = until_exit(&mut conn).await;
    assert_eq!(out[0], "[unset][yes]");
    assert_eq!(
        std::fs::canonicalize(&out[1]).unwrap(),
        std::fs::canonicalize(dir.path()).unwrap()
    );
    assert!(matches!(exited, PipeOut::Exited { code: Some(0), .. }));
}

#[tokio::test]
async fn a_program_that_is_not_found_says_so_and_another_failure_does_not() {
    let (_host, client) = start();
    let missing = PipeSpec {
        program: "no-such-program-for-serpiff".into(),
        ..cat()
    };
    match client.spawn_pipe(missing).await {
        Err(PipeSpawnError::Failed { not_found, .. }) => assert!(not_found),
        other => panic!("{:?}", other.map(|_| ())),
    }
    // A directory is not found to start in, but is not "not found" as a
    // program either way: what matters is that the reason is there.
    let not_executable = PipeSpec {
        program: "/etc/hosts".into(),
        ..cat()
    };
    match client.spawn_pipe(not_executable).await {
        Err(PipeSpawnError::Failed { why, not_found }) => {
            assert!(!not_found);
            assert!(why.contains("/etc/hosts"), "{why}");
        }
        other => panic!("{:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn the_end_tells_the_code_or_the_signal() {
    let (_host, client) = start();
    let (_started, mut conn) = spawn(&client, sh("echo bye; exit 3")).await;
    let (out, _, exited) = until_exit(&mut conn).await;
    assert_eq!(out, ["bye"]);
    assert_eq!(
        exited,
        PipeOut::Exited {
            code: Some(3),
            signal: None,
            error: None
        }
    );

    let (started, mut conn) = spawn(&client, cat()).await;
    client.pipe_kill(started.proc);
    let (_, _, exited) = until_exit(&mut conn).await;
    assert_eq!(
        exited,
        PipeOut::Exited {
            code: None,
            signal: Some(libc::SIGKILL),
            error: None
        }
    );
}

#[tokio::test]
async fn a_kill_takes_what_the_process_started_and_so_does_its_end() {
    let (_host, client) = start();
    // A grandchild in the group, which holds the pipes too.
    let (started, mut conn) = spawn(&client, sh("sleep 300 & echo $!; wait")).await;
    let Some(PipeOut::Stdout { line, .. }) = next(&mut conn).await else {
        panic!("the pid comes first");
    };
    let grandchild: i32 = line.parse().unwrap();
    assert!(alive(grandchild));
    client.pipe_kill(started.proc);
    until_exit(&mut conn).await;
    until("the grandchild is gone", || !alive(grandchild)).await;

    // Ended by itself, leaving one behind: the end kills it too, and is told
    // only after that (a pipe a survivor holds does not hold the end back).
    let (_started, mut conn) = spawn(&client, sh("sleep 300 & echo $!")).await;
    let Some(PipeOut::Stdout { line, .. }) = next(&mut conn).await else {
        panic!("the pid comes first");
    };
    let leftover: i32 = line.parse().unwrap();
    let (_, _, exited) = until_exit(&mut conn).await;
    assert!(matches!(exited, PipeOut::Exited { code: Some(0), .. }));
    until("the leftover is gone", || !alive(leftover)).await;
}

#[tokio::test]
async fn every_line_comes_before_the_end_even_past_the_credit() {
    let (_host, client) = start();
    let script = "i=1; while [ $i -le 3000 ]; do echo $i; i=$((i+1)); done; echo err >&2";
    let (_started, mut conn) = spawn(&client, sh(script)).await;
    let (out, err, exited) = until_exit(&mut conn).await;
    assert_eq!(out.len(), 3000);
    assert_eq!(out.first().unwrap(), "1");
    assert_eq!(out.last().unwrap(), "3000");
    assert_eq!(err, ["err"]);
    assert!(matches!(exited, PipeOut::Exited { code: Some(0), .. }));
}

#[tokio::test]
async fn a_line_that_is_not_utf8_is_read_with_the_bad_bytes_replaced() {
    let (_host, client) = start();
    let (_started, mut conn) = spawn(&client, sh("printf 'a\\377b\\r\\nlast'")).await;
    let (out, _, _) = until_exit(&mut conn).await;
    assert_eq!(out, ["a\u{fffd}b", "last"]);
}

#[tokio::test]
async fn the_log_numbers_stdout_and_what_was_written_in_the_form_asked_for() {
    let (host, client) = start();
    let (started, mut conn) = spawn(&client, cat()).await;
    let mut seqs = Vec::new();
    for (line, log) in [
        ("first", PipeLogForm::Same),
        ("the body", PipeLogForm::As("the head".into())),
        ("hidden", PipeLogForm::Skip),
    ] {
        client.pipe_write(started.proc, line.into(), log);
        // Each echo is waited for, so the order of the log is the order here.
        let Some(PipeOut::Stdout { seq, line: echoed }) = next(&mut conn).await else {
            panic!("the echo");
        };
        assert_eq!(echoed, line);
        seqs.push(seq);
    }
    let snapshot = host.pipe_snapshot(started.proc).unwrap();
    assert_eq!(snapshot.chat, ChatId(7));
    assert_eq!(snapshot.kind, PipeKind::Chat);
    assert_eq!(snapshot.pid, started.pid);
    assert!(!snapshot.truncated);
    assert!(snapshot.exit.is_none());
    let log: Vec<_> = snapshot
        .log
        .iter()
        .map(|entry| (entry.seq, entry.from, entry.line.as_str()))
        .collect();
    assert_eq!(
        log,
        [
            (0, LogSource::Server, "first"),
            (1, LogSource::Stdout, "first"),
            (2, LogSource::Server, "the head"),
            (3, LogSource::Stdout, "the body"),
            (4, LogSource::Stdout, "hidden"),
        ]
    );
    assert_eq!(seqs, [1, 3, 4], "a line says its number in the log");
    client.pipe_kill(started.proc);
}

#[tokio::test]
async fn a_trim_drops_the_lines_before_it_but_the_pinned_ones_and_a_note_is_the_last_given() {
    let (host, client) = start();
    let (started, mut conn) =
        spawn(&client, sh("for i in 1 2 3 4 5; do echo l$i; done; cat")).await;
    for _ in 0..5 {
        assert!(matches!(
            next(&mut conn).await,
            Some(PipeOut::Stdout { .. })
        ));
    }
    client.pipe_trim(started.proc, 3, vec![1]);
    client.pipe_note(started.proc, serde_json::json!({"model": "a"}));
    client.pipe_note(started.proc, serde_json::json!({"model": "b", "next": 4}));
    until("the trim and the notes are applied", || {
        let snapshot = host.pipe_snapshot(started.proc).unwrap();
        snapshot.note.is_some() && snapshot.log.len() == 3
    })
    .await;
    let snapshot = host.pipe_snapshot(started.proc).unwrap();
    let seqs: Vec<_> = snapshot.log.iter().map(|e| e.seq).collect();
    assert_eq!(seqs, [1, 3, 4]);
    assert_eq!(
        snapshot.note,
        Some(serde_json::json!({"model": "b", "next": 4}))
    );
    assert!(!snapshot.truncated, "a trim loses nothing");
    client.pipe_kill(started.proc);
}

#[tokio::test]
async fn a_log_over_its_capacity_drops_the_oldest_and_says_so() {
    let (host, client) = start_with(PtyHost::with_pipe_log_capacity(
        ShellSpec::new("/bin/sh", &[]),
        1000,
    ));
    let script = "i=0; while [ $i -lt 30 ]; do echo \"$i-0123456789012345678901234567890123456789\"; i=$((i+1)); done; cat";
    let (started, mut conn) = spawn(&client, sh(script)).await;
    for _ in 0..30 {
        assert!(matches!(
            next(&mut conn).await,
            Some(PipeOut::Stdout { .. })
        ));
    }
    let snapshot = host.pipe_snapshot(started.proc).unwrap();
    assert!(snapshot.truncated);
    let bytes: usize = snapshot.log.iter().map(|e| e.line.len()).sum();
    assert!(bytes <= 1000, "{bytes}");
    assert_eq!(snapshot.log.last().unwrap().seq, 29, "the newest stay");
    assert!(snapshot.log.first().unwrap().seq > 0);
    client.pipe_kill(started.proc);
}

#[tokio::test]
async fn output_is_read_while_nobody_is_connected() {
    let (host, client) = start();
    let (started, conn) = spawn(&client, sh("for i in 1 2 3; do echo l$i; done; cat")).await;
    drop(conn);
    until("the lines are in the log", || {
        host.pipe_snapshot(started.proc)
            .is_some_and(|s| s.log.len() == 3)
    })
    .await;
    client.pipe_kill(started.proc);
    until("it ends", || {
        host.pipe_snapshot(started.proc)
            .is_none_or(|s| s.exit.is_some())
    })
    .await;
}

#[tokio::test]
async fn the_ones_that_run_are_counted_for_the_version_check_and_stop_with_the_host() {
    let (host, client) = start();
    assert_eq!(host.shell_count(), 0);
    let (_a, _conn_a) = spawn(&client, sh("sleep 300 & echo $! ; wait")).await;
    let (b, mut conn_b) = spawn(&client, cat()).await;
    assert_eq!(host.shell_count(), 2);
    client.pipe_kill(b.proc);
    until_exit(&mut conn_b).await;
    until("the one that ended is not counted", || {
        host.shell_count() == 1
    })
    .await;

    host.stop_all().await;
    assert_eq!(host.shell_count(), 0);
}

#[tokio::test]
async fn stopping_the_host_kills_the_groups() {
    let (host, client) = start();
    let (_started, mut conn) = spawn(&client, sh("sleep 300 & echo $!; wait")).await;
    let Some(PipeOut::Stdout { line, .. }) = next(&mut conn).await else {
        panic!("the pid");
    };
    let grandchild: i32 = line.parse().unwrap();
    host.stop_all().await;
    until("the grandchild is gone", || !alive(grandchild)).await;
    let (_, _, exited) = until_exit(&mut conn).await;
    assert!(matches!(
        exited,
        PipeOut::Exited {
            signal: Some(libc::SIGKILL),
            ..
        }
    ));
}

#[tokio::test]
async fn a_connection_that_is_lost_with_the_host_ends_without_an_exit() {
    let (host, client) = start();
    let (_started, mut conn) = spawn(&client, cat()).await;
    client.close();
    assert!(next(&mut conn).await.is_none());
    host.stop_all().await;
}

#[tokio::test]
async fn a_spawn_that_was_cancelled_before_its_answer_is_killed_and_forgotten() {
    let (host, client) = start();
    // The request is sent by the first poll; the call is dropped before the
    // answer can be read.
    {
        let call = client.spawn_pipe(cat());
        tokio::pin!(call);
        tokio::select! {
            biased;
            _ = &mut call => panic!("answered before it could be sent"),
            () = std::future::ready(()) => {}
        }
    }
    until("the host forgets it", || {
        host.pipe_snapshots().is_empty() && host.shell_count() == 0
    })
    .await;
}

#[tokio::test]
async fn only_a_chats_process_keeps_a_log() {
    let (host, client) = start();
    for kind in [PipeKind::Rewind, PipeKind::Unattended] {
        let spec = PipeSpec { kind, ..cat() };
        let (started, mut conn) = spawn(&client, spec).await;
        client.pipe_write(started.proc, "x".into(), PipeLogForm::Same);
        let Some(PipeOut::Stdout { line, .. }) = next(&mut conn).await else {
            panic!("the echo");
        };
        assert_eq!(line, "x");
        assert!(host.pipe_snapshot(started.proc).unwrap().log.is_empty());
        client.pipe_kill(started.proc);
    }
}

#[tokio::test]
async fn a_line_written_after_the_process_is_gone_is_not_kept() {
    let (host, client) = start();
    let (started, mut conn) = spawn(&client, sh("exit 0")).await;
    until_exit(&mut conn).await;
    client.pipe_write(started.proc, "late".into(), PipeLogForm::Same);
    // A request that follows is handled after it.
    client.pipe_note(started.proc, serde_json::json!(1));
    until("the note", || {
        host.pipe_snapshot(started.proc)
            .is_some_and(|s| s.note.is_some())
    })
    .await;
    assert!(host.pipe_snapshot(started.proc).unwrap().log.is_empty());
}

/// A second client of the same host (a server that took it over).
fn second_client(host: &Arc<PtyHost>) -> Arc<HostClient> {
    start_with(Arc::clone(host)).1
}

/// What an attach sends up to its replay mark: stdout lines and written lines, in order.
async fn until_replayed(conn: &mut PipeConn) -> Vec<(bool, u64, String)> {
    let mut log = Vec::new();
    loop {
        match next(conn).await.expect("the replay comes before the end") {
            PipeOut::Stdout { seq, line } => log.push((false, seq, line)),
            PipeOut::Written { seq, line } => log.push((true, seq, line)),
            PipeOut::Replayed => return log,
            other => panic!("not in a replay: {other:?}"),
        }
    }
}

#[tokio::test]
async fn the_processes_are_listed_with_what_the_server_needs_to_check_them() {
    let (host, client) = start();
    let (chat, _chat_conn) = spawn(&client, cat()).await;
    let (rewind, _rewind_conn) = spawn(
        &client,
        PipeSpec {
            chat: ChatId(8),
            kind: PipeKind::Rewind,
            ..cat()
        },
    )
    .await;
    let (done, mut done_conn) = spawn(&client, sh("exit 0")).await;
    until_exit(&mut done_conn).await;
    let _ = (chat, rewind, done);

    let other = second_client(&host);
    let listed = other.list_pipes().await.unwrap();
    assert_eq!(listed.len(), 3, "{listed:#?}");
    let find = |proc| listed.iter().find(|p| p.proc == proc).unwrap();
    assert_eq!(find(chat.proc).chat, ChatId(7));
    assert_eq!(find(chat.proc).kind, PipeKind::Chat);
    assert_eq!(find(chat.proc).pid, chat.pid);
    assert_eq!(find(chat.proc).cwd, std::env::temp_dir());
    assert!(!find(chat.proc).exited && !find(chat.proc).truncated);
    assert_eq!(find(rewind.proc).chat, ChatId(8));
    assert_eq!(find(rewind.proc).kind, PipeKind::Rewind);
    assert!(find(done.proc).exited);
}

#[tokio::test]
async fn an_attach_replays_the_whole_log_then_goes_on_without_a_gap_or_a_repeat() {
    let (host, client) = start();
    // A process that keeps talking while the attach happens.
    let (started, _first) = spawn(
        &client,
        sh("i=0; while [ $i -lt 300 ]; do echo line$i; i=$((i+1)); sleep 0.002; done; sleep 30"),
    )
    .await;
    client.pipe_write(
        started.proc,
        "to the process".into(),
        PipeLogForm::As("kept form".into()),
    );
    client.pipe_note(started.proc, serde_json::json!({"model": "m"}));
    tokio::time::sleep(Duration::from_millis(100)).await;

    let other = second_client(&host);
    let (attached, mut conn) = other.attach_pipe(started.proc).await.unwrap();
    assert_eq!(attached.note, Some(serde_json::json!({"model": "m"})));
    assert!(!attached.truncated);
    let log = until_replayed(&mut conn).await;
    // What comes after the mark is new.
    let mut live = Vec::new();
    while live.len() < 300 - log.iter().filter(|(server, ..)| !server).count() {
        match next(&mut conn).await.expect("more output") {
            PipeOut::Stdout { seq, line } => live.push((seq, line)),
            PipeOut::Stderr { .. } => {}
            other => panic!("unexpected: {other:?}"),
        }
    }
    // Every number once, in order.
    let seqs: Vec<u64> = log
        .iter()
        .map(|(_, seq, _)| *seq)
        .chain(live.iter().map(|(seq, _)| *seq))
        .collect();
    let expected: Vec<u64> = (0..seqs.len() as u64).collect();
    assert_eq!(seqs, expected, "no line is lost or comes twice");
    let lines: Vec<&str> = log
        .iter()
        .filter(|(server, ..)| !server)
        .map(|(_, _, line)| line.as_str())
        .chain(live.iter().map(|(_, line)| line.as_str()))
        .collect();
    let numbers: Vec<String> = (0..300).map(|n| format!("line{n}")).collect();
    assert_eq!(lines, numbers);
    // What the server wrote came in the replay, as the log kept it.
    assert!(
        log.iter()
            .any(|(server, _, line)| *server && line == "kept form")
    );
    other.pipe_kill(started.proc);
}

#[tokio::test]
async fn an_attach_to_a_process_that_ended_replays_the_log_and_the_end() {
    let (host, client) = start();
    let (started, mut conn) = spawn(&client, sh("echo a; echo b >&2; echo c; exit 3")).await;
    until_exit(&mut conn).await;
    // The first connection is still there: the host keeps the ended process.
    let other = second_client(&host);
    let (_, mut again) = other.attach_pipe(started.proc).await.unwrap();
    let log = until_replayed(&mut again).await;
    let lines: Vec<&str> = log.iter().map(|(_, _, line)| line.as_str()).collect();
    assert_eq!(lines, ["a", "c"]);
    assert_eq!(
        next(&mut again).await,
        Some(PipeOut::Exited {
            code: Some(3),
            signal: None,
            error: None
        })
    );
    // Letting go of it forgets it, as for any ended process.
    drop(again);
    drop(conn);
    until("the host forgets it", || host.pipe_snapshots().is_empty()).await;
    assert!(matches!(
        other.attach_pipe(started.proc).await,
        Err(serpiff_server::pty_host::PipeAttachError::Failed(_))
    ));
}

#[tokio::test]
async fn forgetting_kills_the_group_and_drops_the_process() {
    let (host, client) = start();
    let (running, _conn) = spawn(&client, sh("sleep 300 & wait")).await;
    let (done, mut done_conn) = spawn(&client, sh("exit 0")).await;
    until_exit(&mut done_conn).await;
    drop(done_conn);

    client.forget_pipe(running.proc).await.unwrap();
    until("the group is gone", || !alive(running.pid as i32)).await;
    assert_eq!(
        host.pipe_snapshots().len(),
        0,
        "the ended one went at its detach"
    );
    let _ = done;
    // A process that is not there is nothing to forget.
    client.forget_pipe(running.proc).await.unwrap();
    client.forget_pipe(9999).await.unwrap();
}
