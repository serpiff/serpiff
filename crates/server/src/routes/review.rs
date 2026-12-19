//! `GET`/`POST /api/sessions/{id}/review`: reads a pull request's GitHub
//! review state, and submits a review (Approve/Request changes/Comment) —
//! docs/design.md §16 "レビュー送信".

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use serpiff_core::error::Error as CoreError;
use serpiff_core::git::Sha;
use serpiff_core::github::{self, ReviewDecision, ReviewEvent};
use serpiff_core::store::SessionId;

use super::{load_session, require_pull_request};
use crate::error::{ApiError, AppJson, AppPath};
use crate::state::{AppState, Event};

/// Response of `GET /api/sessions/{id}/review` — no GraphQL node ids on the
/// wire (those stay server-side, threaded straight into the `POST` handler's
/// own follow-up read).
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ReviewInfo {
    /// GitHub's current head for the pull request (not necessarily the
    /// session's own tracked head — see `head_matches`).
    head_sha: Sha,
    /// Whether GitHub's `head_sha` above matches the session's own tracked
    /// head. `false` means the PR has moved since this session last
    /// refreshed; the dialog disables Submit in that case, and `POST` below
    /// refuses with 409 regardless.
    head_matches: bool,
    /// The pull request author's GitHub login.
    author: String,
    /// The token's own GitHub login.
    viewer: String,
    /// `author == viewer` — GitHub refuses to let a PR's own author approve
    /// or request changes on it (verified 2026-09-20); the dialog disables
    /// those two kinds and defaults to Comment when this is true.
    own_pull_request: bool,
    latest: Option<LatestReviewInfo>,
    pending: Option<PendingReviewInfo>,
}

#[derive(Debug, Clone, Serialize)]
struct LatestReviewInfo {
    state: ReviewDecision,
    commit_sha: Option<Sha>,
}

#[derive(Debug, Clone, Serialize)]
struct PendingReviewInfo {
    comment_count: u32,
}

/// Body of `POST /api/sessions/{id}/review`.
#[derive(Debug, Deserialize)]
pub(crate) struct SubmitReviewBody {
    event: ReviewEvent,
    #[serde(default)]
    body: String,
}

/// Response of `POST /api/sessions/{id}/review`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct SubmitReviewResponse {
    state: ReviewDecision,
    url: String,
}

/// Fetches the repo row a session belongs to, and a fresh token, then reads
/// `github::pull_request_review_state` for it — the one GitHub call both
/// routes make (the `POST` route makes it twice: once here, implicitly via
/// `review_state`, to check `head_matches` and find a pending review right
/// before submitting).
async fn review_state(
    state: &AppState,
    session: &serpiff_core::store::SessionRecord,
    number: u64,
) -> Result<(String, github::ReviewState, serpiff_core::store::RepoRecord), ApiError> {
    let repo_id = session.repo_id;
    let repo = crate::blocking(&state.service, move |service| {
        service
            .store()
            .get_repo(repo_id)?
            .ok_or(CoreError::NotFound("repo", repo_id.0))
    })
    .await?;
    let token = github::token(state.service.config().github_token).await?;
    let review = github::pull_request_review_state(&token, &repo.owner, &repo.name, number).await?;
    Ok((token, review, repo))
}

/// `GET /api/sessions/{id}/review`: never cached server-side — always a
/// fresh read against GitHub, since the dialog opens with it every time.
pub(crate) async fn get_review(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
) -> Result<Json<ReviewInfo>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    let (_token, review, _repo) = review_state(&state, &session, number).await?;
    let head_matches = review.head_sha == session.head_sha;
    let own_pull_request = !review.author.is_empty() && review.author == review.viewer;

    Ok(Json(ReviewInfo {
        head_sha: review.head_sha,
        head_matches,
        author: review.author,
        viewer: review.viewer,
        own_pull_request,
        latest: review.latest.map(|l| LatestReviewInfo {
            state: l.state,
            commit_sha: l.commit_sha,
        }),
        pending: review.pending.map(|p| PendingReviewInfo {
            comment_count: p.comment_count,
        }),
    }))
}

/// Whether a review of `event` needs a body: `approve` never; `comment` /
/// `request_changes` only when the pending review has no line comments to
/// carry the review on its own (docs/design.md §16 "レビュー送信" / "行コメント":
/// GitHub accepts a body-less COMMENT / REQUEST_CHANGES once inline
/// comments exist — verified 2026-09-21 — so requiring one here would
/// refuse exactly the review a line-commenting reviewer most often sends).
/// Pure so the rule is unit-tested below without a GitHub call.
fn body_required(event: ReviewEvent, pending_comment_count: u32) -> bool {
    event != ReviewEvent::Approve && pending_comment_count == 0
}

