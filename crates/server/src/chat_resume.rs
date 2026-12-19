//! Resuming the chats an app update or a Quit interrupted (docs/design.md §67). The app marks the
//! chats that are answering, waiting for a permission answer or running background tasks just
//! before it restarts for an update or quits ([`ChatResumeControl::mark`]). The server, when it
//! starts, resumes the update marks in the background ([`ChatResumeControl::resume_marked`]);
//! the quit marks wait for the user to choose them (`GET` / `POST /api/chat-resumes`,
//! [`ChatResumeControl::list_resumable`], [`ChatResumeControl::resume_chosen`]). Only the app
//! passes the control, so `serpiffd serve` never resumes.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use serpiff_core::session::{SessionService, WorktreeStatus};
use serpiff_core::store::{
    ChatId, ChatOwner, ChatResume, ChatResumeKind, ChatResumeState, SessionKind,
};
use serpiff_i18n::{Lang, Message};

use crate::claude_chat::{ClaudeChatHub, InterruptedChat};

/// How long a mark stays valid, in seconds. A restart that failed and was followed by a start
/// much later must not set old conversations going (docs/design.md §67).
const MAX_MARK_AGE_SECS: i64 = 10 * 60;

/// How long a `quit` mark stays offered, in seconds (docs/design.md §67 "Quit のあとの再開").
/// The user decides when to resume them, so it is long; the dialog shows when they were made.
const MAX_QUIT_MARK_AGE_SECS: i64 = 7 * 24 * 3600;

/// The message that asks Claude to go on, in the display language of the moment the mark was
/// written.
pub(crate) fn continue_text(kind: ChatResumeKind, lang: Lang) -> &'static str {
    match kind {
        ChatResumeKind::Update => Message::ChatResumeContinue,
        ChatResumeKind::Quit => Message::ChatResumeContinueQuit,
    }
    .text(lang)
}

/// A `quit` mark that can be resumed now, for `GET /api/chat-resumes`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResumableChat {
    pub chat_id: ChatId,
    /// The session or bot the chat belongs to (docs/design.md §76).
    pub owner: ChatOwner,
    /// `owner/name` of the session's repository; empty for a bot.
    pub repo: String,
    /// What the web's session list calls the session: the worktree's directory name for a Develop
    /// session, `#N PR title` (or the branch name) for a Review one; a bot's display name.
    pub session_name: String,
    pub title: Option<String>,
    pub state: ChatResumeState,
    pub created_at: String,
}

/// The directory name of a worktree path (`worktreeDirName` of the web).
fn worktree_dir_name(path: &std::path::Path) -> String {
    path.file_name().map_or_else(
        || path.display().to_string(),
        |n| n.to_string_lossy().into_owned(),
    )
}

/// How many times a resume is tried when the old process still has the conversation open
/// (`session_running`): the process the update stopped may not be reaped yet. The wait between
/// the tries is [`ChatResumeControl::with_retry_delay`]'s.
const RESUME_TRIES: usize = 5;
const RETRY_DELAY: std::time::Duration = std::time::Duration::from_secs(2);

struct Bound {
    service: Arc<SessionService>,
    hub: Arc<ClaudeChatHub>,
}

/// Marks the chats to resume and resumes them. Created by the app and passed in
/// [`ServeOptions::chat_resume_control`](crate::ServeOptions::chat_resume_control); the server
/// binds its service and chat hub to it at startup, before `on_listening` (like
/// [`LocalStorageControl`](crate::LocalStorageControl)).
pub struct ChatResumeControl {
    bound: OnceLock<Bound>,
    retry_delay: std::time::Duration,
}

impl Default for ChatResumeControl {
    fn default() -> Self {
        Self {
            bound: OnceLock::new(),
            retry_delay: RETRY_DELAY,
        }
    }
}

