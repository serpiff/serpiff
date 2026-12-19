//! Taking over the chats' processes a pty host kept while no server was there (docs/design.md §101
//! "引き継ぎ"): a server that starts and connects to a host process that holds `claude` processes
//! checks them against what it knows, and makes each chat that remains again from its row, the
//! transcript and the host's log of what the process said and what the server wrote to it.

use std::time::Duration;

use super::*;

/// How long [`ClaudeChatHub::take_over`] may take in all.
pub(super) const TAKE_OVER_LIMIT: Duration = Duration::from_secs(10);

/// How long the log of a process is waited for.
const REPLAY_TIMEOUT: Duration = Duration::from_secs(30);

/// How taking one process over ended: the chat and its conversation, or why not.
type TakeOutcome = Result<(ChatId, String), String>;

/// What the host held when the server connected to it the first time.
pub(super) struct Candidates {
    pub client: Arc<HostClient>,
    pub pipes: Vec<PipeInfo>,
}

impl ClaudeChatHub {
    /// Takes over the chats' processes the host held when the server first connected to it
    /// (set up by [`with_link`](Self::with_link)): each is forgotten (its group is killed and
    /// the host drops it) when it is not a chat's own process (a rewind's or a scheduled run's),
    /// has ended, lost lines of its log, is of a chat that is not in the database, a session that is
    /// refused (deleted, stopped), a worktree that is not where it was started (docs/design.md §42),
    /// or another conversation than the row's; and when there is no `consent` (no `claude` may run
    /// before it, §22). The others become the hub's chats again, with their state built from the
    /// log. Call it once, where the check of the terminals is made, before anything else can start a
    /// process. Returns what was taken over, which [`taken_over`](Self::taken_over) tells later.
    pub async fn take_over(&self, consent: bool) -> Vec<(ChatId, String)> {
        self.take_over_until(consent, &CancellationToken::new())
            .await
    }

    /// [`take_over`](Self::take_over) that stops waiting when `cancel` is cancelled (the server is
    /// asked to end while it starts): what was not finished is left in the host, neither taken
    /// nor forgotten, for the end of the server to keep (an update) or to end (a Quit).
    pub async fn take_over_until(
        &self,
        consent: bool,
        cancel: &CancellationToken,
    ) -> Vec<(ChatId, String)> {
        let Some(Candidates { client, pipes }) = self.candidates.lock().unwrap().take() else {
            return Vec::new();
        };
        // Side by side, within a limit: the window of the app waits for this. What did not finish
        // in time is stopped, and its chat goes on from the mark of docs/design.md §67. A
        // process is made a chat only by the part of `take_one` that does not wait, so a
        // task that is cut off has made none.
        // A chat has one process: of two, the newer one (the older was left by a start that
        // was replaced) is the chat's, so which wins does not depend on the order they are
        // looked at in.
        let mut newest: HashMap<ChatId, u64> = HashMap::new();
        for info in pipes.iter().filter(|info| info.kind == PipeKind::Chat) {
            let at = newest.entry(info.chat).or_insert(info.proc);
            *at = (*at).max(info.proc);
        }
        let (pipes, older): (Vec<PipeInfo>, Vec<PipeInfo>) = pipes.into_iter().partition(|info| {
            info.kind != PipeKind::Chat || newest.get(&info.chat) == Some(&info.proc)
        });
        for info in &older {
            tracing::info!(
                chat_id = info.chat.0,
                pid = info.pid,
                "an older process of a chat the pty host held is stopped"
            );
        }
        futures_util::future::join_all(older.iter().map(|info| client.forget_pipe(info.proc)))
            .await;
        let outcomes: Mutex<Vec<(u64, TakeOutcome)>> = Mutex::new(Vec::new());
        let limit = Duration::from_millis(self.take_over_limit_ms.load(Ordering::SeqCst));
        let work = futures_util::future::join_all(pipes.iter().map(|info| async {
            let outcome = self.take_one(&client, info, consent).await;
            outcomes.lock().unwrap().push((info.proc, outcome));
        }));
        let mut cancelled = false;
        tokio::select! {
            done = tokio::time::timeout(limit, work) => {
                if done.is_err() {
                    tracing::warn!(?limit, "taking the chat processes over took too long");
                }
            }
            _ = cancel.cancelled() => {
                cancelled = true;
                tracing::info!("taking the chat processes over was cut off by the end of the server");
            }
        }
        let mut outcomes = outcomes.into_inner().unwrap();
        let mut taken = Vec::new();
        let mut forget = Vec::new();
        for info in &pipes {
            match outcomes.iter().position(|(proc, _)| *proc == info.proc) {
                Some(at) => match outcomes.swap_remove(at).1 {
                    Ok(done) => taken.push(done),
                    Err(why) => {
                        tracing::info!(
                            chat_id = info.chat.0,
                            pid = info.pid,
                            %why,
                            "a chat process the pty host held is not taken over; it is stopped"
                        );
                        forget.push(info.proc);
                        // A worker that waited for its parent's next turn when the server went
                        // is over: nothing is left to wait for it (docs/design.md §80).
                        if info.worker_grace && info.kind == PipeKind::Chat {
                            self.end_worker_row(info.chat, WorkerEnd::Finished, None);
                        }
                    }
                },
                // Left as it is: the host keeps it for the next server or ends it.
                None if cancelled => {}
                None => {
                    tracing::info!(
                        chat_id = info.chat.0,
                        pid = info.pid,
                        "a chat process the pty host held was not taken over in time; it is stopped"
                    );
                    forget.push(info.proc);
                    if info.worker_grace && info.kind == PipeKind::Chat {
                        self.end_worker_row(info.chat, WorkerEnd::Finished, None);
                    }
                }
            }
        }
        futures_util::future::join_all(forget.iter().map(|proc| client.forget_pipe(*proc))).await;
        if !taken.is_empty() {
            tracing::info!(chats = taken.len(), "chat processes were taken over");
        }
        self.adopted.lock().unwrap().extend(taken.iter().cloned());
        taken
    }

