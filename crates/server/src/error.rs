//! The API's uniform error shape, and JSON/path extractors that produce it
//! on rejection instead of axum's plain-text default.

use axum::Json;
use axum::extract::rejection::{JsonRejection, PathRejection, QueryRejection};
use axum::extract::{FromRequest, FromRequestParts, Request};
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::response::{IntoResponse, Response};
use serde_json::json;

/// An API error, rendered as `{ "error": "<message>" }` with the given
/// status code — plus, when [`ApiError::with_existing_session_id`] or
/// [`ApiError::with_existing_repo_id`] was used, an `existing_session_id`
/// or `existing_repo_id` field alongside it.
#[derive(Debug, Clone)]
pub struct ApiError {
    status: StatusCode,
    message: String,
    existing_session_id: Option<i64>,
    /// See [`ApiError::with_existing_repo_id`] — the `POST /api/repos`
    /// analogue of `existing_session_id` above, docs/design.md §1
    /// "リポジトリの登録" 409 section.
    existing_repo_id: Option<i64>,
    /// `state`/`reason`, for a 503 answered because gopls is disabled,
    /// [`serpiff_core::lsp::LspState::Failed`], or a live request that hit
    /// the process mid-teardown (a restart/eviction racing it — see
    /// `routes::lsp::map_lsp_error`) — see [`ApiError::lsp_unavailable`].
    /// Kept as a pre-rendered snake_case string, not `serpiff_core::lsp::LspState`
    /// or `serpiff_lsp::LspState` themselves (this crate depends on both
    /// crates for other reasons by now, so this is no longer about
    /// avoiding a dependency — just about keeping this generic error type
    /// from needing to know either enum's shape). Boxed (like `path`)
    /// to keep `ApiError` within clippy's `result_large_err` size.
    lsp_state: Option<Box<(&'static str, Option<String>)>>,
    /// A machine-readable `code` field alongside `error`, for a direct API
    /// client that needs to distinguish this status from every other error
    /// at the same status code — `"lfs_object_unavailable"`
    /// (`Error::LfsObjectUnavailable`, docs/design.md §2 "画像" LFS
    /// section) and `"clone_missing"` (`Error::CloneMissing`, §1 "clone が
    /// 見つからないとき"; the web does read this one) and `"not_served"`
    /// (a SwiftPM package the language server did not open; the web reads it
    /// too, docs/design.md §8 "出ない理由を見せる"). Otherwise
    /// informational only: serpiff's own web client does NOT
    /// read this field (review m2) — an `<img>`'s own `onerror` has no way
    /// to see a response's status/body at all, so the web's own LFS
    /// fallback (`ImageDiff`'s `onLfsUnavailable`) instead triggers on ANY
    /// load failure of an LFS-backed side, not specifically on this 404.
    code: Option<&'static str>,
    /// Set on the 503 of an `lsp/*` request that is waiting for something to
    /// be prepared: the body gets `preparing`, the mark the web uses to add
    /// what is being prepared to the usual `starting` display. The commit
    /// worktree of a Commits-view request (docs/design.md §28 "LSP", see
    /// [`ApiError::lsp_preparing_worktree`]) or the repository's setup script
    /// (§39, see [`ApiError::lsp_preparing_setup`]). A one-byte enum, not the
    /// string: `ApiError` must stay within clippy's `result_large_err` size.
    preparing: Option<Preparing>,
    /// `path` / `display_path` of a 409 `clone_missing` body, or the worktree a `branch_in_slot` is about — see
    /// [`ApiError::with_path`]. Boxed to keep `ApiError` within
    /// clippy's `result_large_err` size.
    path: Option<Box<(String, String)>>,
    /// A `reason` field on a non-503 body — the 422 `not_served` of an `lsp/*`
    /// request (docs/design.md §8 "出ない理由を見せる"); see
    /// [`ApiError::with_reason`]. Boxed to keep `ApiError` small.
    reason: Option<Box<str>>,
    /// The 1-based `line` of a 400 `invalid_pattern` body (docs/design.md
    /// §40 "パターン"); see [`ApiError::with_line`].
    line: Option<u32>,
    /// `"gh"` / `"env"`, on the 403 `project_scope` / `notifications_scope` body (docs/design.md §55):
    /// where the token that lacks the scope came from. A one-byte enum, not
    /// the string: `ApiError` must stay within clippy's `result_large_err` size.
    token_source: Option<serpiff_core::config::TokenSource>,
}

/// What an `lsp/*` 503 is waiting for ([`ApiError`]'s `preparing`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Preparing {
    /// The commit worktree (`"worktree"`).
    Worktree,
    /// The setup script (`"setup"`).
    Setup,
}