/// Writes a mark of `kind` for each of `chats` (the text is in the display language in use now).
pub(crate) async fn write_marks(
    service: Arc<SessionService>,
    chats: Vec<InterruptedChat>,
    kind: ChatResumeKind,
) -> anyhow::Result<usize> {
    tokio::task::spawn_blocking(move || {
        let prompt = continue_text(kind, service.settings()?.language);
        let marks: Vec<ChatResume> = chats
            .into_iter()
            .map(|c| ChatResume {
                chat_id: c.chat,
                claude_session_id: c.claude_session_id,
                model: c.model,
                mode: c.mode,
                prompt: prompt.to_string(),
                kind,
                state: c.state,
                effort: c.effort,
            })
            .collect();
        service.store().put_chat_resumes(&marks)?;
        Ok(marks.len())
    })
    .await
    .map_err(|e| anyhow::anyhow!("the marking did not finish: {e}"))?
    .map_err(|e: serpiff_core::Error| anyhow::anyhow!("failed to mark the chats: {e}"))
}

impl ChatResumeControl {
    pub fn new() -> Self {
        Self::default()
    }

    /// Waits `delay` between the tries of a resume refused with `session_running`, for tests.
    #[doc(hidden)]
    pub fn with_retry_delay(mut self, delay: std::time::Duration) -> Self {
        self.retry_delay = delay;
        self
    }

    /// Connects the store (through `service`) and the chat hub. Called by the server at startup;
    /// a second call is ignored.
    #[doc(hidden)]
    pub fn bind(&self, service: Arc<SessionService>, hub: Arc<ClaudeChatHub>) {
        if self.bound.set(Bound { service, hub }).is_err() {
            tracing::warn!("ChatResumeControl is already bound; ignoring the second bind");
        }
    }

    /// Whether the server has started and bound its service and hub.
    pub fn is_bound(&self) -> bool {
        self.bound.get().is_some()
    }

    /// How many chats are answering (`result` awaited), waiting for a permission answer or running
    /// background tasks, for the update dialog's "（N件）". The same chats [`mark`](Self::mark)
    /// would mark; 0 before the server has started.
    pub fn count(&self) -> usize {
        self.bound
            .get()
            .map_or(0, |b| b.hub.interrupted_chats().len())
    }

    /// Writes a mark of `kind` for each chat that is answering, waiting for a permission answer or
    /// has background tasks (each chat's old mark is replaced, the other chats' marks stay) and
    /// returns how many. The text is in the display language in use now. The write is done when this
    /// returns: the app calls it, then `request_restart` (update) or stops the server (Quit), and
    /// the chats' processes are stopped after that. Fails when the server has not started yet or
    /// the write fails.
    pub async fn mark(&self, kind: ChatResumeKind) -> anyhow::Result<usize> {
        let bound = self
            .bound
            .get()
            .ok_or_else(|| anyhow::anyhow!("the server has not started yet"))?;
        let chats = bound.hub.interrupted_chats();
        write_marks(Arc::clone(&bound.service), chats, kind).await
    }

