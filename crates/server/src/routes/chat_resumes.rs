//! `GET` / `POST /api/chat-resumes`: the chats a Quit interrupted, offered to the user at the next
//! start (docs/design.md §67 "Quit のあとの再開"). Only the app has a [`ChatResumeControl`]
//! (`serpiffd serve` answers with nothing), and the consent gate refuses both routes before the
//! agreement is given.
//!
//! [`ChatResumeControl`]: crate::ChatResumeControl

use std::sync::atomic::Ordering;

use axum::Json;
use axum::extract::State;
use serde::{Deserialize, Serialize};

use serpiff_core::store::{ChatId, ChatOwner};

use crate::error::{ApiError, AppJson};
use crate::state::AppState;

/// Whether the agreement is given (no gate: always).
fn consent_given(state: &AppState) -> bool {
    state
        .consent
        .as_deref()
        .is_none_or(|accepted| accepted.load(Ordering::Acquire))
}

/// One row of `GET /api/chat-resumes`.
#[derive(Debug, Serialize)]
pub(crate) struct ChatResumeRow {
    chat_id: i64,
    /// The chat's session; `null` for a bot's chat.
    session_id: Option<i64>,
    /// The chat's bot (docs/design.md §76); `null` for a session's chat.
    bot_id: Option<i64>,
    /// The standalone chat (docs/design.md §104); `null` for a session's or a bot's chat.
    standalone_id: Option<i64>,
    /// `owner/name` of the session's repository; empty for a bot and a standalone chat.
    repo: String,
    /// What the session list calls the session: the worktree's directory name (Develop), or `#N PR title`
    /// / the branch name (Review); a bot's display name; empty for a standalone chat (its name is `title`).
    session_name: String,
    /// The chat's title; `null` while it has none. A standalone chat's name (the owner's, else the first message's).
    title: Option<String>,
    /// `answering`, `permission` or `tasks`.
    state: &'static str,
    /// When the mark was written, `YYYY-MM-DDTHH:MM:SS.mmmZ` (UTC).
    created_at: String,
}

/// `GET /api/chat-resumes`: `{ "chats": [ChatResumeRow] }`. The marks that cannot be resumed are
/// deleted before the answer.
pub(crate) async fn get_chat_resumes(State(state): State<AppState>) -> Json<serde_json::Value> {
    let rows: Vec<ChatResumeRow> = match &state.chat_resume {
        Some(control) => control
            .list_resumable(consent_given(&state))
            .await
            .into_iter()
            .map(|c| ChatResumeRow {
                chat_id: c.chat_id.0,
                session_id: c.owner.session().map(|s| s.0),
                bot_id: match c.owner {
                    ChatOwner::Bot(bot) => Some(bot.0),
                    ChatOwner::Session(_) | ChatOwner::Standalone(_) => None,
                },
                standalone_id: match c.owner {
                    ChatOwner::Standalone(id) => Some(id.0),
                    ChatOwner::Session(_) | ChatOwner::Bot(_) => None,
                },
                repo: c.repo,
                session_name: c.session_name,
                title: c.title,
                state: c.state.as_str(),
                created_at: c.created_at,
            })
            .collect(),
        None => Vec::new(),
    };
    Json(serde_json::json!({ "chats": rows }))
}

/// Body of `POST /api/chat-resumes`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ResumeBody {
    resume: Vec<i64>,
}

/// `POST /api/chat-resumes { "resume": [chat_id] }`: deletes every `quit` mark, then resumes the
/// chosen chats that had one in the background. `{ "resuming": [chat_id] }` (the chats being
/// started); an empty `resume` only deletes the marks.
pub(crate) async fn post_chat_resumes(
    State(state): State<AppState>,
    AppJson(body): AppJson<ResumeBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    super::claude_chat::require_startup_token(&state)?;
    let started: Vec<i64> = match &state.chat_resume {
        Some(control) => {
            let chosen: Vec<ChatId> = body.resume.into_iter().map(ChatId).collect();
            let (started, _handles) = control.resume_chosen(consent_given(&state), &chosen).await;
            started.into_iter().map(|c| c.0).collect()
        }
        None => Vec::new(),
    };
    Ok(Json(serde_json::json!({ "resuming": started })))
}