/// The body to hand to GitHub: the body as received, except that a
/// whitespace-only one becomes `""` (which `github::add_review` /
/// `submit_pending_review` leave out of the GraphQL input entirely; docs/design.md
/// §16 "本文の空白"). Pure so it is unit-tested below without a GitHub call.
fn review_body_to_send(body: &str) -> &str {
    if body.trim().is_empty() { "" } else { body }
}

/// `POST /api/sessions/{id}/review`: submits a review, per docs/design.md
/// §16 "レビュー送信"'s numbered steps. The session-kind check runs before
/// any GitHub call (what `crates/server/tests/review.rs` exercises offline:
/// a `local_branch` session never reaches the token/network step); the
/// body check needs the pending review's comment count (`body_required`),
/// so it runs right after the read and before the head check.
pub(crate) async fn post_review(
    State(state): State<AppState>,
    AppPath(id): AppPath<i64>,
    AppJson(body): AppJson<SubmitReviewBody>,
) -> Result<Json<SubmitReviewResponse>, ApiError> {
    let id = SessionId(id);
    let session = load_session(&state, id).await?;
    let number = require_pull_request(id, &session.kind)?;

    // Emptiness is judged on the trimmed body only; what is sent is the body
    // as received (design.md §16 "本文の空白"), see `review_body_to_send`.
    let send_body = review_body_to_send(&body.body);

    let (token, review, repo) = review_state(&state, &session, number).await?;
    // GitHub itself refuses a body-less `comment`/`request_changes` review
    // when it would carry nothing at all; answering that here (with the
    // pending review's comment count from the read just made) keeps the
    // message ours and saves the mutation round trip.
    let pending_comment_count = review.pending.as_ref().map_or(0, |p| p.comment_count);
    if send_body.is_empty() && body_required(body.event, pending_comment_count) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "a review body is required for this event",
        ));
    }
    if review.head_sha != session.head_sha {
        return Err(CoreError::HeadMoved.into());
    }

    // `review.badge` (this same read, from *before* the mutation below) is
    // needed by `review_badge_after_submit` once the mutation returns —
    // captured now since `review.pending` is about to be matched by value.
    let previous_badge = review.badge;

    let submitted = match review.pending {
        Some(pending) => {
            github::submit_pending_review(&token, &pending.node_id, body.event, send_body).await?
        }
        None => {
            github::add_review(
                &token,
                &review.node_id,
                body.event,
                send_body,
                &session.head_sha,
            )
            .await?
        }
    };

    // Issue #797: remember the review so the review-request list and the PR
    // picker drop this PR at once (GitHub's search lags). A response without
    // `submittedAt` cannot be compared with `requested_at`, so nothing is
    // remembered then.
    match submitted.submitted_at.as_deref() {
        Some(submitted_at) => state.recent_reviews.record(
            &repo.owner,
            &repo.name,
            number,
            submitted_at,
            std::time::Instant::now(),
        ),
        None => tracing::warn!(
            session_id = id.0,
            "post_review: GitHub returned no submittedAt; not hiding the PR from the review-request list"
        ),
    }

    // Issue #80: the third of the three moments `sessions.review_state` is
    // written (see `crates/core/src/store.rs`'s `SCHEMA_V6_SQL` doc) — no
    // extra GraphQL round trip needed (`review_badge_after_submit`'s own
    // doc explains why `previous_badge`, already in hand from the read
    // above, is enough). Best-effort: the review itself already succeeded
    // on GitHub by this point, so a failure persisting the local display
    // badge is logged, not propagated as a request failure.
    let new_badge = review_badge_after_submit(previous_badge, submitted.state);
    match crate::blocking(&state.service, move |service| {
        service.store().set_review_state(id, new_badge)
    })
    .await
    {
        // Same as `routes::sessions::refresh_session`'s own title/
        // review-state reconciliation: this write doesn't fall under any
        // `HeadUpdated`/`RefreshOutcome` the caller already gets back, so a
        // *different* window/app open on the same session only picks up
        // the new badge if something broadcasts `SessionUpdated` for it
        // here.
        Ok(true) => {
            let _ = state.events.send(Event::SessionUpdated { session_id: id });
        }
        Ok(false) => {}
        Err(e) => {
            tracing::warn!(
                error = ?e,
                session_id = id.0,
                "post_review: failed to persist the review-state badge"
            );
        }
    }

    Ok(Json(SubmitReviewResponse {
        state: submitted.state,
        url: submitted.url,
    }))
}