    /// Takes every `update` mark (they are deleted first, so a crash does not repeat the resume),
    /// drops those older than 10 minutes and starts a task for each of the others, which resumes
    /// the chat. The `quit` marks stay for `GET /api/chat-resumes`, except those older than 7
    /// days, which are deleted (also without the consent). Returns once the marks are taken: the
    /// resumes run in the background, and the handles are for tests. Called by the server once it
    /// is ready; does nothing when not bound. With `consent` false (the agreement is not given,
    /// docs/design.md §22) the update marks are dropped (the quit marks stay) and nothing is resumed: no `claude` may start
    /// before the consent.
    #[doc(hidden)]
    pub async fn resume_marked(&self, consent: bool) -> Vec<tokio::task::JoinHandle<bool>> {
        let Some(bound) = self.bound.get() else {
            return Vec::new();
        };
        let service = Arc::clone(&bound.service);
        let taken = tokio::task::spawn_blocking(move || {
            let expired = service
                .store()
                .delete_old_quit_chat_resumes(MAX_QUIT_MARK_AGE_SECS)?;
            let marks = service
                .store()
                .take_update_chat_resumes(MAX_MARK_AGE_SECS)?;
            // The chats whose resume the owner may still choose.
            let quit: Vec<ChatId> = service
                .store()
                .list_quit_chat_resumes()?
                .into_iter()
                .map(|q| q.resume.chat_id)
                .collect();
            Ok::<_, serpiff_core::Error>((marks, quit, expired))
        })
        .await;
        let (marks, quit, expired) = match taken {
            Ok(Ok(taken)) => taken,
            Ok(Err(e)) => {
                tracing::warn!(error = %e, "failed to take the chats to resume");
                return Vec::new();
            }
            Err(e) => {
                tracing::warn!(error = %e, "taking the chats to resume did not finish");
                return Vec::new();
            }
        };
        // The bots' workers (docs/design.md §80): those that are not going to be resumed (or
        // chosen for it later) have stopped for good. Reported before anything resumes.
        // The chats whose process the server took over (docs/design.md §101) go on by themselves:
        // their marks are not resumed (they are taken, so gone), and their workers are not over.
        let taken = bound.hub.taken_over();
        let marks: Vec<ChatResume> = marks
            .into_iter()
            .filter(|mark| {
                !taken
                    .iter()
                    .any(|(chat, id)| *chat == mark.chat_id && *id == mark.claude_session_id)
            })
            .collect();
        let mut keep = quit;
        keep.extend(taken.iter().map(|(chat, _)| *chat));
        if consent {
            keep.extend(marks.iter().map(|m| m.chat_id));
        }
        crate::bot_workers::interrupt_chats(&bound.hub, expired);
        crate::bot_workers::interrupt_left_behind(&bound.service, &bound.hub, keep).await;
        if !consent {
            if !marks.is_empty() {
                tracing::info!(
                    marks = marks.len(),
                    "not resuming the chats: the agreement is not given"
                );
            }
            return Vec::new();
        }
        let delay = self.retry_delay;
        marks
            .into_iter()
            .map(|mark| {
                let service = Arc::clone(&bound.service);
                let hub = Arc::clone(&bound.hub);
                tokio::spawn(
                    async move { resume_one_or_interrupt(&service, &hub, mark, delay).await },
                )
            })
            .collect()
    }

    /// The `quit` marks that can be resumed now (the chat is there with the mark's conversation,
    /// its session's worktree is usable and the conversation has a transcript), oldest chat id
    /// first. Marks that cannot be resumed are deleted here (those older than 7 days too). Empty
    /// without `consent` (nothing may start before it) and when not bound.
    pub async fn list_resumable(&self, consent: bool) -> Vec<ResumableChat> {
        let Some(bound) = self.bound.get() else {
            return Vec::new();
        };
        if !consent {
            return Vec::new();
        }
        let service = Arc::clone(&bound.service);
        let marks = crate::blocking_core(&service, |s| {
            let expired = s
                .store()
                .delete_old_quit_chat_resumes(MAX_QUIT_MARK_AGE_SECS)?;
            Ok((expired, s.store().list_quit_chat_resumes()?))
        })
        .await;
        let marks = match marks {
            Ok((expired, marks)) => {
                crate::bot_workers::interrupt_chats(&bound.hub, expired);
                marks
            }
            Err(e) => {
                tracing::warn!(error = %e, "failed to list the chats to resume");
                return Vec::new();
            }
        };
        let mut found = Vec::new();
        for quit in marks {
            let chat_id = quit.resume.chat_id;
            match resumable(&bound.service, &bound.hub, &quit.resume).await {
                Ok(Some((owner, repo, session_name, title))) => found.push(ResumableChat {
                    chat_id,
                    owner,
                    repo,
                    session_name,
                    title,
                    state: quit.resume.state,
                    created_at: quit.created_at,
                }),
                Ok(None) => {
                    tracing::info!(chat = chat_id.0, "dropping a mark that cannot be resumed");
                    let _ = crate::blocking_core(&service, move |s| {
                        s.store().delete_quit_chat_resume(chat_id)
                    })
                    .await;
                    // It will never go on: a bot's worker in it has stopped for good.
                    crate::bot_workers::interrupt_chats(&bound.hub, vec![chat_id]);
                }
                // A passing failure: the mark is kept for the next start unless the dialog is answered
                // (the POST takes every quit mark).
                Err(e) => tracing::warn!(chat = chat_id.0, error = %e,
                    "could not check whether the chat can be resumed"),
            }
        }
        found
    }

