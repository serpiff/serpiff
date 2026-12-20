//! Question's runtime (Issue #774, docs/design.md §41): the background task
//! that drives one turn, Cancel, and deleting a thread.
//!
//! The pure pieces (input, prompt, `claude` launch) live in
//! `serpiff_core::questions`; the rows live in `serpiff_core::store`; the
//! per-session slot is [`crate::run_slots::RunSlots`], shared in shape with
//! Suggestions (§24) but a slot of its own. This module is the glue that
//! needs a runtime, mirroring [`crate::suggestions`].

use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use serpiff_core::error::Error as CoreError;
use serpiff_core::git::Sha;
use serpiff_core::questions::input::{FullText, QuestionInput};
use serpiff_core::questions::run::{QuestionRequest, run_question};
use serpiff_core::questions::{prepare_run, previous_turns};
use serpiff_core::store::{
    NewQuestionThread, QuestionThreadRecord, SessionId, SessionKind, SessionRecord,
};
use serpiff_core::suggestions::Model;
use serpiff_core::suggestions::output::one_line;
use tokio_util::sync::CancellationToken;

use crate::error::ApiError;
use crate::run_slots::spawn_watched;
use crate::state::{AppState, Event};
use crate::suggestions::pull_request_text;

/// Tells the session's SSE subscribers that something about its Question
/// threads changed (docs/design.md §41 "API").
pub(crate) fn notify(state: &AppState, session_id: SessionId) {
    // No subscriber is not an error.
    let _ = state.events.send(Event::QuestionsUpdated { session_id });
}

fn already_running() -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "a question is already being answered for this session",
    )
    .with_code("already_running")
}

// == Starting a turn =======================================================

/// Starts the first turn of a new thread: takes the slot (409 if a question
/// is already running), records the thread and the `running` turn, and spawns
/// the task that drives it. Returns `(thread id, turn id)`. The caller has
/// already checked the header and validated the position and the text.
pub(crate) async fn start_thread(
    state: &AppState,
    session: SessionRecord,
    thread: NewQuestionThread,
    question: String,
    model: Model,
) -> Result<(i64, i64), ApiError> {
    let slots = Arc::clone(&state.questions);
    let Some((cancel, generation)) = slots.reserve(session.id) else {
        return Err(already_running());
    };
    let q = question.clone();
    let inserted = crate::blocking(&state.service, move |s| {
        s.store().insert_question_thread(&thread, &q, model)
    })
    .await;
    let (thread_id, turn_id) = match inserted {
        Ok(ids) => ids,
        Err(e) => {
            slots.release_reservation(session.id, generation);
            return Err(e);
        }
    };
    launch(
        state,
        session,
        thread_id,
        turn_id,
        model,
        (cancel, generation),
    )
    .await;
    Ok((thread_id, turn_id))
}

/// Starts another turn of `thread_id`. 404 if the session has no such thread.
pub(crate) async fn start_turn(
    state: &AppState,
    session: SessionRecord,
    thread_id: i64,
    question: String,
    model: Model,
) -> Result<i64, ApiError> {
    let slots = Arc::clone(&state.questions);
    let Some((cancel, generation)) = slots.reserve(session.id) else {
        return Err(already_running());
    };
    let session_id = session.id;
    let inserted = crate::blocking(&state.service, move |s| {
        s.store()
            .insert_question_turn(session_id, thread_id, &question, model)
    })
    .await;
    let turn_id = match inserted {
        Ok(Some(id)) => id,
        Ok(None) => {
            slots.release_reservation(session.id, generation);
            return Err(CoreError::NotFound("question thread", thread_id).into());
        }
        Err(e) => {
            slots.release_reservation(session.id, generation);
            return Err(e);
        }
    };
    launch(
        state,
        session,
        thread_id,
        turn_id,
        model,
        (cancel, generation),
    )
    .await;
    Ok(turn_id)
}

/// The part both starts share, once the turn's row exists and the slot is
/// held: bind the slot to the turn, announce it and spawn the task.
async fn launch(
    state: &AppState,
    session: SessionRecord,
    thread_id: i64,
    turn_id: i64,
    model: Model,
    (cancel, generation): (CancellationToken, u64),
) {
    let session_id = session.id;
    if !state.questions.set_run_id(session_id, generation, turn_id) {
        // The slot was taken away between the insert and here (the session
        // is being torn down): nothing will run, so close the row as the
        // cancel it is.
        let _ = crate::blocking_core(&state.service, move |s| {
            s.store().cancel_question_turn(session_id, turn_id)
        })
        .await;
        notify(state, session_id);
        return;
    }
    notify(state, session_id);

    let task_state = state.clone();
    let watch_state = state.clone();
    spawn_watched(
        run_task(task_state, session, thread_id, turn_id, model, cancel),
        async move {
            tracing::error!(session_id = session_id.0, turn_id, "question task panicked");
            finish(
                &watch_state,
                session_id,
                turn_id,
                Err("internal error: the question task panicked".to_string()),
            )
            .await;
        },
    );
}

// == Cancel and delete =====================================================

