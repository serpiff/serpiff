//! The `/api/*` route table.
//!
//! Matches docs/design.md §3's API table; §3 also notes why `diff`/`state`
//! put the wildcard last (axum can't put a segment after a wildcard).

mod about;
mod bot_github;
mod bot_look_around;
mod bot_memory;
mod bot_schedules;
mod bots;
mod call_marks;
mod chat_resumes;
mod chats;
mod checks;
mod claude_chat;
mod cli_errors;
mod comments;
mod consent;
mod details;
mod develop;
mod emojis;
mod features;
mod hover_doc;
mod keep_awake;
mod lsp;
mod lsp_install;
mod merge;
mod onboarding;
mod open;
mod questions;
pub(crate) mod remote;
pub(crate) mod repos;
mod review;
mod reviewers;
mod session_setup;
pub(crate) mod sessions;
pub(crate) mod settings;
pub(crate) mod setup;
mod stack;
mod storybook;
mod suggestions;
mod terminal;
mod viewed_patterns;
mod voice;
mod whats_new;

use axum::Router;
use axum::routing::{any, delete, get, post, put};

use serpiff_core::error::Error as CoreError;
use serpiff_core::store::{SessionId, SessionKind, SessionRecord};

pub(crate) use repos::open_pull_request_of_branch;
pub(crate) use sessions::{CreateSessionBody, create_session_record, fetch_pull_request};

use crate::error::ApiError;
use crate::state::AppState;

/// Loads `id`'s session record, or 404s ([`CoreError::NotFound`]) if it
/// doesn't exist — shared by every route that starts from a session.
pub(crate) async fn load_session(
    state: &AppState,
    id: SessionId,
) -> Result<SessionRecord, ApiError> {
    crate::blocking(&state.service, move |service| {
        service
            .store()
            .get_session(id)?
            .ok_or(CoreError::NotFound("session", id.0))
    })
    .await
}

/// Trims the names and drops blanks and repeats, keeping the first spelling.
/// Repeats are found by lowercasing, non-ASCII included (label names can be).
/// Pure.
pub(crate) fn clean_names(list: Vec<String>) -> Vec<String> {
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for item in list {
        let item = item.trim().to_string();
        if !item.is_empty() && seen.insert(item.to_lowercase()) {
            out.push(item);
        }
    }
    out
}

/// The pull request `number` a session tracks, or [`CoreError::NotPullRequest`]
/// (404) for a `local_branch` session — checked before any GitHub call by
/// every route that needs a pull request (docs/design.md §16, §24).
pub(crate) fn require_pull_request(id: SessionId, kind: &SessionKind) -> Result<u64, ApiError> {
    match kind {
        SessionKind::PullRequest { number } => Ok(*number),
        SessionKind::LocalBranch { .. } => Err(CoreError::NotPullRequest(id).into()),
    }
}

/// The pull request a PR-side route works on: its number and its head commit
/// (docs/design.md §68 "PR の対象の解決").
#[derive(Debug, Clone)]
pub(crate) struct PrTarget {
    pub number: u64,
    /// The head of the pull request itself: the session's `head_sha` for a
    /// `pull_request` session, `branch_pr.head_sha` for a `local_branch` one.
    pub head_sha: serpiff_core::git::Sha,
}

/// The [`PrTarget`] of a session, or [`CoreError::NotPullRequest`] (404): a
/// `pull_request` session is its own pull request; a `local_branch` session
/// has one when its `branch_pr` is known and has a head. Used by the routes
/// that do not hang on the diff (Checks, Conversation, Details, merge and
/// friends); the diff-bound routes stay on [`require_pull_request`].
pub(crate) fn pr_target(id: SessionId, session: &SessionRecord) -> Result<PrTarget, ApiError> {
    match &session.kind {
        SessionKind::PullRequest { number } => Ok(PrTarget {
            number: *number,
            head_sha: session.head_sha.clone(),
        }),
        SessionKind::LocalBranch { .. } => session
            .branch_pr
            .as_ref()
            .and_then(|pr| {
                let head = pr.head_sha.as_deref()?.parse().ok()?;
                Some(PrTarget {
                    number: pr.number,
                    head_sha: head,
                })
            })
            .ok_or_else(|| CoreError::NotPullRequest(id).into()),
    }
}

