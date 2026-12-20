//! `GET`/`POST /api/sessions/{id}/storybook/{*path}` (docs/design.md §21
//! "Storybook", Issue #161, implementation stage 1): detects, builds and
//! reports the base/head Storybook for one changed story file.
//!
//! `POST` is the only route that ever starts work (idempotent — a
//! build already queued/building/ready is left alone, per
//! `crate::storybook::StorybookRegistry::enqueue`'s own doc); `GET` only
//! ever reports the current state. Both answer the exact same response
//! shape on success.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use serde::Serialize;

use serpiff_core::git::Sha;
use serpiff_core::session::StorybookSide;
use serpiff_core::store::{RepoId, SessionId};
use serpiff_core::storybook::{
    BuildRequest, IndexJson, StoryPair, cache_out_dir, import_path, pair_stories, parse_index_json,
    tmp_worktree_root,
};

use super::load_session;
use super::lsp::session_lsp_trusted;
use crate::blocking_core;
use crate::error::{ApiError, AppPath};
use crate::state::AppState;
use crate::storybook::{BuildKey, ObservedStatus};

/// Why a [`Side`] is `absent` — docs/design.md §21 "`Side.reason`". A code,
/// not prose: the web picks the wording. Serialized as the snake_case string
/// (`"no_file_at_revision"` / `"no_storybook_project"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AbsentReason {
    /// The file does not exist at this revision (`story_path` is `None`).
    NoFileAtRevision,
    /// The file exists, but no `.storybook/main.*` covers it.
    NoStorybookProject,
}

/// One side (`base`/`head`) of [`StorybookResponse`] — docs/design.md §21
/// "API"'s `Side`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct Side {
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<AbsentReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    log_tail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
}

impl Side {
    fn absent(reason: AbsentReason) -> Self {
        Side {
            state: "absent",
            reason: Some(reason),
            log_tail: None,
            url: None,
        }
    }

    fn plain(state: &'static str) -> Self {
        Side {
            state,
            reason: None,
            log_tail: None,
            url: None,
        }
    }

    fn failed(log_tail: String) -> Self {
        Side {
            state: "failed",
            reason: None,
            log_tail: Some(log_tail),
            url: None,
        }
    }

    fn ready(url: Option<String>) -> Self {
        Side {
            state: "ready",
            reason: None,
            log_tail: None,
            url,
        }
    }
}

/// `docs/design.md §21 "API"`'s `missing_in_index`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct MissingInIndex {
    base: bool,
    head: bool,
}

/// `GET`/`POST /api/sessions/{id}/storybook/{*path}`'s shared response
/// shape.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct StorybookResponse {
    base: Side,
    head: Side,
    stories: Vec<StoryPair>,
    trusted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    missing_in_index: Option<MissingInIndex>,
}

/// `GET /api/sessions/{id}/storybook/{*path}`: reports the current state,
/// never starting a build — docs/design.md §21 "API".
pub(crate) async fn get_storybook(
    State(state): State<AppState>,
    AppPath((id, path)): AppPath<(i64, String)>,
) -> Result<Json<StorybookResponse>, ApiError> {
    storybook_response(&state, SessionId(id), path, false).await
}

/// The header [`post_storybook`] requires — same reasoning as
/// `routes::lsp::trust`'s own `X-Serpiff-Trust`/`routes::lsp_install::install`'s
/// `X-Serpiff-Install` (docs/design.md §21 "API", review "n5"): a plain
/// `serpiffd serve` with no startup token would otherwise let ANY site on
/// the network reach this MUTATING route (it starts real `npm`/`storybook
/// build` subprocesses) via a body-less `no-cors` `fetch` — requiring a
/// header outside the CORS-safelisted set forces a preflight this server
/// never answers with the `Access-Control-Allow-*` headers a browser would
/// need to let the real request through.
pub(crate) const STORYBOOK_HEADER_NAME: &str = "x-serpiff-storybook";
const STORYBOOK_HEADER_VALUE: &str = "1";

