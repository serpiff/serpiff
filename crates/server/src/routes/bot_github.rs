//! `/api/bots/{id}/github` (docs/design.md §81): what wakes a bot on GitHub. Like the bot's
//! conversation routes, it needs the startup token. It is not on `serp` and not open to the bot
//! itself: only the owner's dialog saves it.

use axum::Json;
use axum::extract::State;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use serpiff_core::store::{BotId, GithubRepos, GithubSettings, GithubSettingsInput, RepoId};

use super::bots::no_such_bot;
use super::claude_chat::require_startup_token;
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::AppState;

/// `GET` / `PUT /api/bots/{id}/github`'s answer.
#[derive(Debug, Serialize)]
pub(crate) struct GithubView {
    review_requested: bool,
    ci_failed: bool,
    ci_passed: bool,
    comment: bool,
    /// `"all"`, or the ids of the registered repositories that were chosen.
    repos: Value,
    /// UTC: when the last look that went well ended; `null` before the first.
    checked_at: Option<String>,
    /// What went wrong in the last look; `null` when nothing did.
    error: Option<String>,
}

fn view(state: &AppState, bot: BotId, settings: &GithubSettings) -> GithubView {
    let status = state.review_requests.github.status(bot);
    GithubView {
        review_requested: settings.review_requested_since.is_some(),
        ci_failed: settings.ci_failed_since.is_some(),
        ci_passed: settings.ci_passed_since.is_some(),
        comment: settings.comment_since.is_some(),
        repos: match &settings.repos {
            GithubRepos::All => json!("all"),
            GithubRepos::Selected(ids) => json!(ids.iter().map(|id| id.0).collect::<Vec<_>>()),
        },
        checked_at: status.checked_at,
        error: status.error,
    }
}

/// `GET /api/bots/{id}/github`.
pub(crate) async fn get(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<GithubView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let settings = crate::blocking(&state.service, move |s| {
        if s.store().get_bot(bot)?.is_none() {
            return Ok(None);
        }
        Ok(Some(s.store().get_github_settings(bot)?))
    })
    .await?
    .ok_or_else(no_such_bot)?;
    Ok(Json(view(&state, bot, &settings)))
}

/// `repos` of the body: the word `all`, or a list of repository ids.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ReposBody {
    Word(String),
    Ids(Vec<i64>),
}

/// Body of `PUT /api/bots/{id}/github`: all five fields, as the dialog saves them.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PutBody {
    review_requested: bool,
    ci_failed: bool,
    ci_passed: bool,
    comment: bool,
    repos: ReposBody,
}

/// `PUT /api/bots/{id}/github`: saves the settings (docs/design.md §81 "設定"). A kind turned on
/// starts counting from now, one that stays on keeps its time, one turned off forgets it and
/// what it had queued. An id that is no registered repository is a 400.
pub(crate) async fn put(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<PutBody>,
) -> Result<Json<GithubView>, ApiError> {
    require_startup_token(&state)?;
    let bot = BotId(id);
    let repos = match body.repos {
        ReposBody::Word(word) if word == "all" => GithubRepos::All,
        ReposBody::Word(_) => {
            return Err(serpiff_core::Error::InvalidBot(
                "repos must be \"all\" or a list of repository ids".to_string(),
            )
            .into());
        }
        ReposBody::Ids(ids) => GithubRepos::Selected(ids.into_iter().map(RepoId).collect()),
    };
    let input = GithubSettingsInput {
        review_requested: body.review_requested,
        ci_failed: body.ci_failed,
        ci_passed: body.ci_passed,
        comment: body.comment,
        repos,
    };
    let saved = crate::blocking(&state.service, move |s| {
        s.store().set_github_settings(bot, &input)
    })
    .await?
    .ok_or_else(no_such_bot)?;
    Ok(Json(view(&state, bot, &saved)))
}