    /// Deletes every `quit` mark (before anything starts, so a crash does not repeat the
    /// resume) and resumes those of `chosen` that had one, each in its own task (`session_running`
    /// is not retried). Returns the chats started and the tasks' handles (for tests). Without
    /// `consent` only the marks are deleted.
    pub async fn resume_chosen(
        &self,
        consent: bool,
        chosen: &[ChatId],
    ) -> (Vec<ChatId>, Vec<tokio::task::JoinHandle<bool>>) {
        let Some(bound) = self.bound.get() else {
            return (Vec::new(), Vec::new());
        };
        let taken =
            crate::blocking_core(&bound.service, |s| s.store().take_quit_chat_resumes()).await;
        let marks = match taken {
            Ok(marks) => marks,
            Err(e) => {
                tracing::warn!(error = %e, "failed to take the chats to resume");
                return (Vec::new(), Vec::new());
            }
        };
        // The marks are gone: a chat that is not resumed from here has stopped for good, and a
        // bot's worker in it is reported (docs/design.md §80).
        let left: Vec<ChatId> = marks
            .iter()
            .map(|q| q.resume.chat_id)
            .filter(|c| !consent || !chosen.contains(c))
            .collect();
        crate::bot_workers::interrupt_chats(&bound.hub, left);
        if !consent {
            return (Vec::new(), Vec::new());
        }
        let delay = self.retry_delay;
        let mut started = Vec::new();
        let mut handles = Vec::new();
        for quit in marks {
            if !chosen.contains(&quit.resume.chat_id) {
                continue;
            }
            started.push(quit.resume.chat_id);
            let service = Arc::clone(&bound.service);
            let hub = Arc::clone(&bound.hub);
            handles.push(tokio::spawn(async move {
                resume_one_or_interrupt(&service, &hub, quit.resume, delay).await
            }));
        }
        (started, handles)
    }
}

/// Where the chat of `owner` runs now: `Ok(Ok(cwd))`, or `Ok(Err(reason))` when that place is not
/// usable (a session's worktree that is not there, a bot's folder that is gone).
async fn locate(
    service: &Arc<SessionService>,
    owner: ChatOwner,
) -> anyhow::Result<Result<PathBuf, String>> {
    Ok(match owner {
        ChatOwner::Session(session) => {
            let (status, cwd) =
                crate::blocking_core(service, move |s| s.worktree_location(session)).await?;
            if matches!(status, WorktreeStatus::Ok | WorktreeStatus::Stale) {
                Ok(cwd)
            } else {
                Err(format!("the session's worktree is not usable ({status:?})"))
            }
        }
        // A bot is not in a slot: its folder only has to be there (docs/design.md §76).
        ChatOwner::Bot(bot) => crate::blocking_core(service, move |s| s.bot_folder_location(bot))
            .await?
            .ok_or_else(|| "the bot or its folder is gone".to_string()),
        // Nor is a standalone chat (docs/design.md §104).
        ChatOwner::Standalone(id) => {
            crate::blocking_core(service, move |s| s.standalone_folder_location(id))
                .await?
                .ok_or_else(|| "the chat or its folder is gone".to_string())
        }
    })
}