/// `POST /api/sessions/{id}/storybook/{*path}`: queues the base/head builds
/// (idempotent) — docs/design.md §21 "API"/"信頼". 403 without
/// [`STORYBOOK_HEADER_NAME`] (checked first — review "n5" — an unauthorized
/// caller learns nothing about whether the session/path even exist), then
/// 404 for a path that isn't a story file in the diff (checked next —
/// review "n3" — a caller learns whether a PATH is valid before whether the
/// SESSION is trusted; trust is a property of the session, not the path,
/// and 404 is the more specific/useful answer for a simple typo), then 403
/// `code: "untrusted"` if the session itself isn't trusted. Never blocks on
/// the build itself; the response reports whatever state each side is in
/// immediately after enqueueing (typically `queued`, or `ready` if it was
/// already cached).
pub(crate) async fn post_storybook(
    State(state): State<AppState>,
    AppPath((id, path)): AppPath<(i64, String)>,
    headers: HeaderMap,
) -> Result<Json<StorybookResponse>, ApiError> {
    require_storybook_header(&headers)?;
    storybook_response(&state, SessionId(id), path, true).await
}

/// 403 unless `headers` carries [`STORYBOOK_HEADER_NAME`] set to exactly
/// [`STORYBOOK_HEADER_VALUE`] — see [`STORYBOOK_HEADER_NAME`]'s own doc.
fn require_storybook_header(headers: &HeaderMap) -> Result<(), ApiError> {
    let has_header = headers
        .get(STORYBOOK_HEADER_NAME)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == STORYBOOK_HEADER_VALUE);
    if has_header {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("missing or invalid {STORYBOOK_HEADER_NAME} header"),
        ))
    }
}

/// Shared logic for [`get_storybook`]/[`post_storybook`].
///
/// `path` is validated/resolved by [`serpiff_core::session::SessionService::storybook_lookup`]
/// (404 via its own `Error::FileNotInDiff` for a path that isn't a story
/// file currently in the diff — [`ApiError`]'s `From<serpiff_core::Error>`
/// already maps that to 404, same as `diff`/`rendered`) BEFORE trust is
/// checked at all (review "n3": a bad path is the more specific/useful
/// answer, and trust is a property of the SESSION, not this particular
/// path). Trust (docs/design.md §8 "信頼"/§21 "信頼") is checked regardless
/// of `trigger_build` (`trusted` is always in the response), but only
/// enforced (403 `code: "untrusted"`) when `trigger_build` is `true` — `GET`
/// never runs anything, so an untrusted session can still see whatever's
/// already cached/known.
async fn storybook_response(
    state: &AppState,
    id: SessionId,
    path: String,
    trigger_build: bool,
) -> Result<Json<StorybookResponse>, ApiError> {
    let session = load_session(state, id).await?;

    let lookup = blocking_core(&state.service, move |service| {
        service.storybook_lookup(id, &path)
    })
    .await
    .map_err(ApiError::from)?;

    let trusted = session_lsp_trusted(state, &session).await;
    if trigger_build && !trusted {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "this session is not trusted to build and run Storybook (install scripts and the \
             project's own build config run with your permissions)",
        )
        .with_code("untrusted"));
    }

    let storybook_root = state.service.config().storybook_root.clone();
    let tmp_root = tmp_worktree_root(&storybook_root);

    let base_ctx = side_ctx(
        &lookup.base,
        lookup.repo_id,
        &lookup.base_sha,
        &storybook_root,
    );
    let head_ctx = side_ctx(
        &lookup.head,
        lookup.repo_id,
        &lookup.head_sha,
        &storybook_root,
    );

    if trigger_build {
        if let Some(ctx) = &base_ctx {
            state.storybook.enqueue(
                ctx.key.clone(),
                id,
                &ctx.out_dir,
                BuildRequest {
                    repo_path: lookup.repo_path.clone(),
                    sha: lookup.base_sha.clone(),
                    project_dir: ctx.key.project_dir.clone(),
                    out_dir: ctx.out_dir.clone(),
                    tmp_root: tmp_root.clone(),
                    // Overwritten by `enqueue` itself with the registry's
                    // own shared shutdown flag (docs/design.md §21, review
                    // "m5") — this placeholder is never actually read.
                    cancelled: Arc::new(AtomicBool::new(false)),
                },
            );
        }
        if let Some(ctx) = &head_ctx {
            state.storybook.enqueue(
                ctx.key.clone(),
                id,
                &ctx.out_dir,
                BuildRequest {
                    repo_path: lookup.repo_path.clone(),
                    sha: lookup.head_sha.clone(),
                    project_dir: ctx.key.project_dir.clone(),
                    out_dir: ctx.out_dir.clone(),
                    tmp_root: tmp_root.clone(),
                    cancelled: Arc::new(AtomicBool::new(false)),
                },
            );
        }
    }

    let (base_side, base_ready_dir) = side_response(state, &lookup.base, base_ctx.as_ref());
    let (head_side, head_ready_dir) = side_response(state, &lookup.head, head_ctx.as_ref());

    let base_index = match &base_ready_dir {
        Some(dir) => read_index_json(dir).await,
        None => None,
    };
    let head_index = match &head_ready_dir {
        Some(dir) => read_index_json(dir).await,
        None => None,
    };

    // `pair_stories` matches against `index.json`'s own `./`-prefixed,
    // PROJECT-relative `importPath` (see `import_path`'s own doc) — not
    // `StorybookSide::story_path`'s plain repo-relative convention, which is
    // what `storybook_lookup` hands back.
    let base_import_path = base_ctx
        .as_ref()
        .zip(lookup.base.story_path.as_deref())
        .and_then(|(ctx, path)| import_path(&ctx.key.project_dir, path));
    let head_import_path = head_ctx
        .as_ref()
        .zip(lookup.head.story_path.as_deref())
        .and_then(|(ctx, path)| import_path(&ctx.key.project_dir, path));

    let paired = pair_stories(
        base_index.as_ref().zip(base_import_path.as_deref()),
        head_index.as_ref().zip(head_import_path.as_deref()),
    );
    let missing_in_index = (paired.missing_in_index_base || paired.missing_in_index_head)
        .then_some(MissingInIndex {
            base: paired.missing_in_index_base,
            head: paired.missing_in_index_head,
        });

    Ok(Json(StorybookResponse {
        base: base_side,
        head: head_side,
        stories: paired.stories,
        trusted,
        missing_in_index,
    }))
}