    /// Takes at most `limit` instead of 10 seconds for [`take_over`](Self::take_over) (tests).
    #[doc(hidden)]
    pub fn set_take_over_limit(&self, limit: Duration) {
        self.take_over_limit_ms
            .store(limit.as_millis() as u64, Ordering::SeqCst);
    }

    /// The chats [`take_over`](Self::take_over) took over, with the conversation each one's
    /// process has: the marks of docs/design.md §67 for these are not resumed.
    pub fn taken_over(&self) -> Vec<(ChatId, String)> {
        self.adopted.lock().unwrap().clone()
    }

    /// Takes over one process; the reason when it cannot.
    async fn take_one(
        &self,
        client: &Arc<HostClient>,
        info: &PipeInfo,
        consent: bool,
    ) -> Result<(ChatId, String), String> {
        if !consent {
            return Err("the agreement is not given".to_string());
        }
        if info.kind != PipeKind::Chat {
            return Err("it is not a chat's own process".to_string());
        }
        if info.exited {
            return Err("it has ended".to_string());
        }
        if info.truncated {
            return Err("its log lost lines".to_string());
        }
        if self.closed.load(Ordering::SeqCst) {
            return Err("the hub is closed".to_string());
        }
        let service = self
            .service
            .lock()
            .unwrap()
            .clone()
            .and_then(|service| service.upgrade())
            .ok_or_else(|| "there is no store".to_string())?;
        let chat_id = info.chat;
        let record = crate::blocking_core(&service, move |s| s.store().get_claude_chat(chat_id))
            .await
            .map_err(|e| format!("the chat could not be read: {e}"))?
            .ok_or_else(|| "the chat is not in the database".to_string())?;
        let owner = record.owner;
        if self.stopped_sessions.lock().unwrap().contains(&owner) {
            return Err("its session is refused".to_string());
        }
        // Made before this ran (something attached to it): it was made without the process's
        // log and would show the conversation twice. The process is stopped, and the chat
        // goes on from the mark of docs/design.md §67 as one that was not taken over.
        if self.has_chat(owner, chat_id) {
            tracing::warn!(
                chat_id = chat_id.0,
                "the chat was made before its process could be taken over"
            );
            return Err("the hub has the chat already".to_string());
        }
        let place = match owner {
            ChatOwner::Session(session) => {
                crate::blocking_core(&service, move |s| s.worktree_location(session))
                    .await
                    .ok()
                    .map(|(_, path)| path)
            }
            ChatOwner::Bot(bot) => {
                crate::blocking_core(&service, move |s| s.bot_folder_location(bot))
                    .await
                    .ok()
                    .flatten()
            }
            ChatOwner::Standalone(id) => {
                crate::blocking_core(&service, move |s| s.standalone_folder_location(id))
                    .await
                    .ok()
                    .flatten()
            }
        };
        if place.as_deref() != Some(info.cwd.as_path()) {
            return Err("it was not started where the chat is now".to_string());
        }
        let Some(row_session) = record.claude_session_id else {
            return Err("the chat has no conversation".to_string());
        };

        let (attached, mut conn) = client.attach_pipe(info.proc).await.map_err(|e| match e {
            PipeAttachError::Gone => "the host is gone".to_string(),
            PipeAttachError::Failed(why) => why,
        })?;
        if attached.truncated {
            return Err("its log lost lines".to_string());
        }
        let events = read_log(&mut conn).await?;
        let scan = scan_log(&events);
        // The conversation the process has is the one its pinned `init` said.
        match &scan.session_id {
            None => return Err("its log has no init".to_string()),
            Some(id) if *id != row_session => {
                return Err("it has another conversation than the chat's".to_string());
            }
            Some(_) => {}
        }
        let note: Note = attached
            .note
            .and_then(|note| serde_json::from_value(note).ok())
            .unwrap_or_default();

        // The chat as it is made when it is opened (docs/design.md §59), its history cut before
        // what the log says again.
        let restore = self
            .restore_for_cut(owner, chat_id, &info.cwd, scan.uuids)
            .await
            .map_err(|e| format!("the chat could not be made: {e}"))?;
        let spawned = Spawned::new(
            Arc::clone(client),
            PipeStarted {
                proc: info.proc,
                pid: info.pid,
            },
            conn,
        );
        let proc = spawned.proc.clone();
        let made = self
            .with_chat(owner, chat_id, &info.cwd, restore, |chat, state| {
                if state.proc.is_some() || state.starting || state.unattended.is_some() {
                    return None;
                }
                state.generation += 1;
                state.proc = Some(proc);
                state.replaying = true;
                // The process had its first `init` long ago: its models are not asked after
                // the one the log has.
                state.first_init = false;
                state.chosen_model = note.chosen_model.clone();
                state.effort = note.effort.clone();
                state.next_request = note.next_request;
                // The note's total is as of its last `result`: a `result` of the log after it tells
                // its turn's cost against it (a turn that ended while no server was there is not
                // added to the next turn's).
                state.last_total_cost = note.last_total_cost;
                // A `result` the note was made after has its turn's cost told already: it shows
                // none when the log is played back.
                state.replay_cost_floor = note.seq;
                state.session_id = Some(row_session.clone());
                Some((Arc::clone(chat), state.generation))
            })
            .map_err(|e| format!("the chat could not be made: {e}"))?;
        let Some((chat, generation)) = made else {
            return Err("the chat already has a process".to_string());
        };

        // Played back here, before anything else is served: what the process said goes through
        // the reader's own handling, what the server wrote has its effect on the state made again
        // (nothing is written to the process).
        let mut translator = note.translator.clone();
        // The line numbers at which the log last changed the model and the mode.
        let (mut model_at, mut mode_at) = (None, None);
        for event in events {
            let seq = match &event {
                PipeOut::Stdout { seq, .. } | PipeOut::Written { seq, .. } => *seq,
                _ => 0,
            };
            let before = {
                let state = chat.state.lock().unwrap();
                (state.model.clone(), state.mode.clone())
            };
            let go_on = match event {
                PipeOut::Stdout { seq, line } => process_stdout_line(
                    &chat,
                    &mut translator,
                    generation,
                    self.stop_grace,
                    seq,
                    &line,
                ),
                PipeOut::Written { line, .. } => process_written_line(&chat, generation, &line),
                _ => true,
            };
            {
                let state = chat.state.lock().unwrap();
                if state.model != before.0 {
                    model_at = Some(seq);
                }
                if state.mode != before.1 {
                    mode_at = Some(seq);
                }
            }
            if !go_on {
                break;
            }
        }
        let (grace_epoch, stopping) = {
            let mut state = chat.state.lock().unwrap();
            state.replaying = false;
            state.replay_cost_floor = None;
            state.hide_cost = false;
            if state.generation == generation {
                // What `claude` does not say, and the log may not have kept: the note's, unless a
                // line of the log after the note's own changed it (the pinned `init` is older).
                if note.model.is_some() && note_is_newer(note.seq, model_at) {
                    state.model = note.model.clone();
                }
                if note.mode.is_some() && note_is_newer(note.seq, mode_at) {
                    state.mode = note.mode.clone();
                }
                // The total only grows.
                state.last_total_cost = match (state.last_total_cost, note.last_total_cost) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                };
                state.next_request = state.next_request.max(note.next_request);
                // The models of this serpiff are asked of a process only after its first
                // `init`, which this one had: ask now if nothing has told them yet.
                if self.models.current().is_none() {
                    state.write(input::initialize(MODELS_REQUEST_ID));
                }
                // What `claude` asked while no server was there is answered now.
                for (id, answer) in std::mem::take(&mut state.replay_unanswered) {
                    tracing::debug!(%id, "answering a request that came while no server was there");
                    state.write_kept(answer);
                }
                // The turn the log ends with ended while no server was there, and nothing came
                // after it: what the live `result` did is done now (a worker's report, and its
                // end; the stop an account error asks for).
                let end = state
                    .replay_turn_end
                    .take()
                    .filter(|_| !state.busy && state.permissions.is_empty());
                let ended = end.is_some();
                let mut stop = false;
                if let Some((text, account_error)) = end {
                    if state.worker.is_some() && !text.trim().is_empty() {
                        state.saves.push(Save::WorkerResult(text));
                    }
                    state.judge_worker(true, account_error);
                    stop = account_error;
                }
                let stopping = stop
                    .then(|| stop_for_account_error(&chat, &mut state, generation))
                    .flatten();
                // A worker with nothing going on, that no `result` ended, is waiting for its
                // parent's next turn (its last background task ended, maybe while no server
                // was there): the wait starts over (docs/design.md §80).
                let grace = if !ended && state.worker.is_some() && state.idle() {
                    state.worker_epoch += 1;
                    let epoch = state.worker_epoch;
                    state.worker_grace = Some(epoch);
                    Some(epoch)
                } else {
                    None
                };
                (grace, stopping)
            } else {
                (None, None)
            }
        };
        if let Some((proc, stopping)) = stopping {
            // Reaped once the reader below runs: it is what sees the process end.
            let grace = self.stop_grace;
            tokio::spawn(async move {
                let _stopping = stopping;
                reap(proc, grace).await;
            });
        }
        chat.flush();
        if let Some(epoch) = grace_epoch {
            spawn_worker_grace(&chat, epoch, generation);
        }
        // From here on what the process says is read as it comes. If a stop came while the log
        // was played, the reader still has to end the process.
        let _ = spawned.run_with(&chat, generation, self.stop_grace, translator);
        Ok((chat_id, row_session))
    }
}