/// Derives the session's persisted review-state badge (`sessions.review_state`,
/// Issue #80) after a review submission succeeds, from `previous` (the
/// badge [`github::pull_request_review_state`] reported — via `review.badge`
/// — right before this submission) and `submitted` (the just-created/
/// submitted review's own `state`, from the mutation's own result).
///
/// An `approve`/`request_changes` event always overwrites: it IS the new
/// latest opinionated review, whatever came before. A `comment` event never
/// resets an earlier Approve/Request changes — GitHub's own
/// `latestOpinionatedReviews` doesn't move for a plain Comment either (see
/// docs/github-api.md §4, the reason this whole feature exists) — so it
/// only fills in `Commented` when there was no earlier badge to protect.
/// Pure, so this is unit-tested without a GitHub call, same as
/// `body_required` below.
fn review_badge_after_submit(
    previous: Option<ReviewDecision>,
    submitted: ReviewDecision,
) -> Option<ReviewDecision> {
    match submitted {
        ReviewDecision::Approved | ReviewDecision::ChangesRequested => Some(submitted),
        ReviewDecision::Commented => previous.or(Some(ReviewDecision::Commented)),
        // A review mutation's own result is never `Pending`/`Dismissed` in
        // practice; keep whatever was there rather than guess.
        ReviewDecision::Pending | ReviewDecision::Dismissed => previous,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_whitespace_only_review_body_is_not_sent() {
        assert_eq!(review_body_to_send(""), "");
        assert_eq!(review_body_to_send("  \n"), "");
    }

    #[test]
    fn a_review_body_is_sent_as_received() {
        assert_eq!(review_body_to_send("    code\n"), "    code\n");
        assert_eq!(review_body_to_send("  hi  \n"), "  hi  \n");
    }

    #[test]
    fn approve_never_needs_a_body() {
        assert!(!body_required(ReviewEvent::Approve, 0));
        assert!(!body_required(ReviewEvent::Approve, 3));
    }

    #[test]
    fn comment_and_request_changes_need_a_body_only_without_pending_line_comments() {
        assert!(body_required(ReviewEvent::Comment, 0));
        assert!(body_required(ReviewEvent::RequestChanges, 0));
        assert!(!body_required(ReviewEvent::Comment, 1));
        assert!(!body_required(ReviewEvent::RequestChanges, 5));
    }

    #[test]
    fn approve_event_always_overwrites_the_badge() {
        for previous in [
            None,
            Some(ReviewDecision::ChangesRequested),
            Some(ReviewDecision::Commented),
        ] {
            assert_eq!(
                review_badge_after_submit(previous, ReviewDecision::Approved),
                Some(ReviewDecision::Approved)
            );
        }
    }

    #[test]
    fn request_changes_event_always_overwrites_the_badge() {
        for previous in [
            None,
            Some(ReviewDecision::Approved),
            Some(ReviewDecision::Commented),
        ] {
            assert_eq!(
                review_badge_after_submit(previous, ReviewDecision::ChangesRequested),
                Some(ReviewDecision::ChangesRequested)
            );
        }
    }

    #[test]
    fn comment_event_never_hides_an_earlier_approved_or_changes_requested() {
        // The whole point of Issue #80: a plain Comment sent after an
        // earlier Approve/Request changes must not clobber the badge.
        assert_eq!(
            review_badge_after_submit(Some(ReviewDecision::Approved), ReviewDecision::Commented),
            Some(ReviewDecision::Approved)
        );
        assert_eq!(
            review_badge_after_submit(
                Some(ReviewDecision::ChangesRequested),
                ReviewDecision::Commented
            ),
            Some(ReviewDecision::ChangesRequested)
        );
    }

    #[test]
    fn comment_event_fills_in_commented_with_no_earlier_badge() {
        assert_eq!(
            review_badge_after_submit(None, ReviewDecision::Commented),
            Some(ReviewDecision::Commented)
        );
    }

    #[test]
    fn comment_event_leaves_an_earlier_commented_badge_as_is() {
        assert_eq!(
            review_badge_after_submit(Some(ReviewDecision::Commented), ReviewDecision::Commented),
            Some(ReviewDecision::Commented)
        );
    }
}