/// What [`storybook_response`] needs to check/enqueue a build for one side
/// — `None` when that side has no Storybook project at all (`absent`).
struct SideCtx {
    key: BuildKey,
    out_dir: PathBuf,
}

fn side_ctx(
    side: &StorybookSide,
    repo_id: RepoId,
    sha: &Sha,
    storybook_root: &Path,
) -> Option<SideCtx> {
    let project_dir = side.project_dir.clone()?;
    let out_dir = cache_out_dir(storybook_root, repo_id, sha, &project_dir);
    Some(SideCtx {
        key: BuildKey {
            repo_id,
            sha: sha.clone(),
            project_dir,
        },
        out_dir,
    })
}

/// Builds one side's [`Side`] response, and — only when it's actually
/// `ready` — that build's output directory, for [`storybook_response`] to
/// read `index.json` out of.
fn side_response(
    state: &AppState,
    side: &StorybookSide,
    ctx: Option<&SideCtx>,
) -> (Side, Option<PathBuf>) {
    let Some(ctx) = ctx else {
        let reason = if side.story_path.is_none() {
            AbsentReason::NoFileAtRevision
        } else {
            AbsentReason::NoStorybookProject
        };
        return (Side::absent(reason), None);
    };

    match state.storybook.status(&ctx.key, &ctx.out_dir) {
        ObservedStatus::Idle => (Side::plain("idle"), None),
        ObservedStatus::Queued => (Side::plain("queued"), None),
        ObservedStatus::Building => (Side::plain("building"), None),
        ObservedStatus::Failed { log_tail } => (Side::failed(log_tail), None),
        ObservedStatus::Ready { build_id } => {
            let url = state
                .storybook
                .listen_addr()
                .map(|addr| format!("http://{addr}/{build_id}/"));
            (Side::ready(url), Some(ctx.out_dir.clone()))
        }
    }
}

/// Reads and parses `dir/index.json` — `None` on any I/O or parse failure
/// (shouldn't normally happen right after [`ObservedStatus::Ready`]
/// confirmed it exists, but this is display-only information, not worth
/// failing the whole request over).
async fn read_index_json(dir: &Path) -> Option<IndexJson> {
    let bytes = tokio::fs::read(dir.join("index.json")).await.ok()?;
    parse_index_json(&bytes).ok()
}