/// Builds the `/api/*` routes. Static-file fallback is added separately by
/// [`crate::router`].
///
/// The trailing `/api/{*rest}` route is a catch-all for any `/api/...`
/// request that doesn't match one of the routes above (a typo'd path, or a
/// path with the wrong shape): without it, such a request would fall
/// through to `crate::router`'s SPA fallback and get back a 200 of
/// `index.html`, which is worse than a 404 for an API client. `any(...)`
/// (not just `get`) so a client sending, say, a `POST` to a bad `/api/...`
/// path also gets a clean 404 rather than a 405.
pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/repos", get(repos::list).post(repos::create))
        .route("/api/repos/clone", post(repos::clone_start))
        .route("/api/repos/clone/{job}", get(repos::clone_status))
        .route("/api/repos/clone/{job}/cancel", post(repos::clone_cancel))
        .route("/api/git-toplevel", get(repos::git_toplevel))
        .route("/api/emojis", get(emojis::emojis))
        .route("/api/features", get(features::get))
        .route("/api/keep-awake", get(keep_awake::get).put(keep_awake::put))
        .route(
            "/api/voice/model",
            get(voice::get_model)
                .post(voice::start_model)
                .delete(voice::delete_model),
        )
        .route("/api/voice/model/events", get(voice::model_events))
        .route(
            "/api/voice/transcribe",
            post(voice::transcribe).layer(axum::extract::DefaultBodyLimit::max(
                crate::voice::MAX_PCM_BYTES + 1024,
            )),
        )
        .route("/api/review-requests", get(repos::review_requests))
        .route(
            "/api/review-requests/seen",
            post(repos::mark_review_requests_seen),
        )
        .route(
            "/api/review-requests/dismissed",
            put(repos::set_review_request_dismissed),
        )
        .route("/api/repos/{id}", delete(repos::delete).patch(repos::patch))
        .route(
            "/api/repos/{id}/settings",
            get(viewed_patterns::get_repo_settings).put(viewed_patterns::put_repo_settings),
        )
        .route("/api/repos/{id}/relocate", post(repos::relocate))
        .route("/api/repos/{id}/pulls", get(repos::pull_requests))
        .route(
            "/api/repos/{id}/pulls/search",
            get(repos::search_pull_requests),
        )
        .route("/api/repos/{id}/labels", get(repos::repo_labels))
        .route("/api/repos/{id}/users", get(repos::repo_users))
        .route(
            "/api/repos/{id}/pulls/{number}",
            get(repos::pull_request_preview),
        )
        .route("/api/repos/{id}/branch-pull", get(repos::branch_pull))
        .route("/api/repos/{id}/worktrees", get(repos::worktrees))
        .route("/api/repos/{id}/develop", post(develop::create))
        .route("/api/repos/{id}/develop/target", get(develop::target))
        .route("/api/develop/status", get(develop::status))
        .route("/api/develop/order", put(develop::put_order))
        .route(
            "/api/sessions/{id}/develop",
            get(develop::move_plan).post(develop::move_to_develop),
        )
        .route("/api/claude/usage", get(claude_chat::usage))
        .route(
            "/api/chat-resumes",
            get(chat_resumes::get_chat_resumes).post(chat_resumes::post_chat_resumes),
        )
        .route("/api/repos/{id}/branches", get(repos::branches))
        .route("/api/sessions", get(sessions::list).post(sessions::create))
        .route(
            "/api/sessions/{id}",
            get(sessions::get_one).delete(sessions::delete),
        )
        .route(
            "/api/sessions/{id}/develop/removal-check",
            get(sessions::develop_removal_check),
        )
        .route(
            "/api/sessions/{id}/worktree-dirty",
            get(sessions::worktree_dirty),
        )
        .route("/api/sessions/{id}/files", get(sessions::files))
        .route("/api/sessions/{id}/progress", get(sessions::progress))
        .route(
            "/api/sessions/{id}/viewed-patterns/matches",
            get(viewed_patterns::matches),
        )
        .route(
            "/api/sessions/{id}/viewed-patterns/mark",
            post(viewed_patterns::mark),
        )
        .route(
            "/api/sessions/{id}/viewed-patterns/pending/clear",
            post(viewed_patterns::clear_pending),
        )
        .route("/api/sessions/{id}/diff/{*path}", get(sessions::diff))
        .route(
            "/api/sessions/{id}/rendered/{*path}",
            get(sessions::rendered),
        )
        .route(
            "/api/sessions/{id}/since-viewed/{*path}",
            get(sessions::since_viewed),
        )
        .route(
            "/api/sessions/{id}/blob/{side}/{*path}",
            get(sessions::blob),
        )
        .route("/api/sessions/{id}/commits", get(sessions::commits))
        .route(
            "/api/sessions/{id}/commits/{sha}/files",
            get(sessions::commit_files),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/diff/{*path}",
            get(sessions::commit_diff),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/rendered/{*path}",
            get(sessions::commit_rendered),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/blob/{side}/{*path}",
            get(sessions::commit_blob),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/diffs",
            get(sessions::commit_diffs),
        )
        .route(
            "/api/sessions/{id}/worktree-changes",
            post(sessions::worktree_changes),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/files",
            get(sessions::snapshot_files),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files",
            get(sessions::snapshot_tree_files),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/diff/{*path}",
            get(sessions::snapshot_diff),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/rendered/{*path}",
            get(sessions::snapshot_rendered),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/blob/{side}/{*path}",
            get(sessions::snapshot_blob),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/diffs",
            get(sessions::snapshot_diffs),
        )
        .route("/api/sessions/{id}/diffs", get(sessions::diffs))
        .route("/api/sessions/{id}/state/{*path}", put(sessions::set_state))
        .route(
            "/api/sessions/{id}/refresh",
            axum::routing::post(sessions::refresh),
        )
        .route(
            "/api/sessions/{id}/promote",
            axum::routing::post(sessions::promote),
        )
        .route(
            "/api/sessions/{id}/promote/dismiss",
            axum::routing::post(sessions::dismiss_promotion),
        )
        .route(
            "/api/sessions/{id}/branch-pr",
            axum::routing::post(sessions::branch_pr),
        )
        .route("/api/sessions/{id}/events", get(sessions::events))
        .route(
            "/api/sessions/{id}/review",
            get(review::get_review).post(review::post_review),
        )
        .route(
            "/api/sessions/{id}/merge",
            get(merge::get_merge).post(merge::post_merge),
        )
        .route(
            "/api/sessions/{id}/reviewers",
            get(reviewers::get_reviewers)
                .post(reviewers::post_reviewers)
                .delete(reviewers::delete_reviewers),
        )
        .route(
            "/api/sessions/{id}/reviewers/candidates",
            get(reviewers::get_candidates),
        )
        .route("/api/sessions/{id}/details", get(details::get_details))
        .route("/api/sessions/{id}/stack", get(stack::get_stack))
        .route(
            "/api/sessions/{id}/details/assignees",
            post(details::post_assignees).delete(details::delete_assignees),
        )
        .route(
            "/api/sessions/{id}/details/labels",
            post(details::post_labels).delete(details::delete_labels),
        )
        .route(
            "/api/sessions/{id}/details/milestone",
            put(details::put_milestone),
        )
        .route(
            "/api/sessions/{id}/details/subscription",
            put(details::put_subscription),
        )
        .route("/api/sessions/{id}/details/lock", put(details::put_lock))
        .route(
            "/api/sessions/{id}/details/projects",
            get(details::get_projects)
                .post(details::post_projects)
                .delete(details::delete_projects),
        )
        .route(
            "/api/sessions/{id}/details/projects/status",
            put(details::put_project_status),
        )
        .route(
            "/api/sessions/{id}/details/candidates",
            get(details::get_candidates),
        )
        .route("/api/sessions/{id}/close", post(merge::post_close))
        .route("/api/sessions/{id}/reopen", post(merge::post_reopen))
        .route("/api/sessions/{id}/ready", post(merge::post_ready))
        .route("/api/sessions/{id}/draft", post(merge::post_draft))
        .route(
            "/api/sessions/{id}/delete-branch",
            post(merge::post_delete_branch),
        )
        .route(
            "/api/sessions/{id}/comments",
            get(comments::get_comments).post(comments::post_comment),
        )
        .route(
            "/api/sessions/{id}/comments/{comment_id}",
            axum::routing::patch(comments::patch_comment).delete(comments::delete_comment),
        )
        .route("/api/sessions/{id}/threads", get(comments::get_threads))
        .route(
            "/api/sessions/{id}/threads/{thread_id}/replies",
            axum::routing::post(comments::post_reply),
        )
        .route(
            "/api/sessions/{id}/threads/{thread_id}/resolved",
            put(comments::put_resolved),
        )
        .route(
            "/api/sessions/{id}/threads/{thread_id}/comments/{comment_id}",
            axum::routing::patch(comments::patch_thread_comment)
                .delete(comments::delete_thread_comment),
        )
        .route(
            "/api/sessions/{id}/conversation",
            get(comments::get_conversation),
        )
        .route(
            "/api/sessions/{id}/conversation/comments",
            axum::routing::post(comments::post_conversation_comment),
        )
        .route(
            "/api/sessions/{id}/conversation/comments/{comment_id}",
            axum::routing::patch(comments::patch_conversation_comment)
                .delete(comments::delete_conversation_comment),
        )
        .route(
            "/api/sessions/{id}/conversation/reviews/{review_id}",
            axum::routing::patch(comments::patch_conversation_review),
        )
        .route("/api/sessions/{id}/checks", get(checks::get_checks))
        .route(
            "/api/sessions/{id}/checks/annotations",
            get(checks::get_check_annotations),
        )
        .route(
            "/api/sessions/{id}/checks/runs/{check_run_id}",
            get(checks::get_check_run),
        )
        .route(
            "/api/sessions/{id}/checks/jobs/{job_id}/log",
            get(checks::get_job_log),
        )
        .route(
            "/api/sessions/{id}/checks/rerun",
            axum::routing::post(checks::post_rerun),
        )
        .route("/api/sessions/{id}/call-marks", get(call_marks::call_marks))
        .route("/api/sessions/{id}/lsp/status", get(lsp::status))
        .route("/api/sessions/{id}/lsp/hover", get(lsp::hover))
        .route("/api/sessions/{id}/lsp/definition", get(lsp::definition))
        .route(
            "/api/sessions/{id}/lsp/implementation",
            get(lsp::implementation),
        )
        .route("/api/sessions/{id}/lsp/calls", get(lsp::calls))
        .route("/api/sessions/{id}/lsp/callers", get(lsp::callers))
        .route("/api/sessions/{id}/lsp/usages", get(lsp::usages))
        .route(
            "/api/sessions/{id}/lsp/trust",
            axum::routing::post(lsp::trust),
        )
        .route("/api/sessions/{id}/source/{*path}", get(lsp::source))
        .route("/api/sessions/{id}/token-kind", get(lsp::token_kind))
        .route(
            "/api/sessions/{id}/storybook/{*path}",
            get(storybook::get_storybook).post(storybook::post_storybook),
        )
        .route("/api/sessions/{id}/setup/log", get(session_setup::log))
        .route("/api/sessions/{id}/setup/run", post(session_setup::run))
        .route(
            "/api/sessions/{id}/setup/cancel",
            post(session_setup::cancel),
        )
        .route(
            "/api/sessions/{id}/suggestions",
            get(suggestions::get_suggestions),
        )
        .route(
            "/api/sessions/{id}/suggestions/runs",
            axum::routing::post(suggestions::post_run),
        )
        .route(
            "/api/sessions/{id}/suggestions/runs/{run_id}",
            axum::routing::delete(suggestions::delete_run),
        )
        .route(
            "/api/sessions/{id}/suggestions/accept-all",
            axum::routing::post(suggestions::accept_all),
        )
        .route(
            "/api/sessions/{id}/suggestions/deny-all",
            axum::routing::post(suggestions::deny_all),
        )
        .route(
            "/api/sessions/{id}/suggestions/delete",
            axum::routing::post(suggestions::delete_denied),
        )
        .route(
            "/api/sessions/{id}/suggestions/{suggestion_id}/state",
            put(suggestions::put_state),
        )
        .route(
            "/api/sessions/{id}/suggestions/{suggestion_id}/accept",
            axum::routing::post(suggestions::accept),
        )
        .route(
            "/api/sessions/{id}/questions",
            get(questions::get_questions).post(questions::post_question),
        )
        .route(
            "/api/sessions/{id}/questions/turns/{turn_id}",
            axum::routing::delete(questions::delete_turn),
        )
        .route(
            "/api/sessions/{id}/questions/{thread_id}",
            axum::routing::delete(questions::delete_thread),
        )
        .route(
            "/api/sessions/{id}/questions/{thread_id}/turns",
            axum::routing::post(questions::post_turn),
        )
        .route("/api/sessions/{id}/terminal", get(terminal::terminal))
        // docs/design.md §104.
        .route("/api/chats", get(chats::list).post(chats::create))
        .route(
            "/api/chats/{id}",
            axum::routing::patch(chats::rename).delete(chats::delete),
        )
        .route(
            "/api/chats/{id}/open-folder",
            axum::routing::post(chats::open_folder),
        )
        .route("/api/chats/{id}/claude", get(chats::claude))
        .route("/api/chats/{id}/claude/sessions", get(chats::sessions))
        .route("/api/bots", get(bots::list).post(bots::create))
        .route(
            "/api/bots/{id}",
            axum::routing::patch(bots::rename).delete(bots::delete),
        )
        .route(
            "/api/bots/{id}/avatar",
            get(bots::get_avatar)
                .put(bots::put_avatar)
                .delete(bots::delete_avatar),
        )
        .route(
            "/api/bots/{id}/open-folder",
            axum::routing::post(bots::open_folder),
        )
        .route(
            "/api/bots/{id}/claude",
            get(bots::claude).delete(bots::new_chat),
        )
        .route("/api/bots/{id}/claude/sessions", get(bots::sessions))
        .route(
            "/api/bots/{id}/github",
            get(bot_github::get).put(bot_github::put),
        )
        .route(
            "/api/bots/{id}/look-around",
            get(bot_look_around::get).put(bot_look_around::put),
        )
        .route(
            "/api/bots/{id}/look-around/run",
            axum::routing::post(bot_look_around::run_now),
        )
        .route(
            "/api/bots/{id}/suggestions/dismiss",
            axum::routing::post(bot_look_around::dismiss),
        )
        .route("/api/bots/{id}/memory", get(bot_memory::get))
        .route(
            "/api/bots/{id}/memory/file",
            axum::routing::put(bot_memory::save).delete(bot_memory::delete),
        )
        .route(
            "/api/bots/{id}/memory/tidy",
            axum::routing::put(bot_memory::set_tidy).post(bot_memory::tidy_now),
        )
        .route("/api/bots/{id}/memory/versions", get(bot_memory::versions))
        .route(
            "/api/bots/{id}/memory/versions/{vid}/restore",
            axum::routing::post(bot_memory::restore),
        )
        .route(
            "/api/bots/{id}/schedules",
            get(bot_schedules::list).post(bot_schedules::create),
        )
        .route(
            "/api/bots/{id}/schedules/seen",
            axum::routing::post(bot_schedules::seen),
        )
        .route(
            "/api/bots/{id}/schedules/{sid}",
            axum::routing::patch(bot_schedules::patch).delete(bot_schedules::delete),
        )
        .route(
            "/api/bots/{id}/schedules/{sid}/run",
            axum::routing::post(bot_schedules::run_now),
        )
        .route(
            "/api/bots/{id}/schedules/{sid}/runs",
            get(bot_schedules::runs),
        )
        .route("/api/sessions/{id}/claude", get(claude_chat::claude))
        .route(
            "/api/sessions/{id}/claude/sessions",
            get(claude_chat::sessions),
        )
        .route(
            "/api/sessions/{id}/claude/chats",
            axum::routing::post(claude_chat::create_chat),
        )
        .route(
            "/api/sessions/{id}/claude/chats/{chat}",
            axum::routing::delete(claude_chat::delete_chat),
        )
        .route(
            "/api/sessions/{id}/claude/start",
            axum::routing::post(claude_chat::start),
        )
        .route(
            "/api/sessions/{id}/terminals",
            get(terminal::get_terminals).put(terminal::put_terminals),
        )
        .route("/api/lsp/{lang}/retry", axum::routing::post(lsp::retry))
        .route(
            "/api/sessions/{id}/lsp/{lang}/retry",
            axum::routing::post(lsp::retry_start),
        )
        .route(
            "/api/lsp/{lang}/install-plan",
            get(lsp_install::install_plan),
        )
        .route(
            "/api/lsp/{lang}/install",
            axum::routing::post(lsp_install::install),
        )
        .route("/api/lsp/updates", get(crate::lsp_updates::get_updates))
        .route(
            "/api/lsp/updates/check",
            axum::routing::post(crate::lsp_updates::post_check),
        )
        .route(
            "/api/lsp/{lang}/update",
            axum::routing::post(lsp_install::update),
        )
        .route("/api/open", get(open::get))
        .route("/api/open-requests", post(open::post))
        .route("/api/open-requests/{id}", get(open::get_one))
        .route(
            serpiff_core::server_file::CLI_ERRORS_PATH,
            axum::routing::post(cli_errors::post).get(cli_errors::get),
        )
        .route("/api/whats-new", get(whats_new::get))
        .route("/api/about", get(about::get))
        .route("/api/setup", get(setup::get_setup))
        .route(
            "/api/consent",
            get(consent::get_consent)
                .post(consent::post_consent)
                .delete(consent::delete_consent),
        )
        .route(
            "/api/onboarding",
            get(onboarding::get_onboarding).post(onboarding::post_onboarding),
        )
        .route("/api/language", get(settings::get_language))
        .route(
            "/api/settings",
            get(settings::get_settings).put(settings::put_settings),
        )
        .route(
            "/api/remote/settings",
            get(remote::get_settings).put(remote::put_settings),
        )
        .route("/api/remote/tailscale", get(remote::get_tailscale))
        .route(
            "/api/remote/tailscale/serve",
            post(remote::post_tailscale_serve).delete(remote::delete_tailscale_serve),
        )
        .route(
            "/api/remote/pairing-code",
            get(remote::get_pairing_code)
                .post(remote::post_pairing_code)
                .delete(remote::delete_pairing_code),
        )
        .route("/api/remote/devices", get(remote::list_devices))
        .route("/api/remote/devices/{id}", delete(remote::delete_device))
        .route("/api/{*rest}", any(api_not_found))
}