/// Whether the note, not the log, is right about a value the log last changed at `changed_at`
/// (`None`: it did not): the note is, unless the change is of a line after the one the note was
/// made at.
fn note_is_newer(note_seq: Option<u64>, changed_at: Option<u64>) -> bool {
    match (note_seq, changed_at) {
        (_, None) => true,
        (None, Some(_)) => false,
        (Some(note), Some(at)) => at <= note,
    }
}

/// What the host's log says, up to its end mark.
async fn read_log(conn: &mut PipeConn) -> Result<Vec<PipeOut>, String> {
    let read = async {
        let mut events = Vec::new();
        loop {
            match conn.recv().await {
                Some(PipeOut::Replayed) => return Ok(events),
                Some(PipeOut::Exited { .. }) => return Err("it has ended".to_string()),
                Some(PipeOut::Stderr { .. }) => {}
                Some(event) => events.push(event),
                None => return Err("the host is gone".to_string()),
            }
        }
    };
    tokio::time::timeout(REPLAY_TIMEOUT, read)
        .await
        .unwrap_or_else(|_| Err("its log did not come".to_string()))
}

/// What the check of a log needs to know.
struct Scan {
    /// The `session_id` of the last `init` in it.
    session_id: Option<String>,
    /// The `uuid`s of the messages of the conversation (the user's or `claude`'s) in it, in
    /// order: the history is cut before the first of them the transcript has (a message the
    /// process says may not be written there yet).
    uuids: Vec<String>,
}