impl Preparing {
    fn as_str(self) -> &'static str {
        match self {
            Preparing::Worktree => "worktree",
            Preparing::Setup => "setup",
        }
    }
}

impl ApiError {
    pub(crate) fn new(status: StatusCode, message: impl Into<String>) -> Self {
        ApiError {
            status,
            message: message.into(),
            existing_session_id: None,
            existing_repo_id: None,
            lsp_state: None,
            code: None,
            preparing: None,
            path: None,
            reason: None,
            line: None,
            token_source: None,
        }
    }

    /// The human-readable message (the `error` field of the body).
    pub(crate) fn message(&self) -> &str {
        &self.message
    }

    /// Whether this is a failure of ours (a 5xx).
    pub(crate) fn is_server_error(&self) -> bool {
        self.status.is_server_error()
    }

    /// The HTTP status (for unit tests of pure input checks).
    #[cfg(test)]
    pub(crate) fn status(&self) -> StatusCode {
        self.status
    }

    /// The id of the pre-existing session a 409 carries, if any
    /// ([`ApiError::with_existing_session_id`]).
    pub(crate) fn existing_session_id(&self) -> Option<i64> {
        self.existing_session_id
    }

    /// The id of the pre-existing repo a 409 carries, if any
    /// ([`ApiError::with_existing_repo_id`]).
    pub(crate) fn existing_repo_id(&self) -> Option<i64> {
        self.existing_repo_id
    }

    /// The `(path, display_path)` of the body, if any ([`ApiError::with_path`]).
    pub(crate) fn path_pair(&self) -> Option<(&str, &str)> {
        self.path.as_deref().map(|(p, d)| (p.as_str(), d.as_str()))
    }

