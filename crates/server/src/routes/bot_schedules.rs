//! `/api/bots/{id}/schedules` (docs/design.md §77): the schedules that wake a bot, their
//! history, and "run now". Like the bot's conversation routes, they need the startup token.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};

use serpiff_core::claude_chat::Denial;
use serpiff_core::schedule::{ScheduleKind, Timing, local_label, system_zone, validate_prompt};
use serpiff_core::store::{
    BotId, ChatOwner, NewSchedule, RunOutcome, ScheduleRecord, ScheduleRunRecord, ScheduleUpdate,
};

use super::bots::no_such_bot;
use super::claude_chat::require_startup_token;
use crate::bot_scheduler::{Launched, start_run};
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;

fn no_such_schedule() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "no such schedule").with_code("no_such_schedule")
}

/// How a run (or the last one) is told to the web.
#[derive(Debug, Serialize)]
pub(crate) struct RunView {
    id: i64,
    /// `ok`, `no_reply`, `failed`, `denied`, `skipped_busy`, `skipped_missed`; `null` while the
    /// run is going.
    outcome: Option<RunOutcome>,
    /// The occurrence, local time `YYYY-MM-DD HH:MM`.
    due: String,
    manual: bool,
    /// UTC.
    started_at: Option<String>,
    /// UTC.
    ended_at: Option<String>,
    /// The failure's reason, for `failed`.
    reason: Option<String>,
    /// What was denied, for `denied`.
    denials: Vec<Denial>,
}

fn run_view(run: ScheduleRunRecord, zone: &TimeZone) -> RunView {
    let due = run
        .due_at
        .parse::<Timestamp>()
        .map_or_else(|_| run.due_at.clone(), |ts| local_label(zone, ts));
    let (reason, denials) = match run.outcome {
        Some(RunOutcome::Failed) => (run.detail.clone(), Vec::new()),
        Some(RunOutcome::Denied) => (
            None,
            run.detail
                .as_deref()
                .and_then(|d| serde_json::from_str(d).ok())
                .unwrap_or_default(),
        ),
        _ => (None, Vec::new()),
    };
    RunView {
        id: run.id,
        outcome: run.outcome,
        due,
        manual: run.manual,
        started_at: run.started_at,
        ended_at: run.ended_at,
        reason,
        denials,
    }
}

/// One schedule of `GET /api/bots/{id}/schedules`.
#[derive(Debug, Serialize)]
pub(crate) struct ScheduleView {
    id: i64,
    kind: &'static str,
    minute: u8,
    hour: Option<u8>,
    weekday: Option<u8>,
    once_at: Option<String>,
    prompt: String,
    enabled: bool,
    consecutive_failures: i64,
    /// The next occurrence, local time `YYYY-MM-DD HH:MM`; `null` when it is off or has none.
    next_due: Option<String>,
    last_run: Option<RunView>,
    /// A run of this schedule is going now.
    running: bool,
}

fn schedule_view(
    schedule: ScheduleRecord,
    last: Option<ScheduleRunRecord>,
    running: bool,
    zone: &TimeZone,
    now: Timestamp,
) -> ScheduleView {
    let next_due = schedule
        .enabled
        .then(|| schedule.timing.next_due(zone, now))
        .flatten()
        .map(|ts| local_label(zone, ts));
    ScheduleView {
        id: schedule.id,
        kind: schedule.timing.kind.as_str(),
        minute: schedule.timing.minute,
        hour: schedule.timing.hour,
        weekday: schedule.timing.weekday,
        once_at: schedule.timing.once_at,
        prompt: schedule.prompt,
        enabled: schedule.enabled,
        consecutive_failures: schedule.consecutive_failures,
        next_due,
        last_run: last.map(|run| run_view(run, zone)),
        running,
    }
}

/// The bot's chat id; `404 no_such_bot` when the bot is gone.
async fn bot_chat(state: &AppState, bot: BotId) -> Result<i64, ApiError> {
    crate::blocking(&state.service, move |s| {
        if s.store().get_bot(bot)?.is_none() {
            return Ok(None);
        }
        Ok(Some(s.store().default_bot_claude_chat(bot)?.id.0))
    })
    .await?
    .ok_or_else(no_such_bot)
}

fn running_schedule(state: &AppState, bot: BotId, chat: i64) -> Option<i64> {
    state
        .claude_chat
        .running_schedule(ChatOwner::Bot(bot), serpiff_core::store::ChatId(chat))
}