/// How a `DELETE .../questions/turns/{turn_id}` ended.
pub(crate) enum CancelOutcome {
    Canceled,
    /// No such turn in this session.
    NotFound,
    /// The turn exists but had already ended: nothing was canceled.
    AlreadyFinished,
}

/// Cancel: closes the row as `canceled`, then stops the process — the same
/// order as Suggestions' `cancel_run` (§24), so a cancel racing the turn's own
/// ending has exactly one winner.
pub(crate) async fn cancel_turn(
    state: &AppState,
    session_id: SessionId,
    turn_id: i64,
) -> Result<CancelOutcome, ApiError> {
    let known = crate::blocking(&state.service, move |s| {
        s.store().get_question_turn(session_id, turn_id)
    })
    .await?;
    if known.is_none() {
        return Ok(CancelOutcome::NotFound);
    }
    let canceled = crate::blocking_core(&state.service, move |s| {
        s.store().cancel_question_turn(session_id, turn_id)
    })
    .await;
    match canceled {
        Ok(true) => {
            // The task's future is dropped on its next poll (killing `claude`).
            state.questions.cancel_run(session_id, turn_id);
            notify(state, session_id);
            Ok(CancelOutcome::Canceled)
        }
        Ok(false) => Ok(CancelOutcome::AlreadyFinished),
        Err(e) => {
            // The row could not be closed: still stop the process, and try to
            // leave the row `failed` rather than `running` for ever.
            state.questions.cancel_run(session_id, turn_id);
            fail_row(state, session_id, turn_id, "could not record the cancel").await;
            Err(e.into())
        }
    }
}

/// Deletes a thread; a turn of it that was running is stopped. The row goes
/// first and the delete itself reports which turns were running (in one
/// transaction), so a turn added after any earlier read is stopped too and no
/// `claude` keeps a slot for a row that is gone. `false` when the session has
/// no such thread.
pub(crate) async fn delete_thread(
    state: &AppState,
    session_id: SessionId,
    thread_id: i64,
) -> Result<bool, ApiError> {
    let running = crate::blocking(&state.service, move |s| {
        s.store().delete_question_thread(session_id, thread_id)
    })
    .await?;
    let Some(running) = running else {
        return Ok(false);
    };
    for turn_id in running {
        state.questions.cancel_run(session_id, turn_id);
    }
    notify(state, session_id);
    Ok(true)
}

// == Closing a turn ========================================================

/// Stores a turn's outcome, frees the slot and announces it. A turn that was
/// canceled (or whose thread is gone) in the meantime keeps whatever that
/// decided: the store refuses the second ending.
async fn finish(
    state: &AppState,
    session_id: SessionId,
    turn_id: i64,
    outcome: Result<String, String>,
) {
    let stored = crate::blocking_core(&state.service, move |s| match &outcome {
        Ok(answer) => s.store().finish_question_turn_done(turn_id, answer),
        Err(error) => s
            .store()
            .finish_question_turn_failed(turn_id, &one_line(error)),
    })
    .await;
    state.questions.release(session_id, turn_id);
    match stored {
        Ok(true) => notify(state, session_id),
        Ok(false) => {}
        Err(e) => {
            tracing::error!(error = %e, turn_id, "failed to store a question turn's outcome");
            fail_row(
                state,
                session_id,
                turn_id,
                "could not store the turn's outcome",
            )
            .await;
        }
    }
}

/// Last resort for a row that would otherwise stay `running` for ever: close
/// it as `failed`. Logged if even that cannot be written.
async fn fail_row(state: &AppState, session_id: SessionId, turn_id: i64, error: &str) {
    let error = one_line(error);
    match crate::blocking_core(&state.service, move |s| {
        s.store().finish_question_turn_failed(turn_id, &error)
    })
    .await
    {
        Ok(true) => notify(state, session_id),
        Ok(false) => {}
        Err(e) => tracing::error!(error = %e, turn_id, "could not even mark the turn failed"),
    }
}

/// Closes every `running` turn of `session` that has no live task (its slot
/// is gone): they would show as running for ever otherwise. Called by `GET`,
/// with the ids it read — a turn started after that read is not touched.
pub(crate) async fn close_orphans(state: &AppState, session_id: SessionId, turn_ids: Vec<i64>) {
    if turn_ids.is_empty() || state.questions.has_slot(session_id) {
        return;
    }
    for turn_id in turn_ids {
        fail_row(
            state,
            session_id,
            turn_id,
            "interrupted (the run's task is gone)",
        )
        .await;
    }
}

/// The thread was asked against one head and merge-base; its line numbers
/// mean nothing on another (docs/design.md §41 "保存"). `Err` when the diff
/// just read is not that one — the head moved after the question was accepted.
fn check_diff_matches(
    thread: &QuestionThreadRecord,
    head_sha: &Sha,
    merge_base_sha: &Sha,
) -> Result<(), String> {
    if &thread.head_sha == head_sha && &thread.merge_base_sha == merge_base_sha {
        Ok(())
    } else {
        Err(
            "the diff changed after the question was asked (the head or the merge-base moved)"
                .to_string(),
        )
    }
}