    /// The machine-readable `code`, if one was attached.
    pub(crate) fn code(&self) -> Option<&'static str> {
        self.code
    }

    /// Attaches a machine-readable `code` to the response body — see
    /// `code`'s own field doc.
    pub(crate) fn with_code(mut self, code: &'static str) -> Self {
        self.code = Some(code);
        self
    }

    /// Attaches the `token_source` of the 403 `project_scope` / `notifications_scope` body.
    pub(crate) fn with_token_source(mut self, source: serpiff_core::config::TokenSource) -> Self {
        self.token_source = Some(source);
        self
    }

    /// Attaches a `reason` string to the response body (the 422 `not_served`;
    /// the 503 of [`ApiError::lsp_unavailable`] carries its own).
    pub(crate) fn with_reason(mut self, reason: impl Into<String>) -> Self {
        self.reason = Some(reason.into().into_boxed_str());
        self
    }

    /// Attaches the 1-based `line` of the wrong pattern to the response body
    /// (the 400 `invalid_pattern`, docs/design.md §40 "パターン").
    pub(crate) fn with_line(mut self, line: u32) -> Self {
        self.line = Some(line);
        self
    }

    /// Attaches the id of a pre-existing session to the response body as
    /// `existing_session_id`, for `SessionAlreadyExists` — so the UI can
    /// offer "open session #N" instead of just showing the error.
    pub(crate) fn with_existing_session_id(mut self, id: i64) -> Self {
        self.existing_session_id = Some(id);
        self
    }

    /// Attaches the id of a pre-existing repo to the response body as
    /// `existing_repo_id`, for `RepoAlreadyRegistered` — so the UI can
    /// treat "already registered" as success (select that repo) instead of
    /// just showing the error (docs/design.md §1 "リポジトリの登録").
    pub(crate) fn with_existing_repo_id(mut self, id: i64) -> Self {
        self.existing_repo_id = Some(id);
        self
    }

    /// Attaches `path` (as is) and `display_path` (home shortened to `~`) to
    /// the body, for `CloneMissing` (docs/design.md §1 "clone が見つからない
    /// とき") and `DevelopConflict`'s `branch_in_slot` (§59).
    pub(crate) fn with_path(mut self, path: String, display_path: String) -> Self {
        self.path = Some(Box::new((path, display_path)));
        self
    }

    /// Builds the 503 docs/design.md §8 "エラー" specifies for an LSP
    /// route when gopls is disabled or
    /// [`serpiff_core::lsp::LspState::Failed`]: `{ error, state, reason? }`,
    /// `state` being one of `LspState`'s own snake_case names.
    pub(crate) fn lsp_unavailable(state: &'static str, reason: Option<String>) -> Self {
        let message = match &reason {
            Some(reason) => format!("language server unavailable ({state}): {reason}"),
            None => format!("language server unavailable ({state})"),
        };
        ApiError {
            status: StatusCode::SERVICE_UNAVAILABLE,
            message,
            existing_session_id: None,
            existing_repo_id: None,
            lsp_state: Some(Box::new((state, reason))),
            code: None,
            preparing: None,
            path: None,
            reason: None,
            line: None,
            token_source: None,
        }
    }

    /// The 503 for a Commits-view `lsp/*` request that arrived while the
    /// commit worktree is being prepared (docs/design.md §28 "LSP"): the
    /// usual `starting` body plus `preparing: "worktree"`.
    pub(crate) fn lsp_preparing_worktree() -> Self {
        let mut error = ApiError::lsp_unavailable(
            "starting",
            Some("preparing the commit worktree".to_string()),
        );
        error.preparing = Some(Preparing::Worktree);
        error
    }

    /// The 503 for a Head scope `lsp/*` (or `source`) request of a managed
    /// session that has no worktree yet (docs/design.md §42 "割り当て"). While
    /// one is being assigned: the usual `starting` body plus `preparing:
    /// "worktree"`, as for a commit worktree being prepared (the web shows
    /// `Preparing worktree…` for both, and asks again). With no assignment
    /// under way: `state: "unassigned"`, `code: "worktree_unassigned"` and no
    /// `preparing` — a state the web's retry predicate does not know, so
    /// nothing asks again until the session is opened.
    pub(crate) fn lsp_no_head_worktree(assigning: bool) -> Self {
        if assigning {
            let mut error =
                ApiError::lsp_unavailable("starting", Some("preparing the worktree".to_string()));
            error.preparing = Some(Preparing::Worktree);
            error
        } else {
            ApiError::lsp_unavailable(
                "unassigned",
                Some("the session has no worktree".to_string()),
            )
            .with_code("worktree_unassigned")
        }
    }

    /// The 503 for a Head scope `lsp/*` request that arrived while the
    /// repository's setup script runs in the session's worktree (docs/design.md
    /// §39 "言語サーバーとの順序"): the same body, `preparing: "setup"`.
    pub(crate) fn lsp_preparing_setup() -> Self {
        let mut error =
            ApiError::lsp_unavailable("starting", Some("running the setup script".to_string()));
        error.preparing = Some(Preparing::Setup);
        error
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if self.status == StatusCode::GATEWAY_TIMEOUT {
            // A merge GitHub has not finished yet (and a language server that
            // timed out): not a failure of ours.
            tracing::warn!(status = %self.status, message = %self.message, "request timed out");
        } else if self.status.is_server_error() {
            tracing::error!(status = %self.status, message = %self.message, "request failed");
        } else {
            tracing::debug!(status = %self.status, message = %self.message, "request rejected");
        }
        let mut body = json!({ "error": self.message });
        if let Some(id) = self.existing_session_id {
            body["existing_session_id"] = json!(id);
        }
        if let Some(id) = self.existing_repo_id {
            body["existing_repo_id"] = json!(id);
        }
        if let Some(lsp) = self.lsp_state {
            let (state, reason) = *lsp;
            body["state"] = json!(state);
            body["reason"] = json!(reason);
        }
        if let Some(reason) = self.reason {
            body["reason"] = json!(reason);
        }
        if let Some(code) = self.code {
            body["code"] = json!(code);
        }
        if let Some(line) = self.line {
            body["line"] = json!(line);
        }
        if let Some(source) = self.token_source {
            body["token_source"] = json!(source);
        }
        if let Some(preparing) = self.preparing {
            body["preparing"] = json!(preparing.as_str());
        }
        if let Some(paths) = self.path {
            let (path, display_path) = *paths;
            body["path"] = json!(path);
            body["display_path"] = json!(display_path);
        }
        (self.status, Json(body)).into_response()
    }
}