/// Whether `mark` can be resumed now; its owner, repository, name and the chat's title when so. A
/// bot has no repository (`""`) and is named by its display name; a standalone chat has none
/// either, and its name is its title (empty while it has none).
#[allow(clippy::type_complexity)]
async fn resumable(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    mark: &ChatResume,
) -> anyhow::Result<Option<(ChatOwner, String, String, Option<String>)>> {
    let chat_id = mark.chat_id;
    let Some(record) =
        crate::blocking_core(service, move |s| s.store().get_claude_chat(chat_id)).await?
    else {
        return Ok(None);
    };
    if record.claude_session_id.as_deref() != Some(mark.claude_session_id.as_str()) {
        return Ok(None);
    }
    let owner = record.owner;
    let Ok(cwd) = locate(service, owner).await? else {
        return Ok(None);
    };
    if !hub
        .transcript_available(&cwd, &mark.claude_session_id)
        .await
    {
        return Ok(None);
    }
    let session = match owner {
        ChatOwner::Session(session) => session,
        ChatOwner::Bot(bot) => {
            let named = crate::blocking_core(service, move |s| s.store().get_bot(bot)).await?;
            return Ok(named.map(|b| (owner, String::new(), b.name, record.title)));
        }
        // A standalone chat has no repository and no session name: its name is the `title` alone
        // (the dialog writes both one after the other, docs/design.md §104).
        ChatOwner::Standalone(id) => {
            let there =
                crate::blocking_core(service, move |s| s.store().get_standalone(id)).await?;
            return Ok(there.map(|s| {
                let title = Some(s.display_title(&record)).filter(|t| !t.is_empty());
                (owner, String::new(), String::new(), title)
            }));
        }
    };
    let named = crate::blocking_core(service, move |s| {
        let Some(rec) = s.store().get_session(session)? else {
            return Ok(None);
        };
        let repo_rec = s.store().get_repo(rec.repo_id)?;
        let repo = repo_rec
            .as_ref()
            .map_or_else(String::new, |r| format!("{}/{}", r.owner, r.name));
        let branch_or_number = || match &rec.kind {
            SessionKind::PullRequest { number } => format!("#{number}"),
            SessionKind::LocalBranch { name } => name.clone(),
        };
        let name = if rec.develop {
            // As the web's Develop list: the default-branch clone is named by its branch.
            let is_clone = match &repo_rec {
                Some(r) => s.clone_develop_session_id(r) == Some(session),
                None => false,
            };
            if is_clone {
                repo_rec
                    .as_ref()
                    .and_then(|r| serpiff_core::session::clone_checked_out_branch(&r.path))
                    .unwrap_or_else(branch_or_number)
            } else {
                worktree_dir_name(&rec.worktree_path)
            }
        } else {
            match (&rec.kind, rec.title.as_deref()) {
                (SessionKind::PullRequest { number }, Some(title)) if !title.is_empty() => {
                    format!("#{number} {title}")
                }
                (SessionKind::PullRequest { number }, _) => format!("#{number}"),
                (SessionKind::LocalBranch { name }, _) => name.clone(),
            }
        };
        Ok(Some((repo, name)))
    })
    .await?;
    Ok(named.map(|(repo, name)| (owner, repo, name, record.title)))
}

/// How [`resume_one`] ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Resumed {
    Yes,
    /// It cannot be resumed (and will not be).
    No,
    /// Not resumed because the conversation is open elsewhere or the chat is in use (the owner
    /// went on with it by hand, or another process has it): it may still go on.
    Open,
}

/// [`resume_one`]; a chat that could not be resumed will not go on, so a bot's worker in it has
/// stopped for good (docs/design.md §80) — unless the chat is in use.
async fn resume_one_or_interrupt(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    mark: ChatResume,
    retry_delay: std::time::Duration,
) -> bool {
    let chat_id = mark.chat_id;
    match resume_one(service, hub, mark, retry_delay).await {
        Resumed::Yes => true,
        Resumed::No => {
            crate::bot_workers::interrupt_chats(hub, vec![chat_id]);
            false
        }
        Resumed::Open => false,
    }
}

