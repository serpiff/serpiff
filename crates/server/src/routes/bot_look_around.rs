//! `/api/bots/{id}/look-around` and `/api/bots/{id}/suggestions/dismiss` (docs/design.md §84):
//! a bot's look-around settings, "look around now", and dismissing a suggestion. Like the bot's
//! conversation routes they need the startup token. They are not on `serp` and not open to the bot
//! itself: only the owner's dialog saves them.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use jiff::Timestamp;
use serde::{Deserialize, Serialize};

use serpiff_core::look_around::{
    DEFAULT_FOCUS, DISMISSED_KEPT, LookEvery, validate_dismissal, validate_focus,
};
use serpiff_core::schedule::{local_label, system_zone};
use serpiff_core::store::{BotId, ChatOwner, LookAroundState};

use super::bots::no_such_bot;
use super::claude_chat::require_startup_token;
use crate::bot_scheduler::{Launched, start_look_around};
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;

/// `GET` / `PUT /api/bots/{id}/look-around`'s answer.
#[derive(Debug, Serialize)]
pub(crate) struct LookAroundView {
    enabled: bool,
    /// `weekdays_9`, `weekdays_9_13` or `weekdays_2h`.
    every: &'static str,
    /// `null` while the owner has not written one (none saved, or the English default the server uses): the web puts its own default in the box, in the language of the screen.
    focus: Option<String>,
    /// UTC: when the last run (or skipped occurrence) ended; `null` before the first.
    last_at: Option<String>,
    /// `ok`, `no_reply`, `failed`, `denied`, `skipped_busy` or `skipped_missed`.
    last_outcome: Option<String>,
    /// How many suggestions the last run ended with; `null` when it did not report.
    last_suggestions: Option<i64>,
    /// Why the last run failed.
    error: Option<String>,
    /// The suggestions the owner dismissed, newest first (at most 100).
    dismissed: Vec<Dismissed>,
}

#[derive(Debug, Serialize)]
pub(crate) struct Dismissed {
    title: String,
    ask: String,
}

fn view(state: LookAroundState, dismissed: Vec<(String, String)>) -> LookAroundView {
    LookAroundView {
        enabled: state.enabled,
        every: state.every.as_str(),
        focus: (state.focus != DEFAULT_FOCUS).then_some(state.focus),
        last_at: state.last_at,
        last_outcome: state.last_outcome,
        last_suggestions: state.last_suggestions,
        error: state.error,
        dismissed: dismissed
            .into_iter()
            .map(|(title, ask)| Dismissed { title, ask })
            .collect(),
    }
}

/// `GET /api/bots/{id}/look-around`.
pub(crate) async fn get(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<LookAroundView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let found = crate::blocking(&state.service, move |s| {
        if s.store().get_bot(bot)?.is_none() {
            return Ok(None);
        }
        Ok(Some((
            s.store().get_look_around(bot)?,
            s.store()
                .list_dismissed_suggestions(bot, DISMISSED_KEPT as usize)?,
        )))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    Ok(Json(view(found.0, found.1)))
}

/// Body of `PUT /api/bots/{id}/look-around`: the three fields the dialog saves.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PutBody {
    enabled: bool,
    every: String,
    focus: String,
}

/// `PUT /api/bots/{id}/look-around`. Turning it on, or changing the frequency while it is on,
/// makes what passed meanwhile not run; turning it on also clears the failures.
pub(crate) async fn put(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<PutBody>,
) -> Result<Json<LookAroundView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let every = LookEvery::parse(&body.every).ok_or_else(|| {
        serpiff_core::Error::InvalidBot(
            "every must be weekdays_9, weekdays_9_13 or weekdays_2h".to_string(),
        )
    })?;
    let focus = validate_focus(&body.focus)?;
    let enabled = body.enabled;
    let saved = crate::blocking(&state.service, move |s| {
        let store = s.store();
        let Some(saved) = store.save_look_around(bot, enabled, every, &focus, Timestamp::now())?
        else {
            return Ok(None);
        };
        Ok(Some((
            saved,
            store.list_dismissed_suggestions(bot, DISMISSED_KEPT as usize)?,
        )))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    Ok(Json(view(saved.0, saved.1)))
}

/// Response of `POST /api/bots/{id}/look-around/run`.
#[derive(Debug, Serialize)]
pub(crate) struct Started {
    started: bool,
    /// Now, local time `YYYY-MM-DD HH:MM` (what the run's `due` is).
    due: String,
}

/// `POST /api/bots/{id}/look-around/run`: looks around now, as a run of the owner's (`manual`),
/// whether or not the look-around is on. Answers once the run has started. It does not wait for a
/// busy chat: 409 `bot_busy`, also while another run of the bot is going. The scheduled
/// occurrences are not touched.
pub(crate) async fn run_now(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<Started>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let chat = crate::blocking(&state.service, move |s| {
        if s.store().get_bot(bot)?.is_none() {
            return Ok(None);
        }
        Ok(Some(s.store().default_bot_claude_chat(bot)?.id))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    let busy = || {
        ApiError::new(
            StatusCode::CONFLICT,
            "the bot is answering or busy; try again when it is done",
        )
        .with_code("bot_busy")
    };
    if state.claude_chat.run_going(ChatOwner::Bot(bot), chat) {
        return Err(busy());
    }
    let (zone, now) = (system_zone(), Timestamp::now());
    // In a task of its own: a client that goes away must not cancel a run that is beginning.
    let launched = {
        let service = std::sync::Arc::clone(&state.service);
        let hub = std::sync::Arc::clone(&state.claude_chat);
        let zone = zone.clone();
        tokio::spawn(
            async move { start_look_around(&service, &hub, &zone, bot, now, true, None).await },
        )
        .await
        .map_err(|e| {
            ApiError::from(serpiff_core::Error::Internal(format!(
                "the run did not start: {e}"
            )))
        })?
    };
    match launched {
        Launched::Started => Ok(Json(Started {
            started: true,
            due: local_label(&zone, now),
        })),
        Launched::Busy => Err(busy()),
        Launched::Gone => Err(no_such_bot()),
    }
}

/// Body of `POST /api/bots/{id}/suggestions/dismiss`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DismissBody {
    title: String,
    ask: String,
}

/// `POST /api/bots/{id}/suggestions/dismiss`: the owner does not want this suggestion; later
/// look-arounds are told never to make it again. The same title and ask twice is one.
pub(crate) async fn dismiss(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<DismissBody>,
) -> Result<StatusCode, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let (title, ask) = validate_dismissal(&body.title, &body.ask)?;
    let kept = crate::blocking(&state.service, move |s| {
        s.store().dismiss_suggestion(bot, &title, &ask)
    })
    .await?;
    if kept {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(no_such_bot())
    }
}