fn scan_log(events: &[PipeOut]) -> Scan {
    let mut scan = Scan {
        session_id: None,
        uuids: Vec::new(),
    };
    for event in events {
        let (PipeOut::Stdout { line, .. } | PipeOut::Written { line, .. }) = event else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let text = |key: &str| v.get(key).and_then(Value::as_str);
        if v.get("serpiff").and_then(Value::as_str) == Some("user") {
            scan.uuids.extend(text("uuid").map(str::to_string));
            continue;
        }
        match text("type") {
            Some("system") if text("subtype") == Some("init") => {
                scan.session_id = text("session_id").map(str::to_string);
            }
            // A sub-agent's lines are not on the conversation's chain.
            Some("assistant" | "user")
                if v.get("parent_tool_use_id").is_none_or(Value::is_null) =>
            {
                scan.uuids.extend(text("uuid").map(str::to_string));
            }
            _ => {}
        }
    }
    scan
}

/// A line the server wrote, in the form the log kept it in: what it did to the state when it was
/// written is done again (docs/design.md §101 "引き継ぎ"). `false`: the chat's process is not
/// this one any more.
pub(super) fn process_written_line(chat: &Arc<Chat>, generation: u64, line: &str) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(line) else {
        return true;
    };
    let mut state = chat.state.lock().unwrap();
    if state.generation != generation {
        return false;
    }
    if v.get("serpiff").and_then(Value::as_str) == Some("user") {
        replay_user_message(&mut state, &v);
    } else {
        match v.get("type").and_then(Value::as_str) {
            Some("control_response") => {
                // An answer to a request of `claude` that was given.
                if let Some(id) = v["response"]["request_id"].as_str() {
                    state.replay_unanswered.retain(|(open, _)| open != id);
                }
                replay_permission_answer(&mut state, &v)
            }
            Some("control_request") => replay_control_request(&mut state, &v),
            _ => {}
        }
    }
    true
}