// == The task ==============================================================

async fn run_task(
    state: AppState,
    session: SessionRecord,
    thread_id: i64,
    turn_id: i64,
    model: Model,
    cancel: CancellationToken,
) {
    // Dropping `execute` on cancel drops the `claude` child with it
    // (`kill_on_drop`). The canceler has already recorded the ending.
    let outcome = tokio::select! {
        biased;
        _ = cancel.cancelled() => return,
        outcome = execute(&state, &session, thread_id, turn_id, model) => outcome,
    };
    finish(&state, session.id, turn_id, outcome).await;
}

/// Everything one turn does, up to (not including) storing it: read the
/// thread and the diff, build the input, run `claude`. `Err` is the one-line
/// reason for the turn's `error`.
async fn execute(
    state: &AppState,
    session: &SessionRecord,
    thread_id: i64,
    turn_id: i64,
    model: Model,
) -> Result<String, String> {
    let config = state.service.config().suggestions.clone();
    let id = session.id;

    let thread = crate::blocking_core(&state.service, move |s| {
        s.store().get_question_thread(id, thread_id)
    })
    .await
    .map_err(|e| format!("could not read the thread: {e}"))?
    .ok_or("the thread no longer exists")?;
    let turn = thread
        .turns
        .iter()
        .find(|t| t.id == turn_id)
        .ok_or("the turn no longer exists")?;
    // A Cancel that came before the slot was bound to this turn could not stop
    // the task; it left the row `canceled`, which is the cue not to start.
    if turn.status != serpiff_core::suggestions::RunStatus::Running {
        return Err("the turn is no longer running".to_string());
    }
    let question = turn.question.clone();

    let diff = crate::blocking_core(&state.service, move |s| s.suggestion_diff(id))
        .await
        .map_err(|e| format!("could not read the diff: {e}"))?;
    check_diff_matches(&thread, &diff.head_sha, &diff.merge_base_sha)?;
    let file = diff
        .files
        .iter()
        .find(|f| f.path == thread.path)
        .ok_or("the file is no longer part of the diff")?;

    let pr_text = match &session.kind {
        SessionKind::PullRequest { number } => Some(
            pull_request_text(state, session, *number)
                .await
                .map_err(|e| format!("could not read the pull request from GitHub: {e}"))?,
        ),
        SessionKind::LocalBranch { .. } => None,
    };

    // The file's whole text: the head's, or the base's for a deleted file.
    let (head_sha, merge_base_sha, path) = (
        diff.head_sha.clone(),
        diff.merge_base_sha.clone(),
        thread.path.clone(),
    );
    let (full_text, from_base) = crate::blocking_core(&state.service, move |s| {
        if let Some(text) = s.blob_text_at(id, &head_sha, &path)? {
            return Ok((Some(text), false));
        }
        Ok((s.blob_text_at(id, &merge_base_sha, &path)?, true))
    })
    .await
    .map_err(|e| format!("could not read the file: {e}"))?;

    let changed_files: Vec<String> = diff.files.iter().map(|f| f.path.clone()).collect();
    let previous = previous_turns(&thread.turns, turn_id);
    let prepared = prepare_run(QuestionInput {
        pr: pr_text.as_ref().map(|(t, b)| (t.as_str(), b.as_str())),
        changed_files: &changed_files,
        file,
        full: full_text.as_deref().map(|text| FullText {
            text,
            base: from_base,
        }),
        previous: &previous,
        side: thread.side,
        line: thread.line,
        start_line: thread.start_line,
        question: &question,
        max_bytes: config.max_input_bytes,
    })?;

    tracing::debug!(
        turn_id,
        full_sent = prepared.input.full_sent,
        dropped_turns = prepared.input.dropped_turns,
        input_bytes = prepared.input.text.len(),
        "built a question's input"
    );

    run_question(QuestionRequest {
        command: &config.command,
        model,
        system_prompt: &prepared.system_prompt,
        input: &prepared.input.text,
        timeout: Duration::from_secs(config.timeout_secs),
        max_body_chars: config.max_body_chars,
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serpiff_core::github::DiffSide;

    fn sha(c: char) -> Sha {
        c.to_string().repeat(40).parse().unwrap()
    }

    fn thread() -> QuestionThreadRecord {
        QuestionThreadRecord {
            id: 1,
            session_id: SessionId(1),
            path: "a.go".into(),
            side: DiffSide::Right,
            line: 1,
            start_line: None,
            head_sha: sha('a'),
            merge_base_sha: sha('b'),
            created_at: String::new(),
            turns: Vec::new(),
        }
    }

    #[test]
    fn a_diff_of_another_head_or_merge_base_is_not_the_one_the_thread_was_asked_on() {
        let t = thread();
        assert!(check_diff_matches(&t, &sha('a'), &sha('b')).is_ok());
        for (head, base) in [('c', 'b'), ('a', 'c')] {
            let err = check_diff_matches(&t, &sha(head), &sha(base)).unwrap_err();
            assert!(
                err.starts_with("the diff changed after the question"),
                "{err}"
            );
        }
    }
}