/// `GET /api/bots/{id}/schedules`.
pub(crate) async fn list(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<Vec<ScheduleView>>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let chat = bot_chat(&state, bot).await?;
    let rows = crate::blocking(&state.service, move |s| {
        let store = s.store();
        store
            .list_schedules(bot)?
            .into_iter()
            .map(|schedule| {
                let last = store.last_ended_schedule_run(schedule.id)?;
                Ok((schedule, last))
            })
            .collect::<serpiff_core::Result<Vec<_>>>()
    })
    .await?;
    let running = running_schedule(&state, bot, chat);
    let (zone, now) = (system_zone(), Timestamp::now());
    Ok(Json(
        rows.into_iter()
            .map(|(schedule, last)| {
                let is_running = running == Some(schedule.id);
                schedule_view(schedule, last, is_running, &zone, now)
            })
            .collect(),
    ))
}

/// Body of `POST /api/bots/{id}/schedules`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateBody {
    kind: String,
    /// Not needed for `once` (it is the minute of `once_at`).
    minute: Option<i64>,
    hour: Option<i64>,
    weekday: Option<i64>,
    once_at: Option<String>,
    prompt: String,
    enabled: Option<bool>,
}

fn kind_of(kind: &str) -> serpiff_core::Result<ScheduleKind> {
    ScheduleKind::parse(kind).ok_or_else(|| {
        serpiff_core::Error::InvalidSchedule(
            "kind must be hourly, daily, weekdays, weekly or once".to_string(),
        )
    })
}

/// `POST /api/bots/{id}/schedules`: makes a schedule. What passed before now is not run
/// (`handled_until` starts at now).
pub(crate) async fn create(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<CreateBody>,
) -> Result<Json<ScheduleView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    bot_chat(&state, bot).await?;
    let (zone, now) = (system_zone(), Timestamp::now());
    let made = crate::blocking(&state.service, {
        let zone = zone.clone();
        move |s| {
            let kind = kind_of(&body.kind)?;
            let timing = Timing::new(
                kind,
                body.minute,
                body.hour,
                body.weekday,
                body.once_at.as_deref(),
            )?;
            timing.check_once_window(&zone, now)?;
            let prompt = validate_prompt(&body.prompt)?;
            s.store().create_schedule(
                bot,
                &NewSchedule {
                    timing,
                    prompt,
                    enabled: body.enabled.unwrap_or(true),
                    handled_until: now.to_string(),
                },
            )
        }
    })
    .await?;
    Ok(Json(schedule_view(made, None, false, &zone, now)))
}

/// Body of `PATCH /api/bots/{id}/schedules/{sid}`: any of the fields.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PatchBody {
    kind: Option<String>,
    minute: Option<i64>,
    hour: Option<i64>,
    weekday: Option<i64>,
    once_at: Option<String>,
    prompt: Option<String>,
    enabled: Option<bool>,
}

/// `PATCH /api/bots/{id}/schedules/{sid}`. A change of timing, or turning it on, makes what
/// passed meanwhile not run (`handled_until` = now); turning it on also clears the failures.
/// The timing fields not sent stay as they are, as far as the (new) kind uses them.
pub(crate) async fn patch(
    State(state): State<AppState>,
    AppPath((id, sid)): AppPath<(i64, i64)>,
    AppJson(body): AppJson<PatchBody>,
) -> Result<Json<ScheduleView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let chat = bot_chat(&state, bot).await?;
    let (zone, now) = (system_zone(), Timestamp::now());
    let found = crate::blocking(&state.service, {
        let zone = zone.clone();
        move |s| {
            let store = s.store();
            let Some(old) = store.get_schedule(bot, sid)? else {
                return Ok(None);
            };
            let mut update = ScheduleUpdate::default();
            let timing_sent = body.kind.is_some()
                || body.minute.is_some()
                || body.hour.is_some()
                || body.weekday.is_some()
                || body.once_at.is_some();
            if timing_sent {
                let kind = match &body.kind {
                    Some(kind) => kind_of(kind)?,
                    None => old.timing.kind,
                };
                let uses_hour = !matches!(kind, ScheduleKind::Hourly | ScheduleKind::Once);
                let uses_weekday = kind == ScheduleKind::Weekly;
                let uses_once = kind == ScheduleKind::Once;
                let timing = Timing::new(
                    kind,
                    body.minute.or(Some(i64::from(old.timing.minute))),
                    body.hour.or_else(|| {
                        uses_hour
                            .then_some(old.timing.hour)
                            .flatten()
                            .map(i64::from)
                    }),
                    body.weekday.or_else(|| {
                        uses_weekday
                            .then_some(old.timing.weekday)
                            .flatten()
                            .map(i64::from)
                    }),
                    body.once_at
                        .as_deref()
                        .or(uses_once.then_some(old.timing.once_at.as_deref()).flatten()),
                )?;
                if timing != old.timing {
                    if timing.kind == ScheduleKind::Once {
                        timing.check_once_window(&zone, now)?;
                    }
                    update.timing = Some(timing);
                    update.handled_until = Some(now.to_string());
                }
            }
            if let Some(prompt) = &body.prompt {
                update.prompt = Some(validate_prompt(prompt)?);
            }
            if let Some(enabled) = body.enabled {
                update.enabled = Some(enabled);
                if enabled && !old.enabled {
                    // A `once` that is switched on must still lie ahead (and within a year),
                    // whether or not its time was changed.
                    update
                        .timing
                        .as_ref()
                        .unwrap_or(&old.timing)
                        .check_once_window(&zone, now)?;
                    update.handled_until = Some(now.to_string());
                }
            }
            let updated = store.update_schedule(bot, sid, &update)?;
            let last = match &updated {
                Some(u) => store.last_ended_schedule_run(u.id)?,
                None => None,
            };
            Ok(updated.map(|u| (u, last)))
        }
    })
    .await?
    .ok_or_else(no_such_schedule)?;
    let (schedule, last) = found;
    let running = running_schedule(&state, bot, chat) == Some(schedule.id);
    Ok(Json(schedule_view(schedule, last, running, &zone, now)))
}