/// What `deliver` did to the state for the user's message `v` (the log's form of it).
fn replay_user_message(state: &mut State, v: &Value) {
    let text = v.get("text").and_then(Value::as_str).unwrap_or_default();
    let uuid = v.get("uuid").and_then(Value::as_str).map(str::to_string);
    let shown = v.get("shown").and_then(Value::as_bool).unwrap_or(false);
    let attachments: Vec<claude_chat::AttachmentInfo> = v
        .get("attachments")
        .and_then(|a| serde_json::from_value(a.clone()).ok())
        .unwrap_or_default();
    let html = serpiff_core::suggestions::render::render_chat(text).html;
    let shown = shown.then_some(uuid).flatten();
    state.emit(
        &ServerEvent::User {
            html,
            text: text.to_string(),
            uuid: shown.clone(),
            attachments,
            at: v.get("at").and_then(Value::as_str).map(str::to_string),
        },
        true,
    );
    if state.busy {
        state.sent_mid_turn = true;
    }
    state.busy = true;
    state.track_working();
    state.rewind_to = None;
    if shown.is_some() {
        state.last_user_uuid = shown;
    }
}

/// What the web's answer to a permission request did to the state: the card's answer is told
/// again (the replay shows it beside the request), and the request is no longer waiting.
fn replay_permission_answer(state: &mut State, v: &Value) {
    let Some(response) = v.get("response") else {
        return;
    };
    let Some(request_id) = response.get("request_id").and_then(Value::as_str) else {
        return;
    };
    let Some(pending) = state.permissions.remove(request_id) else {
        return;
    };
    let body = response.get("response").unwrap_or(&Value::Null);
    let allow = body.get("behavior").and_then(Value::as_str) == Some("allow");
    let always = body
        .get("updatedPermissions")
        .and_then(Value::as_array)
        .and_then(|list| list.first());
    if let Some(mode) = always.and_then(|s| s.get("mode")).and_then(Value::as_str) {
        state.mode = Some(mode.to_string());
    }
    let answer = if !allow {
        PermissionAnswer::Denied
    } else if always.is_some() {
        PermissionAnswer::Always
    } else {
        PermissionAnswer::Allowed
    };
    let answers = (allow && pending.tool_name == ASK_USER_QUESTION)
        .then(|| {
            body.get("updatedInput")
                .and_then(|input| input.get("answers"))
                .and_then(Value::as_object)
                .cloned()
        })
        .flatten()
        .filter(|answers| !answers.is_empty());
    state.emit(
        &ServerEvent::PermissionAnswered {
            request_id: request_id.to_string(),
            answer,
            answers,
        },
        true,
    );
}