/// The `code` of a 409 that says why a Develop worktree cannot be removed (the DELETE's and the
/// removal check's), or `None` for any other error.
pub(crate) fn removal_blocker_code(err: &serpiff_core::Error) -> Option<&'static str> {
    use serpiff_core::Error::*;
    match err {
        WorktreeLocked(_) => Some("worktree_locked"),
        WorktreeRemoveRefused { .. } => Some("worktree_remove_refused"),
        DetachedCommits(_) => Some("detached_commits"),
        WorktreeDirty(_) => Some("worktree_dirty"),
        _ => None,
    }
}

/// Maps a core error to a status code: not-found conditions to 404,
/// conflicts to 409, malformed input to 400, auth to 401, an upstream
/// GitHub failure to 502 — except a GitHub 404 itself (a nonexistent PR
/// number, most commonly), which is worth
/// distinguishing from "serpiff's own upstream call failed somehow" and so
/// maps to a plain 404 with a short, specific message instead of the full
/// (and, for a 404, uninformative) `Error::Github` `Display` — and
/// everything else (I/O, SQLite, subprocess failures — none of which are
/// the client's fault) to 500.
impl From<serpiff_core::Error> for ApiError {
    fn from(err: serpiff_core::Error) -> Self {
        use serpiff_core::Error::*;

        // The refusals of a Develop worktree's deletion (docs/design.md §59 "削除"): the DELETE's
        // 409 and `GET .../develop/removal-check`'s `blocker` share this one table.
        if let Some(code) = removal_blocker_code(&err) {
            return ApiError::new(StatusCode::CONFLICT, err.to_string()).with_code(code);
        }

        if let Github {
            status: 404,
            message,
        } = &err
        {
            return ApiError::new(
                StatusCode::NOT_FOUND,
                format!("not found on GitHub: {message}"),
            );
        }

        // GitHub's own review validation (`add_review`/`submit_pending_review`,
        // docs/design.md §16 "レビュー送信": "Review Can not approve your own
        // pull request" etc.) — worth distinguishing from "serpiff's own
        // upstream call failed somehow" (502) the same way a GitHub 404 is
        // above: this is the CLIENT's request being refused by GitHub, not an
        // upstream failure, so it maps to 422 with the message passed through
        // verbatim (not wrapped in `Error::Github`'s own `Display`, and not
        // logged at `error!` — `into_response` only does that for a 5xx
        // status, which 422 isn't).
        if let Github {
            status: 422,
            message,
        } = &err
        {
            return ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, message.clone());
        }

        // docs/design.md §2 "画像" LFS section: distinguishable from an
        // ordinary `BlobNotFound` 404 (below) via `code` — the web falls
        // back to the pointer's own text diff for this one specifically.
        if let LfsObjectUnavailable(_) = &err {
            return ApiError::new(StatusCode::NOT_FOUND, err.to_string())
                .with_code("lfs_object_unavailable");
        }

        // docs/design.md §1 "clone が見つからないとき": 409 with the path, so
        // the web can say where the clone was expected.
        if let CloneMissing(path) = &err {
            return ApiError::new(StatusCode::CONFLICT, err.to_string())
                .with_code("clone_missing")
                .with_path(
                    path.to_string_lossy().into_owned(),
                    serpiff_core::session::display_path(path, std::env::home_dir().as_deref()),
                );
        }

        // docs/design.md §1 "clone の付け替え".
        if let CloneNotMissing(_) = &err {
            return ApiError::new(StatusCode::CONFLICT, err.to_string())
                .with_code("clone_not_missing");
        }
        if let RepoMismatch { .. } = &err {
            return ApiError::new(StatusCode::CONFLICT, err.to_string()).with_code("repo_mismatch");
        }