/// Resumes one chat; whether it was resumed. Every skip and failure is logged.
async fn resume_one(
    service: &Arc<SessionService>,
    hub: &Arc<ClaudeChatHub>,
    mark: ChatResume,
    retry_delay: std::time::Duration,
) -> Resumed {
    let chat_id = mark.chat_id;
    // The row: the chat and its session, and the conversation the chat still has.
    let found = crate::blocking_core(service, move |s| s.store().get_claude_chat(chat_id)).await;
    let record = match found {
        Ok(Some(record)) => record,
        Ok(None) => {
            tracing::info!(chat = chat_id.0, "not resuming: the chat is gone");
            return Resumed::No;
        }
        Err(e) => {
            tracing::warn!(chat = chat_id.0, error = %e, "not resuming: could not read the chat");
            // A passing database error is no reason to say the worker stopped for good.
            return Resumed::Open;
        }
    };
    if record.claude_session_id.as_deref() != Some(mark.claude_session_id.as_str()) {
        tracing::info!(
            chat = chat_id.0,
            "not resuming: the chat has another conversation now"
        );
        return Resumed::No;
    }
    let owner = record.owner;
    // From here a session counts as busy, so its worktree is not given to another session
    // between reading where it is and the process answering (docs/design.md §42). A window of a
    // few milliseconds remains between the slot eviction's `in_use` check and this guard; the
    // re-read of the location after the start closes it. A bot is in no slot (§76).
    let _resuming = owner.session().map(|_| hub.resuming(owner));
    let cwd = match locate(service, owner).await {
        Ok(Ok(cwd)) => cwd,
        Ok(Err(reason)) => {
            tracing::info!(chat = chat_id.0, ?owner, "not resuming: {reason}");
            return Resumed::No;
        }
        Err(e) => {
            tracing::warn!(chat = chat_id.0, ?owner, error = %e,
                "not resuming: could not find where the chat runs");
            return Resumed::No;
        }
    };
    // A chat the hub already has (a page attached) is not checked by `resume_and_send`; one it
    // does not have is, and that also empties the row of another worktree's conversation.
    if hub.has_chat(owner, chat_id)
        && !hub
            .transcript_available(&cwd, &mark.claude_session_id)
            .await
    {
        tracing::info!(
            chat = chat_id.0,
            ?owner,
            "not resuming: the conversation's transcript is not found here"
        );
        return Resumed::No;
    }
    let command = service.config().suggestions.command.clone();
    // After a Quit the old process is gone, and the user chose this resume: it is tried once.
    let max_tries = if mark.kind == ChatResumeKind::Quit {
        1
    } else {
        RESUME_TRIES
    };
    let mut tries = 0;
    let result = loop {
        tries += 1;
        let result = hub
            .resume_and_send(
                owner,
                chat_id,
                &cwd,
                &command,
                mark.claude_session_id.clone(),
                mark.prompt.clone(),
                mark.model.clone(),
                mark.mode.clone(),
                mark.effort.clone(),
            )
            .await;
        match &result {
            // The process the update stopped may still be being reaped.
            // (A scheduled run of the bot, §77, is refused the same way. Marks are resumed when
            // the server starts, before the scheduler's first look, so the two rarely meet; the
            // same few tries are all it gets.)
            Err(failure)
                if matches!(failure.code, "session_running" | "scheduled_running")
                    && tries < max_tries =>
            {
                tracing::info!(
                    chat = chat_id.0,
                    tries,
                    "the conversation is still open; trying again"
                );
                tokio::time::sleep(retry_delay).await;
            }
            _ => break result,
        }
    };
    // A start that timed out waiting for `init` keeps its process: it goes on to the check below.
    if let Err(failure) = &result
        && failure.code != "claude_timeout"
    {
        // Not failures: the mark's conversation cannot be resumed from here (§67).
        let reason = match failure.code {
            "transcript_missing" => Some("not resuming: the conversation has no transcript"),
            "conversation_gone" => {
                Some("not resuming: the conversation is another worktree's or not a session id")
            }
            _ => None,
        };
        if let Some(reason) = reason {
            tracing::info!(chat = chat_id.0, ?owner, "{reason}");
            return Resumed::No;
        }
        tracing::warn!(chat = chat_id.0, ?owner, code = failure.code,
            message = %failure.message, "could not resume the chat");
        // The conversation is open elsewhere, or the owner has the chat going already.
        return if matches!(
            failure.code,
            "session_running" | "scheduled_running" | "running" | "replaced"
        ) {
            Resumed::Open
        } else {
            Resumed::No
        };
    }
    // A bot's or a standalone chat's folder does not change hands: there is nothing to read again.
    let ChatOwner::Session(session) = owner else {
        tracing::info!(chat = chat_id.0, ?owner, "resumed the chat");
        return Resumed::Yes;
    };
    // The worktree is read again, as the WebSocket's connection does: a process that started
    // in a directory that went to another session meanwhile is stopped.
    let again = crate::blocking_core(service, move |s| s.worktree_location(session)).await;
    match again {
        Ok((WorktreeStatus::Ok | WorktreeStatus::Stale, now)) if now == cwd => {
            tracing::info!(chat = chat_id.0, session = session.0, "resumed the chat");
            Resumed::Yes
        }
        // Not known to be wrong (a passing database error): the chat is left as it is, as the
        // WebSocket's connection does.
        Err(e) => {
            tracing::warn!(chat = chat_id.0, session = session.0, error = %e,
                "could not read the session's worktree after resuming; leaving the chat");
            Resumed::Yes
        }
        other => {
            tracing::warn!(
                chat = chat_id.0,
                session = session.0,
                ?other,
                "the session's worktree changed while resuming; stopping the chat"
            );
            hub.discard_session(session).await;
            Resumed::No
        }
    }
}