/// What `set_model`, `set_mode` and `set_effort` did to the state: the change waits for
/// `claude`'s answer (which the log has, if it came).
fn replay_control_request(state: &mut State, v: &Value) {
    let Some(id) = v.get("request_id").and_then(Value::as_str) else {
        return;
    };
    let Some(request) = v.get("request") else {
        return;
    };
    let text = |value: Option<&Value>| value.and_then(Value::as_str).map(str::to_string);
    let control = match request.get("subtype").and_then(Value::as_str) {
        Some("set_model") => text(request.get("model")).map(Control::Model),
        Some("set_permission_mode") => text(request.get("mode")).map(Control::Mode),
        Some("apply_flag_settings") => {
            text(request.get("settings").and_then(|s| s.get("effortLevel"))).map(Control::Effort)
        }
        _ => None,
    };
    let Some(control) = control else {
        return;
    };
    // The ids this process has been given are not given again.
    if let Some(number) = id
        .strip_prefix("serpiff-")
        .and_then(|n| n.parse::<u64>().ok())
    {
        state.next_request = state.next_request.max(number);
    }
    state.pending_controls.insert(id.to_string(), control);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_gives_every_uuid_of_the_conversation_in_order() {
        let stdout = |seq: u64, line: &str| PipeOut::Stdout {
            seq,
            line: line.to_string(),
        };
        let events = vec![
            stdout(0, r#"{"type":"system","subtype":"init","session_id":"s"}"#),
            PipeOut::Written {
                seq: 1,
                line: r#"{"serpiff":"user","uuid":"u1","text":"hi"}"#.to_string(),
            },
            // A sub-agent's line is not on the conversation's chain.
            stdout(
                2,
                r#"{"type":"assistant","uuid":"sub","parent_tool_use_id":"t"}"#,
            ),
            stdout(3, r#"{"type":"assistant","uuid":"a1"}"#),
            stdout(4, r#"{"type":"user","uuid":"r1"}"#),
        ];
        let scan = scan_log(&events);
        assert_eq!(scan.session_id.as_deref(), Some("s"));
        assert_eq!(scan.uuids, ["u1", "a1", "r1"]);
    }

    #[test]
    fn a_partial_message_is_told_by_its_top_level_type() {
        let partial = is_partial_message;
        assert!(partial(
            r#"{"type":"stream_event","event":{"type":"content_block_delta"},"session_id":"s"}"#
        ));
        // Not first: still at the top level.
        assert!(partial(
            r#"{"session_id":"s","type":"stream_event","event":{}}"#
        ));
        // The same words deeper in, or in a text.
        assert!(!partial(
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","input":{"type":"stream_event"}}]}}"#
        ));
        assert!(!partial(
            r#"{"type":"assistant","text":"a \"type\":\"stream_event\" b"}"#
        ));
        assert!(!partial(r#"{"type":"result"}"#));
    }
}