        // docs/design.md §59: the Develop dialogs read `code`.
        match &err {
            DevelopPathExists(path) => {
                // The path in the body (`display_path`), so the web need not read it out of the message.
                return ApiError::new(StatusCode::CONFLICT, err.to_string())
                    .with_code("path_exists")
                    .with_path(
                        path.to_string_lossy().into_owned(),
                        serpiff_core::session::display_path(path, std::env::home_dir().as_deref()),
                    );
            }
            DevelopBranchExists(_) => {
                return ApiError::new(StatusCode::CONFLICT, err.to_string())
                    .with_code("branch_exists");
            }
            // docs/design.md §76.
            BotNameTaken => {
                return ApiError::new(StatusCode::CONFLICT, err.to_string())
                    .with_code("name_taken");
            }
            BotFolderMissing(_) => {
                return ApiError::new(StatusCode::CONFLICT, err.to_string())
                    .with_code("bot_folder_missing");
            }
            // docs/design.md §104.
            ChatFolderMissing(_) => {
                return ApiError::new(StatusCode::CONFLICT, err.to_string())
                    .with_code("chat_folder_missing");
            }
            // docs/design.md §77.
            TooManySchedules(_) => {
                return ApiError::new(StatusCode::CONFLICT, err.to_string())
                    .with_code("too_many_schedules");
            }
            DevelopFetchFailed { .. } => {
                return ApiError::new(StatusCode::BAD_GATEWAY, err.to_string())
                    .with_code("fetch_failed");
            }
            ChangesUnavailable { code, .. } => {
                return ApiError::new(StatusCode::CONFLICT, err.to_string()).with_code(code);
            }
            SnapshotUnknown(_) => {
                return ApiError::new(StatusCode::NOT_FOUND, err.to_string())
                    .with_code("snapshot_unknown");
            }
            DevelopRootConflict(_) => {
                return ApiError::new(StatusCode::BAD_REQUEST, err.to_string())
                    .with_code("develop_root_conflict");
            }
            DevelopConflict {
                code,
                path,
                existing,
                ..
            } => {
                let mut api_err =
                    ApiError::new(StatusCode::CONFLICT, err.to_string()).with_code(code);
                if let Some(path) = path {
                    api_err = api_err.with_path(
                        path.to_string_lossy().into_owned(),
                        serpiff_core::session::display_path(path, std::env::home_dir().as_deref()),
                    );
                }
                if let Some(existing) = existing {
                    api_err = api_err.with_existing_session_id(existing.0);
                }
                return api_err;
            }
            DevelopAdopt { code, .. } => {
                return ApiError::new(StatusCode::BAD_REQUEST, err.to_string()).with_code(code);
            }
            _ => {}
        }

        // docs/design.md §6 "見ていた head との照合": distinguishable from the
        // review / comment `HeadMoved` (no code) so the web can refetch
        // instead of rolling back.
        if let ViewedHeadMoved = &err {
            return ApiError::new(StatusCode::CONFLICT, err.to_string()).with_code("head_moved");
        }

        // docs/design.md §44 "server の `code`": the web tells a file that left
        // the diff, and a deleted session or repo, by `code`, not by the
        // message (which is not translated).
        if let FileNotInDiff(_) = &err {
            return ApiError::new(StatusCode::NOT_FOUND, err.to_string())
                .with_code("file_not_in_diff");
        }
        if let NotFound(kind, _) = &err {
            let code = match *kind {
                "session" => Some("session_not_found"),
                "repo" => Some("repo_not_found"),
                "bot" => Some("no_such_bot"),
                "chat" => Some("no_such_chat"),
                "schedule" => Some("no_such_schedule"),
                _ => None,
            };
            if let Some(code) = code {
                return ApiError::new(StatusCode::NOT_FOUND, err.to_string()).with_code(code);
            }
        }

        // docs/design.md §76.
        if let InvalidBot(_) = &err {
            return ApiError::new(StatusCode::BAD_REQUEST, err.to_string())
                .with_code("invalid_bot");
        }

        // docs/design.md §104.
        if let InvalidChat(_) = &err {
            return ApiError::new(StatusCode::BAD_REQUEST, err.to_string())
                .with_code("invalid_chat");
        }

        // docs/design.md §77.
        if let InvalidSchedule(_) = &err {
            return ApiError::new(StatusCode::BAD_REQUEST, err.to_string())
                .with_code("invalid_schedule");
        }

        // docs/design.md §40 "パターン": which line is wrong, for the editor.
        // The bare glob error: the editor puts the line in front itself.
        if let InvalidPattern { line, message } = &err {
            let mut api_err = ApiError::new(StatusCode::BAD_REQUEST, message.clone())
                .with_code("invalid_pattern");
            if let Some(line) = line {
                api_err = api_err.with_line(*line);
            }
            return api_err;
        }