/// The routes the outward listener serves (docs/design.md §91 「返す API（許可リスト）」), one by
/// one — NOT derived from [`router`], so a route added there is closed to the phone until it is
/// added here. Handlers are the main router's own, except where a plain GET must not do more
/// than read (`GET /api/review-requests` ignores `?refresh=1`). Everything else under `/api/`
/// (any method, also a wrong method on a route below) answers 403 `remote_forbidden`;
/// `POST /api/remote/pair` is added by [`crate::remote::router`], where the token check lets it
/// through. The language servers' install and update routes (`/api/lsp/{lang}/install-plan`,
/// `install`, `update`, `/api/lsp/updates`, `updates/check`) stay closed.
///
/// The allowed handlers were read for starts of processes and worktree assignments. The
/// exceptions are those of the desktop's own, under the same conditions: the peek (§96) starts
/// language servers (the trust rules, §8, are the desktop's: an untrusted session's server is
/// not started before `lsp/trust`); `?commit=` on the peek's reads (`lsp/*`, `source`, the Retry)
/// makes the commit's worktree (§28); and `GET /api/sessions/{id}?open=1` touches the session and starts the assignment of
/// its worktree (§42), with the setup script (§39). No route starts a shell or a chat.
/// `refresh` runs `git fetch` and GitHub calls like the desktop's Refresh button;
/// `review-requests` may, once per set of repositories, run the patrol's search (§45) as the
/// desktop's does. `create_remote` reads GitHub, runs `git fetch` and registers the session but
/// assigns no worktree (§93, §42); `pull_request_preview`, `pull_requests`,
/// `search_pull_requests`, `repo_labels` and `repo_users` only read GitHub (the
/// two PR lists also read the session list in the DB for `session_id`).
///
/// Develop from the phone (§98) adds the routes under the `docs/design.md §98` comment below
/// (`crate::remote::DEVELOP_ROUTES` names them; `remote::require_develop` guards them): they
/// answer 403 `remote_forbidden` for a session that is not a Develop one. The chat's WebSocket
/// is started on the phone's own request, so these are the one place a chat is reached from
/// outside: it runs any tool in the worktree, which is why only a paired device (the consent of
/// §91) reaches it. Its handlers do not ask for the startup token (the device's token stands in
/// for it), and close the socket when the device or the listener goes.
pub(crate) fn remote_router() -> Router<AppState> {
    use axum::routing::patch;
    Router::new()
        // docs/design.md §93: a PR session only (`create_remote` refuses the rest).
        .route(
            "/api/sessions",
            get(sessions::list).post(sessions::create_remote),
        )
        // docs/design.md §93: the PR picker. All read GitHub (the PR lists also join the session list); none writes.
        .route("/api/repos/{id}/pulls", get(repos::pull_requests))
        .route(
            "/api/repos/{id}/pulls/search",
            get(repos::search_pull_requests),
        )
        .route(
            "/api/repos/{id}/pulls/{number}",
            get(repos::pull_request_preview),
        )
        .route("/api/repos/{id}/labels", get(repos::repo_labels))
        .route("/api/repos/{id}/users", get(repos::repo_users))
        // docs/design.md §97: the device's own push subscription, by its own token. Nothing of
        // the kind is on the main router: a subscription can only be made from the phone.
        .route(
            "/api/remote/push",
            get(remote::get_push)
                .put(remote::put_push)
                .delete(remote::delete_push),
        )
        .route("/api/remote/push/test", post(remote::post_push_test))
        .route("/api/sessions/{id}", get(sessions::get_one))
        .route("/api/sessions/{id}/files", get(sessions::files))
        .route("/api/sessions/{id}/progress", get(sessions::progress))
        .route("/api/sessions/{id}/diff/{*path}", get(sessions::diff))
        .route(
            "/api/sessions/{id}/rendered/{*path}",
            get(sessions::rendered),
        )
        .route(
            "/api/sessions/{id}/since-viewed/{*path}",
            get(sessions::since_viewed),
        )
        .route(
            "/api/sessions/{id}/blob/{side}/{*path}",
            get(sessions::blob),
        )
        .route("/api/sessions/{id}/diffs", get(sessions::diffs))
        .route("/api/sessions/{id}/commits", get(sessions::commits))
        .route(
            "/api/sessions/{id}/commits/{sha}/files",
            get(sessions::commit_files),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/diff/{*path}",
            get(sessions::commit_diff),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/rendered/{*path}",
            get(sessions::commit_rendered),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/blob/{side}/{*path}",
            get(sessions::commit_blob),
        )
        .route(
            "/api/sessions/{id}/commits/{sha}/diffs",
            get(sessions::commit_diffs),
        )
        .route("/api/sessions/{id}/state/{*path}", put(sessions::set_state))
        .route("/api/sessions/{id}/refresh", post(sessions::refresh))
        .route("/api/sessions/{id}/events", get(sessions::events))
        .route(
            "/api/sessions/{id}/review",
            get(review::get_review).post(review::post_review),
        )
        .route(
            "/api/sessions/{id}/comments",
            get(comments::get_comments).post(comments::post_comment),
        )
        .route(
            "/api/sessions/{id}/comments/{comment_id}",
            patch(comments::patch_comment),
        )
        .route("/api/sessions/{id}/threads", get(comments::get_threads))
        .route(
            "/api/sessions/{id}/threads/{thread_id}/replies",
            post(comments::post_reply),
        )
        .route(
            "/api/sessions/{id}/threads/{thread_id}/resolved",
            put(comments::put_resolved),
        )
        .route(
            "/api/sessions/{id}/threads/{thread_id}/comments/{comment_id}",
            patch(comments::patch_thread_comment),
        )
        .route(
            "/api/sessions/{id}/conversation",
            get(comments::get_conversation),
        )
        .route(
            "/api/sessions/{id}/conversation/comments",
            post(comments::post_conversation_comment),
        )
        .route(
            "/api/sessions/{id}/conversation/comments/{comment_id}",
            patch(comments::patch_conversation_comment),
        )
        .route(
            "/api/sessions/{id}/conversation/reviews/{review_id}",
            patch(comments::patch_conversation_review),
        )
        // docs/design.md §96: the peek. The main router's own handlers and paths.
        .route("/api/sessions/{id}/call-marks", get(call_marks::call_marks))
        .route("/api/sessions/{id}/lsp/status", get(lsp::status))
        .route("/api/sessions/{id}/lsp/hover", get(lsp::hover))
        .route("/api/sessions/{id}/lsp/definition", get(lsp::definition))
        .route(
            "/api/sessions/{id}/lsp/implementation",
            get(lsp::implementation),
        )
        .route("/api/sessions/{id}/lsp/calls", get(lsp::calls))
        .route("/api/sessions/{id}/lsp/callers", get(lsp::callers))
        .route("/api/sessions/{id}/lsp/usages", get(lsp::usages))
        .route(
            "/api/sessions/{id}/lsp/trust",
            axum::routing::post(lsp::trust),
        )
        .route("/api/sessions/{id}/source/{*path}", get(lsp::source))
        .route("/api/sessions/{id}/token-kind", get(lsp::token_kind))
        .route("/api/lsp/{lang}/retry", axum::routing::post(lsp::retry))
        .route(
            "/api/sessions/{id}/lsp/{lang}/retry",
            axum::routing::post(lsp::retry_start),
        )
        .route("/api/sessions/{id}/checks", get(checks::get_checks))
        .route(
            "/api/sessions/{id}/checks/annotations",
            get(checks::get_check_annotations),
        )
        .route(
            "/api/sessions/{id}/checks/runs/{check_run_id}",
            get(checks::get_check_run),
        )
        .route(
            "/api/sessions/{id}/checks/jobs/{job_id}/log",
            get(checks::get_job_log),
        )
        .route("/api/sessions/{id}/details", get(details::get_details))
        .route("/api/sessions/{id}/stack", get(stack::get_stack))
        .route(
            "/api/sessions/{id}/reviewers",
            get(reviewers::get_reviewers),
        )
        // docs/design.md §98: Develop from the phone. The main router's own handlers and paths.
        .route("/api/develop/status", get(develop::status))
        .route("/api/sessions/{id}/claude", get(claude_chat::claude))
        .route(
            "/api/sessions/{id}/claude/sessions",
            get(claude_chat::sessions),
        )
        .route(
            "/api/sessions/{id}/worktree-changes",
            post(sessions::worktree_changes),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/files",
            get(sessions::snapshot_files),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files",
            get(sessions::snapshot_tree_files),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/diff/{*path}",
            get(sessions::snapshot_diff),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/rendered/{*path}",
            get(sessions::snapshot_rendered),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/blob/{side}/{*path}",
            get(sessions::snapshot_blob),
        )
        .route(
            "/api/sessions/{id}/worktree-changes/{base}/{tree}/diffs",
            get(sessions::snapshot_diffs),
        )
        .route("/api/emojis", get(emojis::emojis))
        // What this machine can do (docs/design.md §109): a read-only value that says nothing private.
        .route("/api/features", get(features::get))
        .route("/api/settings", get(settings::get_settings))
        .route("/api/language", get(settings::get_language))
        .route("/api/consent", get(consent::get_consent))
        .route("/api/review-requests", get(repos::review_requests_plain))
        // Read only, and a trimmed answer (`repos::list_remote`: id, owner, name, created_at, clone_missing; no paths): the session
        // list groups by repository. `POST` and the rest of `/api/repos/…` stay `remote_forbidden`
        // (the picker's GETs above are the only `/api/repos/{id}/…` served).
        .route("/api/repos", get(repos::list_remote))
        .route("/api/{*rest}", any(remote::forbidden))
}

/// Handler for the `/api/{*rest}` catch-all: any `/api/...` path not
/// matched above.
async fn api_not_found() -> ApiError {
    ApiError::new(axum::http::StatusCode::NOT_FOUND, "not found")
}