/// `DELETE /api/bots/{id}/schedules/{sid}`. A run that is going finishes; it is not recorded.
pub(crate) async fn delete(
    State(state): State<AppState>,
    AppPath((id, sid)): AppPath<(i64, i64)>,
) -> Result<StatusCode, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    bot_chat(&state, bot).await?;
    let deleted =
        crate::blocking(&state.service, move |s| s.store().delete_schedule(bot, sid)).await?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(no_such_schedule())
    }
}

/// Response of `POST /api/bots/{id}/schedules/{sid}/run`.
#[derive(Debug, Serialize)]
pub(crate) struct Started {
    started: bool,
    /// Now, local time `YYYY-MM-DD HH:MM` (what the run's `due` is).
    due: String,
}

/// `POST /api/bots/{id}/schedules/{sid}/run`: runs it now, as a run of the owner's (`manual`).
/// Answers once the run has started. It does not wait for a busy chat (409 `bot_busy`), and is
/// refused while a run of the bot is going (409 `schedule_running`). The schedule's own
/// occurrences are not touched.
pub(crate) async fn run_now(
    State(state): State<AppState>,
    AppPath((id, sid)): AppPath<(i64, i64)>,
) -> Result<Json<Started>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let chat = bot_chat(&state, bot).await?;
    let schedule = crate::blocking(&state.service, move |s| s.store().get_schedule(bot, sid))
        .await?
        .ok_or_else(no_such_schedule)?;
    if state
        .claude_chat
        .run_going(ChatOwner::Bot(bot), serpiff_core::store::ChatId(chat))
    {
        return Err(
            ApiError::new(StatusCode::CONFLICT, "a run of this bot is going")
                .with_code("schedule_running"),
        );
    }
    let (zone, now) = (system_zone(), Timestamp::now());
    // In a task of its own: a client that goes away must not cancel a run that is beginning.
    let launched = {
        let service = std::sync::Arc::clone(&state.service);
        let hub = std::sync::Arc::clone(&state.claude_chat);
        let zone = zone.clone();
        tokio::spawn(
            async move { start_run(&service, &hub, &zone, &schedule, now, true, None).await },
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
        Launched::Busy => Err(ApiError::new(
            StatusCode::CONFLICT,
            "the bot is answering or busy; try again when it is done",
        )
        .with_code("bot_busy")),
        Launched::Gone => Err(no_such_bot()),
    }
}

/// `GET /api/bots/{id}/schedules/{sid}/runs`: the history, newest first (at most 50).
pub(crate) async fn runs(
    State(state): State<AppState>,
    AppPath((id, sid)): AppPath<(i64, i64)>,
) -> Result<Json<Vec<RunView>>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    bot_chat(&state, bot).await?;
    let found = crate::blocking(&state.service, move |s| {
        let store = s.store();
        if store.get_schedule(bot, sid)?.is_none() {
            return Ok(None);
        }
        Ok(Some(store.list_schedule_runs(sid)?))
    })
    .await?
    .ok_or_else(no_such_schedule)?;
    let zone = system_zone();
    Ok(Json(
        found.into_iter().map(|r| run_view(r, &zone)).collect(),
    ))
}

/// `POST /api/bots/{id}/schedules/seen`: the owner has seen the failures (clears the bot's
/// alert).
pub(crate) async fn seen(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<StatusCode, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    bot_chat(&state, bot).await?;
    crate::blocking(&state.service, move |s| s.store().clear_schedule_alert(bot)).await?;
    Ok(StatusCode::NO_CONTENT)
}