        let status = match &err {
            NotFound(_, _)
            | FileNotInDiff(_)
            | CommitNotFound(_)
            // Unreachable (handled by the early returns above).
            | SnapshotUnknown(_)
            | NotMarkdown(_)
            | DeclNotFound { .. }
            | PathNotFound(_)
            | NotPullRequest(_)
            | BlobNotFound(_)
            // Unreachable (handled by the early return above, so `code` is
            // set) — listed only so this match stays exhaustive over
            // `serpiff_core::Error`.
            | LfsObjectUnavailable(_) => StatusCode::NOT_FOUND,
            RepoAlreadyRegistered { .. }
            | WorktreeExists(_)
            | SessionAlreadyExists { .. }
            | PromotionConflict(_)
            | PromotionSkipped(_)
            | RepoHasSessions(_)
            | HeadMoved
            // Unreachable (handled by the early returns above) — listed only
            // so this match stays exhaustive.
            | ChangesUnavailable { .. }
            | DevelopPathExists(_)
            | BotNameTaken
            | BotFolderMissing(_)
            | ChatFolderMissing(_)
            | TooManySchedules(_)
            | DevelopBranchExists(_)
            | DevelopFetchFailed { .. }
            | WorktreeDirty(_)
            | DetachedCommits(_)
            | WorktreeLocked(_)
            | WorktreeRemoveRefused { .. }
            | DevelopRootConflict(_)
            | DevelopAdopt { .. }
            | DevelopConflict { .. }
            | ViewedHeadMoved
            | CloneMissing(_)
            | CloneNotMissing(_)
            | RepoMismatch { .. } => StatusCode::CONFLICT,
            NotARepo(_)
            | NotGithubRemote(_)
            | RelativeWorktreePath(_)
            | InvalidExternalWorktree { .. }
            | InvalidSha(_)
            | RefNotFound(_)
            | InvalidPath(_)
            | NotUtf8(_)
            | InvalidSetting(_)
            | InvalidDevelop(_)
            | InvalidBot(_)
            | InvalidChat(_)
            | InvalidSchedule(_)
            | InvalidPosition { .. }
            // Unreachable (handled by the early return above).
            | InvalidPattern { .. } => StatusCode::BAD_REQUEST,
            // Not the client's fault exactly, but not a server fault
            // either — same "can't serve this file's size" situation
            // `crate::routes::sessions::diff`'s `too_large: true` flag
            // reports at 200 for the diff view; the `lsp/*` routes have no
            // equivalent flag slot in their response shape, so this is the
            // status-code equivalent for them.
            FileTooLarge(_) | ImageTooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
            // docs/design.md §8: same 422 as `serpiff_lsp::Error::Rejected`
            // (see `routes::lsp::map_lsp_error`) — no language server was
            // ever asked, but the client's request still doesn't apply
            // here.
            UnsupportedLspPath(_) => StatusCode::UNPROCESSABLE_ENTITY,
            GithubAuth(_) => StatusCode::UNAUTHORIZED,
            Github { .. } => StatusCode::BAD_GATEWAY,
            Git { .. }
            | MalformedOutput { .. }
            | Io(_)
            | Sqlite(_)
            | Toml(_)
            | Http(_)
            | InvalidStoreData(_)
            | Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };

        let existing_session_id = match &err {
            SessionAlreadyExists { existing, .. } => Some(existing.0),
            _ => None,
        };
        let existing_repo_id = match &err {
            RepoAlreadyRegistered { existing, .. } => Some(existing.0),
            _ => None,
        };

        let mut api_err = ApiError::new(status, err.to_string());
        if let Some(id) = existing_session_id {
            // The web and the CLI read `existing_session_id`; the code lets a refusal name it.
            api_err = api_err
                .with_existing_session_id(id)
                .with_code("session_already_exists");
        }
        if let Some(id) = existing_repo_id {
            api_err = api_err.with_existing_repo_id(id);
        }
        api_err
    }
}

/// Router-wide `method_not_allowed_fallback`: axum's default 405 has an
/// empty body, but every other error response in this API is
/// `{ "error": "..." }`, so route registration in `crate::router` points
/// unmatched methods (on a path that *does* exist) here instead.
pub(crate) async fn method_not_allowed() -> ApiError {
    ApiError::new(StatusCode::METHOD_NOT_ALLOWED, "method not allowed")
}

/// A [`Json`] extractor whose rejection is this crate's `{ "error": ... }`
/// shape rather than axum's default plain-text body.
///
/// Always answers 400 regardless of which [`JsonRejection`] variant fired
/// (syntax error, type mismatch, wrong/missing content-type): all of those
/// are "the client sent a bad request body", per the server's contract.
pub struct AppJson<T>(pub T);

impl<S, T> FromRequest<S> for AppJson<T>
where
    Json<T>: FromRequest<S, Rejection = JsonRejection>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(AppJson(value)),
            Err(rejection) => Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                rejection.body_text(),
            )),
        }
    }
}

/// An [`axum::extract::Path`] extractor whose rejection is this crate's
/// `{ "error": ... }` shape, always at 400 (an unparsable id or path segment
/// is a bad request, never a server error).
pub struct AppPath<T>(pub T);

impl<S, T> FromRequestParts<S> for AppPath<T>
where
    axum::extract::Path<T>: FromRequestParts<S, Rejection = PathRejection>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match axum::extract::Path::<T>::from_request_parts(parts, state).await {
            Ok(axum::extract::Path(value)) => Ok(AppPath(value)),
            Err(rejection) => Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                rejection.body_text(),
            )),
        }
    }
}

/// An [`axum::extract::Query`] extractor whose rejection is this crate's
/// `{ "error": ... }` shape, always at 400 (an unparsable/missing query
/// parameter — e.g. `lsp/hover` with no `line` — is a bad request, never a
/// server error). Used by the `lsp/{hover,definition,calls}` routes'
/// `path`/`line`/`character` query parameters (see docs/design.md §3),
/// the first query-string parameters this API has had.
pub struct AppQuery<T>(pub T);

impl<S, T> FromRequestParts<S> for AppQuery<T>
where
    axum::extract::Query<T>: FromRequestParts<S, Rejection = QueryRejection>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match axum::extract::Query::<T>::from_request_parts(parts, state).await {
            Ok(axum::extract::Query(value)) => Ok(AppQuery(value)),
            Err(rejection) => Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                rejection.body_text(),
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_404_maps_to_not_found_with_a_short_message() {
        let err = serpiff_core::Error::Github {
            status: 404,
            message: "Not Found".to_string(),
        };
        let api_err: ApiError = err.into();
        assert_eq!(api_err.status, StatusCode::NOT_FOUND);
        assert_eq!(api_err.message, "not found on GitHub: Not Found");
    }

    #[test]
    fn github_422_maps_to_unprocessable_entity_with_the_message_verbatim() {
        // docs/design.md §16 "レビュー送信": GitHub's own review-validation
        // messages ("Review Can not approve your own pull request", "You
        // need to leave a comment...") reach the client unwrapped, not
        // stringified through `Error::Github`'s `Display` (which would read
        // "github api error (422): ...").
        let err = serpiff_core::Error::Github {
            status: 422,
            message: "Review Can not approve your own pull request".to_string(),
        };
        let api_err: ApiError = err.into();
        assert_eq!(api_err.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            api_err.message,
            "Review Can not approve your own pull request"
        );
    }

    #[test]
    fn other_github_statuses_map_to_bad_gateway() {
        for status in [401, 403, 500, 502] {
            let err = serpiff_core::Error::Github {
                status,
                message: "boom".to_string(),
            };
            let api_err: ApiError = err.into();
            assert_eq!(
                api_err.status,
                StatusCode::BAD_GATEWAY,
                "status {status} should map to 502"
            );
        }
    }

    #[test]
    fn unsupported_lsp_path_maps_to_unprocessable_entity_with_no_state_field() {
        // docs/design.md §8: same shape as `serpiff_lsp::Error::Rejected`
        // (see `routes::lsp`'s own test for that) — `{ error }` only, no
        // `state`/`reason`, so the web's `ApiError.state !== undefined`
        // check (client.ts) never mistakes this for "LSP unavailable".
        let err = serpiff_core::Error::UnsupportedLspPath("a.md".to_string());
        let api_err: ApiError = err.into();
        assert_eq!(api_err.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(api_err.message, "no language server for this file: a.md");
        assert!(api_err.lsp_state.is_none());
    }

    #[test]
    fn session_already_exists_maps_to_conflict_with_existing_session_id() {
        let err = serpiff_core::Error::SessionAlreadyExists {
            existing: serpiff_core::store::SessionId(4),
            kind: serpiff_core::store::SessionKind::PullRequest { number: 12 },
        };
        let api_err: ApiError = err.into();
        assert_eq!(api_err.status, StatusCode::CONFLICT);
        assert_eq!(
            api_err.message,
            "a session for PR #12 already exists (session 4)"
        );
        assert_eq!(api_err.existing_session_id, Some(4));
    }

    #[tokio::test]
    async fn session_already_exists_response_body_includes_existing_session_id() {
        let err = serpiff_core::Error::SessionAlreadyExists {
            existing: serpiff_core::store::SessionId(4),
            kind: serpiff_core::store::SessionKind::LocalBranch {
                name: "feature/x".to_string(),
            },
        };
        let api_err: ApiError = err.into();
        let response = api_err.into_response();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("parse json");
        assert_eq!(
            body,
            serde_json::json!({
                "error": r#"a session for branch "feature/x" already exists (session 4)"#,
                "existing_session_id": 4,
                "code": "session_already_exists",
            })
        );
    }

    #[test]
    fn file_not_in_diff_and_missing_session_or_repo_carry_a_code() {
        // docs/design.md §44: the body stays as `core::Error`'s `Display`.
        let cases = [
            (
                serpiff_core::Error::FileNotInDiff("a.go".to_string()),
                "file not in diff: a.go",
                "file_not_in_diff",
            ),
            (
                serpiff_core::Error::NotFound("session", 3),
                "session not found: 3",
                "session_not_found",
            ),
            (
                serpiff_core::Error::NotFound("repo", 2),
                "repo not found: 2",
                "repo_not_found",
            ),
        ];
        for (err, message, code) in cases {
            let api_err: ApiError = err.into();
            assert_eq!(api_err.status, StatusCode::NOT_FOUND);
            assert_eq!(api_err.message, message);
            assert_eq!(api_err.code(), Some(code));
        }
    }

    #[test]
    fn other_not_found_kinds_stay_without_a_code() {
        let api_err: ApiError = serpiff_core::Error::NotFound("thing", 1).into();
        assert_eq!(api_err.status, StatusCode::NOT_FOUND);
        assert_eq!(api_err.code(), None);
        let api_err: ApiError = serpiff_core::Error::PathNotFound("/x".into()).into();
        assert_eq!(api_err.code(), None);
    }

    #[tokio::test]
    async fn clone_missing_maps_to_conflict_with_code_and_paths() {
        let err = serpiff_core::Error::CloneMissing(std::path::PathBuf::from("/srv/clone/r"));
        let api_err: ApiError = err.into();
        assert_eq!(api_err.status, StatusCode::CONFLICT);
        assert_eq!(api_err.code(), Some("clone_missing"));
        let response = api_err.into_response();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("parse json");
        assert_eq!(
            body,
            serde_json::json!({
                "error": "local clone not found: /srv/clone/r",
                "code": "clone_missing",
                "path": "/srv/clone/r",
                "display_path": "/srv/clone/r",
            })
        );
    }

    #[test]
    fn repo_already_registered_maps_to_conflict_with_existing_repo_id() {
        let err = serpiff_core::Error::RepoAlreadyRegistered {
            path: std::path::PathBuf::from("/repo"),
            existing: serpiff_core::store::RepoId(4),
        };
        let api_err: ApiError = err.into();
        assert_eq!(api_err.status, StatusCode::CONFLICT);
        assert_eq!(api_err.existing_repo_id, Some(4));
        assert_eq!(api_err.existing_session_id, None);
    }

    #[tokio::test]
    async fn repo_already_registered_response_body_includes_existing_repo_id() {
        let err = serpiff_core::Error::RepoAlreadyRegistered {
            path: std::path::PathBuf::from("/repo"),
            existing: serpiff_core::store::RepoId(4),
        };
        let api_err: ApiError = err.into();
        let response = api_err.into_response();
        assert_eq!(response.status(), StatusCode::CONFLICT);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("parse json");
        assert_eq!(
            body,
            serde_json::json!({
                "error": "repository already registered: /repo (repo 4)",
                "existing_repo_id": 4,
            })
        );
    }

    #[tokio::test]
    async fn ordinary_error_response_body_has_no_existing_session_id_field() {
        let api_err = ApiError::new(StatusCode::NOT_FOUND, "nope");
        let response = api_err.into_response();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("read body");
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("parse json");
        assert_eq!(body, serde_json::json!({ "error": "nope" }));
    }
}
